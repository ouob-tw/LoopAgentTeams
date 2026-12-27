import { answerHerdrList } from '../harness.ts';
import { BOARD_STARTED, CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
// The Herdr tab's 已關閉 section in a real browser: headless Chrome driven over its DevTools
// protocol, on the built board with fake hcom, Herdr and helper, wide and at a phone's width. The
// board runs in Taipei time, so its calendar days are not the test host's. Skipped when the host
// has no Chrome.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { DAY, sleep, startFixture, until, type Fixture } from '../harness.ts';
import { allowHangUp } from '../hang-up.ts';

const TIME_ZONE = 'Asia/Taipei';


const SCREEN = `({ search: location.search, middle: document.querySelector('.inbox')?.innerText ?? '', detail: document.querySelector('.detail')?.innerText ?? '', notices: document.querySelector('.dock .toasts')?.innerText ?? '' })`;
const screen = () => tab.eval<{ search: string; middle: string; detail: string; notices: string }>(SCREEN);
/** Nothing on the page reaches past the window's width, so nothing scrolls sideways. */
const FITS = `document.documentElement.scrollWidth <= window.innerWidth`;

let fixture: Fixture;
let cookie: string;
const socketDir = mkdtempSync(join(tmpdir(), 'lat-board-closed-page-'));
const socketPath = join(socketDir, 'herdr.sock');
let socket: Server;
let browser: Browser | undefined;
let tab: Tab;

const WORKSPACES = [
	{ workspace_id: 'wA', number: 1, label: 'Alpha' },
	{ workspace_id: 'wB', number: 2, label: 'Beta' }
];
function herdrAgent(session: string, workspace = 'wA', client = 'claude') {
	return {
		agent: client,
		agent_session: { kind: 'id', value: session },
		agent_status: 'idle',
		cwd: `/home/someone/projects/${session}`,
		pane_id: `${workspace}:p-${session}`,
		tab_id: `${workspace}:t-${session}`,
		workspace_id: workspace
	};
}
function setHerdr(agents: ReturnType<typeof herdrAgent>[]) {
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents,
			workspaces: WORKSPACES,
			panes: agents.map((agent) => ({ pane_id: agent.pane_id, workspace_id: agent.workspace_id, cwd: agent.cwd, tab_id: agent.tab_id })),
			tabs: agents.map((agent) => ({ tab_id: agent.tab_id, workspace_id: agent.workspace_id, label: `分頁-${agent.agent_session.value}` }))
		})
	);
}
/** A conversation of a user message and `answers` answers, the last one the newest. */
function record(session: string, answers = 1) {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const items = [{ kind: 'user', text: '幫我看一下' }, ...Array.from({ length: answers }, (_, index) => ({ kind: 'assistant', text: `回覆 ${index + 1}` }))];
	const lines = items.map((line) => JSON.stringify({ ...line, time: '2026-10-19T09:00:00.000Z' }) + '\n');
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), lines.join(''));
}
/** hcom's `stopped` event of a session, as `hcom events --full` prints it; `createdAt` is when the
 *  run it ended began. */
function stopEvent(session: string, by: string, time: number, name = `n-${session}`, createdAt?: number) {
	const created = createdAt === undefined ? {} : { created_at: createdAt / 1000 };
	return {
		data: { action: 'stopped', by, reason: 'killed', snapshot: { name, session_id: session, tool: 'claude', directory: `/home/someone/projects/${session}`, ...created } },
		ts: new Date(time).toISOString(),
		type: 'life',
		instance: name
	};
}
/** hcom's `batch_launched` event: `by` launched these agents (names without a tag) at this time. */
function launchEvent(by: string, names: string[], time: number) {
	return { data: { action: 'batch_launched', by, instances: names, launched: names.length, tag: '', tool: 'claude' }, ts: new Date(time).toISOString(), type: 'life', instance: by };
}
/** Append the events in one write, oldest first with ids rising, as hcom logs them. The board asks
 *  only for stops after the latest it has read: written one by one newest first, a read between two
 *  writes would hide the older ones for good. */
