// Typing in the command line on a closed agent's page and sending brings its conversation back with
// that text as its first message, once (#1007): plain agents and controllers, on the built board with
// fake hcom, Herdr and helper, wide and at a phone's width. Skipped when the host has no Chrome.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { BOARD_STARTED, CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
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
/** Attach a small picture and wait until the board has it. */
async function attach() {
	const file = join(files, 'note.png');
	writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
	const { root } = (await tab.send('DOM.getDocument')) as { root: { nodeId: number } };
	const { nodeId } = (await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.dock input[type=file]' })) as { nodeId: number };
	await tab.send('DOM.setFileInputFiles', { nodeId, files: [file] });
	await tab.until(`document.querySelector('.dock .tray li')?.innerText.includes(' B')`, 'the file uploaded');
}
const TRAY = `document.querySelectorAll('.dock .tray li').length`;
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
		await attach();
		fixture.setHcom({ agents: [], exit: 1, stderr: 'no saved conversation' });
		await type('把剩下的改完');
		await send();
		await tab.until(`${TOASTS}.includes('文字還在輸入框裡') && ${CONTROLS}.includes('接回失敗')`, 'the failure said');
		const said = await tab.eval<string>(CONTROLS);
		expect(said).toContain('no saved conversation');
		expect(said.split('接回失敗')).toHaveLength(2);
		expect(await tab.eval(`${BOX}.value`)).toBe('把剩下的改完');
		expect(await tab.eval(`${BOX}.disabled`)).toBe(false);
		expect(await tab.eval(`document.querySelectorAll('.dock .tray li').length`)).toBe(1);
		expect(resumes(session)).toHaveLength(1);
		expect(resumes(session)[0].at(-1)).toMatch(/^把剩下的改完\n[\s\S]*note\.png/);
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

for (const width of [1280, 375]) for (const reload of [false, true]) {
	test.skipIf(!CHROME)(`${width}px: one that hcom could not confirm says so, never 已送出, and when it does not show up its text and file are still in the box${reload ? ', also after a reload' : ', also after another page was open'}`, async () => {
		const session = `s-lost-${width}-${reload}`;
		await closed(session, `lost${width}${reload ? 'r' : ''}`);
		await open(session, width);
		await attach();
		await type('只做一次');
		await tab.eval(`(() => { window.sentShown = false; new MutationObserver(() => { if (document.querySelector('.dock [aria-label="已送出"]')) window.sentShown = true; }).observe(document.body, { subtree: true, childList: true }); })()`);
		fixture.setHcom({ agents: [], exit: 2, stderr: 'still launching' });
		await send();
		await tab.until(`${CONTROLS}.includes('已開始接回，結果尚未確定，請到 Herdr 分頁查看')`, 'the uncertain state');
		expect(await tab.eval(`${BOX}.disabled && ${BOX}.value === '只做一次' && ${TRAY} === 1 && document.querySelector('.dock .tray .remove').disabled`)).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);
		if (!reload) await shot(tab, `closed-agent-uncertain-${width}`);
		expect(await tab.eval(`window.sentShown`)).toBe(false);
		if (reload) {
			await tab.eval('window.beforeReload = true');
			await tab.send('Page.reload');
			await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the board to start again' });
		} else {
			await tab.eval(`history.back()`);
			await tab.until(`!document.querySelector('.detail [data-closed-agent]')`, 'another page');
			await sleep(300);
			await tab.eval(`history.forward()`);
		}
		await tab.until(`${CONTROLS}.includes('接回失敗') && !${BOX}.disabled`, 'the failure', 20_000);
		expect(await tab.eval(`${BOX}.value`)).toBe('只做一次');
		// The picture shows, opens and can be removed as before.
		await tab.until(`document.querySelector('.dock .tray img')?.naturalWidth === 1`, 'the picture');
		await tab.eval(`document.querySelector('.dock .tray .thumb').click()`);
		await tab.until(`!!document.querySelector('dialog[open] img')`, 'the preview');
		await tab.eval(`document.querySelector('dialog[open]').close()`);
		expect(await tab.eval(FITS)).toBe(true);
		if (!reload) await shot(tab, `closed-agent-delayed-failure-${width}`);

		// Sent again: refused, not made twice, until the earlier one is given up.
		await send();
		await tab.until(`document.querySelector('.dock .popup')?.innerText.includes('放棄前一次接回')`, 'the offer to give the earlier one up');
		expect(resumes(session)).toHaveLength(1);
		if (width === 375 || reload) {
			// It shows up after all: what it was sent is not left to be sent twice, unless edited since.
			if (reload) await type('只做一次，改過了');
			fixture.setHcom({ agents: [back(session, `lost${width}${reload ? 'r' : ''}`)] });
			setHerdr([session]);
			await fixture.refresh(cookie);
			await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]') && !${BOX}.disabled`, "the running agent's page", 15_000);
			expect(await tab.eval(`${BOX}.value`)).toBe(reload ? '只做一次，改過了' : '');
			expect(await tab.eval(TRAY)).toBe(reload ? 1 : 0);
			expect(await tab.eval(`localStorage.getItem('lat-board-bringing-back')`)).toBeNull();
			expect(resumes(session)).toHaveLength(1);
			return;
		}
		await tab.eval(`document.querySelector('.dock .popup .wake button').click()`);
		await tab.until(`!!document.querySelector('.dock .popup .danger')`, 'the confirmation');
		await tab.eval(`document.querySelector('.dock .popup .danger').click()`);
		await tab.until(`${TOASTS}.includes('可以再按「接回並送出」')`, 'given up');
		fixture.setHcom({ agents: [], resumed: back(session, 'lost1280') });
		// The refused attempt's row may still read 接回中 for a moment.
		await tab.until(`!${SEND}.disabled`, 'the send button ready again');
		await send();
		await until(() => resumes(session).length === 2, 10_000, 'the second resume');
		await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]') && ${BOX}.value === '' && ${TRAY} === 0`, 'the running agent, nothing left to send', 15_000);
	}, TEST_MS);
}

test.skipIf(!CHROME)('接回 without a message after a failed send leaves the text in the box: it was never delivered', async () => {
	const session = 's-plainback';
	await closed(session, 'plainback');
	await open(session, 1280);
	fixture.setHcom({ agents: [], exit: 1, stderr: 'no saved conversation' });
	await type('還沒送到');
	await send();
	await tab.until(`${CONTROLS}.includes('接回失敗')`, 'the failure');
	fixture.setHcom({ agents: [], resumed: back(session, 'plainback') });
	await tab.until(`!document.querySelector('.detail .controls [data-action="resume"]').disabled`, '接回 ready');
	await tab.eval(`document.querySelector('.detail .controls [data-action="resume"]').click()`);
	await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]') && !${BOX}.disabled`, 'the running agent', 15_000);
	expect(await tab.eval(`${BOX}.value`)).toBe('還沒送到');
}, TEST_MS);
