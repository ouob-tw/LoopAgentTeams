// Typing in the command line on a closed agent's page and sending brings its conversation back with
// that text as its first message, once (#1007): plain agents and controllers, on the built board with
// fake hcom, Herdr and helper, wide and at a phone's width. Skipped when the host has no Chrome.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { sleep, startFixture, until, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
const files = mkdtempSync(join(tmpdir(), 'lat-board-type-resume-'));
const WORKSPACES = [{ workspace_id: 'wA', number: 1, label: 'Alpha' }];
const herdrAgent = (session: string) => ({
	agent: 'claude', agent_session: { kind: 'id', value: session }, agent_status: 'idle', cwd: `/home/someone/projects/${session}`,
	pane_id: `wA:p-${session}`, tab_id: `wA:t-${session}`, workspace_id: 'wA'
});
function setHerdr(sessions: string[]) {
	const agents = sessions.map(herdrAgent);
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({
		agents, workspaces: WORKSPACES,
		panes: agents.map(({ pane_id, workspace_id, cwd, tab_id }) => ({ pane_id, workspace_id, cwd, tab_id })),
		tabs: agents.map(({ tab_id, workspace_id, agent_session }) => ({ tab_id, workspace_id, label: `分頁-${agent_session.value}` }))
	}));
}
let eventId = 1;
/** Seen in Herdr by the board, then closed there, with a conversation to bring back. */
async function closed(session: string, name: string) {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const lines = [{ kind: 'user', text: '幫我看一下' }, { kind: 'assistant', text: '看完了，還有一個地方要改。' }];
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), lines.map((line) => JSON.stringify({ ...line, time: '2026-10-19T09:00:00.000Z' }) + '\n').join(''));
	setHerdr([session]);
	fixture.setHcom({ agents: [{ name, session_id: session, status: 'listening' }] });
	await fixture.refresh(cookie);
	setHerdr([]);
	fixture.setHcom({ agents: [] });
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({
		data: { action: 'stopped', by: 'pty', reason: 'closed', snapshot: { name, session_id: session, tool: 'claude', directory: `/home/someone/projects/${session}` } },
		id: ++eventId, instance: name, ts: new Date().toISOString(), type: 'life'
	}) + '\n');
	expect((await fixture.refresh(cookie)).closed.agents.map((agent) => agent.id)).toContain(session);
}
/** hcom's resumes of this session. */
const resumes = (session: string): string[][] => {
	const file = join(fixture.dir, 'hcom-calls.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line).args).filter((args) => args[0] === 'r' && args[1] === session) : [];
};
const BOX = `document.querySelector('.dock textarea')`;
const SEND = `document.querySelector('.dock .send')`;
const CONTROLS = `(document.querySelector('.detail .controls')?.innerText ?? '')`;
const TOASTS = `(document.querySelector('.dock .toasts')?.innerText ?? '')`;
const FITS = `document.documentElement.scrollWidth <= window.innerWidth`;
async function open(session: string, width: number) {
	browser = await launchChrome();
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=${session}` });
	await tab.boardStarted();
	await tab.until(`!!document.querySelector('.detail [data-closed-agent="${session}"] + .controls') && document.querySelector('.detail .history')?.innerText.includes('看完了')`, 'the closed page');
}
async function type(text: string) {
	await tab.eval(`(() => { const box = ${BOX}; box.focus(); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
	await tab.until(`!${SEND}.disabled`, 'the send button ready');
}
const send = () => tab.eval(`${SEND}.click()`);
const back = (session: string, name: string) => ({ name, session_id: session, status: 'listening', launch_context: { pane_id: `wA:p-${session}` } });

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture({ env: { TZ: 'Asia/Taipei', LAT_BOARD_LAUNCH_WAIT_SECONDS: '4' } });
	cookie = await fixture.login();
}, 30_000);
beforeEach(() => {
	if (CHROME) rmSync(join(fixture.dir, 'hcom-added.json'), { force: true });
});
afterEach(async () => {
	await browser?.close();
});
afterAll(async () => {
	await fixture?.cleanup();
	rmSync(files, { recursive: true, force: true });
});

for (const width of [1280, 375]) {
	test.skipIf(!CHROME)(`${width}px: a message on a closed agent's page brings it back and is its first message, once`, async () => {
		const session = `s-plain-${width}`;
		await closed(session, `plain${width}`);
		await open(session, width);
		expect(await tab.eval(`${SEND}.innerText`)).toBe('接回並送出');
		// 接回 without a message stays, on the page.
		expect(await tab.eval(`document.querySelector('.detail .controls [data-action="resume"]').innerText`)).toBe('接回');
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `closed-agent-idle-${width}`);

		fixture.setHcom({ agents: [], resumeDelayMs: 2_500, resumed: back(session, `plain${width}`) });
		await type('把剩下的改完');
		await tab.eval(`(() => { ${SEND}.click(); ${SEND}.click(); document.querySelector('.dock form').requestSubmit(); })()`);
		await tab.until(`${CONTROLS}.includes('接回中') && ${BOX}.disabled`, 'the resume shown under way');
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `closed-agent-resuming-${width}`);
		await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]')`, "the running agent's page", 15_000);
		await tab.until(`${BOX}.value === '' && !${BOX}.disabled`, 'an empty box to write on in');
		expect(resumes(session)).toEqual([['r', session, '--terminal', 'herdr', '--no-run-here', '--go', '--hcom-prompt', '把剩下的改完']]);
		expect(await tab.eval(`(localStorage.getItem('lat-board-agent-drafts') ?? '').includes('把剩下的改完')`)).toBe(false);
		expect(tab.errors).toEqual([]);
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: a 接回 that fails keeps the text and the files in the box and says why`, async () => {
		const session = `s-fail-${width}`;
		await closed(session, `fail${width}`);
		await open(session, width);
		const file = join(files, 'note.txt');
		writeFileSync(file, '附件');
		const { root } = (await tab.send('DOM.getDocument')) as { root: { nodeId: number } };
		const { nodeId } = (await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.dock input[type=file]' })) as { nodeId: number };
		await tab.send('DOM.setFileInputFiles', { nodeId, files: [file] });
		await tab.until(`document.querySelectorAll('.dock .tray li').length === 1`, 'the file attached');
		await sleep(500);
		fixture.setHcom({ agents: [], exit: 1, stderr: 'no saved conversation' });
		await type('把剩下的改完');
		await send();
		await tab.until(`${TOASTS}.includes('文字還在輸入框裡') && ${CONTROLS}.includes('接回失敗')`, 'the failure said');
		expect(await tab.eval(`${CONTROLS}`)).toContain('no saved conversation');
		expect(await tab.eval(`${BOX}.value`)).toBe('把剩下的改完');
		expect(await tab.eval(`${BOX}.disabled`)).toBe(false);
		expect(await tab.eval(`document.querySelectorAll('.dock .tray li').length`)).toBe(1);
		expect(resumes(session)).toHaveLength(1);
		expect(resumes(session)[0].at(-1)).toMatch(/^把剩下的改完\n[\s\S]*note\.txt/);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `closed-agent-failed-${width}`);
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: a message on a closed controller's page, named or not, wakes it with that text and leaves none behind`, async () => {
		const session = `s-lead-${width}`;
		const name = `lead${width}`;
		const lead = fixture.bound('lat', name, { session_id: session });
		fixture.list([lead]);
		fixture.report(session, { tag: 'DONE', hcom_name: name, summary: '完成了' });
		await closed(session, name);
		await open(session, width);
		expect(await tab.eval(`document.querySelector('.detail [data-closed-agent]').innerText`)).toContain('LAT 主控');
		expect(await tab.eval(`${SEND}.innerText`)).toBe('接回並送出');
		await tab.until(`document.querySelectorAll('.dock .pill-slot button').length > 0`, "the wake's model and effort");
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `closed-controller-${width}`);
		// Herdr runs it before hcom answers: the page is the controller's by then.
		fixture.setHcom({ agents: [], sleepMs: 2_500, resumed: back(session, name) });
		await type(width === 1280 ? `@${name} 繼續` : '繼續');
		await send();
		await tab.until(`!document.querySelector('.detail [data-closed-agent]')`, "the controller's page", 15_000);
		await sleep(3_000);
		expect(await tab.eval(`${BOX}.value`)).toBe('');
		expect(resumes(session)).toEqual([['r', session, '--terminal', 'herdr', '--no-run-here', '--go', '--hcom-prompt', '繼續']]);
	}, TEST_MS);
}