function writeStops(events: { ts: string }[]) {
	const lines = events
		.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
		.map((event, index) => JSON.stringify({ ...event, id: index + 2 }) + '\n');
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), lines.join(''));
}
/** Midnight starting today in Taipei, as a time; and noon some days before. */
function taipeiMidnight(daysBack = 0): number {
	const [year, month, day] = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(Date.now()).split('-').map(Number);
	// Taipei is UTC+8 all year.
	return Date.UTC(year, month - 1, day) - 8 * 60 * 60 * 1000 - daysBack * DAY;
}
const sentLog = () => {
	const file = join(fixture.dir, 'board-state', 'sent-log.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};

/** In Herdr now, besides the closed ones: one agent per workspace. */
const LIVE = [herdrAgent('s-live'), herdrAgent('s-live-b', 'wB')];
const CLOSED = ['s-today', 's-yesterday', 's-week', 's-lead', 's-fail', 's-switch'];

beforeAll(async () => {
	socket = createServer((connection) =>
		connection.on('data', async (chunk) => {
			const request = JSON.parse(chunk.toString().trim());
			if (!fixture) return connection.write(JSON.stringify({ id: request.id, result: { agents: [], workspaces: [], tabs: [] } }) + '\n');
			const listing = await answerHerdrList(fixture.dir, request);
			if (listing !== null) return connection.write(listing);
			appendFileSync(join(fixture.dir, 'herdr-calls.jsonl'), JSON.stringify(['socket', request.method, request.params]) + '\n');
			connection.write(JSON.stringify({ id: request.id, result: { type: 'tab_moved' } }) + '\n');
		})
	);
	socket.on('connection', allowHangUp);
	await new Promise<void>((resolve) => socket.listen(socketPath, resolve));
	fixture = await startFixture({ env: { TZ: TIME_ZONE, HERDR_SOCKET_PATH: socketPath, LAT_BOARD_LAUNCH_WAIT_SECONDS: '5' } });
	cookie = await fixture.login();
	const lead = fixture.bound('lat', 'lead', { session_id: 's-lead' });
	fixture.list([lead]);
	fixture.report('s-lead', { tag: 'DONE', hcom_name: 'lead', summary: '完成了' });
	for (const session of CLOSED) record(session, session === 's-yesterday' ? 59 : 1);
	// The board sees them all in Herdr, then only the live ones are left.
	setHerdr([...LIVE, ...CLOSED.map((session) => herdrAgent(session, session === 's-week' ? 'wB' : 'wA', session === 's-week' ? 'codex' : 'claude'))]);
	fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'listening' }] });
	await fixture.refresh(cookie);
	setHerdr(LIVE);
	fixture.setHcom({ agents: [] });
	const now = Date.now();
	const weekStop = taipeiMidnight(3) + 12 * 60 * 60 * 1000;
	writeStops([
		// The controller launched s-week: it is under 主控開的; the rest have no launch record, under 我開的.
		launchEvent('lead', ['week'], weekStop - 60 * 60_000 + 800),
		stopEvent('s-today', 'pty', Math.max(taipeiMidnight() + 1000, now - 60_000)),
		stopEvent('s-lead', 'cli', Math.max(taipeiMidnight() + 500, now - 120_000), 'lead'),
		stopEvent('s-fail', 'session', Math.max(taipeiMidnight(), now - 180_000)),
		stopEvent('s-yesterday', 'cli', taipeiMidnight(1) + 12 * 60 * 60 * 1000),
		stopEvent('s-week', 'system', weekStop, 'n-s-week', weekStop - 60 * 60_000),
		// Stopped by its model switch, which is open: listed in the tab's main list instead.
		stopEvent('s-switch', 'cli', now - 30_000)
	]);
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	const place = { name: 'n-s-switch', folder: '/home/someone/projects/s-switch', workspace: 'wA', workspaceLabel: 'Alpha', workspaceNumber: 1 };
	appendFileSync(
		join(fixture.dir, 'board-state', 'sent-log.jsonl'),
		JSON.stringify({
			id: 'switch-1',
			kind: 'switch',
			time: new Date(now).toISOString(),
			controllerId: 's-switch',
			hcomName: 'n-s-switch',
			client: 'claude',
			from: null,
			to: { model: 'claude-sonnet-5-5', effort: null },
			route: 'restart',
			state: 'resume-failed',
			error: '接回失敗',
			pane: null,
			agent: place
		}) + '\n'
	);
	await fixture.refresh(cookie);
}, 30_000);
afterEach(async () => {
	await browser?.close();
});
afterAll(async () => {
	await fixture?.cleanup();
	socket?.close();
	rmSync(socketDir, { recursive: true, force: true });
});

