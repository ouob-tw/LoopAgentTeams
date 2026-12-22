// Typing in the command line on a closed agent's page and sending brings its conversation back with
// that text as its first message, once (#1007): plain agents and controllers, on the built board with
// fake hcom, Herdr and helper, wide and at a phone's width. Skipped when the host has no Chrome.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { BOARD_STARTED, CHROME, launchChrome, shot, Tab, TEST_MS, type Browser } from '../browser.ts';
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
	await show(session, width);
}
/** Load the closed agent's page in the tab at hand. */
async function show(session: string, width: number) {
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
async function reload() {
	await tab.eval('window.beforeReload = true');
	await tab.send('Page.reload');
	await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the board to start again' });
}
/** Herdr and hcom run it, without the board having brought it back. */
async function runsAgain(session: string, name: string, said?: string) {
	if (said) appendFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: said }) + '\n');
	fixture.setHcom({ agents: [back(session, name)] });
	setHerdr([session]);
	await fixture.refresh(cookie);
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
		expect(await tab.eval(`JSON.stringify({ ...localStorage }).includes('把剩下的改完')`)).toBe(false);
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

for (const width of [1280, 375]) for (const reloaded of [false, true]) {
	test.skipIf(!CHROME)(`${width}px: one that hcom could not confirm says so, never 已送出, and when it does not show up its text and file are still in the box${reloaded ? ', also after a reload' : ', also after another page was open'}`, async () => {
		const session = `s-lost-${width}-${reloaded}`;
		await closed(session, `lost${width}${reloaded ? 'r' : ''}`);
		await open(session, width);
		await attach();
		await type('只做一次');
		await tab.eval(`(() => { window.sentShown = false; new MutationObserver(() => { if (document.querySelector('.dock [aria-label="已送出"]')) window.sentShown = true; }).observe(document.body, { subtree: true, childList: true }); })()`);
		fixture.setHcom({ agents: [], exit: 2, stderr: 'still launching' });
		await send();
		await tab.until(`${CONTROLS}.includes('已開始接回，結果尚未確定，請到 Herdr 分頁查看')`, 'the uncertain state');
		expect(await tab.eval(`${BOX}.disabled && ${BOX}.value === '只做一次' && ${TRAY} === 1 && document.querySelector('.dock .tray .remove').disabled`)).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);
		if (!reloaded) await shot(tab, `closed-agent-uncertain-${width}`);
		expect(await tab.eval(`window.sentShown`)).toBe(false);
		if (reloaded) {
			await reload();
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
		if (!reloaded) await shot(tab, `closed-agent-delayed-failure-${width}`);

		// Sent again: refused, not made twice, until the earlier one is given up.
		await send();
		await tab.until(`document.querySelector('.dock .popup')?.innerText.includes('放棄前一次接回')`, 'the offer to give the earlier one up');
		expect(resumes(session)).toHaveLength(1);
		if (width === 375 || reloaded) {
			// It shows up after all: what it was sent is not left to be sent twice, unless edited since.
			if (reloaded) await type('只做一次，改過了');
			await runsAgain(session, `lost${width}${reloaded ? 'r' : ''}`, resumes(session)[0].at(-1));
			await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]') && !${BOX}.disabled`, "the running agent's page", 15_000);
			expect(await tab.eval(`${BOX}.value`)).toBe(reloaded ? '只做一次，改過了' : '');
			expect(await tab.eval(TRAY)).toBe(reloaded ? 1 : 0);
			expect(await tab.eval(`(localStorage.getItem('lat-board-agent-box:${session}') ?? '').includes('"pending":{')`)).toBe(false);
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

test.skipIf(!CHROME)("two tabs open before either sends: each one's failed draft and file outlive the other's sends and a reload, and a sent one does not come back", async () => {
	const [one, two] = ['s-tab-one', 's-tab-two'];
	await closed(one, 'tabone');
	await closed(two, 'tabtwo');
	await open(one, 1280);
	const first = tab;
	const second = await Tab.open(browser!.debugPort);
	try {
		tab = second;
		await show(two, 1280);
		fixture.setHcom({ agents: [], exit: 1, stderr: 'no saved conversation' });
		for (const [at, session, text] of [[first, one, '給第一個'], [second, two, '給第二個']] as const) {
			tab = at;
			await tab.send('Page.bringToFront');
			await attach();
			await type(text);
			await send();
			await tab.until(`${CONTROLS}.includes('接回失敗') && !${BOX}.disabled`, `the failure of ${session}`);
		}
		tab = first;
		await tab.send('Page.bringToFront');
		await reload();
		await tab.until(`${BOX}?.value === '給第一個' && ${TRAY} === 1`, 'the first draft and its file after the second one was sent');

		// Brought back from the first tab: gone in both, and the second tab's typing does not write it back.
		fixture.setHcom({ agents: [], resumed: back(one, 'tabone') });
		await tab.until(`!${SEND}.disabled`, 'the send button ready');
		await send();
		await tab.until(`!!document.querySelector('.detail [data-agent="${one}"]') && ${BOX}.value === '' && ${TRAY} === 0 && !${BOX}.disabled`, 'the first one back', 15_000);
		tab = second;
		await tab.send('Page.bringToFront');
		await type('給第二個，改過了');
		const saved = `Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith('lat-board-agent-box:')).map(([key, raw]) => [key.slice(20), JSON.parse(raw).text]))`;
		expect(await tab.eval<object>(saved)).toEqual({ [two]: '給第二個，改過了' });
		await reload();
		await tab.until(`${BOX}?.value === '給第二個，改過了' && ${TRAY} === 1`, 'the second draft and its file');
	} finally {
		second.close();
	}
}, TEST_MS + 30_000);

for (const text of ['給主控的話', '']) {
	test.skipIf(!CHROME)(`a closed controller brought back elsewhere while its page was left: ${text ? 'text and file' : 'a file without text'} go to its running page's box`, async () => {
		const session = `s-away-${text ? 'both' : 'file'}`;
		const name = text ? 'awayboth' : 'awayfile';
		fixture.list([fixture.bound('lat', name, { session_id: session })]);
		fixture.report(session, { tag: 'DONE', hcom_name: name, summary: '完成了' });
		await closed(session, name);
		await open(session, 1280);
		await attach();
		if (text) await type(text);
		fixture.setHcom({ agents: [], exit: 1, stderr: 'no saved conversation' });
		await tab.until(`!${SEND}.disabled`, 'the send button ready');
		await send();
		await tab.until(`${CONTROLS}.includes('接回失敗') && !${BOX}.disabled`, 'the failure');
		await tab.eval(`history.back()`);
		await tab.until(`!document.querySelector('.detail [data-closed-agent]')`, 'another page');
		await runsAgain(session, name);
		// Looked up and found not to be this message's doing, with its page not open, and over a reload.
		await tab.until(`JSON.parse(localStorage.getItem('lat-board-agent-box:${session}') ?? '{}').pending === null`, 'the outcome looked up', 15_000);
		await tab.send('Page.navigate', { url: `${fixture.url}/?agent=${session}` });
		await tab.boardStarted();
		await tab.until(`!document.querySelector('.detail [data-closed-agent]') && ${BOX}?.value === ${JSON.stringify(text)} && ${TRAY} === 1`, 'the draft and the file in the controllers\' box', 15_000);
		expect(await tab.eval(`localStorage.getItem('lat-board-agent-box:${session}')`)).toBeNull();
		expect(resumes(session)).toHaveLength(1);
		await tab.eval(`document.querySelector('.dock .tray .remove').click()`);
		await type('x');
		await tab.eval(`(() => { const box = ${BOX}; box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
	}, TEST_MS);
}

test.skipIf(!CHROME)('a file the host no longer has is said so after a failure or a reload, and then not sent', async () => {
	const session = 's-nofile';
	await closed(session, 'nofile');
	await open(session, 1280);
	await attach();
	await type('看這張圖');
	fixture.setHcom({ agents: [], exit: 1, stderr: 'no saved conversation' });
	await send();
	await tab.until(`${CONTROLS}.includes('接回失敗') && !${BOX}.disabled`, 'the failure');
	rmSync(join(fixture.dir, 'uploads'), { recursive: true, force: true });
	const marked = `document.querySelector('.dock .tray li')?.innerText.includes('已不在主機上')`;
	// Found missing once a 接回 fails with it, or on a reload; from then on it is not sent.
	await send();
	await tab.until(marked, 'the file marked after the failure');
	// The first failure's own look may mark it already, with this send still out: counted once that answered.
	await tab.until(`!${SEND}.disabled && !${BOX}.disabled`, 'the send button ready');
	const made = resumes(session).length;
	await send();
	await tab.until(`${TOASTS}.includes('已不在主機上，請移除後重新附上')`, 'the notice');
	await reload();
	await tab.until(marked, 'the file marked after a reload');
	expect(await tab.eval(`${BOX}.value`)).toBe('看這張圖');
	expect(resumes(session)).toHaveLength(made);
}, TEST_MS);

test.skipIf(!CHROME)('from the press on the box is locked and reads 接回中, though the board has not said so; a record that cannot be read at first is asked again', async () => {
	const session = 's-slow';
	await closed(session, 'slow');
	await open(session, 1280);
	await type('馬上鎖住');
	await tab.eval(`(() => { const real = window.fetch; window.failed = 0; window.fetch = (input, init) => { if (String(input).startsWith('/api/messages?') && window.failed < 3) { window.failed++; return Promise.resolve(new Response('{}', { status: 500 })); } return real(input, init); }; })()`);
	// Every list of hcom takes long: no snapshot tells of the resume for a while.
	fixture.setHcom({ agents: [], listDelayMs: 1_500, resumed: back(session, 'slow') });
	const now = await tab.eval(`new Promise((done) => { ${SEND}.click(); setTimeout(() => done({ locked: ${BOX}.disabled, row: ${CONTROLS}, spin: !!document.querySelector('.dock .send [aria-label="送出中"]') }), 150); })`);
	expect(now).toMatchObject({ locked: true, spin: true });
	expect((now as { row: string }).row).toContain('接回中，等它出現在 Herdr…');
	await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]') && ${BOX}.value === '' && !${BOX}.disabled`, 'back, the box empty', 30_000);
	expect(await tab.eval(`window.failed`)).toBe(3);
	expect(resumes(session)).toHaveLength(1);
}, TEST_MS + 20_000);

test.skipIf(!CHROME)('with storage blocked, what is typed to an agent stays when another is opened and written to', async () => {
	const [one, two] = ['s-block-one', 's-block-two'];
	await closed(one, 'blockone');
	await closed(two, 'blocktwo');
	await open(one, 1280);
	await tab.eval(`(() => { const blocked = () => { throw new DOMException('blocked', 'SecurityError'); }; Storage.prototype.setItem = blocked; Storage.prototype.getItem = blocked; Storage.prototype.removeItem = blocked; })()`);
	await type('給第一個');
	const go = async (session: string) => {
		await tab.eval(`history.pushState({}, '', '/?agent=${session}'); dispatchEvent(new PopStateEvent('popstate', { state: {} }))`);
		await tab.until(`!!document.querySelector('.detail [data-closed-agent="${session}"]')`, `the page of ${session}`);
	};
	await go(two);
	expect(await tab.eval(`${BOX}.value`)).toBe('');
	await type('給第二個');
	await tab.eval(`dispatchEvent(new Event('focus'))`);
	await go(one);
	expect(await tab.eval(`${BOX}.value`)).toBe('給第一個');
	fixture.setHcom({ agents: [], exit: 1, stderr: 'no saved conversation' });
	await send();
	await tab.until(`${CONTROLS}.includes('接回失敗') && !${BOX}.disabled`, 'the failure');
	expect(await tab.eval(`${BOX}.value`)).toBe('給第一個');
}, TEST_MS);

test.skipIf(!CHROME)('a log read that was out when another send took over does not decide about it', async () => {
	const session = 's-swap';
	await closed(session, 'swap');
	await open(session, 1280);
	// The first read of the log is held; later ones have the newer send, delivered.
	await tab.eval(`(() => { const real = window.fetch; window.reads = 0; window.fetch = async (input, init) => {
		if (!String(input).startsWith('/api/messages?')) return real(input, init);
		const first = window.reads++ === 0;
		if (first) await new Promise((done) => (window.answer = done));
		const answer = await (await real(input, init)).json();
		if (!first) answer.entries.unshift({ ...answer.entries.find((entry) => entry.kind === 'wake'), id: 'newer', closed: 'succeeded', message: 'delivered', open: false });
		return Response.json(answer);
	}; })()`);
	fixture.setHcom({ agents: [], resumed: back(session, 'swap') });
	await type('同一段字');
	await send();
	await tab.until(`!!window.answer`, 'the first read out', 15_000);
	// What another tab writes as it sends anew; the record holds the send as this and the build before it keep it.
	await tab.eval(`(() => { const key = 'lat-board-agent-box:${session}'; const oldValue = localStorage.getItem(key); const box = JSON.parse(oldValue);
		const pending = { id: 'newer', text: box.text, files: [] }; const newValue = JSON.stringify({ ...box, pending, attempts: [pending] });
		localStorage.setItem(key, newValue); dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue })); window.answer(); })()`);
	await tab.until(`window.reads > 1`, 'the log read again', 15_000);
	await tab.until(`${BOX}.value === '' && !${BOX}.disabled`, 'the newer send seen delivered', 15_000);
}, TEST_MS);

for (const width of [1280, 375]) {
	test.skipIf(!CHROME)(`${width}px: a client that starts and dies before its first message keeps the text and the file, says why, and a press sends it again`, async () => {
		const session = `s-dies-${width}`;
		await closed(session, `dies${width}`);
		await open(session, width);
		await attach();
		await type('別弄丟這則');
		await tab.eval(`(() => { window.sentMarks = 0; new MutationObserver(() => { if (document.querySelector('.dock .send [aria-label="已送出"]')) window.sentMarks++; }).observe(document.querySelector('.dock'), { subtree: true, childList: true, attributes: true }); })()`);
		fixture.setHcom({ agents: [], resumed: back(session, `dies${width}`), prompt: { lost: true, afterMs: 2_000 } } as object);
		await send();
		await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]')`, 'the client running', 15_000);
		expect(await tab.eval(`${BOX}.value`)).toBe('別弄丟這則');
		expect(await tab.eval(`${BOX}.disabled`)).toBe(true);
		await tab.until(`${CONTROLS}.includes('接回失敗') && ${CONTROLS}.includes('database is locked') && !${BOX}.disabled`, 'the failure with its reason', 25_000);
		expect(await tab.eval(`${BOX}.value`)).toBe('別弄丟這則');
		expect(await tab.eval(TRAY)).toBe(1);
		expect(await tab.eval(`window.sentMarks`)).toBe(0);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `closed-agent-died-${width}`);
		expect(resumes(session)).toHaveLength(1);
		fixture.setHcom({ agents: [], resumed: back(session, `dies${width}`), prompt: { delayMs: 2_000 } } as object);
		await send();
		await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]') && ${BOX}.value === '' && ${TRAY} === 0 && !${BOX}.disabled`, 'delivered, nothing left', 25_000);
		expect(resumes(session)).toHaveLength(2);
	}, TEST_MS + 30_000);
}

test.skipIf(!CHROME)('while hcom calls it ready and Herdr does not know its session yet, the page and the text stay; delivered, the box empties', async () => {
	const session = 's-lateid';
	await closed(session, 'lateid');
	await open(session, 1280);
	await type('慢慢來');
	fixture.setHcom({ agents: [], resumed: back(session, 'lateid'), sessionLateMs: 3_500, prompt: { delayMs: 3_000 } } as object);
	await tab.eval(`(() => { window.lostSight = 0; setInterval(() => { const closedPage = !!document.querySelector('.detail [data-closed-agent="${session}"]'); const running = !!document.querySelector('.detail [data-agent="${session}"]'); if (!closedPage && !running) window.lostSight++; }, 50); })()`);
	await send();
	await until(() => resumes(session).length === 1, 10_000, 'the resume');
	await Bun.sleep(1_500);
	expect(await tab.eval(`${BOX}.value`)).toBe('慢慢來');
	expect(await tab.eval(`${BOX}.disabled`)).toBe(true);
	await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]') && ${BOX}.value === '' && !${BOX}.disabled`, 'back, the box empty', 25_000);
	expect(await tab.eval(`window.lostSight`)).toBe(0);
	expect(resumes(session)).toHaveLength(1);
}, TEST_MS + 20_000);