test.skipIf(!CHROME)('one that started but never showed up puts the text back, and is brought back again only once the earlier one is given up', async () => {
	const session = 's-lost';
	await closed(session, 'lost');
	await open(session, 1280);
	fixture.setHcom({ agents: [], exit: 2, stderr: 'still launching' });
	await type('只做一次');
	await send();
	await tab.until(`${BOX}.value === ''`, 'the text gone with the resume');
	await tab.until(`${CONTROLS}.includes('接回失敗') && ${BOX}.value === '只做一次'`, 'the text back', 20_000);
	await tab.until(`!${SEND}.disabled`, 'the send button ready');
	await send();
	await tab.until(`document.querySelector('.dock .popup')?.innerText.includes('放棄前一次接回')`, 'the offer to give the earlier one up');
	expect(resumes(session)).toHaveLength(1);
	expect(await tab.eval(`${BOX}.value`)).toBe('只做一次');
	await tab.eval(`document.querySelector('.dock .popup .wake button').click()`);
	await tab.until(`!!document.querySelector('.dock .popup .danger')`, 'the confirmation');
	await tab.eval(`document.querySelector('.dock .popup .danger').click()`);
	await tab.until(`${TOASTS}.includes('可以再按「接回並送出」')`, 'given up');
	fixture.setHcom({ agents: [], resumed: back(session, 'lost') });
	// The refused attempt's row may still read 接回中 for a moment.
	await tab.until(`!${SEND}.disabled`, 'the send button ready again');
	await send();
	await until(() => resumes(session).length === 2, 10_000, 'the second resume');
	await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]') && ${BOX}.value === ''`, 'the running agent, nothing left to send');
}, TEST_MS);