/** A new Chrome on the board's Herdr tab in a window `width` wide. */
async function visit(width: number, search = '?tab=agents') {
	browser = await launchChrome({ screen: SCREEN });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture.url}/${search}` });
	await tab.boardStarted();
	await tab.until(`!!document.querySelector('.inbox [data-agent="s-live"]')`, 'the Herdr tab');
}
const TRIGGER = `.inbox .closed .trigger`;
const unfold = () => tab.eval(`document.querySelector(${JSON.stringify(TRIGGER)}).click()`);
const rowText = (session: string) => tab.eval<string>(`document.querySelector('[data-closed="${session}"]')?.innerText ?? ''`);
/** The 接回 on a closed agent's page, under its information card. */
const RESUME = `.detail [data-closed-agent] + .controls [data-action="resume"]`;
/** Open a closed agent's page from its row, the section unfolded. */
async function openClosed(session: string) {
	await tab.until(`!!document.querySelector('[data-closed="${session}"]')`, 'the row');
	await tab.eval(`document.querySelector('[data-closed="${session}"]').click()`);
	await tab.until(`!!document.querySelector('.detail [data-closed-agent="${session}"]')`, "the agent's page");
}
/** The 已關閉 section's tabs as shown: label, count, whether open, and size. */
const TABS = `[...document.querySelectorAll('.inbox .closed [role=tab]')].map((node) => { const box = node.getBoundingClientRect(); return { text: node.innerText.replace(/\\s+/g, ' '), selected: node.getAttribute('aria-selected'), width: box.width, height: box.height, right: box.right, left: box.left }; })`;
type TabShown = { text: string; selected: string; width: number; height: number; right: number; left: number };
/** Open one of the section's tabs: `mine` (我開的) or `agents` (主控開的). */
const pick = (key: string) => tab.eval(`document.querySelector('.inbox .closed [data-closed-tab="${key}"]').click()`);
/** The groups as shown: each label with the sessions under it, in order. */
const GROUPS = `(() => { const out = []; for (const node of document.querySelectorAll('.inbox .closed .age, .inbox .closed [data-closed]')) {
	if (node.classList.contains('age')) out.push([node.innerText, []]); else out.at(-1)[1].push(node.dataset.closed); } return out; })()`;

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: one folded row after every workspace unfolds the closed agents by day, newest first`, async () => {
		await visit(width);
		await tab.until(`!!document.querySelector(${JSON.stringify(TRIGGER)})`, 'the closed row');
		expect(await tab.eval(`document.querySelector(${JSON.stringify(TRIGGER)}).innerText`)).toBe('已關閉 5');
		expect(await tab.eval(`document.querySelector(${JSON.stringify(TRIGGER)}).getAttribute('aria-expanded')`)).toBe('false');
		// Below the last workspace, and folded: no row shows.
		const list = (await screen()).middle;
		expect(list.indexOf('Beta')).toBeLessThan(list.indexOf('已關閉 5'));
		expect(await tab.eval(`document.querySelectorAll('[data-closed]').length`)).toBe(0);

		await unfold();
		await tab.until(`document.querySelectorAll('[data-closed]').length === 4`, 'the rows');
		// 我開的 is open first; the one the controller launched is under 主控開的.
		expect(await tab.eval(GROUPS)).toEqual([
			['今天', ['s-today', 's-lead', 's-fail']],
			['昨天', ['s-yesterday']]
		]);
		await pick('agents');
		await tab.until(`document.querySelectorAll('[data-closed]').length === 1`, 'the other tab');
		expect(await tab.eval(GROUPS)).toEqual([['近 7 天', ['s-week']]]);
		// Each row: the tab's and HCOM names, client, folder, old workspace and when it stopped.
		const week = await rowText('s-week');
		for (const part of ['分頁-s-week', '@week', 'codex', 's-week', 'Beta']) expect(week).toContain(part);
		// 接回 is on the agent's page, not its row.
		expect(week).not.toContain('接回');
		expect(await tab.eval(`document.querySelectorAll('.inbox .closed [data-action="resume"]').length`)).toBe(0);
		expect(week).toMatch(/\d+\/\d+ 12:00/);
		await pick('mine');
		await tab.until(`document.querySelectorAll('[data-closed]').length === 4`, 'back on 我開的');
		expect(await rowText('s-today')).toMatch(/分頁-s-today[\s\S]*Alpha[\s\S]*\d\d:\d\d/);
		expect(await rowText('s-lead')).toContain('主控');
		expect(await rowText('s-today')).not.toContain('主控');
		// The agent whose model switch is open stays in the main list, to continue or give up.
		expect(await tab.eval(`!!document.querySelector('[data-closed="s-switch"]')`)).toBe(false);
		expect(await tab.eval(`document.querySelector('.inbox [data-agent="s-switch"]')?.innerText ?? ''`)).toContain('切換未完成');
		expect(await tab.eval(FITS)).toBe(true);

		await unfold();
		await tab.until(`document.querySelectorAll('[data-closed]').length === 0`, 'the rows to fold');
	}, TEST_MS);
}

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: the section's two tabs, 我開的 and 主控開的, show their counts, mark the open one, fit and can be tapped; an empty one says so`, async () => {
		await visit(width);
		await unfold();
		await tab.until(`document.querySelectorAll('.inbox .closed [role=tab]').length === 2`, 'the tabs');
		const tabs = () => tab.eval<TabShown[]>(TABS);
		let shown = await tabs();
		expect(shown.map(({ text, selected }) => [text, selected])).toEqual([
			['我開的 4', 'true'],
			['主控開的 1', 'false']
		]);
		// Inside the section, side by side, and big enough to tap on a phone.
		const section = await tab.eval<{ left: number; right: number }>(`(() => { const box = document.querySelector('.inbox .closed').getBoundingClientRect(); return { left: box.left, right: box.right }; })()`);
		for (const entry of shown) {
			expect(entry.height).toBeGreaterThanOrEqual(44);
			expect(entry.left).toBeGreaterThanOrEqual(section.left - 0.5);
			expect(entry.right).toBeLessThanOrEqual(section.right + 0.5);
		}
		expect(shown[0].right).toBeLessThanOrEqual(shown[1].left + 0.5);
		// Their labels and counts are at least 16px.
		const sizes = await tab.eval<number[]>(`[...document.querySelectorAll('.inbox .closed [role=tab], .inbox .closed [role=tab] small')].map((node) => parseFloat(getComputedStyle(node).fontSize))`);
		expect(sizes).toHaveLength(4);
		for (const size of sizes) expect(size).toBeGreaterThanOrEqual(16);
		// The open tab is marked by more than its colour: its underline.
		const underline = (key: string) => tab.eval<string>(`getComputedStyle(document.querySelector('.inbox .closed [data-closed-tab="${key}"]')).borderBottomColor`);
		expect(await underline('mine')).not.toBe(await underline('agents'));
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `${width}-closed-tabs-1-mine`, { box: '.inbox .closed' });

		await pick('agents');
		await tab.until(`document.querySelector('[data-closed-tab="agents"]').getAttribute('aria-selected') === 'true'`, '主控開的 open');
		shown = await tabs();
		expect(shown.map(({ selected }) => selected)).toEqual(['false', 'true']);
		expect(await tab.eval(GROUPS)).toEqual([['近 7 天', ['s-week']]]);
		await shot(tab, `${width}-closed-tabs-2-agents`, { box: '.inbox .closed' });
		// Its row opens the agent's page as before.
		await openClosed('s-week');
		expect((await screen()).search).toBe('?agent=s-week');
		if (width <= 760) {
			await tab.eval(`document.querySelector('.detail .topbar button[aria-label="返回"]').click()`);
			await tab.until(`location.search === '?tab=agents'`, 'the list again');
		}
		// The arrow keys move between the tabs.
		await tab.eval(`document.querySelector('.inbox .closed [data-closed-tab="agents"]').focus()`);
		await tab.eval(`document.querySelector('.inbox .closed [role=tablist]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
		await tab.until(`document.querySelector('[data-closed-tab="mine"]').getAttribute('aria-selected') === 'true' && document.activeElement?.dataset.closedTab === 'mine'`, '我開的 by the arrow key');

		// s-week runs again in Herdr: 主控開的 is empty and says so, the total follows.
		setHerdr([...LIVE, herdrAgent('s-week', 'wB', 'codex')]);
		try {
			await fixture.refresh(cookie);
			await tab.until(`document.querySelector(${JSON.stringify(TRIGGER)}).innerText === '已關閉 4'`, 'the total without s-week');
			await pick('agents');
			await tab.until(`(document.querySelector('.inbox .closed .empty')?.innerText ?? '') === '這裡沒有已關閉的 Agent。'`, 'the empty tab hint');
			expect((await tabs()).map(({ text }) => text)).toEqual(['我開的 4', '主控開的 0']);
			expect(await tab.eval<number>(`parseFloat(getComputedStyle(document.querySelector('.inbox .closed .empty')).fontSize)`)).toBeGreaterThanOrEqual(16);
			expect(await tab.eval(`document.querySelectorAll('.inbox .closed [data-closed]').length`)).toBe(0);
			await shot(tab, `${width}-closed-tabs-3-empty`, { box: '.inbox .closed' });
		} finally {
			setHerdr(LIVE);
			await fixture.refresh(cookie);
		}
		await tab.until(`!!document.querySelector('[data-closed="s-week"]')`, 's-week back under 主控開的');
	}, TEST_MS);
}

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: a row opens the closed agent's page, its conversation paged back like a running one's, and back returns to the list`, async () => {
		await visit(width);
		await unfold();
		const readsBefore = fixture.helperArgs('transcript').length;
		await openClosed('s-yesterday');
		expect((await screen()).search).toBe('?agent=s-yesterday');
		expect(await tab.eval(`document.querySelector('[data-closed="s-yesterday"]').classList.contains('current')`)).toBe(true);
		// Its card: closed, the tab's and HCOM names, folder, old workspace and when it stopped; then 接回.
		const card = await tab.eval<string>(`document.querySelector('.detail [data-closed-agent]').innerText`);
		for (const part of ['已關閉', '分頁-s-yesterday', '@yesterday', '/home/someone/projects/s-yesterday', 'Alpha', 's-yesterday']) expect(card).toContain(part);
		expect(card).toMatch(/\d+\/\d+ 12:00/);
		expect(await tab.eval(`document.querySelector(${JSON.stringify(RESUME)})?.innerText`)).toBe('接回');
		// The translation button sits at the right end of the 對話紀錄 heading row.
		expect(await tab.eval(`(() => { const row = document.querySelector('.detail .tabbar'); const b = row.querySelector('button.translate'); return !!b && b.getAttribute('aria-label') === '翻譯成中文' && b.getAttribute('aria-pressed') === 'false' && row.getBoundingClientRect().right - b.getBoundingClientRect().right < 24; })()`)).toBe(true);
		// The newest page of its conversation, and the one before on asking.
		await tab.until(`(document.querySelector('.detail .history')?.innerText ?? '').includes('回覆 59')`, 'the latest page');
		const shown = () => tab.eval<number>(`document.querySelectorAll('.detail .history .said').length`);
		expect(await shown()).toBe(50);
		// The page asked for the newest part first, without `--before`. Not the last call: the 我的訊息
		// column, open at this width, reads the older parts of the same conversation at any moment.
		expect(fixture.helperArgs('transcript').slice(readsBefore).find((args) => args.includes('--session-id=s-yesterday'))).toEqual(['board', 'transcript', '--client=claude', '--session-id=s-yesterday']);
		await tab.eval(`document.querySelector('.detail .history .earlier')?.click()`);
		await tab.until(`document.querySelectorAll('.detail .history .said').length === 60`, 'the earlier page');
		expect(await tab.eval(`document.querySelector('.detail .history').innerText.includes('幫我看一下')`)).toBe(true);
		// Written to from the command line, which brings it back (#1007).
		const box = `.dock textarea`;
		expect(await tab.eval(`document.querySelector('${box}').disabled`)).toBe(false);
		expect(await tab.eval(`document.querySelector('${box}').placeholder`)).toContain('傳話給 @yesterday');
		expect(await tab.eval(`!document.querySelector('.dock .to')`)).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);

		await tab.eval(`document.querySelector('.detail .topbar button[aria-label="返回"]').click()`);
		await tab.until(`location.search === '?tab=agents'`, 'the list again');
		await tab.until(`!!document.querySelector('[data-closed="s-yesterday"]')`, 'the row again');
		if (width <= 760) expect(await tab.eval(`getComputedStyle(document.querySelector('.detail')).display`)).toBe('none');
	}, TEST_MS);
}