for (const width of [1280, 375]) {
	test.skipIf(!CHROME)(`${width}px: a controller back without its message seen says nobody can tell, with text and file in its running page's box; nothing asks on, and a late arrival clears them`, async () => {
		const session = `s-untold-${width}`;
		const name = `untold${width}`;
		fixture.list([fixture.bound('lat', name, { session_id: session })]);
		fixture.report(session, { tag: 'DONE', hcom_name: name, summary: '完成了' });
		await closed(session, name);
		await open(session, width);
		await attach();
		await type('卡在啟動畫面');
		await tab.eval(`(() => { const real = window.fetch; window.reads = 0; window.fetch = (input, init) => { if (String(input).startsWith('/api/messages?')) window.reads++; return real(input, init); }; })()`);
		// The client runs on and never takes it, as at a question of its own at start-up.
		fixture.setHcom({ agents: [], resumed: back(session, name), prompt: { silent: true } } as object);
		await send();
		await tab.until(`${TOASTS}.includes('@${name}：') && ${TOASTS}.includes('重送前請先看對話')`, 'told that nobody can tell', 40_000);
		await tab.until(`!document.querySelector('.detail [data-closed-agent]') && ${BOX}?.value === '卡在啟動畫面' && ${TRAY} === 1 && !${BOX}.disabled`, 'text and file in the box shown');
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `controller-message-unknown-${width}`);
		await sleep(1_500);
		const reads = await tab.eval<number>(`window.reads`);
		await sleep(3_000);
		expect(await tab.eval<number>(`window.reads`)).toBe(reads);
		// The user answered the question: it takes the text now, and somebody reads its record.
		await runsAgain(session, name, resumes(session)[0].at(-1));
		await fixture.fetch(`/api/messages?controller=${session}`, { cookie });
		await tab.until(`${BOX}.value === '' && ${TRAY} === 0`, 'cleared once it arrived', 15_000);
		expect(resumes(session)).toHaveLength(1);
	}, TEST_MS + 40_000);
}
