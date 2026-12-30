// An agy that still asks is restarted with its approvals off from the page's options pop-up.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { guardAgy, lateAgy } from '../agy-fixture.ts';
import { CHROME, launchChrome, shot, type Browser } from '../browser.ts';
import { startFixture, type Fixture } from '../harness.ts';
import { AGY_SKIP_ON_NOTE, AGY_SKIP_RESTART_NOTE } from '../../src/lib/board/permissions.ts';

const session = 'c4d1f0a8-7b32-4c55-8d0e-3a9e61b7f214';
const pane = 'wA:p1';
let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let held: Awaited<ReturnType<typeof lateAgy>> | undefined;

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture({ env: { LAT_BOARD_LAUNCH_WAIT_SECONDS: '4' } });
	cookie = await fixture.login('agy-skip');
	browser = await launchChrome();
}, 30_000);
afterAll(async () => {
	held?.kill();
	await browser?.close();
	await fixture?.cleanup();
});

const screen = ['─'.repeat(45), '> ', '─'.repeat(45), 'Gemini Helium L · /tmp · 5h 100% · 7d 26%'].join('\n');
const MODES = 'section[aria-label="權限"]';
const SKIP = `${MODES} button[data-mode="skip-approvals"]`;

test.skipIf(!CHROME)('390px and 1280px: an agy that asks offers bypass permissions with its restart note, and a click restarts it', async () => {
	const project = join(fixture.dir, 'home/proj');
	mkdirSync(project, { recursive: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	guardAgy(join(fixture.dir, 'home'), true);
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date(Date.now() - 1_000).toISOString(), text: '開始' }) + '\n');
	const snapshot = { name: 'luna', session_id: session, tool: 'antigravity', launch_args: '[]' };
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ id: 1, instance: 'luna', type: 'life', ts: new Date().toISOString(), data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot } }) + '\n');
	held = await lateAgy(fixture, { session, pane, name: 'luna', args: [], cwd: project, says: { staysUnlinked: true } });
	const next = 'wA:p2';
	fixture.setHcom({ agents: [], mustBeGone: [held.pid], agyClient: {}, resumed: { name: 'luna', session_id: session, status: 'listening', launch_context: { pane_id: next } } });
	const herdr = join(fixture.dir, 'herdr.json');
	writeFileSync(herdr, JSON.stringify({ ...JSON.parse(readFileSync(herdr, 'utf8')), screens: { [pane]: [screen], [next]: [screen] }, exitOnPrompt: { [pane]: { ends: held.pid, foreground: [] } } }));
	await fixture.refresh(cookie);
	const tab = browser!.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	for (const width of [1280, 390]) {
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 760 });
		await tab.navigate(`${fixture.url}/?agent=${session}`);
		await tab.boardStarted();
		await tab.until(`!!document.querySelector('.cmd button.options')?.getBoundingClientRect().width`, 'the options button');
		await tab.eval(`document.querySelector('.cmd button.options').click()`);
		await tab.until(`document.querySelector('${SKIP}')?.getAttribute('aria-disabled') === 'false'`, 'the offer');
		expect(await tab.eval(`[...document.querySelectorAll('${MODES} button')].map((button) => button.dataset.mode)`)).toEqual(['request-review', 'auto', 'skip-approvals']);
		expect(await tab.eval<string>(`document.querySelector('${SKIP}').innerText`)).toContain('會重開');
		expect(await tab.eval<string>(`document.querySelector('${MODES}').innerText`)).toContain(AGY_SKIP_RESTART_NOTE);
		expect(await tab.eval<number>(`document.querySelector('${SKIP}').getBoundingClientRect().height`)).toBeGreaterThanOrEqual(44);
		expect(await tab.eval(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
		await tab.eval(`document.querySelector('${SKIP}').scrollIntoView({ block: 'center' })`);
		await shot(tab, `${width}-agy-skip-offer`);
	}
	await tab.eval(`document.querySelector('${SKIP}').click()`);
	await tab.until(`document.body.innerText.includes('現在是 bypass permissions')`, 'the restart notice', 20_000);
	expect(existsSync(`/proc/${held.pid}`)).toBe(false);
	await tab.until(`document.querySelector('${SKIP}')?.getAttribute('aria-current') === 'true'`, 'approvals off, ticked', 10_000);
	expect(await tab.eval(`[...document.querySelectorAll('${MODES} [aria-current="true"]')].map((button) => button.dataset.mode)`)).toEqual(['skip-approvals']);
	expect(await tab.eval<string>(`document.querySelector('${SKIP}').innerText`)).not.toContain('會重開');
	expect(await tab.eval<string>(`document.querySelector('${MODES} button[data-mode="auto"]').innerText`)).toContain('目前模式');
	expect(await tab.eval<string>(`document.querySelector('${MODES}').innerText`)).toContain(AGY_SKIP_ON_NOTE);
	// Already on: a click does nothing.
	const calls = readFileSync(join(fixture.dir, 'hcom-calls.jsonl'), 'utf8').split('\n').filter((line) => line.includes('"r"')).length;
	await tab.eval(`document.querySelector('${SKIP}').click()`);
	await Bun.sleep(300);
	expect(readFileSync(join(fixture.dir, 'hcom-calls.jsonl'), 'utf8').split('\n').filter((line) => line.includes('"r"')).length).toBe(calls);
	await shot(tab, '390-agy-skip-done');
}, 60_000);