test.skipIf(!CHROME)("a touch phone: a closed agent's 終端 tab hides the top bar, the folded card's ← goes back, and the bar returns on 對話紀錄; a computer keeps the bar", async () => {
	const openScreen = () => tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '終端').click()`);
	const barShown = () => tab.eval<boolean>(`getComputedStyle(document.querySelector('.detail .topbar')).display !== 'none'`);
	browser = await launchChrome({ screen: SCREEN });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 1, mobile: true });
	await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-week` });
	await tab.until(`!!document.querySelector('.detail [data-closed-agent]')`, 'the closed agent');
	// The tab is tapped only once the page's scripts run: a tap before hydration does nothing.
	await tab.boardStarted();
	expect(await barShown()).toBe(true);
	await openScreen();
	await tab.until(`!!document.querySelector('.detail .screen-bar .back')`, 'the folded card');
	expect(await barShown()).toBe(false);
	expect(await tab.eval<string>(`document.querySelector('.detail .screen-bar').innerText`)).toContain('已關閉');
	// 展開 shows the card and the 接回 again; the screen tab says there is no screen.
	await tab.eval(`document.querySelector('.detail .screen-bar button[aria-expanded]').click()`);
	await tab.until(`!!document.querySelector('.detail [data-closed-agent]') && !!document.querySelector(${JSON.stringify(RESUME)})`, 'the card and 接回');
	await tab.eval(`document.querySelector('.detail .screen-bar button[aria-expanded]').click()`);
	await tab.until(`!document.querySelector('.detail [data-closed-agent]')`, 'folded again');
	await tab.eval(`document.querySelector('.detail .screen-bar .back').click()`);
	await tab.until(`location.search === '?tab=agents' || location.search === ''`, 'the list');
	// Back on the page, the 對話紀錄 tab brings the bar and the card back.
	await tab.eval(`history.forward()`);
	await tab.until(`!!document.querySelector('.detail [role=tab]')`, 'the page again');
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '對話紀錄').click()`);
	await tab.until(`!document.querySelector('.detail .screen-bar') && !!document.querySelector('.detail [data-closed-agent]')`, 'the card back');
	expect(await barShown()).toBe(true);
	await browser.close();
	browser = undefined;
	// A computer, at a phone's width too (a mouse): the bar stays and the card has no ←.
	browser = await launchChrome({ screen: SCREEN, args: ['--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2'] });
	tab = browser.tab;
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 1, mobile: false });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-week` });
	await tab.until(`!!document.querySelector('.detail [data-closed-agent]')`, 'the closed agent');
	// The tab is tapped only once the page's scripts run: a tap before hydration does nothing.
	await tab.boardStarted();
	await openScreen();
	await tab.until(`!!document.querySelector('.detail .screen-bar')`, 'the folded card');
	expect(await barShown()).toBe(true);
	expect(await tab.eval(`!!document.querySelector('.detail .screen-bar .back')`)).toBe(false);
}, 60_000);

