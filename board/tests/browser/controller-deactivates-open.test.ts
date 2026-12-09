// A controller's page that is open when the controller deactivates LAT (it leaves the roster) while
// its Herdr agent keeps running (#868): the page switches in place to that session's agent page,
// with its conversation and command line, and a reload of the same address opens it too. Only when
// no agent of that session exists is the notice shown. Headless Chrome over its DevTools protocol,
// on the built board with fake data. Skipped when the host has no Chrome.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, type Browser } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
const send = (method: string, params: object = {}) => browser!.tab.send(method, params);
const evaluate = <T>(expression: string) => browser!.tab.eval<T>(expression);
const SHOT_DIR = process.env.LAT_SHOT_DIR;

beforeAll(async () => {
	fixture = await startFixture();
	cookie = await fixture.login('controller-deactivates');
	if (!CHROME) return;
	browser = await launchChrome();
	const [name, value] = cookie.split('=');
	await send('Network.setCookie', { name, value, url: fixture.url });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

const SAID = '這是主控停用前說的話。';
const NOTICE = '這個主控已經不在名冊上';
const herdr = (sessions: string[], cwd: string) =>
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: sessions.map((session) => ({ agent: 'claude', agent_session: { kind: 'id', value: session }, agent_status: 'idle', cwd, pane_id: `wA:p-${session}`, tab_id: `wA:t-${session}`, workspace_id: 'wA' })),
			panes: sessions.map((session) => ({ pane_id: `wA:p-${session}`, workspace_id: 'wA', cwd })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: sessions.map((session) => ({ tab_id: `wA:t-${session}`, workspace_id: 'wA', label: `分頁-${session}` }))
		})
	);
const DETAIL = `(document.querySelector('.detail')?.innerText ?? '')`;
const COMMAND_LINE = `!!document.querySelector('.dock .cmd textarea')`;

async function setup(project: string, width: number, keepAgent: boolean) {
	const controller = fixture.bound(project, project.replace(/\W/g, ''));
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`), JSON.stringify({ kind: 'assistant', time: new Date().toISOString(), text: SAID }) + '\n');
	fixture.report(controller.session_id, { tag: 'DONE', summary: '收工', message: SAID, hcom_name: controller.hcom_name, workspace: controller.workspace, time: new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString() });
	fixture.list([controller]);
	fixture.touchRegistry();
	// Herdr never listed an agent of the one without: else it would be in the 已關閉 section after.
	herdr(keepAgent ? [controller.session_id] : [], controller.workspace);
	await fixture.refresh(cookie);
	await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
	await send('Page.navigate', { url: `${fixture.url}/?controller=${encodeURIComponent(controller.session_id)}` });
	await browser!.tab.until(`${DETAIL}.includes(${JSON.stringify(SAID)})`, 'the controller page');
	// The controller deactivates LAT; its only report is archived (over 7 days old), so it leaves the roster.
	fixture.list([]);
	fixture.touchRegistry();
	await fixture.refresh(cookie);
	return controller;
}

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`a controller page open at ${width}px switches in place to its running agent's page`, async () => {
		const controller = await setup(`deact-${width}`, width, true);
		await browser!.tab.until(`${COMMAND_LINE} && !!document.querySelector('.detail #agent-panel-transcript')`, 'the agent page with its command line');
		// The agent page's own conversation, not the controller's.
		await browser!.tab.until(`${DETAIL}.includes(${JSON.stringify(SAID)})`, 'the conversation');
		expect(await evaluate<boolean>(`!!document.querySelector('.detail #agent-panel-transcript')`)).toBe(true);
		// In place: the address is still the controller's.
		expect(await evaluate<string>('location.search')).toBe(`?controller=${encodeURIComponent(controller.session_id)}`);
		if (SHOT_DIR) {
			mkdirSync(SHOT_DIR, { recursive: true });
			const shot = await send('Page.captureScreenshot', { format: 'png' });
			writeFileSync(join(SHOT_DIR, `fallen-back-${width}.png`), Buffer.from((shot as { data: string }).data, 'base64'));
		}
		// A reload of that address opens the agent's page too.
		await send('Page.reload');
		await browser!.tab.until(`${COMMAND_LINE} && ${DETAIL}.includes(${JSON.stringify(SAID)}) && !!document.querySelector('.detail #agent-panel-transcript')`, 'the agent page after a reload');
		expect(await evaluate<string>(DETAIL)).not.toContain(NOTICE);
	}, 60_000);
}

test.skipIf(!CHROME)('with no agent of the session either, the notice is shown', async () => {
	await setup('deact-none', 1280, false);
	await browser!.tab.until(`${DETAIL}.includes(${JSON.stringify(NOTICE)})`, 'the notice');
	expect(await evaluate<boolean>(`!!document.querySelector('.detail #agent-panel-transcript')`)).toBe(false);
}, 60_000);