test.skipIf(!CHROME)("390px: a closed agent's address opens its page, with the list behind it", async () => {
	await visit(390, '?agent=s-week');
	await tab.until(`(document.querySelector('.detail .history')?.innerText ?? '').includes('回覆 1')`, 'its conversation');
	expect(await tab.eval(`document.querySelector('.detail [data-closed-agent]').innerText`)).toContain('分頁-s-week');
	expect(fixture.helperArgs('transcript').at(-1)).toEqual(['board', 'transcript', '--client=codex', '--session-id=s-week']);
	await tab.eval(`document.querySelector('.detail .topbar button[aria-label="返回"]').click()`);
	await tab.until(`location.search === '?tab=agents' || location.search === ''`, 'the list');
	expect(await tab.eval(`getComputedStyle(document.querySelector('.detail')).display`)).toBe('none');
}, TEST_MS);

test.skipIf(!CHROME)("a draft kept from before waits in the closed agent's box, named or not, and is sent only by the user's press (#1007)", async () => {
	await visit(1280);
	await tab.eval(`localStorage.setItem('lat-board-agent-drafts', JSON.stringify({ 's-lead': '@lead 繼續', 's-yesterday': '還沒送出' }))`);
	await tab.eval('window.beforeReload = true');
	await tab.send('Page.reload');
	await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the board to start again' });
	await tab.until(`!!document.querySelector('.inbox [data-agent="s-live"]')`, 'the board again');
	// Unfolded once the reloaded page answers clicks.
	await tab.until(
		`(() => { const trigger = document.querySelector(${JSON.stringify(TRIGGER)}); if (trigger?.getAttribute('aria-expanded') === 'false') trigger.click(); return !!document.querySelector('[data-closed]'); })()`,
		'the rows'
	);
	const wakes = () => sentLog().filter((line) => line.kind === 'wake').length;
	const before = wakes();
	for (const [session, draft] of [['s-yesterday', '還沒送出'], ['s-lead', '@lead 繼續']]) {
		await openClosed(session);
		await tab.until(`document.querySelector('.dock textarea').value === ${JSON.stringify(draft)}`, 'the kept draft');
		expect(await tab.eval(`document.querySelector('.dock textarea').disabled`)).toBe(false);
		expect(await tab.eval(`document.querySelector('.dock .send').innerText`)).toBe('接回並送出');
		await sleep(300);
		expect(wakes()).toBe(before);
	}
}, TEST_MS);

test.skipIf(!CHROME)("a closed controller's 接回 stopped by an earlier resume offers to give that one up on its page", async () => {
	const earlier = {
		id: 'wake-earlier', kind: 'wake', time: new Date().toISOString(), controllerId: 's-lead', hcomName: 'lead', text: '早先',
		route: 'resume', herdrWorkspace: null, herdrWorkspaceLabel: null, workspaceCreated: false, resumedName: null, pane: null, extraArgs: [],
		outcome: 'pending', error: null
	};
	appendFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), JSON.stringify(earlier) + '\n');
	await visit(1280);
	await unfold();
	await openClosed('s-lead');
	await tab.eval(`document.querySelector(${JSON.stringify(RESUME)}).click()`);
	const WAKE = '.detail [data-wake="s-lead"]';
	await tab.until(`!!document.querySelector('${WAKE} [data-action="wake"]')`, "the wake's options");
	await tab.eval(`document.querySelector('${WAKE} [data-action="wake"]').click()`);
	await tab.until(`!!document.querySelector('.detail .controls [data-action="abandon"]')`, 'the offer to give the earlier one up');
	await tab.until(`document.querySelector('.detail .controls').innerText.includes('接回失敗')`, 'the failure on the page');
	await tab.eval(`document.querySelector('.detail .controls [data-action="abandon"]').click()`);
	await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('已放棄前一次接回')`, 'the notice');
	await tab.until(`!document.querySelector('.detail .controls [data-action="abandon"]')`, 'the offer to go');
}, TEST_MS);

test.skipIf(!CHROME)('a 接回 that fails stays on the page and the row with why, logged', async () => {
	fixture.setHcom({ agents: [], exit: 1, stderr: 'no such session' });
	await visit(1280);
	await unfold();
	await openClosed('s-fail');
	await tab.eval(`document.querySelector(${JSON.stringify(RESUME)}).click()`);
	await tab.until(`(document.querySelector('.detail .controls')?.innerText ?? '').includes('接回失敗')`, 'the failure on the page');
	expect(await tab.eval(`document.querySelector('.detail .controls').innerText`)).toContain('hcom 接回失敗');
	expect(await rowText('s-fail')).toContain('hcom 接回失敗');
	await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('沒有接回 @fail')`, 'the failure notice');
	expect(sentLog().filter((line) => line.action === 'resume' && line.agentId === 's-fail')).toMatchObject([{ agentId: 's-fail', ok: false }]);
	expect(await tab.eval(`document.querySelector(${JSON.stringify(RESUME)}).disabled`)).toBe(false);
}, TEST_MS);

test.skipIf(!CHROME)("390px: 接回 from the page brings the agent back to its workspace at the front, and the page becomes the running agent's", async () => {
	fixture.setHcom({ agents: [], resumed: { name: 'n-s-today', session_id: 's-today', status: 'listening', launch_context: { pane_id: 'wA:p-back' } } });
	await visit(390);
	await unfold();
	await openClosed('s-today');
	expect(await tab.eval(FITS)).toBe(true);
	await tab.eval(`document.querySelector(${JSON.stringify(RESUME)}).click()`);
	await tab.until(`!!document.querySelector('.detail [data-agent="s-today"]')`, "the running agent's page");
	expect(await tab.eval(`!!document.querySelector('.detail [data-closed-agent]')`)).toBe(false);
	expect((await screen()).search).toBe('?agent=s-today');
	await tab.until(`!document.querySelector('[data-closed="s-today"]')`, 'the row to leave');
	await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('已開始接回 @today')`, 'the notice');
	const resumed = readFileSync(join(fixture.dir, 'hcom-calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((call) => call.args[0] === 'r');
	expect(resumed.at(-1)).toMatchObject({ args: ['r', 's-today', '--terminal', 'herdr', '--no-run-here', '--go'], workspace: 'wA' });
	await until(() => sentLog().find((line) => line.action === 'resume' && line.ok), 10_000, 'the resume logged');
	const moves = readFileSync(join(fixture.dir, 'herdr-calls.jsonl'), 'utf8');
	expect(moves).toContain('"tab.move",{"tab_id":"wA:t-s-today","insert_index":0}');
	expect(await tab.eval(`document.querySelector(${JSON.stringify(TRIGGER)}).textContent.trim()`)).toBe('已關閉 4');
	// Written to like any agent now.
	expect(await tab.eval(`document.querySelector('.dock textarea').disabled`)).toBe(false);
}, TEST_MS);

test.skipIf(!CHROME)("390px: a closed controller's page shows its conversation, and its 接回 opens the wake's options and wakes it with them", async () => {
	fixture.setHcom({ agents: [], resumed: { name: 'lead', session_id: 's-lead', status: 'listening', launch_context: { pane_id: 'ws-lat:p-back' } } });
	await visit(390);
	await unfold();
	await openClosed('s-lead');
	expect(await tab.eval(`document.querySelector('.detail [data-closed-agent]').innerText`)).toContain('LAT 主控');
	await tab.until(`(document.querySelector('.detail .history')?.innerText ?? '').includes('回覆 1')`, 'its conversation');
	await tab.eval(`document.querySelector(${JSON.stringify(RESUME)}).click()`);
	const WAKE = '.detail [data-wake="s-lead"]';
	await tab.until(`!!document.querySelector('${WAKE}')`, "the wake's options");
	// The controller's model and effort parts; a message goes from the command line instead (#1007).
	expect(await tab.eval(`!!document.querySelector('${WAKE} textarea')`)).toBe(false);
	await tab.until(`document.querySelectorAll('${WAKE} .pills button').length > 0`, 'the model parts');
	expect(await tab.eval(`document.querySelector('${WAKE}').innerText.includes('開新一輪 LAT')`)).toBe(false);
	expect(await tab.eval(`!!document.querySelector('${WAKE} input[type="checkbox"]')`)).toBe(false);
	expect(await tab.eval(`document.querySelectorAll('${WAKE} .pills button').length`)).toBeGreaterThan(0);
	expect(await tab.eval(FITS)).toBe(true);
	await tab.eval(`document.querySelector('${WAKE} [data-action="wake"]').click()`);
	await tab.until(`!document.querySelector('.detail [data-closed-agent]')`, 'the page to change');
	await tab.until(`!document.querySelector('[data-closed="s-lead"]')`, 'the row to leave');
	await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('已開始接回 @lead')`, 'the notice');
	const resumed = readFileSync(join(fixture.dir, 'hcom-calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((call) => call.args[0] === 'r');
	expect(resumed.at(-1).args).toEqual(['r', 's-lead', '--terminal', 'herdr', '--no-run-here', '--go']);
	expect(sentLog().find((line) => line.kind === 'wake' && line.controllerId === 's-lead' && line.outcome === 'pending' && line.id !== 'wake-earlier')).toMatchObject({ text: '', route: 'resume' });
}, TEST_MS);

test.skipIf(!CHROME)('once its model switch is given up, the agent moves to the section', async () => {
	await visit(1280);
	await unfold();
	await tab.until(`!!document.querySelector('.inbox [data-agent="s-switch"]')`, 'the switch in the main list');
	const given = await fixture.fetch('/api/agents/model/abandon', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ session: 's-switch' }),
		cookie
	});
	expect(given.status).toBe(200);
	await tab.until(`!!document.querySelector('[data-closed="s-switch"]')`, 'the row');
	expect(await tab.eval(`!!document.querySelector('.inbox [data-agent="s-switch"]')`)).toBe(false);
}, TEST_MS);

for (const [kind, session] of [
	['a running agent', 's-live'],
	['a closed agent', 's-week']
] as const) {
	test.skipIf(!CHROME)(`390px: tapping the top-bar title of ${kind}'s page scrolls back to the top and adds no history entry`, async () => {
		await visit(390, `?agent=${session}`);
		await tab.until(`(document.querySelector('.detail .history')?.innerText ?? '').length > 0`, 'its conversation');
		const title = `document.querySelector('.detail .topbar .whose')`;
		expect(await tab.eval(`${title}.tagName`)).toBe('BUTTON');
		// A short conversation does not scroll: give the page a tall tail first.
		await tab.eval(`document.querySelector('.detail').insertAdjacentHTML('beforeend', '<div style="height:2000px"></div>'); window.scrollTo(0, 200)`);
		await tab.until(`scrollY > 0`, 'the page scrolled down');
		const before = await tab.eval<string>(`JSON.stringify([history.length, history.state, location.search])`);
		await tab.eval(`${title}.click()`);
		await tab.until(`scrollY === 0`, 'the page back at its top');
		expect(await tab.eval(`JSON.stringify([history.length, history.state, location.search])`)).toBe(before);
	}, TEST_MS);
}

/** The ids of the stops these tests add: past the ones `writeStops` gives, which the board keys stops by. */
let laterStopId = 1000;
/** Append one more stop, with its own id. */
function writeLaterStop(event: { ts: string }) {
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ ...event, id: ++laterStopId }) + '\n');
}
/** The open page's conversation, as shown. */
const HISTORY = `document.querySelector('.detail .history')?.innerText ?? ''`;
/** An agent the board lists in Herdr and hcom, with a conversation, on its own open page. */
async function openRunning(width: number, session: string, name: string) {
	record(session, 3);
	setHerdr([...LIVE, herdrAgent(session)]);
	fixture.setHcom({ agents: [{ name, session_id: session, status: 'listening' }] });
	await fixture.refresh(cookie);
	await visit(width, `?agent=${session}`);
	await tab.until(`!!document.querySelector('.detail [data-agent="${session}"]') && (${HISTORY}).includes('回覆 3')`, 'its page and conversation');
}

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: an agent closed while its page is open keeps its conversation, before the 已關閉 section lists it and after (#869)`, async () => {
		const session = `s-gone-${width}`;
		await openRunning(width, session, `gone${width}`);

		// Closed in Herdr: the status poll drops it before hcom has its stop, so the section cannot list it yet.
		setHerdr(LIVE);
		fixture.setHcom({ agents: [] });
		await tab.until(`!!document.querySelector('.detail [data-closed-agent="${session}"][data-left]')`, 'the closed page from what the page saw');
		const gap = (await screen()).detail;
		expect(gap).toContain('已關閉');
		expect(gap).toContain(`@gone${width}`);
		expect(gap).not.toContain('已不在 Herdr 的清單上');
		await tab.until(`(${HISTORY}).includes('回覆 3')`, 'its conversation, read again');
		// No stop yet: nothing to 接回 with, and the command line sends nothing to it.
		expect(await tab.eval(`!!document.querySelector(${JSON.stringify(RESUME)})`)).toBe(false);
		expect(await tab.eval(`!!document.querySelector('[data-closed="${session}"]')`)).toBe(false);
		expect(await tab.eval(`document.querySelector('.dock textarea').disabled`)).toBe(true);
		expect(await tab.eval(`document.querySelector('.dock textarea').placeholder`)).toBe('已關閉，目前無法接回。');
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `${width}-left-1-gap`);

		// hcom records the stop: the section lists it, and the same page gains its stop time and 接回
		// without reading the conversation again.
		await tab.eval(`window.shownHistory = document.querySelector('.detail .history')`);
		writeLaterStop(stopEvent(session, 'pty', Date.now(), `gone${width}`));
		await fixture.refresh(cookie);
		await tab.until(`!!document.querySelector('.detail [data-closed-agent="${session}"]:not([data-left])') && !!document.querySelector(${JSON.stringify(RESUME)})`, 'the listed closed page');
		expect((await screen()).detail).toContain('停止時間');
		expect(await tab.eval(`document.querySelector('.detail .history') === window.shownHistory`)).toBe(true);
		expect(await tab.eval(HISTORY)).toContain('回覆 3');
		await shot(tab, `${width}-left-2-listed`);
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: an agent its controller closed, never listed in 已關閉, keeps its conversation on its open page (#869)`, async () => {
		const session = `s-killed-${width}`;
		await openRunning(width, session, `killed${width}`);

		// Closed by another agent (its controller's `hcom kill`): the section never lists it.
		setHerdr(LIVE);
		fixture.setHcom({ agents: [] });
		writeLaterStop(stopEvent(session, 'lead', Date.now(), `killed${width}`));
		await fixture.refresh(cookie);
		await tab.until(`!!document.querySelector('.detail [data-closed-agent="${session}"][data-left]') && (${HISTORY}).includes('回覆 3')`, 'the closed page and conversation');
		await fixture.refresh(cookie);
		expect(await tab.eval(`!!document.querySelector('[data-closed="${session}"]')`)).toBe(false);
		expect(await tab.eval(`!!document.querySelector('.detail [data-closed-agent="${session}"][data-left]')`)).toBe(true);
		expect((await screen()).detail).not.toContain('已不在 Herdr 的清單上');
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `${width}-left-3-never-listed`);

		// The page's memory is the page's: a reload of the address finds nothing to show.
		await tab.eval('window.beforeReload = true');
		await tab.send('Page.reload');
		await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the reloaded board to start' });
		await tab.until(`(document.querySelector('.detail')?.innerText ?? '').includes('這個 Agent 已不在 Herdr 的清單上')`, 'the address saying it is gone');
	}, TEST_MS);
}

test.skipIf(!CHROME).each(['agent', 'controller'])('1098 closed agy %s sends the selected pair with the first message', async (kind) => {
	const session = '80c30a0e-403e-4a1b-b66e-fc42164fe006';
	record(session);
	if (kind === 'controller') {
		const binding = fixture.bound('proj', 'mei', { session_id: session, client: 'agy', session_status: 'inactive' });
		fixture.list([binding]);
		fixture.report(session, { tag: 'DONE', summary: '完成', hcom_name: 'mei', client: 'agy', workspace: binding.workspace });
	}
	setHerdr([...LIVE, herdrAgent(session, 'wA', 'agy')]);
	await fixture.refresh(cookie);
	setHerdr(LIVE);
	const stop = stopEvent(session, 'cli', Date.now(), 'mei');
	stop.data.snapshot.tool = 'antigravity';
	writeStops([stop]);
	await fixture.refresh(cookie);
	await visit(390);
	await unfold();
	await openClosed(session);
	await tab.eval(`document.querySelector(${JSON.stringify(RESUME)}).click()`);
	if (kind === 'controller') {
		for (const [index, option] of ['gemini-4-hydrogen', 'low'].entries()) {
			const part = `.detail .wake .picker .part:nth-of-type(${index + 1})[aria-disabled="false"]`;
			await tab.until(`!!document.querySelector(${JSON.stringify(part)})`, 'the wake picker');
			await tab.eval(`document.querySelector(${JSON.stringify(part)}).click()`);
			await tab.until(`!!document.querySelector('.detail .wake [role=menuitemradio]')`, 'the picker options');
			await tab.eval(`[...document.querySelectorAll('.detail .wake [role=menuitemradio]')].find(button => button.textContent.includes(${JSON.stringify(option)})).click()`);
		}
	} else {
		await tab.until(`document.querySelectorAll('.detail .wake select').length === 2`, 'agy settings');
		await tab.eval(`(() => {
			const selects = document.querySelectorAll('.detail .wake select');
			for (const [index, value] of ['gemini-4-hydrogen', 'low'].entries()) {
				selects[index].value = value;
				selects[index].dispatchEvent(new Event('change', { bubbles: true }));
			}
		})()`);
	}
	await tab.eval(`(() => {
		const input = document.querySelector('.dock textarea');
		input.value = '第一則訊息';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		const send = window.fetch;
		window.fetch = (url, options) => {
			if (String(url).endsWith('/api/agents/closed/resume')) window.agyResumeBody = JSON.parse(options.body);
			return send(url, options);
		};
	})()`);
	const sendButton = '.dock .send-slot button:not([disabled])';
	await tab.until(`!!document.querySelector(${JSON.stringify(sendButton)})`, '接回並送出 is enabled');
	await tab.eval(`document.querySelector(${JSON.stringify(sendButton)}).click()`);
	await tab.until('!!window.agyResumeBody', 'the actual closed resume request');
	expect(await tab.eval('window.agyResumeBody')).toMatchObject({ session, text: '第一則訊息', model: 'gemini-4-hydrogen', effort: 'low' });
}, TEST_MS);
