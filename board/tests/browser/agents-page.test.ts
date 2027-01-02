import { answerHerdrList } from '../harness.ts';
import { BOARD_STARTED, CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
// The 所有 Agent tab in a real browser: headless Chrome driven over its DevTools protocol, on the
// built board with fake data, wide and at a phone's width. Skipped when the host has no Chrome.
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { AGENT_HCOM_UNKNOWN_REASON } from '../../src/lib/board/agent-actions.ts';
import { AGENT_FIXED_MODEL_REASON, AGENT_HCOM_UNKNOWN_SWITCH_REASON, AGENT_NOT_LINKED_SWITCH_REASON, LOCK_UNKNOWN_TEXT } from '../../src/lib/board/models.ts';
import { BYPASS_RESTART_NOTE, PERMISSION_NOT_LINKED_REASON } from '../../src/lib/board/permissions.ts';
import { legacyModelProcesses, moveFakeWorkspace, NODE, sleep, startFixture, type Fixture } from '../harness.ts';
import { allowHangUp } from '../hang-up.ts';



const SCREEN = `({ search: location.search, middle: document.querySelector('.inbox')?.innerText ?? '', detail: document.querySelector('.detail')?.innerText ?? '', notices: document.querySelector('.dock .toasts')?.innerText ?? '' })`;
const screen = () => tab.eval<{ search: string; middle: string; detail: string; notices: string }>(SCREEN);
/** Each notice the dock shows, in the order shown, kept after it closes: one that succeeded closes by
 *  itself after CLOSE_MS (5 s), which a wait begun after slower steps, or checks Chrome answers slowly
 *  on a busy host, would miss. Kept from the start of each document the tab loads. */
const NOTICES_SHOWN = `window.noticesShown = []; { const known = new WeakSet(); new MutationObserver(() => { for (const toast of document.querySelectorAll('.dock .toast')) if (!known.has(toast)) { known.add(toast); window.noticesShown.push(toast.textContent); } }).observe(document, { subtree: true, childList: true }); }`;
/** Wait for a notice saying `text` to have been shown, open or closed since, and take it off the
 *  list, so a later wait for the same words needs a notice of its own. Answers its whole text. */
async function notice(text: string, what: string, ms?: number) {
	await tab.until(`(() => { const at = window.noticesShown.findIndex((shown) => shown.includes(${JSON.stringify(text)})); return at >= 0 && !!(window.noticeTaken = window.noticesShown.splice(at, 1)[0]); })()`, what, ms);
	return tab.eval<string>('window.noticeTaken');
}
/** How many of the page's requests that act (any but a GET) the board has not answered yet. One
 *  still open when its test ends, as when the test failed waiting for it on a busy host, would
 *  carry on into the next test: its Herdr command logged among that test's calls. */
const ACTIONS_OPEN = `window.actionsOpen = 0; { const send = window.fetch; window.fetch = (input, init) => { if ((init?.method ?? 'GET').toUpperCase() === 'GET' || String(input).endsWith('/api/refresh')) return send(input, init); window.actionsOpen++; return send(input, init).finally(() => window.actionsOpen--); }; }`;
/** Nothing on the page reaches past the window's width, so nothing scrolls sideways. */
const FITS = `document.documentElement.scrollWidth <= window.innerWidth`;

let fixture: Fixture;
let stopLegacyProcesses: (() => Promise<void>) | undefined;
let cookie: string;
const injectDir = mkdtempSync(join(tmpdir(), 'lat-board-inject-'));
/** Herdr's socket, which moves a tab in the fake Herdr's tab list the way Herdr would, and logs
 *  each request with the CLI's calls; `moveFails` is the error it answers with instead. */
const socketPath = join(injectDir, 'herdr.sock');
let socket: Server;
let moveFails: string | null = null;
/** How long the fake Herdr takes to answer a move, as a slow Herdr would. */
let moveDelay = 0;
/** Tabs asked to move that the fake Herdr does not have: a wrong ID from the board, or a move that
 *  outlived its test. Either fails the test that sees it. */
const unknownTabs: string[] = [];
let browser: Browser | undefined;
let tab: Tab;

function herdrAgent(session: string, fields: { client?: string; status?: string; workspace?: string; cwd?: string }) {
	const workspace = fields.workspace ?? 'wA';
	return {
		agent: fields.client ?? 'claude',
		agent_session: { kind: 'id', value: session },
		agent_status: fields.status ?? 'idle',
		cwd: fields.cwd ?? `/home/someone/projects/${session}`,
		pane_id: `${workspace}:p-${session}`,
		tab_id: `${workspace}:t-${session}`,
		workspace_id: workspace
	};
}
const AGENTS = [
	herdrAgent('s-lead', { status: 'done', cwd: '/home/someone/projects/a-very-long-project-folder-name-that-must-not-push-the-page-sideways' }),
	herdrAgent('s-plain', { status: 'blocked', client: 'codex' }),
	herdrAgent('s-other', { status: 'working', workspace: 'wB' }),
	herdrAgent('s-long', { status: 'idle', workspace: 'wB' }),
	// Herdr does not know its session yet.
	{ ...herdrAgent('s-unknown', { status: 'idle', workspace: 'wB' }), agent_session: { kind: 'id', value: null } }
];
function setHerdr(agents: object[], extra: object = {}) {
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			...extra,
			agents,
			workspaces: [
				{ workspace_id: 'wA', number: 1, label: 'Alpha' },
				{ workspace_id: 'wB', number: 2, label: 'Beta' }
			],
			tabs: agents.map((agent) => {
				const { tab_id, workspace_id, agent_session } = agent as { tab_id: string; workspace_id: string; agent_session: { value: string | null } };
				return { tab_id, workspace_id, label: `分頁-${agent_session.value ?? tab_id}` };
			})
		})
	);
}
function record(session: string, texts: string[]) {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const lines = texts.map((text, index) => ({ kind: index % 2 ? 'assistant' : 'user', time: '2026-10-19T09:00:00.000Z', text }));
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), lines.map((line) => JSON.stringify(line) + '\n').join(''));
}

beforeAll(async () => {
	socket = createServer((connection) => {
		allowHangUp(connection);
		connection.on('data', async (chunk) => {
			const request = JSON.parse(chunk.toString().trim());
			if (!fixture) return connection.write(JSON.stringify({ id: request.id, result: { agents: [], workspaces: [], tabs: [] } }) + '\n');
			const listing = await answerHerdrList(fixture.dir, request);
			if (listing !== null) return connection.write(listing);
			appendFileSync(join(fixture.dir, 'herdr-calls.jsonl'), JSON.stringify(['socket', request.method, request.params]) + '\n');
			if (moveDelay) await sleep(moveDelay);
			if (moveFails) return connection.write(JSON.stringify({ id: request.id, error: { message: moveFails } }) + '\n');
			const planFile = join(fixture.dir, 'herdr.json');
			if (request.method === 'workspace.move') {
				moveFakeWorkspace(planFile, request.params.workspace_id, request.params.insert_index);
				return connection.write(JSON.stringify({ id: request.id, result: { type: 'workspace_list' } }) + '\n');
			}
			const plan = JSON.parse(readFileSync(planFile, 'utf8'));
			// As Herdr 0.9.5 does: before the tab at insert_index among the workspace's tabs as they are.
			const moved = plan.tabs.find((candidate: { tab_id: string }) => candidate.tab_id === request.params.tab_id);
			if (!moved) {
				unknownTabs.push(request.params.tab_id);
				return connection.write(JSON.stringify({ id: request.id, error: { code: 'tab_not_found', message: `tab ${request.params.tab_id} not found` } }) + '\n');
			}
			const before = plan.tabs.filter((candidate: { workspace_id: string }) => candidate.workspace_id === moved.workspace_id)[request.params.insert_index];
			const others = plan.tabs.filter((candidate: object) => candidate !== moved);
			const own = others.filter((candidate: { workspace_id: string }) => candidate.workspace_id === moved.workspace_id);
			const at = before === moved ? plan.tabs.indexOf(moved) : before ? others.indexOf(before) : others.indexOf(own.at(-1)) + 1;
			plan.tabs = [...others.slice(0, at), moved, ...others.slice(at)];
			writeFileSync(planFile, JSON.stringify(plan));
			connection.write(JSON.stringify({ id: request.id, result: { type: 'tab_moved' } }) + '\n');
		});
	});
	await new Promise<void>((resolve) => socket.listen(socketPath, resolve));
	// The linked controller would be typed into through hcom's input command: a fake one.
	fixture = await startFixture({
		env: { LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-inject.mjs'), injectDir]), HERDR_SOCKET_PATH: socketPath }
	});
	stopLegacyProcesses = legacyModelProcesses(fixture.dir);
	cookie = await fixture.login();
	const lead = fixture.bound('lat', 'lead', { session_id: 's-lead' });
	fixture.list([lead]);
	fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
	setHerdr(AGENTS);
	record('s-plain', ['幫我看一下測試', '測試都過了。']);
	record('s-long', Array.from({ length: 60 }, (_, index) => `第 ${index} 段`));
	await fixture.refresh(cookie);
}, 30_000);
afterEach(async () => {
	// What the test asked of the board is done before the next test starts. Chrome is closed and the
	// tab moves are taken even when the wait fails, so that only this test fails.
	let unanswered: unknown = null;
	if (browser) await tab.until('!window.actionsOpen', 'the board to answer what the test asked of it').catch((error) => (unanswered = error));
	await browser?.close();
	browser = undefined;
	const moved = unknownTabs.splice(0);
	if (unanswered) throw unanswered;
	expect(moved).toEqual([]);
});
afterAll(async () => {
	await stopLegacyProcesses?.();
	await fixture?.cleanup();
	socket?.close();
	rmSync(injectDir, { recursive: true, force: true });
});

/** A new Chrome on the board at `search` in a window `width` wide. */
async function visit(width: number, search = '') {
	browser = await launchChrome({ screen: SCREEN });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: NOTICES_SHOWN });
	await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: ACTIONS_OPEN });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture.url}/${search}` });
	// Started: the board's first history write is done, so its buttons work.
	await tab.boardStarted();
}
const openTab = () => tab.eval(`document.querySelector('[data-middle="agents"]').click()`);
/** The command line, which is the open agent's box; its send button, and the stop that stands in
 *  for it while the agent works and nothing is typed. */
const BOX = '.dock .cmd textarea';
const SEND = '.dock .cmd .send-slot button[aria-label="送出"]';
const STOP = '.dock [data-action="interrupt"]';
const click = (selector: string) => tab.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
const openAgent = (id: string) => tab.eval(`document.querySelector('[data-agent="${id}"]').click()`);

// The middle column has no least width: dragged to 0 or 150px it keeps what was saved across a
// reload, and what no longer fits is cut off instead of spilling onto the conversation.
for (const saved of [0, 150]) {
	test.skipIf(!CHROME)(`1280px: a middle column saved at ${saved}px stays that wide and its cards do not reach the conversation`, async () => {
		await visit(1280);
		await tab.eval(`localStorage.setItem('lat-board-inbox-width', '${saved}')`);
		await tab.send('Page.navigate', { url: `${fixture.url}/` });
		await tab.until(`!!document.querySelector('[data-middle="agents"]') && document.body.dataset.hydrated !== undefined`, 'the agents tab button, started');
		await tab.until(`(document.querySelector('[data-middle="agents"]').click(), !!document.querySelector('.inbox [data-agent="s-plain"]'))`, 'the agent list');
		const box = await tab.eval<{ inbox: number; atEdge: boolean; clipped: boolean; handles: boolean; wide: number }>(`(() => {
			const inbox = document.querySelector('.inbox');
			const detail = document.querySelector('.detail').getBoundingClientRect();
			const [roster, middle] = [...document.querySelectorAll('.resize')].map((node) => node.getBoundingClientRect());
			const hit = document.elementFromPoint(detail.left + 3, 300);
			return {
				inbox: inbox.getBoundingClientRect().width,
				atEdge: !!hit && !inbox.contains(hit),
				clipped: getComputedStyle(inbox).overflowX === 'hidden',
				handles: middle.left >= roster.right - 0.5 || ${saved} > 0,
				wide: document.documentElement.scrollWidth - window.innerWidth
			};
		})()`);
		await shot(tab, `inbox-${saved}-1280`);
		expect(Math.round(box.inbox)).toBe(saved);
		expect(box.atEdge).toBe(true);
		expect(box.clipped).toBe(true);
		expect(box.handles).toBe(true);
		expect(box.wide).toBeLessThanOrEqual(0);
	}, TEST_MS);
}

test.skipIf(!CHROME)('1280px: dragging the middle column\'s edge past the left stops at 0, it stays after a reload, and a double click brings it back', async () => {
	await visit(1280);
	const mouse = (type: string, x: number, buttons = 0) => tab.send('Input.dispatchMouseEvent', { type, x, y: 300, button: 'left', buttons, clickCount: type === 'mouseReleased' ? 1 : 0, pointerType: 'mouse' });
	const saved = () => tab.eval<string | null>(`localStorage.getItem('lat-board-inbox-width')`);
	const edge = () => tab.eval<number>(`document.querySelector('.inbox').getBoundingClientRect().right`);
	await tab.until(`!!document.querySelector('.resize[data-column="inbox"]') && document.body.dataset.hydrated !== undefined`, 'the middle edge, started');
	const start = await edge();
	await mouse('mousePressed', start, 1);
	await mouse('mouseMoved', start - 200, 1);
	await mouse('mouseMoved', 0, 1);
	await mouse('mouseReleased', 0);
	await tab.until(`document.querySelector('.inbox').getBoundingClientRect().width === 0`, 'the column at 0');
	expect(await saved()).toBe('0');
	await tab.send('Page.navigate', { url: `${fixture.url}/` });
	await tab.until(`document.querySelector('.inbox')?.getBoundingClientRect().width === 0 && document.body.dataset.hydrated !== undefined`, 'the column still at 0, started');
	const at = await edge();
	await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at + 8, y: 300, button: 'left', buttons: 1, clickCount: 2, pointerType: 'mouse' });
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at + 8, y: 300, button: 'left', clickCount: 2, pointerType: 'mouse' });
	await tab.until(`document.querySelector('.inbox').getBoundingClientRect().width > 100`, 'the column back at its default');
	expect(await saved()).toBeNull();
}, TEST_MS);

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: the tab lists the agents by workspace, and an agent opens at its conversation`, async () => {
		await visit(width);
		await openTab();
		await tab.until(`!!document.querySelector('.inbox [data-agent="s-plain"]')`, 'the agent list');
		const list = (await screen()).middle;
		// By workspace, in Herdr's own order within one; a card is titled by its tab; the controller
		// is marked.
		expect(list.indexOf('Alpha')).toBeLessThan(list.indexOf('分頁-s-lead'));
		expect(list.indexOf('分頁-s-lead')).toBeLessThan(list.indexOf('分頁-s-plain'));
		expect(list.indexOf('分頁-s-plain')).toBeLessThan(list.indexOf('Beta'));
		// Its tab already says its hcom name, so the name is not added.
		expect(await tab.eval(`document.querySelector('.inbox [data-agent="s-lead"] .card-name').innerText`)).toBe('分頁-s-lead');
		expect(list).toContain('主控');
		expect(list).toContain('等待輸入');
		// Only not linked has a badge on its card; linked shows none.
		expect(await tab.eval(`!!document.querySelector('.inbox [data-agent="s-lead"] .hcom')`)).toBe(false);
		expect(await tab.eval(`!!document.querySelector('.inbox [data-agent="s-plain"] .hcom.none')`)).toBe(true);
		// Listed, but nothing to open without a session ID.
		expect(await tab.eval(`document.querySelector('[data-pane="wB:p-s-unknown"]')?.tagName`)).toBe('DIV');
		expect(list).toContain('Herdr 還沒回報它的 session ID，暫時無法開啟');
		expect(await tab.eval(FITS)).toBe(true);

		await openAgent('s-plain');
		await tab.until(`document.querySelector('.detail')?.innerText.includes('測試都過了。')`, 'the conversation');
		expect((await screen()).search).toBe('?agent=s-plain');
		// Where it runs is behind 詳細資料, as on a controller's page.
		expect((await screen()).detail).not.toContain('/home/someone/projects/s-plain');
		await click('.detail .more');
		const detail = (await screen()).detail;
		// The client is left to the command line's model; the status source says where the status comes from.
		expect(await tab.eval<string>(`document.querySelector('.detail .profile header').innerText`)).not.toContain('codex');
		expect(detail).toContain('/home/someone/projects/s-plain');
		expect(detail).toContain('Alpha（工作區#1）・分頁-s-plain（分頁#2）');
		const terms = await tab.eval<string[]>(`[...document.querySelectorAll('.detail .profile dt')].map((term) => term.innerText)`);
		expect(terms).toContain('狀態來源');
		expect(terms).not.toContain('HCOM');
		expect(detail).toContain('幫我看一下測試');
		// The command line is its box now.
		expect(await tab.eval(`document.querySelector(${JSON.stringify(BOX)}).placeholder`)).toContain('傳話給 分頁-s-plain');
		expect(await tab.eval(FITS)).toBe(true);

		if (width < 761) {
			// The phone's "←" goes back to the list, still on the tab.
			await tab.eval(`document.querySelector('.topbar button').click()`);
			await tab.until(`location.search === '?tab=agents' && !!document.querySelector('.inbox [data-agent="s-plain"]')`, 'the list again');
		}
	}, TEST_MS);
}

test.skipIf(!CHROME)('the conversation shows the newest first and loads earlier parts at its end', async () => {
	await visit(1280, '?agent=s-long');
	const texts = `[...document.querySelectorAll('.detail .history li')].map((li) => li.innerText)`;
	await tab.until(`${texts}.some((text) => text.includes('第 59 段'))`, 'the latest page');
	let shown = await tab.eval<string[]>(texts);
	expect(shown[0]).toContain('第 59 段');
	expect(shown.some((text) => text.includes('第 9 段'))).toBe(false);
	await tab.eval(`document.querySelector('.detail .earlier').scrollIntoView()`);
	await tab.until(`${texts}.some((text) => text.includes('第 0 段'))`, 'the earlier part');
	shown = await tab.eval<string[]>(texts);
	expect(shown.at(-1)).toContain('第 0 段');
}, TEST_MS);

test.skipIf(!CHROME)('a reload keeps the tab the list was switched to', async () => {
	await visit(1280);
	await openTab();
	await tab.until(`!!document.querySelector('.inbox [data-agent="s-plain"]')`, 'the agent list');
	await tab.eval('window.beforeReload = true');
	await tab.send('Page.reload');
	await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the reloaded board' });
	await tab.until(`!!document.querySelector('.inbox [data-agent="s-plain"]')`, 'the agent list after the reload');
	expect(await tab.eval(`document.querySelector('[data-middle="agents"]').getAttribute('aria-pressed')`)).toBe('true');
}, TEST_MS);

test.skipIf(!CHROME)('an agent opened from another agent\'s page goes back to the list, after a reload too', async () => {
	const LIST = `location.search === '?tab=agents' && !document.querySelector('.detail [data-agent]')`;
	await visit(1280);
	await openTab();
	await tab.until(`!!document.querySelector('.inbox [data-agent="s-plain"]')`, 'the agent list');
	await openAgent('s-plain');
	await tab.until(`!!document.querySelector('.detail [data-agent="s-plain"]')`, 'the first agent');
	await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
	await tab.until(`location.search === '?agent=s-other' && !!document.querySelector('.detail [data-agent="s-other"]')`, 'the second agent');

	// The browser's back.
	await tab.eval('history.back()');
	await tab.until(LIST, 'the list, not the first agent');
	await tab.eval('history.forward()');
	await tab.until(`!!document.querySelector('.detail [data-agent="s-other"]')`, 'the second agent again');

	// A reload, then the phone's "←".
	await tab.eval('window.beforeReload = true');
	await tab.send('Page.reload');
	await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the reloaded board to start' });
	await tab.until(`!!document.querySelector('.detail [data-agent="s-other"]')`, 'the reloaded agent');
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 1, mobile: true });
	// Tapped until it works: the reloaded entry has its depth before the page's buttons do.
	await tab.until(`(document.querySelector('.topbar button')?.click(), ${LIST})`, 'the list after the reload');
}, TEST_MS);

test.skipIf(!CHROME)('an address that opens an agent shows its tab; an agent Herdr no longer lists keeps its open page and conversation, and a reload says it is gone', async () => {
	await visit(1280, '?agent=s-other');
	await tab.until(`!!document.querySelector('.detail [data-agent="s-other"]')`, 'the agent page');
	expect(await tab.eval(`document.querySelector('[data-middle="agents"]').getAttribute('aria-pressed')`)).toBe('true');
	// It has written no record yet: an empty conversation, and no notice about it.
	await tab.until(`document.querySelector('.detail #agent-panel-transcript')?.innerText.includes('還沒有對話')`, 'the empty conversation');
	expect((await screen()).notices).not.toContain('對話紀錄讀不到');

	// Closed in Herdr, with no stop the 已關閉 section lists it by: its open page stays a closed agent's,
	// with the conversation written meanwhile (#869).
	try {
		setHerdr(AGENTS.filter((agent) => agent.agent_session.value !== 's-other'));
		record('s-other', ['最後一個問題', '最後的回覆。']);
		await fixture.refresh(cookie);
		await tab.until(`!!document.querySelector('.detail [data-closed-agent="s-other"][data-left]')`, 'the closed page');
		await tab.until(`document.querySelector('.detail .history')?.innerText.includes('最後的回覆。')`, 'its conversation');
		expect((await screen()).detail).not.toContain('已不在 Herdr 的清單上');
		expect(await tab.eval(`!!document.querySelector('.inbox [data-agent="s-other"]')`)).toBe(false);
		// A reload has not seen it: its address says it is gone.
		await tab.eval('window.beforeReload = true');
		await tab.send('Page.reload');
		await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the reloaded board to start' });
		await tab.until(`document.querySelector('.detail')?.innerText.includes('這個 Agent 已不在 Herdr 的清單上')`, 'the agent gone');
	} finally {
		rmSync(join(fixture.dir, 'transcripts', 's-other.jsonl'), { force: true });
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

/** The Herdr commands that act on an agent, not the lists every read makes nor the pane list that
 *  checks a close. */
function herdrCalls(): string[][] {
	const file = join(fixture.dir, 'herdr-calls.jsonl');
	const calls: string[][] = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
	return calls.filter((call) => call.join(' ') !== 'pane list');
}
/** Type into the command line the way a person would, so the page's own binding sees it. */
const type = (text: string) =>
	tab.eval(`(() => {
		const box = document.querySelector(${JSON.stringify(BOX)});
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, ${JSON.stringify(text)});
		box.dispatchEvent(new Event('input', { bubbles: true }));
	})()`);
const boxText = () => tab.eval<string>(`document.querySelector(${JSON.stringify(BOX)}).value`);

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: text is sent to an agent and an interrupt is one press; both show in its record`, async () => {
		for (const file of ['herdr-calls.jsonl', 'board-state/sent-log.jsonl']) rmSync(join(fixture.dir, file), { force: true });
		await visit(width, '?agent=s-plain');
		// It waits on the user and nothing is typed: the send button is a stop.
		await tab.until(`!!document.querySelector('.detail [data-agent="s-plain"]') && !!document.querySelector(${JSON.stringify(STOP)})`, 'the agent page');
		await type('請先停下來');
		await click(SEND);
		await tab.until(`document.querySelector(${JSON.stringify(BOX)}).value === ''`, 'the box emptied');
		expect(herdrCalls()).toEqual([['agent', 'prompt', 'wA:p-s-plain', '請先停下來']]);

		// One press: no confirmation comes up.
		await click(STOP);
		await notice('已對', 'the interrupt notice');
		expect(await tab.eval(`!!document.querySelector('.dock .popup')`)).toBe(false);
		expect(herdrCalls()).toEqual([
			['agent', 'prompt', 'wA:p-s-plain', '請先停下來'],
			['agent', 'send-keys', 'wA:p-s-plain', 'esc']
		]);

		await click('.detail [data-tab="log"]');
		// Read again after the interrupt: it is the newest entry.
		await tab.until(`document.querySelector('.detail #agent-panel-log li')?.dataset.action === 'interrupt'`, 'the record');
		expect(await tab.eval(`document.querySelectorAll('.detail #agent-panel-log li').length`)).toBe(2);
		const log = await tab.eval<string>(`document.querySelector('.detail #agent-panel-log').innerText`);
		expect(log.indexOf('中斷')).toBeLessThan(log.indexOf('請先停下來'));
		expect(log).toContain('已送出');
		expect(await tab.eval(FITS)).toBe(true);
	}, TEST_MS);
}

test.skipIf(!CHROME)('text Herdr refuses stays in the box with Herdr\'s reason, and is not sent again', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	const stderr = JSON.stringify({ error: { code: 'agent_blocked', message: 'agent is blocked' } });
	setHerdr(AGENTS, { fail: { 'agent prompt': { exit: 1, stderr } } });
	try {
		await visit(1280, '?agent=s-plain');
		await tab.until(`!!document.querySelector('.detail [data-agent="s-plain"]') && !!document.querySelector(${JSON.stringify(BOX)})`, 'the agent page');
		await type('核准了嗎');
		await click(SEND);
		await tab.until(`document.querySelector('.dock')?.innerText.includes('agent is blocked')`, 'the reason');
		const notices = (await screen()).notices;
		expect(notices).toContain('確認畫面');
		expect(notices).toContain('文字還在輸入框裡');
		expect(await boxText()).toBe('核准了嗎');
		await sleep(500);
		expect(herdrCalls()).toEqual([['agent', 'prompt', 'wA:p-s-plain', '核准了嗎']]);
	} finally {
		setHerdr(AGENTS);
	}
}, TEST_MS);

test.skipIf(!CHROME)('while hcom cannot tell whether an agent is linked, its box is off but it can still be interrupted', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	fixture.setHcom({ listFail: { exit: 1, stderr: 'hcom down' } });
	setHerdr([...AGENTS, herdrAgent('s-new', { status: 'working' })]);
	try {
		await fixture.refresh(cookie);
		await visit(390, '?agent=s-new');
		await tab.until(`!!document.querySelector('.detail [data-agent="s-new"]') && !!document.querySelector(${JSON.stringify(STOP)})`, 'the agent page');
		expect(await tab.eval(`document.querySelector(${JSON.stringify(BOX)}).disabled`)).toBe(true);
		expect((await screen()).detail).toContain('HCOM 連線無法確認');
		expect(await tab.eval(`document.querySelector(${JSON.stringify(STOP)}).disabled`)).toBe(false);
		// Nor can it be closed: which of hcom and Herdr would close it is not known.
		expect(await tab.eval(`document.querySelector('.detail [data-action="close"]').disabled`)).toBe(true);
		await click(STOP);
		await notice('已對', 'the interrupt notice');
		expect(herdrCalls()).toEqual([['agent', 'send-keys', 'wA:p-s-new', 'esc']]);
		expect(await tab.eval(FITS)).toBe(true);
	} finally {
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('an action from another device shows in an open record at once', async () => {
	await visit(1280, '?agent=s-plain');
	await tab.until(`!!document.querySelector('.detail [data-tab="log"]')`, 'the agent page');
	await click('.detail [data-tab="log"]');
	// Loaded: its section is there before the record is.
	await tab.until(`!!document.querySelector('.detail #agent-panel-log ol, .detail #agent-panel-log .empty')`, 'the record');
	const count = await tab.eval<number>(`document.querySelectorAll('.detail #agent-panel-log li').length`);
	// Another device interrupts it; nothing in the list of agents changes.
	const response = await fixture.fetch('/api/agents/interrupt', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ session: 's-plain' }),
		cookie
	});
	expect(response.status).toBe(200);
	await tab.until(`document.querySelectorAll('.detail #agent-panel-log li').length === ${count + 1}`, 'the new entry');
}, TEST_MS);

test.skipIf(!CHROME)('an interrupt\'s notice names the agent interrupted, even when another one is open by then', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	setHerdr(AGENTS, { slowMs: { 'agent send-keys': 1_500 } });
	try {
		await visit(1280, '?agent=s-plain');
		await tab.until(`!!document.querySelector('.detail [data-agent="s-plain"]') && !!document.querySelector(${JSON.stringify(STOP)})`, 'the agent page');
		await click(STOP);
		// Until Herdr answers the stop is off, so a second press sends nothing more.
		await tab.until(`document.querySelector(${JSON.stringify(STOP)}).disabled`, 'the stop off while it is sent');
		await click(STOP);
		await openTab();
		await openAgent('s-other');
		await tab.until(`location.search === '?agent=s-other'`, 'the other agent');
		const shown = await notice('已對', 'the interrupt notice');
		expect(shown).toContain('已對 分頁-s-plain 送出 Esc');
		expect(shown).not.toContain('分頁-s-other');
		// Nor does any other notice shown meanwhile, closed by now or not.
		expect(await tab.eval<string>(`window.noticesShown.join('\\n')`)).not.toContain('分頁-s-other');
		// The second press did nothing: Herdr was asked once.
		expect(herdrCalls().filter((call) => call[1] === 'send-keys')).toHaveLength(1);
	} finally {
		setHerdr(AGENTS);
	}
}, TEST_MS);

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: closing an agent asks first, shows the result and the agent is not listed after a reload`, async () => {
		rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
		try {
			await visit(width, '?agent=s-plain');
			await tab.until(`!!document.querySelector('.detail [data-action="close"]')`, 'the agent page');
			await click('.detail [data-action="close"]');
			await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'the confirmation');
			// Not linked to hcom: the board cannot bring it back.
			expect(await tab.eval(`document.querySelector('.detail .confirm').innerText`)).toContain('看板沒辦法把這段對話接回來');
			expect(await tab.eval(FITS)).toBe(true);
			expect(herdrCalls()).toEqual([]);
			await click('.detail [data-action="confirm-close"]');
			await notice('已關閉 分頁-s-plain', 'the close notice');
			expect(herdrCalls()).toEqual([['pane', 'close', 'wA:p-s-plain']]);
			// Its page stays, a closed agent's with its conversation (#869); not linked to hcom, the 已關閉 section never lists it.
			await tab.until(`!!document.querySelector('.detail [data-closed-agent="s-plain"][data-left]')`, 'the page showing it closed');
			await tab.until(`document.querySelector('.detail .history')?.innerText.includes('測試都過了。')`, 'its conversation');
			expect((await screen()).detail).not.toContain('已不在 Herdr 的清單上');

			// Away from its page and reloaded: not listed, and its address no longer opens it.
			await openTab();
			await tab.until(`!!document.querySelector('.inbox [data-agent="s-other"]')`, 'the agent list');
			await tab.eval('window.beforeReload = true');
			await tab.send('Page.reload');
			await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the reloaded board to start' });
			await tab.until(`!!document.querySelector('.inbox [data-agent="s-other"]')`, 'the reloaded list');
			expect(await tab.eval(`!!document.querySelector('.inbox [data-agent="s-plain"]')`)).toBe(false);
		} finally {
			setHerdr(AGENTS);
			await fixture.refresh(cookie);
		}
	}, TEST_MS);
}

/** Keep every close request waiting in the page until `window.refuseClose()` answers it as a
 *  refusal, so what shows while it is under way can be looked at. */
const HOLD_CLOSE = `{ const send = window.fetch; const held = []; window.fetch = (input, init) => String(input).endsWith('/api/agents/close') ? new Promise((resolve) => held.push(resolve)) : send(input, init); window.closeHeld = () => held.length; window.refuseClose = () => held.splice(0).forEach((resolve) => resolve(new Response(JSON.stringify({ ok: false, reason: 'pane went away' }), { status: 409, headers: { 'content-type': 'application/json' } }))); }`;
/** The names matching `selector`, as `struck` or `plain`; empty when the page has none. */
const names = (selector: string) => tab.eval<string[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((node) => getComputedStyle(node).textDecorationLine.includes('line-through') ? 'struck' : 'plain')`);
const ROSTER_NAMES = '.people [data-controller="lead"] :is(.project, .handle)';
const LIST_NAMES = (id: string) => `.inbox [data-agent="${id}"] .card-name > span`;
const HEADER_NAMES = '.detail .profile header :is(h2, .handle)';
const BAR_NAMES = '.topbar .whose > :is(strong, .handle)';
async function expectNames(selector: string, state: 'struck' | 'plain') {
	const found = await names(selector);
	expect({ selector, found }).toEqual({ selector, found: found.map(() => state) });
	expect(found.length).toBeGreaterThan(0);
}

for (const width of [1280, 390]) {
	for (const [id, client] of [
		['s-lead', 'claude controller'],
		['s-plain', 'codex'],
		['s-agy', 'agy']
	] as const) {
		test.skipIf(!CHROME)(`${width}px: while a ${client} closes, its name is struck through on the list, the roster, its page and the bar, also from another page; a refusal restores it`, async () => {
			const controller = id === 's-lead';
			const places = [LIST_NAMES(id), ...(controller ? [ROSTER_NAMES] : [])];
			const own = [HEADER_NAMES, ...(width < 761 ? [BAR_NAMES] : [])];
			await freshTabs();
			if (client === 'agy') {
				setHerdr([...AGENTS, herdrAgent(id, { client })]);
				await fixture.refresh(cookie);
			}
			await visit(width);
			await tab.eval(HOLD_CLOSE);
			await openTab();
			await tab.until(`!!document.querySelector('.inbox [data-agent="${id}"]')`, 'the list');
			await openAgent(id);
			await tab.until(`!!document.querySelector('.detail [data-action="close"]')`, 'its page');
			for (const place of [...places, ...own]) await expectNames(place, 'plain');
			await click('.detail [data-action="close"]');
			await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'the confirmation');
			await click('.detail [data-action="confirm-close"]');
			await tab.until('window.closeHeld() === 1', 'the close under way');
			expect(await tab.eval(`document.querySelector('.detail [data-action="close"]').innerText`)).toBe('關閉中…');
			for (const place of [...places, ...own]) await expectNames(place, 'struck');
			expect(await tab.eval(FITS)).toBe(true);
			for (const theme of ['dark', 'light']) {
				await tab.eval(`document.documentElement.dataset.theme = '${theme}'`);
				await shot(tab, `closing-${id}-page-${width}-${theme}`);
				if (width < 761) {
					await tab.eval(`history.back()`);
					await tab.until(`!location.search.includes('${id}')`, 'the list again');
					await shot(tab, `closing-${id}-list-${width}-${theme}`);
					await openAgent(id);
					await tab.until(`location.search.includes('${id}')`, 'its page again');
				}
			}

			// Another page open: what still shows of the closing one stays struck, the other is not.
			await openAgent('s-other');
			await tab.until(`document.querySelector('.detail .profile header')?.innerText.includes('分頁-s-other')`, "the other agent's page");
			for (const place of places) await expectNames(place, 'struck');
			for (const place of own) await expectNames(place, 'plain');
			await shot(tab, `closing-${id}-elsewhere-${width}`);

			await tab.eval('window.refuseClose()');
			await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('pane went away')`, 'the reason');
			for (const place of places) await expectNames(place, 'plain');
			// Back on its page, the header is restored too.
			await openAgent(id);
			await tab.until(`location.search.includes('${id}') && !!document.querySelector('.detail [data-action="close"]')`, 'its page again');
			for (const place of own) await expectNames(place, 'plain');
		}, TEST_MS);
	}
}

test.skipIf(!CHROME)('a close Herdr refuses says why and leaves the agent on its page; a controller\'s confirmation says it can be woken', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	const stderr = JSON.stringify({ error: { code: 'pane_not_found', message: 'pane went away' } });
	setHerdr(AGENTS, { fail: { 'pane close': { exit: 1, stderr } } });
	try {
		await visit(390, '?agent=s-plain');
		await tab.until(`!!document.querySelector('.detail [data-action="close"]')`, 'the agent page');
		await click('.detail [data-action="close"]');
		await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'the confirmation');
		await click('.detail [data-action="confirm-close"]');
		await tab.until(`document.querySelector('.dock')?.innerText.includes('pane went away')`, 'the reason');
		expect((await screen()).detail).toContain('分頁-s-plain');
		expect(herdrCalls()).toEqual([['pane', 'close', 'wA:p-s-plain']]);

		// The controller is linked to hcom, and its own page can wake it again; cancelling runs nothing.
		await openTab();
		await openAgent('s-lead');
		await tab.until(`document.querySelector('.detail .profile h2')?.innerText === 'lat' && !!document.querySelector('.detail [data-action="close"]')`, 'the controller\'s page');
		await click('.detail [data-action="close"]');
		await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'its confirmation');
		const confirm = await tab.eval<string>(`document.querySelector('.detail .confirm').innerText`);
		expect(confirm).toContain('hcom kill @lead');
		expect(confirm).toContain('主控資訊頁喚醒接回');
		await tab.eval(`[...document.querySelectorAll('.detail .confirm button')].find((button) => button.innerText === '取消').click()`);
		await tab.until(`!!document.querySelector('.detail [data-action="close"]')`, 'the buttons again');
		expect(herdrCalls()).toHaveLength(1);
	} finally {
		setHerdr(AGENTS);
	}
}, TEST_MS);

/** A proven older Claude linked to hcom and listening, for the restart-based model switch. */
const LINKED = herdrAgent('s-link', { status: 'idle' });
function setLinked(hcom: object = {}) {
	// It has had a turn, so a switch resumes its conversation.
	record('s-link', ['你好', '好的']);
	const agents = [...AGENTS, LINKED];
	setHerdr(agents, { legacyModelSwitch: 'claude', panes: agents.map((agent) => ({ pane_id: agent.pane_id, workspace_id: agent.workspace_id, cwd: agent.cwd })) });
	fixture.setHcom({
		agents: [
			{ name: 'lead', session_id: 's-lead', status: 'active' },
			{ name: 'lino', session_id: 's-link', status: 'listening', launch_context: { pane_id: LINKED.pane_id } }
		],
		...hcom
	});
}
const hcomCalls = (): string[][] => {
	const file = join(fixture.dir, 'hcom-calls.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line).args) : [];
};
test.skipIf(!CHROME)("an idle controller's information page closes it as the 所有 Agent tab does, with the same confirmation, then it is 已關閉; a running one has its 關閉 Agent too", async () => {
	// idol deactivated LAT: unbound, with a report kept, its conversation still in hcom's list and in Herdr.
	const idle = herdrAgent('s-idle', { status: 'idle' });
	const agents = [...AGENTS, idle];
	setHerdr(agents, { panes: agents.map((agent) => ({ pane_id: agent.pane_id, workspace_id: agent.workspace_id, cwd: agent.cwd })) });
	fixture.setHcom({
		agents: [
			{ name: 'lead', session_id: 's-lead', status: 'active' },
			{ name: 'idol', session_id: 's-idle', status: 'listening', launch_context: { pane_id: idle.pane_id } }
		]
	});
	fixture.report('s-idle', { tag: 'DONE', summary: '交付完成', hcom_name: 'idol', workspace: idle.cwd });
	rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
	const header = `document.querySelector('.detail .profile header')?.innerText ?? ''`;
	try {
		await fixture.refresh(cookie);
		await visit(1280, '?controller=s-lead');
		await tab.until(`(${header}).includes('@lead')`, "the running controller's page");
		// A running controller is closed from its page too (#280).
		expect(await tab.eval(`!!document.querySelector('.detail [data-action="close"]')`)).toBe(true);

		// Opened from the Herdr tab it asks what its controller page asks.
		await tab.eval('window.beforeNavigate = true');
		await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-idle` });
		await tab.boardStarted({ started: `!window.beforeNavigate && ${BOARD_STARTED}`, what: 'the board to start on the agent page' });
		await tab.until(`(${header}).includes('@idol') && !!document.querySelector('.detail [data-action="close"]')`, 'its page on the Herdr tab');
		await click('.detail [data-action="close"]');
		await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'its agent page confirmation');
		const asked = await tab.eval<string>(`document.querySelector('.detail .confirm .warn').innerText`);
		await tab.eval(`[...document.querySelectorAll('.detail .confirm button')].find((button) => button.innerText === '取消').click()`);

		// Opened at its report, its page has the same close.
		await tab.eval('window.beforeNavigate = true');
		await tab.send('Page.navigate', { url: `${fixture.url}/?item=s-idle%230` });
		await tab.boardStarted({ started: `!window.beforeNavigate && ${BOARD_STARTED}`, what: 'the board to start on the report' });
		await tab.until(`(${header}).includes('@idol') && !!document.querySelector('.detail [data-action="close"]')`, 'the report on its page, with 關閉');
		expect((await screen()).detail).not.toContain('找不到它的分頁');

		await tab.eval('window.beforeNavigate = true');
		await tab.send('Page.navigate', { url: `${fixture.url}/?controller=s-idle` });
		await tab.boardStarted({ started: `!window.beforeNavigate && ${BOARD_STARTED}`, what: 'the board to start again' });
		await tab.until(`(${header}).includes('@idol') && !!document.querySelector('.detail [data-action="close"]')`, "the idle controller's page");
		expect(await tab.eval<string>(header)).toContain('閒置');
		expect(await tab.eval<string>(`document.querySelector('.detail [data-action="close"]').innerText`)).toBe('關閉');

		await click('.detail [data-action="close"]');
		await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'the confirmation');
		const confirm = await tab.eval<string>(`document.querySelector('.detail .confirm .warn').innerText`);
		expect(confirm).toContain('hcom kill @idol');
		expect(confirm).toContain('主控資訊頁喚醒接回');
		expect(asked).toBe(confirm);
		expect(hcomCalls()).toEqual([]);
		await click('.detail [data-action="confirm-close"]');
		// The close waits for the board's re-read and for Herdr to drop the pane, which a busy host slows.
		await notice('已關閉 idol', 'the result', 30_000);
		expect(hcomCalls()).toEqual([['kill', 'idol']]);
		// Its card stays, for the report, with a close of its own: that one takes the card off (#1008).
		await tab.until(`(${header}).includes('已關閉') && !!document.querySelector('.detail [data-action="close"]')`, 'the controller, now 已關閉');
		// 已關閉 is the square on its corner, no other mark's shape; 閒置 was the circle.
		const mark = `document.querySelector('.detail .profile .mark')`;
		expect(await tab.eval(`${mark}.dataset.status`)).toBe('closed');
		expect(await tab.eval(`getComputedStyle(${mark}).transform`)).not.toBe('none');
		await tab.eval(HOLD_CLOSE);
		await click('.detail [data-action="close"]');
		await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'the confirmation to take the card off');
		await click('.detail [data-action="confirm-close"]');
		await tab.until('window.closeHeld() === 1', 'the card close under way');
		expect(await tab.eval(`document.querySelector('.detail [data-action="confirm-close"]').innerText`)).toBe('關閉中…');
		await expectNames(HEADER_NAMES, 'struck');
		await expectNames('.people [data-controller="idol"] :is(.project, .handle)', 'struck');
		await tab.eval('window.refuseClose()');
		await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('pane went away')`, 'the reason');
		await expectNames(HEADER_NAMES, 'plain');
		await tab.eval('window.beforeNavigate = true');
		await tab.send('Page.reload');
		await tab.boardStarted({ started: `!window.beforeNavigate && ${BOARD_STARTED}`, what: 'the board again' });
		await tab.until(`!!document.querySelector('.detail [data-action="close"]')`, 'the close again');
		await click('.detail [data-action="close"]');
		await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'the confirmation to take the card off');
		await click('.detail [data-action="confirm-close"]');
		await tab.until(`!document.querySelector('.people [data-controller="idol"]')`, 'its card to leave', 30_000);
		expect(hcomCalls()).toEqual([['kill', 'idol']]);
	} finally {
		rmSync(join(fixture.reportsDir, 's-idle.jsonl'), { force: true });
		setHerdr(AGENTS);
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
	}
}, 60_000);

/** The open agent's model and effort beside the send button, the button that applies what was
 *  picked, and the ⚠ of a switch left unfinished. */
const part = (kind: 'model' | 'effort') => `.dock [data-pick="${kind}"]`;
const pickable = (kind: 'model' | 'effort') => `document.querySelector(${JSON.stringify(part(kind))})?.getAttribute('aria-disabled') === 'false'`;
const partTitle = (kind: 'model' | 'effort') => tab.eval<string>(`document.querySelector(${JSON.stringify(part(kind))}).title`);
const APPLY = '.dock [data-action="apply"]';
const SWITCH_STATUS = '.dock [data-action="switch-status"]';
const pickerText = () => tab.eval<string>(`document.querySelector('.dock .picker .menu').innerText`);
async function pickSetting(kind: 'model' | 'effort', value: string) {
	await click(part(kind));
	await tab.until(`!!document.querySelector('.dock .picker [role="menuitemradio"]')`, `the ${kind} menu`);
	await tab.eval(
		`[...document.querySelectorAll('.dock .picker [role="menuitemradio"]')].find((item) => item.querySelector('small')?.innerText === ${JSON.stringify(value)}).click()`
	);
}
/** Click an action offered by the unfinished switch's ⚠, opening its pop-up first. */
async function fromStatus(action: string) {
	if (!(await tab.eval(`!!document.querySelector('.dock [data-action="${action}"]')`))) await click(SWITCH_STATUS);
	await tab.until(`!!document.querySelector('.dock [data-action="${action}"]:enabled')`, `${action}, on`);
	await click(`.dock [data-action="${action}"]`);
}

for (const width of [390, 1280]) {
	for (const mode of ['slow', 'lost', 'unknown']) {
		const lost = mode !== 'slow';
		test.skipIf(!CHROME)(`${width}px: an agy switch ${lost ? `with a lost answer (${mode})` : 'longer than 20 seconds'} settles from its actual result`, async () => {
			const agy = { ...LINKED, agent: 'agy' };
			setHerdr([...AGENTS, agy]);
			fixture.setHcom({ agents: [{ name: 'lino', tool: 'antigravity', session_id: 's-link', status: 'listening', launch_context: { pane_id: agy.pane_id } }] });
			const path = join(fixture.dir, 'board-state/sent-log.jsonl');
			try {
				await fixture.refresh(cookie);
				await visit(width, '?agent=s-link');
				await tab.eval(`(() => {
					const fetch = window.fetch;
					window.switchRequests = 0;
					window.switchReads = 0;
					window.fetch = (input, init) => {
						if (String(input).includes('/api/agents/model?') && String(input).includes('requestId=')) window.switchReads++;
						if (String(input).includes('/api/agents/model?') && String(input).includes('recovery=1')) {
							if (window.holdLatestSwitch) return new Promise((_, reject) => {
								init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
							});
							// This case fakes the POST transport and controls when the fake server stops working.
							if (window.fakeSwitchPending) {
								window.latestSwitchPending = true;
								return Promise.resolve(Response.json({ state: 'pending', operationId: window.switchBody.requestId }));
							}
							return fetch(input, init);
						}
						if (String(input) !== '/api/agents/model' || init?.method !== 'POST') return fetch(input, init);
						const body = JSON.parse(init.body);
						if (body.session !== 's-link' || body.model !== null || body.effort !== 'medium' ||
							!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(body.requestId ?? '')) throw Error('Unexpected model switch payload');
						window.switchRequests++;
						window.switchBody = body;
						window.switchStarted = performance.now();
						return new Promise((resolve, reject) => {
							init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
							window.finishSwitch = (body) => ${lost} ? reject(new TypeError('Connection lost')) : resolve(Response.json(body));
						});
					};
				})()`);
				await tab.until(pickable('effort'), 'agy effort options');
				await pickSetting('effort', 'medium');
				await click(APPLY);
				await tab.until('window.switchRequests === 1', 'the model request');
				const progress = `document.querySelector('.dock')?.innerText.includes('切換中…')`;
				if (!lost) await tab.until('performance.now() - window.switchStarted >= 21000', 'after the old request deadline', 26_000);
				expect(await tab.eval(progress)).toBe(true);
				await shot(tab, `agy-switch-progress-${width}-${mode}`);
				const request = await tab.eval<{ requestId?: string }>('window.switchBody');
				const entry = { kind: 'switch', id: request.requestId ?? 'agy-browser-switch', requestId: request.requestId,
					time: new Date().toISOString(), controllerId: 's-link', hcomName: 'lino', client: 'agy',
					from: null, to: { model: null, effort: 'medium' }, route: 'restart', state: 'done', error: null, pane: agy.pane_id };
				if (mode !== 'unknown') writeFileSync(path, JSON.stringify(lost ? { ...entry, state: 'resuming' } : entry) + '\n');
				await tab.eval(`window.finishSwitch(${JSON.stringify({ ok: true, reason: null, entry, logError: null })})`);
				if (lost) await tab.until('window.switchReads >= 2', 'the record was checked again');
				if (mode === 'unknown') {
					await tab.until(`window.noticesShown.some(text => text.includes('不確定有沒有執行'))`, 'uncertainty after checking the record', 18_000);
					expect(await tab.eval(`!!document.querySelector(${JSON.stringify(APPLY)}) && window.switchRequests === 1`)).toBe(true);
					await shot(tab, `agy-switch-unknown-${width}`);
					await tab.until(pickable('effort'), 'the picker after the lost request');
					await click(APPLY);
					await tab.until('window.switchRequests === 2', 'the explicit retry');
					expect(await tab.eval('window.switchBody.requestId')).not.toBe(request.requestId);
					const next = await tab.eval<string>('window.switchBody.requestId');
					writeFileSync(path, JSON.stringify({ ...entry, id: next, requestId: next }) + '\n');
					await tab.eval('window.finishSwitch(null)');
					await notice('已切換', 'the new press independently completed', 5_000);
					return;
				}
				if (lost) {
					await tab.eval('window.fakeSwitchPending = true');
					expect(await tab.eval(progress)).toBe(true);
					await tab.until('window.latestSwitchPending', 'the mounted picker has observed pending');
					await tab.eval('window.holdLatestSwitch = true; window.fakeSwitchPending = false');
					appendFileSync(path, JSON.stringify({ kind: 'switch-step', switchId: entry.id, time: new Date().toISOString(), state: 'done' }) + '\n');
				}
				await notice('已切換', 'the confirmed success', 5_000);
				expect(await tab.eval(progress)).toBe(false);
				expect(await tab.eval(`!document.querySelector(${JSON.stringify(APPLY)}) && window.switchRequests === 1`)).toBe(true);
				expect(await tab.eval(`window.noticesShown.some(text => text.includes('不確定有沒有執行'))`)).toBe(false);
				await shot(tab, `agy-switch-success-${width}-${mode}`);
			} finally {
				rmSync(path, { force: true });
				setHerdr(AGENTS);
				fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
				await fixture.refresh(cookie);
			}
		}, 65_000);
	}
}

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: both logs distinguish pending and applied in-place switches from restarts`, async () => {
		const path = join(fixture.dir, 'board-state/sent-log.jsonl');
		const previous = existsSync(path) ? readFileSync(path) : null;
		const now = Date.now();
		const entries = [['restart', 'done'], ['in-place', 'done'], ['in-place', 'sent']];
		const lines = [['s-plain', 'codex', 'gpt-6.1-sol'], ['s-lead', 'claude', 'claude-sonnet-5-6']].flatMap(([session, client, model]) => {
			const pair = { model, effort: 'high' };
			return entries.map(([route, state], index) => ({
				kind: 'switch', id: `labels-${session}-${index}`, controllerId: session, hcomName: session, client,
				time: new Date(now - 3000 + index * 1000).toISOString(), from: null, to: pair, route, state, pane: null,
				...(route === 'in-place' && { nativePair: pair }), error: state === 'sent' ? '請到 Herdr 確認' : null
			}));
		});
		writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
		try {
			for (const [search, button, panel] of [
				['?agent=s-plain', '#agent-tab-log', '#agent-panel-log'],
				['?controller=s-lead', '#tab-sent', '#panel-sent']
			]) {
				await visit(width, search);
				await tab.until(`!!document.querySelector('${button}')`, 'the record tab');
				await click(button);
				const rows = `document.querySelectorAll('${panel}:not([hidden]) li')`;
				await tab.until(`${rows}.length === 3`, 'all three switch records');
				expect(await tab.eval(`Array.from(${rows}, (row) => {
					const status = row.querySelector('.meta > span:last-child');
					return [status.textContent, !!row.querySelector('.failed')];
				})`)).toEqual([['待確認', false], ['✓ 已套用', false], ['✓ 已接回', false]]);
				expect(await tab.eval(FITS)).toBe(true);
				await shot(tab, `switch-status-${panel.slice(1)}-${width}`);
				await browser?.close();
				browser = undefined;
			}
		} finally {
			if (previous) writeFileSync(path, previous);
			else rmSync(path, { force: true });
			await fixture.refresh(cookie);
		}
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: one press starts a switch; one left unfinished stays listed and giving it up still asks first`, async () => {
		for (const file of ['hcom-calls.jsonl', 'hcom-added.json', 'board-state/sent-log.jsonl']) rmSync(join(fixture.dir, file), { force: true });
		// The stop goes through; the resume fails.
		setLinked({ exit: 1, stderr: 'resume refused' });
		await fixture.refresh(cookie);
		try {
			await visit(width, '?agent=s-link');
			await tab.until(pickable('effort'), 'the switch parts');
			// Nothing picked: nothing to send.
			expect(await tab.eval(`!!document.querySelector(${JSON.stringify(APPLY)})`)).toBe(false);
			await pickSetting('effort', 'high');
			await click('.dock .discard');
			expect(await tab.eval(`!!document.querySelector(${JSON.stringify(APPLY)})`)).toBe(false);
			expect(hcomCalls()).toEqual([]);
			await pickSetting('effort', 'high');
			expect(await tab.eval(FITS)).toBe(true);
			await shot(tab, `single-press-agent-${width}-staged`);
			await click(APPLY);
			await tab.until(`document.querySelector('.dock')?.innerText.includes('resume refused')`, 'the resume failure');
			expect(hcomCalls().map((args) => args[0])).toEqual(['kill', 'r']);

			// No longer in Herdr, still on its page and in the list, marked; only continue and give up.
			await tab.until(`!!document.querySelector(${JSON.stringify(SWITCH_STATUS)})`, 'the unfinished switch');
			const detail = (await screen()).detail;
			expect(detail).toContain('切換未完成');
			expect(detail).toContain('已不在 Herdr 的清單上');
			expect(await tab.eval(`!!document.querySelector('.detail [data-action="close"], ${STOP}')`)).toBe(false);
			expect(await tab.eval(`document.querySelector(${JSON.stringify(BOX)}).disabled`)).toBe(true);
			await openTab();
			await tab.until(`document.querySelector('.inbox [data-agent="s-link"]')?.innerText.includes('切換未完成')`, 'the marked row');
			await openAgent('s-link');
			await tab.until(`!!document.querySelector('.detail [data-agent="s-link"]') && !!document.querySelector(${JSON.stringify(SWITCH_STATUS)})`, 'its page again');
			// Its record shows the switch.
			await click('.detail [data-tab="log"]');
			await tab.until(`document.querySelector('.detail [data-action="model-switch"][data-state="resume-failed"]')`, 'the switch in the record');

			await click(SWITCH_STATUS);
			await tab.until(`!!document.querySelector('.dock [data-action="continue"]:enabled') && !!document.querySelector('.dock [data-action="abandon"]:enabled')`, 'both unfinished recovery actions');
			await tab.eval(`[...document.querySelectorAll('.dock .toast')].find(toast => toast.innerText.includes('resume refused'))?.querySelector('button')?.click()`);
			await tab.until(`![...document.querySelectorAll('.dock .toast')].some(toast => toast.innerText.includes('resume refused'))`, 'the acknowledged failure notice is out of the way');
			await shot(tab, `restart-progress-unfinished-${width}`);
			await fromStatus('abandon');
			await tab.until(`!!document.querySelector('.dock [data-action="confirm-abandon"]')`, 'the give-up confirmation');
			expect(await tab.eval(FITS)).toBe(true);
			await click('.dock [data-action="confirm-abandon"]');
			await notice('已放棄 lino 的這次切換', 'the give-up notice');
			expect(hcomCalls().map((args) => args[0])).toEqual(['kill', 'r']);
			// Not in Herdr: gone from the list, its page now the closed agent's of the 已關閉 section.
			await tab.until(`!!document.querySelector('.detail [data-closed-agent="s-link"]')`, 'the page of it closed');
			await openTab();
			await tab.until(`!!document.querySelector('.inbox [data-agent="s-other"]')`, 'the agent list');
			expect(await tab.eval(`!!document.querySelector('.inbox [data-agent="s-link"]')`)).toBe(false);
		} finally {
			setHerdr(AGENTS);
			fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
			await fixture.refresh(cookie);
		}
	}, TEST_MS);
}

test.skipIf(!CHROME)('after a switch the parts show what it sent until the resumed session has a turn, then that turn', async () => {
	for (const file of ['hcom-calls.jsonl', 'hcom-added.json', 'board-state/sent-log.jsonl']) rmSync(join(fixture.dir, file), { force: true });
	const current = (model: string, effort: string, time: string) =>
		writeFileSync(join(fixture.dir, 'transcripts', 's-link.current.json'), JSON.stringify({ model, effort, time }));
	setLinked({
		resumed: { name: 'lino', session_id: 's-link', status: 'listening', launch_context: { pane_id: 'wA:p-new' } },
		resumedHerdr: { ...LINKED, pane_id: 'wA:p-new', tab_id: 'wA:t-new' }
	});
	current('claude-opus-5-5', 'medium', '2026-10-19T09:00:00.000Z');
	await fixture.refresh(cookie);
	try {
		await visit(1280, '?agent=s-link');
		await tab.until(`${pickable('model')} && document.querySelector(${JSON.stringify(part('model'))}).title.includes('claude-opus-5-5')`, 'the latest turn');
		await pickSetting('model', 'claude-sonnet-5-6');
		await click(APPLY);
		await notice('已切換 lino', 'the switch sent');
		expect(hcomCalls().map((args) => args[0])).toEqual(['kill', 'r']);

		// Back, and no turn yet: what the switch sent, the effort the one before used.
		await tab.until(`document.querySelector(${JSON.stringify(part('model'))})?.title.includes('claude-sonnet-5-6')`, 'the model sent');
		expect(await partTitle('model')).toContain('已送出，待確認');
		expect(await partTitle('effort')).toContain('medium');
		expect(await tab.eval(`document.querySelector(${JSON.stringify(part('model'))}).classList.contains('waiting')`)).toBe(true);

		// Its first turn after the switch, which the conversation's live feed reads: that turn now.
		current('claude-sonnet-5-6', 'medium', new Date(Date.now() + 1000).toISOString());
		record('s-link', ['你好', '好的', '繼續', '收到']);
		await tab.until(`!document.querySelector(${JSON.stringify(part('model'))}).title.includes('已送出，待確認') && !document.querySelector(${JSON.stringify(part('model'))}).classList.contains('waiting')`, 'the new turn');
		expect(await partTitle('model')).toContain('claude-sonnet-5-6');
	} finally {
		rmSync(join(fixture.dir, 'transcripts', 's-link.current.json'), { force: true });
		setHerdr(AGENTS);
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
	}
}, TEST_MS);

// The agent's menus by keys: it opens with the chosen item in focus; the arrows, Home and End
// move round the list; Escape closes it and gives the focus back to its part; a click anywhere
// else closes it too.
const KEY_CODES = { ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35, Escape: 27 } as const;
async function press(name: keyof typeof KEY_CODES) {
	for (const type of ['keyDown', 'keyUp']) await tab.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: KEY_CODES[name] });
}
test.skipIf(!CHROME)("the agent's model picker is worked by keys, and a click elsewhere closes its menu", async () => {
	setLinked();
	await fixture.refresh(cookie);
	try {
		await visit(1280, '?agent=s-link');
		await tab.until(pickable('effort'), 'the switch parts');
		const menu = `.dock .picker [role="menu"][aria-label="思考強度"]`;
		const items = `[...document.querySelectorAll('${menu} [role="menuitemradio"]')]`;
		const at = () => tab.eval<number>(`${items}.indexOf(document.activeElement)`);
		await pickSetting('effort', 'high');
		await tab.until(`!document.querySelector('${menu}')`, 'the menu closed by the pick');
		await click(part('effort'));
		await tab.until(`!!document.querySelector('${menu}')`, 'the menu again');
		const count = await tab.eval<number>(`${items}.length`);
		const chosen = await tab.eval<number>(`${items}.findIndex((b) => b.querySelector('small')?.innerText === 'high')`);
		expect(count).toBeGreaterThan(2);
		expect(await tab.eval(`${items}[${chosen}].getAttribute('aria-checked')`)).toBe('true');
		expect(await at()).toBe(chosen);
		await press('ArrowDown');
		expect(await at()).toBe((chosen + 1) % count);
		await press('ArrowUp');
		expect(await at()).toBe(chosen);
		await press('End');
		expect(await at()).toBe(count - 1);
		await press('ArrowDown');
		expect(await at()).toBe(0);
		await press('ArrowUp');
		expect(await at()).toBe(count - 1);
		await press('Home');
		expect(await at()).toBe(0);
		await press('Escape');
		await tab.until(`!document.querySelector('${menu}')`, 'the menu closed by Escape');
		expect(await tab.eval(`document.activeElement === document.querySelector(${JSON.stringify(part('effort'))})`)).toBe(true);
		await click(part('effort'));
		await tab.until(`!!document.querySelector('${menu}')`, 'the menu again');
		await tab.pointerClick('.detail .topbar .whose');
		await tab.until(`!document.querySelector('${menu}')`, 'the menu closed by a click elsewhere');
		await click('.dock .picker .discard');
	} finally {
		setHerdr(AGENTS);
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('繼續切換 resumes an unfinished switch on the first press; a busy agent, or one not linked, says why it cannot switch', async () => {
	for (const file of ['hcom-calls.jsonl', 'hcom-added.json', 'board-state/sent-log.jsonl']) rmSync(join(fixture.dir, file), { force: true });
	setLinked({ exit: 1, stderr: 'resume refused' });
	await fixture.refresh(cookie);
	try {
		await visit(390, '?agent=s-link');
		await tab.until(pickable('model'), 'the switch parts');
		await pickSetting('model', 'claude-sonnet-5-6');
		await click(APPLY);
		// The ⚠ is there from the switch's start: its notice says this resume has failed, so the one set up next is for 繼續切換.
		await tab.until(`document.querySelector('.dock')?.innerText.includes('resume refused')`, 'the resume failure');
		await tab.until(`!!document.querySelector(${JSON.stringify(SWITCH_STATUS)})`, 'the unfinished switch');

		// The resume goes through this time and puts it back in Herdr.
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }], resumed: { name: 'lino', session_id: 's-link', status: 'listening' }, resumedHerdr: LINKED });
		expect(hcomCalls().map((args) => args[0])).toEqual(['kill', 'r']);
		await fromStatus('continue');
		await notice('已繼續切換 lino', 'the continue notice');
		expect(hcomCalls().map((args) => args[0])).toEqual(['kill', 'r', 'r']);
		expect(hcomCalls()[2]).toContain('claude-sonnet-5-6');
		await fixture.refresh(cookie);
		await tab.until(`${pickable('effort')} && document.querySelector(${JSON.stringify(BOX)})?.disabled === false`, 'the page as usual');

		// At work: the parts say to wait for the turn to end.
		fixture.setHcom({ agents: [{ name: 'lino', session_id: 's-link', status: 'active', launch_context: { pane_id: LINKED.pane_id } }] });
		await fixture.refresh(cookie);
		await tab.until(`document.querySelector(${JSON.stringify(part('effort'))})?.title.includes('這一回合做完')`, 'the busy reason');
		expect(await tab.eval(pickable('effort'))).toBe(false);

		// Not linked to hcom: the parts are off and say why.
		await openTab();
		await openAgent('s-plain');
		await tab.until(`!!document.querySelector('.detail [data-agent="s-plain"]') && document.querySelector(${JSON.stringify(part('model'))})?.title.includes('沒有接 HCOM')`, 'the not-linked reason');
		expect(await tab.eval(pickable('model'))).toBe(false);
		expect(await tab.eval(`!!document.querySelector(${JSON.stringify(APPLY)})`)).toBe(false);
	} finally {
		setHerdr(AGENTS);
		rmSync(join(fixture.dir, 'hcom-added.json'), { force: true });
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('an agent still in Herdr whose switch did not stop it offers only continuing or giving up the switch', async () => {
	for (const file of ['hcom-calls.jsonl', 'hcom-added.json', 'board-state/sent-log.jsonl']) rmSync(join(fixture.dir, file), { force: true });
	setLinked({ kill: { exit: 1, stderr: 'no such agent' } });
	await fixture.refresh(cookie);
	try {
		await visit(390, '?agent=s-link');
		await tab.until(pickable('effort'), 'the switch parts');
		await pickSetting('effort', 'low');
		await click(APPLY);
		// The ⚠ is there from the switch's start: its notice says the stop has failed.
		await tab.until(`document.querySelector('.dock')?.innerText.includes('no such agent')`, 'the stop failure');
		await tab.until(`!!document.querySelector(${JSON.stringify(SWITCH_STATUS)})`, 'the unfinished switch');
		await click(SWITCH_STATUS);
		await tab.until(`!!document.querySelector('.dock [data-action="abandon"]') && document.querySelector('.dock .picker .menu').innerText.includes('停止失敗')`, 'what it offers, with why');
		expect(await tab.eval(`!!document.querySelector('.detail [data-action="close"], ${STOP}')`)).toBe(false);
		expect(await tab.eval(`document.querySelector(${JSON.stringify(BOX)}).disabled`)).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);
	} finally {
		setHerdr(AGENTS);
		rmSync(join(fixture.dir, 'board-state/sent-log.jsonl'), { force: true });
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('a Herdr list that cannot be read is reported while the last one stays listed, and the next one read replaces it', async () => {
	await visit(1280);
	await openTab();
	await tab.until(`!!document.querySelector('.inbox [data-agent="s-plain"]')`, 'the agent list');
	// Herdr would list a new agent now, but its list cannot be read.
	setHerdr([...AGENTS, herdrAgent('s-fresh', {})], { fail: { 'agent list': { exit: 1, stderr: 'herdr server not running' } } });
	try {
		await fixture.refresh(cookie);
		await tab.until(`document.querySelector('.dock')?.innerText.includes('herdr server not running')`, 'the notice');
		expect((await screen()).notices).toContain('Herdr 的 Agent 清單讀不到：herdr server not running，「Herdr」分頁沿用上次讀到的清單');
		const list = (await screen()).middle;
		expect(list).toContain('分頁-s-plain');
		expect(list).toContain('分頁-s-other');
		expect(await tab.eval(`!!document.querySelector('.inbox [data-agent="s-fresh"]')`)).toBe(false);
		// An agent kept on the list still opens at its conversation.
		await openAgent('s-plain');
		await tab.until(`document.querySelector('.detail')?.innerText.includes('測試都過了。')`, 'the conversation');

		setHerdr([...AGENTS, herdrAgent('s-fresh', {})]);
		await fixture.refresh(cookie);
		await tab.until(`!document.querySelector('.dock')?.innerText.includes('herdr server not running')`, 'the notice gone');
		await openTab();
		await tab.until(`!!document.querySelector('.inbox [data-agent="s-fresh"]')`, 'the list read again');
		expect(await tab.eval(`!!document.querySelector('.inbox [data-agent="s-plain"]')`)).toBe(true);
	} finally {
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('a conversation not written yet is empty without a notice; one that cannot be read says why, and shows once it can be', async () => {
	const transcript = `document.querySelector('.detail #agent-panel-transcript')?.innerText ?? ''`;
	const fail = join(fixture.dir, 'transcripts', 's-other.fail');
	try {
		await visit(1280, '?agent=s-other');
		await tab.until(`!!document.querySelector('.detail [data-agent="s-other"]')`, 'the agent page');
		await tab.until(`(${transcript}).includes('還沒有對話')`, 'the empty conversation');
		expect((await screen()).notices).not.toContain('對話紀錄讀不到');

		// There, but unreadable: why shows, and the conversation once it can be read.
		writeFileSync(fail, '紀錄檔讀不出來');
		await tab.until(`document.querySelector('.dock')?.innerText.includes('對話紀錄讀不到：紀錄檔讀不出來')`, 'the reason');
		rmSync(fail);
		record('s-other', ['你在嗎', '在。']);
		await tab.until(`(${transcript}).includes('你在嗎')`, 'the conversation');
		expect(await tab.eval(transcript)).not.toContain('對話紀錄讀不到');
	} finally {
		rmSync(fail, { force: true });
		rmSync(join(fixture.dir, 'transcripts', 's-other.jsonl'), { force: true });
	}
}, TEST_MS);

test.skipIf(!CHROME)('while hcom cannot tell whether an agent is linked its page says what is off and still shows its conversation; a list read again restores it', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	fixture.setHcom({ listFail: { exit: 1, stderr: 'hcom down' } });
	setHerdr([...AGENTS, herdrAgent('s-new', { status: 'working' })]);
	record('s-new', ['新的工作', '開始了。']);
	try {
		await fixture.refresh(cookie);
		await visit(1280, '?agent=s-new');
		await tab.until(`document.querySelector('.detail #agent-panel-transcript')?.innerText.includes('開始了。')`, 'the conversation');
		const detail = (await screen()).detail;
		expect(detail).toContain(AGENT_HCOM_UNKNOWN_REASON);
		expect(await partTitle('effort')).toBe(AGENT_HCOM_UNKNOWN_SWITCH_REASON);
		expect(await tab.eval(`document.querySelector(${JSON.stringify(BOX)}).disabled`)).toBe(true);
		expect(await tab.eval(`document.querySelector('.detail [data-action="close"]').disabled`)).toBe(true);
		expect(await tab.eval(`document.querySelector(${JSON.stringify(STOP)}).disabled`)).toBe(false);

		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
		await tab.until(`document.querySelector(${JSON.stringify(BOX)})?.disabled === false`, 'the box on again');
		expect(await tab.eval(`document.querySelector('.detail [data-action="close"]').disabled`)).toBe(false);
		expect((await screen()).detail).not.toContain('HCOM 連線無法確認');
		// Now known not to be linked: the switch says that instead.
		expect(await partTitle('effort')).toBe(AGENT_NOT_LINKED_SWITCH_REASON);
		expect(herdrCalls()).toEqual([]);
	} finally {
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('an interrupt Herdr does not carry out says why, is recorded as failed, and the page stays usable', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	const stderr = JSON.stringify({ error: { code: 'pane_not_found', message: 'pane went away' } });
	setHerdr(AGENTS, { fail: { 'agent send-keys': { exit: 1, stderr } } });
	try {
		await visit(390, '?agent=s-plain');
		await tab.until(`!!document.querySelector('.detail [data-agent="s-plain"]') && !!document.querySelector(${JSON.stringify(STOP)})`, 'the agent page');
		await click(STOP);
		await tab.until(`document.querySelector('.dock')?.innerText.includes('pane went away')`, 'the reason');
		const notices = (await screen()).notices;
		expect(notices).toContain('Herdr 沒有送出 Esc：pane went away');
		expect(notices).not.toContain('已對');

		await click('.detail [data-tab="log"]');
		await tab.until(`!!document.querySelector('.detail #agent-panel-log li[data-action="interrupt"]')`, 'the record');
		const entry = await tab.eval<string>(`document.querySelector('.detail #agent-panel-log li[data-action="interrupt"]').innerText`);
		expect(entry).toContain('✗ Herdr 沒有送出 Esc：pane went away');
		expect(entry).not.toContain('已送出 Esc');

		// Still on its page, and it can be interrupted again or sent text.
		expect((await screen()).detail).toContain('分頁-s-plain');
		expect(await tab.eval(`document.querySelector(${JSON.stringify(STOP)}).disabled`)).toBe(false);
		await type('還在嗎');
		await click(SEND);
		await tab.until(`document.querySelector(${JSON.stringify(BOX)}).value === ''`, 'the box emptied');
		expect(herdrCalls()).toEqual([
			['agent', 'send-keys', 'wA:p-s-plain', 'esc'],
			['agent', 'prompt', 'wA:p-s-plain', '還在嗎']
		]);
		expect(await tab.eval(FITS)).toBe(true);
	} finally {
		setHerdr(AGENTS);
	}
}, TEST_MS);

test.skipIf(!CHROME)('text typed for one agent stays with it: another agent opened meanwhile neither shows nor gets it', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	const shown = (id: string) => `location.search === '?agent=${id}' && !!document.querySelector('.detail [data-agent="${id}"]') && !!document.querySelector(${JSON.stringify(BOX)})`;
	setHerdr(AGENTS, { slowMs: { 'agent prompt': 1_500 } });
	try {
		await visit(1280, '?agent=s-plain');
		await tab.until(shown('s-plain'), 'the agent page');
		await type('只給 plain 的話');
		await openTab();
		await openAgent('s-other');
		await tab.until(shown('s-other'), 'the other agent');
		expect(await boxText()).toBe('');
		// It works: the stop is there, beside the send button.
		expect(await tab.eval(`!!document.querySelector(${JSON.stringify(STOP)})`)).toBe(true);

		// Sent to the other one, which is left before Herdr answers.
		await type('給 other 的話');
		await click(SEND);
		await openTab();
		await openAgent('s-plain');
		await tab.until(shown('s-plain'), 'the first agent again');
		expect(await boxText()).toBe('只給 plain 的話');
		// Herdr answers the send meanwhile: the other one's text, kept until then, goes.
		await tab.until(`!JSON.stringify({ ...localStorage }).includes('給 other 的話')`, "the other agent's send answered");
		expect(herdrCalls()).toEqual([['agent', 'prompt', 'wB:p-s-other', '給 other 的話']]);
		expect(await boxText()).toBe('只給 plain 的話');

		await openTab();
		await openAgent('s-other');
		await tab.until(shown('s-other'), 'the other agent again');
		expect(await boxText()).toBe('');
	} finally {
		setHerdr(AGENTS);
	}
}, TEST_MS);

test.skipIf(!CHROME)('on an agent\'s page a line starting with @name still goes to that controller, apart from the agent\'s own draft', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	rmSync(join(injectDir, 'inject-calls.jsonl'), { force: true });
	await visit(1280, '?agent=s-plain');
	await tab.until(`!!document.querySelector('.detail [data-agent="s-plain"]') && !!document.querySelector(${JSON.stringify(BOX)})`, 'the agent page');
	expect(await tab.eval(`!document.querySelector('.dock .to')`)).toBe(true);
	await type('@lead 給主控的話');
	// Named: the controller is the recipient, with its own model and effort beside the button.
	await tab.until(`!document.querySelector('.dock .to') && document.querySelector('.dock textarea').getAttribute('aria-label').includes('@lead')`, 'the controller as recipient');
	expect(await tab.eval(`!!document.querySelector('.dock [data-action="apply"], .dock [data-pick]')`)).toBe(false);
	await click(SEND);
	await tab.until(`document.querySelector(${JSON.stringify(BOX)}).value === ''`, 'the box emptied');
	const injected = readFileSync(join(injectDir, 'inject-calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	expect(injected[0][0]).toBe('lead');
	expect(injected.flat().some((arg: string) => arg.includes('給主控的話'))).toBe(true);
	// Nothing reached the agent.
	expect(herdrCalls()).toEqual([]);
}, TEST_MS);

test.skipIf(!CHROME)('a card is titled by its tab, then the short hcom name, which goes when the tab name alone does not fit', async () => {
	const wide = { ...herdrAgent('s-wide', { status: 'idle' }) };
	const write = (label: string) =>
		writeFileSync(
			join(fixture.dir, 'herdr.json'),
			JSON.stringify({
				agents: [...AGENTS, wide],
				workspaces: [
					{ workspace_id: 'wA', number: 1, label: 'Alpha' },
					{ workspace_id: 'wB', number: 2, label: 'Beta' }
				],
				tabs: [...AGENTS, wide].map((agent) => ({
					tab_id: agent.tab_id,
					workspace_id: agent.workspace_id,
					label: agent === wide ? label : `分頁-${agent.agent_session.value ?? agent.tab_id}`
				}))
			})
		);
	fixture.setHcom({
		agents: [
			{ name: 'lead', session_id: 's-lead', status: 'active' },
			{ name: 'lat-team-wido', session_id: 's-wide', status: 'listening' }
		]
	});
	const card = `document.querySelector('.inbox [data-agent="s-wide"] .card-name')?.textContent`;
	try {
		write('寬');
		await fixture.refresh(cookie);
		await visit(390);
		await openTab();
		await tab.until(`${card} === '寬·wido'`, 'the tab, then the short hcom name');
		write('一個很長很長很長很長很長很長很長很長很長很長很長很長很長很長的分頁名稱');
		await fixture.refresh(cookie);
		await tab.until(`${card}?.startsWith('一個很長') && !${card}.includes('wido')`, 'the tab name alone');
		expect(await tab.eval(FITS)).toBe(true);
		// Its page names it by the short name, its tab after it.
		await openAgent('s-wide');
		await tab.until(`!!document.querySelector('.detail [data-agent="s-wide"]')`, 'its page');
		expect(await tab.eval(`document.querySelector('.detail h2').innerText`)).toBe('wido');
		expect(await tab.eval(`!document.querySelector('.dock .to')`)).toBe(true);
	} finally {
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('one session open in two panes lists a card for each, and the page keeps working', async () => {
	const again = { ...herdrAgent('s-plain', { status: 'idle', client: 'codex' }), pane_id: 'wA:p-s-plain-again', tab_id: 'wA:t-s-plain-again' };
	try {
		setHerdr([...AGENTS, again]);
		await fixture.refresh(cookie);
		await visit(1280);
		await openTab();
		await tab.until(`document.querySelectorAll('.inbox [data-agent="s-plain"]').length === 2`, 'a card for each pane');
		await openAgent('s-plain');
		await tab.until(`document.querySelector('.detail')?.innerText.includes('測試都過了。')`, 'the conversation');
	} finally {
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('the list tabs stay on one line, and the address names the tab shown', async () => {
	await visit(390);
	await openTab();
	await tab.until(`location.search === '?tab=agents'`, 'the tab in the address');
	const tops = await tab.eval<number[]>(`[...document.querySelectorAll('.middle-tabs button')].map((button) => button.offsetTop)`);
	expect(new Set(tops).size).toBe(1);
	await tab.eval(`document.querySelector('[data-middle="inbox"]').click()`);
	await tab.until(`location.search === ''`, 'the inbox, which the address leaves unsaid');
}, TEST_MS);

test.skipIf(!CHROME)('a record that cannot be read, a request that gets no answer and a record that cannot be written are each said so', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	const sentLog = join(fixture.dir, 'board-state', 'sent-log.jsonl');
	try {
		await visit(1280, '?agent=s-plain');
		await tab.until(`!!document.querySelector('.detail [data-agent="s-plain"]') && !!document.querySelector(${JSON.stringify(BOX)})`, 'the agent page');
		// The board server stops answering this page, as when the network drops.
		await tab.eval(`(() => {
			window.realFetch = window.fetch;
			window.fetch = (input, init) => (String(input).includes('/api/agents/') ? Promise.reject(new TypeError('Failed to fetch')) : window.realFetch(input, init));
		})()`);
		// Its record is read again when it is opened again.
		await openTab();
		await openAgent('s-other');
		await tab.until(`location.search === '?agent=s-other'`, 'the other agent');
		await openAgent('s-plain');
		await tab.until(`location.search === '?agent=s-plain' && !!document.querySelector('.detail [data-agent="s-plain"]')`, 'the agent page again');
		await tab.until(`document.querySelector('.dock')?.innerText.includes('分頁-s-plain 的操作紀錄讀取失敗。')`, 'the record failure');

		await type('有人在嗎');
		await click(SEND);
		await tab.until(`document.querySelector('.dock')?.innerText.includes('沒有收到看板伺服器的回應')`, 'the unknown outcome');
		expect((await screen()).notices).toContain('不確定有沒有執行；再試之前請先看操作紀錄。（文字還在輸入框裡）');
		expect(await boxText()).toBe('有人在嗎');
		expect(herdrCalls()).toEqual([]);

		// Answering again, a send whose record cannot be written says so; its record reads again after.
		await tab.eval(`window.fetch = window.realFetch`);
		appendFileSync(sentLog, '');
		chmodSync(sentLog, 0o400);
		await click(SEND);
		await tab.until(`document.querySelector('.dock')?.innerText.includes('送出紀錄寫入失敗')`, 'the write failure');
		expect(await boxText()).toBe('');
		expect(herdrCalls()).toEqual([['agent', 'prompt', 'wA:p-s-plain', '有人在嗎']]);
		await tab.until(`!document.querySelector('.dock')?.innerText.includes('操作紀錄讀取失敗')`, 'the record read again');
	} finally {
		chmodSync(sentLog, 0o600);
	}
}, TEST_MS);

test.skipIf(!CHROME)('a Codex started with a fixed model offers only its effort and says why; one started with -c model= is not locked, and unread launch arguments say so', async () => {
	const launches: Record<string, unknown> = {
		's-fix': ['--model', 'gpt-6.1-sol'],
		's-fixm': ['-m', 'gpt-6.1-sol'],
		's-oss': ['--oss'],
		's-cfg': ['-c', 'model="gpt-6.1-sol"'],
		's-unk': { unknown: '讀不到 s-unk 的啟動參數' }
	};
	const sessions = Object.keys(launches);
	rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
	writeFileSync(join(fixture.dir, 'launch-args.json'), JSON.stringify(launches));
	setHerdr([...AGENTS, ...sessions.map((session) => herdrAgent(session, { client: 'codex' }))]);
	fixture.setHcom({
		agents: [
			{ name: 'lead', session_id: 's-lead', status: 'active' },
			...sessions.map((session) => ({ name: `x${session}`, session_id: session, status: 'listening', launch_context: { pane_id: `wA:p-${session}` } }))
		]
	});
	const formOf = (id: string) => `!!document.querySelector('.detail [data-agent="${id}"]') && ${pickable('effort')}`;
	const disabled = async (kind: 'model' | 'effort') => !(await tab.eval<boolean>(pickable(kind)));
	try {
		await fixture.refresh(cookie);
		await visit(390, '?agent=s-fix');
		for (const session of sessions) {
			if (session !== 's-fix') {
				await openTab();
				await openAgent(session);
			}
			await tab.until(formOf(session), `${session}'s switch form`);
			const fixed = ['s-fix', 's-fixm', 's-oss'].includes(session);
			expect(await disabled('model')).toBe(fixed);
			expect(await disabled('effort')).toBe(false);
			expect((await partTitle('model')) === AGENT_FIXED_MODEL_REASON).toBe(fixed);
			if (!fixed) {
				// Its model menu says when the launch arguments could not be read.
				await click(part('model'));
				await tab.until(`!!document.querySelector('.dock .picker [role="menuitemradio"]')`, 'the model menu');
				if (session === 's-unk') expect(await pickerText()).toContain(`${LOCK_UNKNOWN_TEXT}：讀不到 s-unk 的啟動參數`);
				else expect(await pickerText()).not.toContain(LOCK_UNKNOWN_TEXT);
				await click(part('model'));
			}
			// The effort alone can still be picked and sent.
			await pickSetting('effort', 'high');
			expect(await tab.eval(`document.querySelector(${JSON.stringify(APPLY)})?.getAttribute('aria-disabled')`)).toBe('false');
			expect(await tab.eval(FITS)).toBe(true);
		}

		// One not linked to hcom has no form, only why.
		await openTab();
		await openAgent('s-plain');
		await tab.until(`!!document.querySelector('.detail [data-agent="s-plain"]') && document.querySelector(${JSON.stringify(part('model'))})?.title === ${JSON.stringify(AGENT_NOT_LINKED_SWITCH_REASON)}`, 'the not-linked reason');
		expect(await tab.eval(pickable('model'))).toBe(false);
		expect(await tab.eval(`!!document.querySelector(${JSON.stringify(APPLY)})`)).toBe(false);
		expect(hcomCalls()).toEqual([]);
	} finally {
		rmSync(join(fixture.dir, 'launch-args.json'), { force: true });
		setHerdr(AGENTS);
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
	}
}, 60_000);

/** A card in the list by its fixture session, keyed by the pane herdrAgent gives it, and its drag handle. */
const CARD = (id: string) => `.inbox [data-card$=":p-${id}"]`;
const GRIP = (id: string) => `${CARD(id)} .grip`;
const RENAME = '.inbox input.rename';
const RENAME_ITEM = '.menu [data-action="rename"]';
const CLOSE_ITEM = '.menu [data-action="close"]';
/** The middle of an element on the screen, or this far from its left edge. */
const point = (selector: string, fromLeft?: number) =>
	tab.eval<{ x: number; y: number }>(
		`(() => { const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: ${fromLeft === undefined ? 'box.left + box.width / 2' : `box.left + ${fromLeft}`}, y: box.top + box.height / 2 }; })()`
	);
/** The sessions of a workspace's cards, in the order the list shows them. */
const cardsOf = (workspace: string) =>
	tab.eval<string[]>(`[...document.querySelectorAll('.inbox [data-workspace="${workspace}"] [data-card]')].map((card) => card.dataset.card.replace(/^.*:p-/, ''))`);
const hasClass = (selector: string, name: string) => tab.eval<boolean>(`!!document.querySelector(${JSON.stringify(selector)})?.classList.contains('${name}')`);

/** Press at `from`, move to `to` in steps, run `meanwhile` while still pressed, then let go: with
 *  the mouse at a wide window, with a finger at a phone's width. */
async function drag(touch: boolean, from: { x: number; y: number }, to: { x: number; y: number }, meanwhile: () => Promise<void> = async () => {}) {
	const at = (step: number) => ({ x: from.x + ((to.x - from.x) * step) / 6, y: from.y + ((to.y - from.y) * step) / 6 });
	if (touch) {
		await tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
		for (let step = 1; step <= 6; step++) await tab.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [at(step)] });
		await meanwhile();
		await tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
	} else {
		await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
		for (let step = 1; step <= 6; step++) await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(step), button: 'left', buttons: 1 });
		await meanwhile();
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1 });
	}
}
const key = async (name: 'Enter' | 'Escape') => {
	const code = { Enter: 13, Escape: 27 }[name];
	for (const type of ['keyDown', 'keyUp']) await tab.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code });
};
/** Open a card's menu: a right click with the mouse, a long press with a finger. It presses where the
 *  card is now, so after a change to the list wait for the page to show that change first. */
async function openMenu(touch: boolean, id: string) {
	const at = await point(CARD(id), 40);
	if (touch) {
		await tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
		// Held until the menu is there, not for a set time: a busy page may take the lift before its own timer.
		await tab.until(`!!document.querySelector('.menu')`, 'the card menu');
		await tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
	} else {
		await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'right', buttons: 2, clickCount: 1 });
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'right', buttons: 0, clickCount: 1 });
	}
	await tab.until(`!!document.querySelector('.menu')`, 'the card menu');
}
async function freshTabs() {
	for (const file of ['herdr-calls.jsonl', 'board-state/sent-log.jsonl']) rmSync(join(fixture.dir, file), { force: true });
	moveFails = null;
	moveDelay = 0;
	setHerdr(AGENTS);
	await fixture.refresh(cookie);
}

/** Write down, every frame from now on, the order `listed` gives and whether a drag is still on. */
const recordFrames = async (listed: string) => {
	await tab.eval(`(() => {
		window.frames_ = [];
		const note = () => {
			window.frames_.push({ dragging: !!document.querySelector('.inbox .dragging'), order: JSON.stringify(${listed}) });
			window.framing_ = requestAnimationFrame(note);
		};
		note();
	})()`);
};
/** The orders shown in the frames since the drag was let go, the same order in a row once. */
async function framesAfterDrop(): Promise<string[]> {
	const frames = await tab.eval<{ dragging: boolean; order: string }[]>(`(cancelAnimationFrame(window.framing_), window.frames_)`);
	const after = frames.slice(frames.findIndex((frame) => frame.dragging)).filter((frame, index, all) => !frame.dragging && all.slice(0, index).some((seen) => seen.dragging));
	return after.map((frame) => frame.order).filter((order, index, all) => order !== all[index - 1]);
}

test.skipIf(!CHROME)('dragging a workspace to the top edge of a long list scrolls it, and the drop counts the scroll', async () => {
	await freshTabs();
	const crowd = Array.from({ length: 30 }, (_, i) => herdrAgent(`s-c${String(i).padStart(2, '0')}`, {}));
	setHerdr([...AGENTS, ...crowd]);
	await fixture.refresh(cookie);
	await visit(1280);
	await openTab();
	const SPACE_GRIP = '.inbox [data-workspace="wB"] .workspace-grip';
	await tab.until(`!!document.querySelector(${JSON.stringify(SPACE_GRIP)})`, 'the crowded list');
	await tab.eval(`document.querySelector('.inbox').scrollTop = 1e6, 0`);
	const from = await point(SPACE_GRIP);
	const edge = await tab.eval<number>(`document.querySelector('.inbox').getBoundingClientRect().top + 4`);
	await drag(false, from, { x: from.x, y: edge }, () => tab.until(`document.querySelector('.inbox').scrollTop === 0`, 'the list scrolled to its top'));
	await notice('已調整工作區順序', 'the move');
	expect(await tab.eval(`document.querySelector('.inbox [data-workspace]').dataset.workspace`)).toBe('wB');
	expect(herdrCalls() as unknown[][]).toEqual([['socket', 'workspace.move', { workspace_id: 'wB', insert_index: 0 }]]);
}, TEST_MS);

for (const width of [1280, 390]) {
	const touch = width < 761;
	test.skipIf(!CHROME)(`${width}px: a card's handle drags its tab within its workspace, showing where it lands; outside it nothing moves`, async () => {
		await freshTabs();
		await visit(width);
		if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
		await openTab();
		await tab.until(`!!document.querySelector(${JSON.stringify(GRIP('s-plain'))})`, 'the handles');
		expect(await cardsOf('wA')).toEqual(['s-lead', 's-plain']);
		// The handle is the card's last thing on the right, and it lets touch drag instead of scroll.
		expect(await tab.eval(`getComputedStyle(document.querySelector(${JSON.stringify(GRIP('s-plain'))})).touchAction`)).toBe('none');

		await drag(touch, await point(GRIP('s-plain')), await point(CARD('s-lead')), async () => {
			expect(await hasClass(CARD('s-plain'), 'dragging')).toBe(true);
			expect(await hasClass(CARD('s-lead'), 'drop-before')).toBe(true);
		});
		await notice('已調整分頁順序', 'the move');
		expect(await cardsOf('wA')).toEqual(['s-plain', 's-lead']);
		expect(herdrCalls() as unknown[][]).toEqual([['socket', 'tab.move', { tab_id: 'wA:t-s-plain', insert_index: 0 }]]);
		// Dragging by the handle does not open the agent.
		expect((await screen()).search).not.toContain('agent=');

		// Into another workspace: marked as no place to drop, and put back without asking Herdr.
		await drag(touch, await point(GRIP('s-lead')), await point(CARD('s-other')), async () => {
			expect(await hasClass(CARD('s-lead'), 'refused')).toBe(true);
			expect(await tab.eval(`document.querySelector('.refuse-tip')?.innerText`)).toBe('不能拖到別的工作區');
		});
		await notice('不能拖到別的工作區', 'the notice');
		expect(await tab.eval(`document.querySelector(${JSON.stringify(CARD('s-lead'))}).style.transform`)).toBe('');
		expect(await tab.eval(`!!document.querySelector('.refuse-tip')`)).toBe(false);
		expect(herdrCalls()).toHaveLength(1);

		// Herdr refuses: its reason shows, and the list keeps Herdr's real order.
		moveFails = 'tab is busy';
		await drag(touch, await point(GRIP('s-lead')), await point(CARD('s-plain')));
		await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('排序失敗：移動分頁失敗：tab is busy')`, 'the failure');
		expect(await cardsOf('wA')).toEqual(['s-plain', 's-lead']);
		expect(herdrCalls()).toHaveLength(2);
		expect(await tab.eval(FITS)).toBe(true);
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: with Herdr slow to answer, a dropped card and a dropped workspace stay where they were dropped; a refusal puts back Herdr's order`, async () => {
		await freshTabs();
		moveDelay = 1500;
		await visit(width);
		if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
		await openTab();
		await tab.until(`!!document.querySelector(${JSON.stringify(GRIP('s-plain'))})`, 'the handles');
		const CARDS = `[...document.querySelectorAll('.inbox [data-workspace="wA"] [data-card]')].map((card) => card.dataset.card.replace(/^.*:p-/, ''))`;
		const SPACES = `[...document.querySelectorAll('.inbox [data-workspace]')].map((group) => group.dataset.workspace)`;
		const HEAD = (id: string) => `.inbox [data-workspace="${id}"]`;

		// A card: from the frame it is let go in, it is shown where it was dropped, and stays there.
		await drag(touch, await point(GRIP('s-plain')), await point(CARD('s-lead')), () => recordFrames(CARDS));
		await notice('已調整分頁順序', 'the move', 10_000);
		expect(await framesAfterDrop()).toEqual(['["s-plain","s-lead"]']);

		// A workspace, the same.
		await drag(touch, await point(`${HEAD('wB')} .workspace-grip`), await point(CARD('s-plain')), () => recordFrames(SPACES));
		await notice('已調整工作區順序', 'the workspace move', 10_000);
		expect(await framesAfterDrop()).toEqual(['["wB","wA"]']);

		// Herdr refuses, slowly: shown where it was dropped until then, then back in Herdr's order, with the reason.
		moveFails = 'tab is busy';
		// At a phone's width Alpha is now low, where the notices so far cover the screen.
		await tab.eval(`document.querySelector(${JSON.stringify(HEAD('wA'))}).scrollIntoView({ block: 'center' })`);
		await drag(touch, await point(GRIP('s-lead')), await point(CARD('s-plain')), () => recordFrames(CARDS));
		await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('排序失敗：移動分頁失敗：tab is busy')`, 'the failure', 10_000);
		await sleep(300);
		expect(await framesAfterDrop()).toEqual(['["s-lead","s-plain"]', '["s-plain","s-lead"]']);
		moveFails = 'workspace is busy';
		await tab.eval(`document.querySelector(${JSON.stringify(HEAD('wA'))}).scrollIntoView({ block: 'center' })`);
		await drag(touch, await point(`${HEAD('wA')} .workspace-grip`), await point(CARD('s-other')), () => recordFrames(SPACES));
		await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('排序失敗：移動工作區失敗：workspace is busy')`, 'the workspace failure', 10_000);
		await sleep(300);
		expect(await framesAfterDrop()).toEqual(['["wA","wB"]', '["wB","wA"]']);

		// The order shown is the one the server now reads from Herdr, not only the one kept from the drops.
		await tab.eval(`window.beforeReload = true`);
		await tab.send('Page.reload');
		await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the board to start again' });
		await tab.until(`JSON.stringify(${CARDS}) === '["s-plain","s-lead"]' && JSON.stringify(${SPACES}) === '["wB","wA"]'`, 'Herdr’s order after a reload');
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: a workspace heading's handle drags the workspace among the others, showing where it lands`, async () => {
		await freshTabs();
		await visit(width);
		if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
		await openTab();
		const HEAD = (id: string) => `.inbox [data-workspace="${id}"]`;
		const WORKSPACE_GRIP = (id: string) => `${HEAD(id)} .workspace-grip`;
		const order = () => tab.eval<string[]>(`[...document.querySelectorAll('.inbox [data-workspace]')].map((group) => group.dataset.workspace)`);
		await tab.until(`!!document.querySelector(${JSON.stringify(WORKSPACE_GRIP('wB'))})`, 'the heading handles');
		expect(await order()).toEqual(['wA', 'wB']);
		expect(await tab.eval(`getComputedStyle(document.querySelector(${JSON.stringify(WORKSPACE_GRIP('wB'))})).touchAction`)).toBe('none');

		await drag(touch, await point(WORKSPACE_GRIP('wB')), await point(CARD('s-lead')), async () => {
			expect(await hasClass(HEAD('wB'), 'dragging')).toBe(true);
			expect(await hasClass(HEAD('wA'), 'drop-before')).toBe(true);
		});
		await notice('已調整工作區順序', 'the move');
		expect(await order()).toEqual(['wB', 'wA']);
		expect(herdrCalls() as unknown[][]).toEqual([['socket', 'workspace.move', { workspace_id: 'wB', insert_index: 0 }]]);
		expect(await tab.eval(`document.querySelector(${JSON.stringify(HEAD('wB'))}).style.transform`)).toBe('');
		// Dragging by the handle does not open an agent.
		expect((await screen()).search).not.toContain('agent=');

		// Dropped on itself: nothing is asked of Herdr.
		const own = await point(WORKSPACE_GRIP('wB'));
		await drag(touch, own, { x: own.x, y: own.y + 4 });
		expect(herdrCalls()).toHaveLength(1);

		// Herdr refuses: its reason shows, and the list keeps Herdr's real order.
		moveFails = 'workspace is busy';
		await drag(touch, await point(WORKSPACE_GRIP('wA')), await point(CARD('s-other')));
		await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('排序失敗：移動工作區失敗：workspace is busy')`, 'the failure');
		expect(await order()).toEqual(['wB', 'wA']);
		expect(await tab.eval(FITS)).toBe(true);
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: dragging a handle to the list's top or bottom edge scrolls it, and the drop counts the scroll`, async () => {
		await freshTabs();
		// A workspace taller than the screen, whose first card has to go after its last.
		const crowd = Array.from({ length: 30 }, (_, i) => herdrAgent(`s-c${String(i).padStart(2, '0')}`, { workspace: 'wC' }));
		setHerdr([...AGENTS, ...crowd]);
		await fixture.refresh(cookie);
		await visit(width);
		if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
		await openTab();
		await tab.until(`!!document.querySelector(${JSON.stringify(GRIP('s-c29'))})`, 'the crowded workspace');
		// Whatever scrolls the list: its own box wide, the page at a phone's width.
		const scrolled = () => tab.eval<number>(`Math.max(document.scrollingElement.scrollTop, document.querySelector('.inbox').scrollTop)`);
		/** Where the list's bottom or top edge is on the screen, the command line aside. */
		const edge = (side: 'top' | 'bottom', inside: number) =>
			tab.eval<number>(`(() => {
				const box = document.querySelector('.inbox').getBoundingClientRect();
				const dock = document.querySelector('.dock').getBoundingClientRect();
				const bottom = Math.min(box.bottom, innerHeight, getComputedStyle(document.querySelector('.dock')).position === 'fixed' ? dock.top : Infinity);
				return ${side === 'top' ? 'Math.max(box.top, 0)' : 'bottom'} ${side === 'top' ? '+' : '-'} ${inside};
			})()`);
		const move = (at: { x: number; y: number }) =>
			touch
				? tab.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [at] })
				: tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at, button: 'left', buttons: 1 });
		const inView = (id: string) =>
			tab.eval<boolean>(`(() => { const box = document.querySelector(${JSON.stringify(CARD(id))}).getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; })()`);

		await tab.eval(`document.querySelector(${JSON.stringify(CARD('s-c00'))}).scrollIntoView({ block: 'center' })`);
		const grip = await point(GRIP('s-c00'));
		const first = await scrolled();
		expect(await inView('s-c29')).toBe(false);
		await drag(touch, grip, { x: grip.x, y: await edge('bottom', 10) }, async () => {
			await tab.until(`Math.max(document.scrollingElement.scrollTop, document.querySelector('.inbox').scrollTop) > ${first}`, 'the list scrolling down');
			await tab.until(`(() => { const box = document.querySelector(${JSON.stringify(CARD('s-c29'))}).getBoundingClientRect(); return box.bottom <= innerHeight; })()`, 'the last card in view');
			// The pointer rests on the last card: the line is drawn under it, and the dragged card follows the pointer.
			const last = await point(CARD('s-c29'));
			await move({ x: grip.x, y: last.y });
			// The pointer may still be in the edge zone: it scrolls on to the end, where it stops.
			let at = -1;
			for (let tries = 0; tries < 50 && (await scrolled()) !== at; tries++) {
				at = await scrolled();
				await sleep(100);
			}
			expect(await scrolled()).toBe(at);
			// Pointing at the last card again: the line is drawn under it, and the dragged card keeps up with the pointer.
			const end = await point(CARD('s-c29'));
			await move({ x: grip.x, y: end.y });
			await tab.until(`!!document.querySelector(${JSON.stringify(CARD('s-c29'))}).classList.contains('drop-after')`, 'the line under the last card');
			expect(Math.abs((await point(GRIP('s-c00'))).y - end.y)).toBeLessThan(30);
		});
		await notice('已調整分頁順序', 'the move');
		const calls = herdrCalls() as unknown[][];
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual(['socket', 'tab.move', { tab_id: 'wC:t-s-c00', insert_index: 30 }]);

		// Back up: the top edge scrolls up, and dropping on the first card puts the dragged one before it.
		const bottomCard = (await cardsOf('wC')).at(-1)!;
		expect(await scrolled()).toBeGreaterThan(0);
		await tab.eval(`document.querySelector(${JSON.stringify(CARD(bottomCard))}).scrollIntoView({ block: 'center' })`);
		const start = await point(GRIP(bottomCard));
		await drag(touch, start, { x: start.x, y: await edge('top', 10) }, async () => {
			// The workspace's first card scrolls into view from above; pointing at it leaves the edge, and the scrolling stops.
			const top = (await cardsOf('wC'))[0];
			const edgeTop = await edge('top', 60);
			await tab.until(`(() => { const box = document.querySelector(${JSON.stringify(CARD(top))}).getBoundingClientRect(); return box.top > ${edgeTop} && box.bottom < innerHeight - 100; })()`, 'the first card coming into view', 15_000);
			const first = await point(CARD(top));
			await move({ x: grip.x, y: first.y });
			await tab.until(`document.querySelector(${JSON.stringify(CARD(top))}).classList.contains('drop-before')`, 'the line over the first card');
		});
		for (let tries = 0; tries < 50 && herdrCalls().length < 2; tries++) await sleep(100);
		expect((herdrCalls() as unknown[][])[1]).toEqual(['socket', 'tab.move', { tab_id: `wC:t-${bottomCard}`, insert_index: 0 }]);

		// Letting go stops the scrolling; a card is taken only once its move is over.
		await tab.until(`!document.querySelector('.inbox .card.busy')`, 'the move to finish');
		// In the middle: nearer the bottom a phone's command line covers it, and the finger would pan the page instead.
		await tab.eval(`document.querySelector(${JSON.stringify(CARD(bottomCard))}).scrollIntoView({ block: 'center' })`);
		const hold = await point(GRIP(bottomCard));
		const before = await scrolled();
		await drag(touch, hold, { x: hold.x, y: await edge('bottom', 10) }, async () => {
			expect(await hasClass(CARD(bottomCard), 'dragging')).toBe(true);
			await tab.until(`Math.max(document.scrollingElement.scrollTop, document.querySelector('.inbox').scrollTop) > ${before}`, 'the list scrolling');
		});
		const rest = await scrolled();
		await sleep(300);
		expect(await scrolled()).toBe(rest);
		expect(await tab.eval(FITS)).toBe(true);
		// That drop moved the tab too: its tab stays in Herdr until the move is over.
		await tab.until(`!document.querySelector('.inbox .card.busy')`, 'the last move to finish');
		for (const call of (herdrCalls() as unknown[][]).slice(2)) expect(call).toMatchObject(['socket', 'tab.move', { tab_id: `wC:t-${bottomCard}` }]);
		setHerdr(AGENTS);
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: ${touch ? 'a long press' : 'a right click'} opens the card's menu, and its 改分頁名稱 renames the tab on the card`, async () => {
		await freshTabs();
		await visit(width);
		if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
		await openTab();
		await tab.until(`!!document.querySelector(${JSON.stringify(CARD('s-plain'))})`, 'the list');
		await openMenu(touch, 's-plain');
		expect(await tab.eval(`[...document.querySelectorAll('.menu button')].map((item) => item.innerText)`)).toEqual(['改分頁名稱', '關閉']);
		// The press that opened it does not open the agent.
		expect((await screen()).search).not.toContain('agent=');
		expect(await tab.eval(FITS)).toBe(true);

		await click(RENAME_ITEM);
		await tab.until(`document.activeElement?.matches(${JSON.stringify(RENAME)})`, 'the name box');
		expect(await tab.eval(`document.querySelector(${JSON.stringify(RENAME)}).value`)).toBe('分頁-s-plain');
		expect(await tab.eval(`!!document.querySelector('.menu')`)).toBe(false);
		// A blank name is not sent; Esc leaves the name as it was.
		await tab.eval(`document.querySelector(${JSON.stringify(RENAME)}).value = '   '`);
		await key('Enter');
		await notice('分頁名稱不能空白', 'the blank notice');
		expect(await tab.eval(`!!document.querySelector(${JSON.stringify(RENAME)})`)).toBe(true);
		await key('Escape');
		await tab.until(`!document.querySelector(${JSON.stringify(RENAME)})`, 'the box gone');
		expect(await tab.eval(`document.querySelector('${CARD('s-plain')} .card-name').innerText`)).toBe('分頁-s-plain');
		// Leaving the box cancels too.
		await openMenu(touch, 's-plain');
		await click(RENAME_ITEM);
		await tab.until(`document.activeElement?.matches(${JSON.stringify(RENAME)})`, 'the name box again');
		await tab.eval(`document.querySelector(${JSON.stringify(RENAME)}).blur()`);
		await tab.until(`!document.querySelector(${JSON.stringify(RENAME)})`, 'the box gone after blur');
		expect(herdrCalls()).toEqual([]);

		await openMenu(touch, 's-plain');
		await click(RENAME_ITEM);
		await tab.until(`document.activeElement?.matches(${JSON.stringify(RENAME)})`, 'the name box once more');
		await tab.eval(`document.querySelector(${JSON.stringify(RENAME)}).value = ' 審查 '`);
		await key('Enter');
		await tab.until(`document.querySelector('${CARD('s-plain')} .card-name')?.innerText === '審查'`, 'the new name');
		expect(herdrCalls()).toEqual([['tab', 'rename', 'wA:t-s-plain', '審查']]);

		// Herdr refuses: its reason shows, and the name stays.
		setHerdr(AGENTS, { fail: { 'tab rename': { exit: 1, stderr: JSON.stringify({ error: { code: 'x', message: 'label refused' } }) } } });
		await fixture.refresh(cookie);
		await tab.until(`document.querySelector('${CARD('s-plain')} .card-name')?.innerText === '分頁-s-plain'`, 'the name Herdr has');
		await openMenu(touch, 's-plain');
		await click(RENAME_ITEM);
		await tab.until(`document.activeElement?.matches(${JSON.stringify(RENAME)})`, 'the name box for the failure');
		await tab.eval(`document.querySelector(${JSON.stringify(RENAME)}).value = '不行'`);
		await key('Enter');
		await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('改名失敗：Herdr 沒有改名：label refused')`, 'the failure');
		expect(await tab.eval(`document.querySelector('${CARD('s-plain')} .card-name').innerText`)).toBe('分頁-s-plain');

		// Both are in the agent's record.
		await openAgent('s-plain');
		await click('.detail [data-tab="log"]');
		await tab.until(`document.querySelectorAll('.detail #agent-panel-log li[data-action="rename"]').length === 2`, 'the record');
		const log = await tab.eval<string>(`document.querySelector('.detail #agent-panel-log').innerText`);
		expect(log).toContain('「分頁-s-plain」改為「審查」');
		expect(log).toContain('label refused');
	}, TEST_MS);
}

const ITEM_STATE = `[...document.querySelectorAll('.menu button')].map((item) => item.innerText + (item.disabled ? ' (off)' : ''))`;

for (const [width, touch] of [
	[1280, false],
	[390, true]
] as const) {
	test.skipIf(!CHROME)(`${width}px: the card menu's 關閉 closes the agent at once, only once however often it is pressed; a refusal says why and the agent stays`, async () => {
		await freshTabs();
		// Slow enough to open the menu again while the close is under way.
		setHerdr(AGENTS, { slowMs: { 'pane close': 3_000 } });
		try {
			await fixture.refresh(cookie);
			await visit(width);
			if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
			await openTab();
			await tab.until(`!!document.querySelector(${JSON.stringify(CARD('s-plain'))})`, 'the list');
			await openMenu(touch, 's-plain');
			expect(await tab.eval(ITEM_STATE)).toEqual(['改分頁名稱', '關閉']);
			expect(await tab.eval(FITS)).toBe(true);
			await shot(tab, `menu-close-${width}`);

			// No confirmation: the menu goes and Herdr is asked at once.
			await click(CLOSE_ITEM);
			expect(await tab.eval(`!!document.querySelector('.menu') || !!document.querySelector('.confirm')`)).toBe(false);
			await openMenu(touch, 's-plain');
			expect(await tab.eval(ITEM_STATE)).toEqual(['改分頁名稱', '關閉中… (off)']);
			await shot(tab, `menu-closing-${width}`);
			await click(CLOSE_ITEM);
			await key('Escape');
			await notice('已關閉 分頁-s-plain', 'the close notice');
			await tab.until(`!document.querySelector(${JSON.stringify(CARD('s-plain'))})`, 'the card gone');
			expect(herdrCalls()).toEqual([['pane', 'close', 'wA:p-s-plain']]);

			// Herdr refuses: its reason shows and the agent stays listed.
			const stderr = JSON.stringify({ error: { code: 'pane_not_found', message: 'pane went away' } });
			setHerdr(AGENTS, { fail: { 'pane close': { exit: 1, stderr } } });
			await fixture.refresh(cookie);
			// s-plain back above it, which moves s-other down: pressed before that, the press would miss it.
			await tab.until(`!!document.querySelector(${JSON.stringify(CARD('s-plain'))})`, 'the list again');
			await openMenu(touch, 's-other');
			await click(CLOSE_ITEM);
			await tab.until(`document.querySelector('.dock .toasts')?.innerText.includes('pane went away')`, 'the reason');
			expect(await tab.eval(`!!document.querySelector(${JSON.stringify(CARD('s-other'))})`)).toBe(true);
			expect(herdrCalls().at(-1)).toEqual(['pane', 'close', 'wB:p-s-other']);
		} finally {
			setHerdr(AGENTS);
			await fixture.refresh(cookie);
		}
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: while hcom cannot tell whether an agent is linked, the card menu's 關閉 is off with the reason beside it; 改分頁名稱 still works`, async () => {
		await freshTabs();
		// One that appeared while hcom's list cannot be read is not known either way.
		fixture.setHcom({ listFail: { exit: 1, stderr: 'hcom down' } });
		setHerdr([...AGENTS, herdrAgent('s-new', { status: 'working' })]);
		try {
			await fixture.refresh(cookie);
			await visit(width);
			if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
			await openTab();
			await tab.until(`!!document.querySelector(${JSON.stringify(CARD('s-new'))})`, 'the list');
			await openMenu(touch, 's-new');
			expect(await tab.eval(ITEM_STATE)).toEqual(['改分頁名稱', '關閉 (off)']);
			expect(await tab.eval(`document.querySelector('.menu [data-note="close"]')?.innerText`)).toBe(AGENT_HCOM_UNKNOWN_REASON);
			// The whole menu, reason included, is inside the window.
			expect(
				await tab.eval(`(() => { const box = document.querySelector('.menu').getBoundingClientRect(); return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight; })()`)
			).toBe(true);
			expect(await tab.eval(FITS)).toBe(true);
			await shot(tab, `menu-close-off-${width}`);
			await click(CLOSE_ITEM);
			await click(RENAME_ITEM);
			await tab.until(`document.activeElement?.matches(${JSON.stringify(RENAME)})`, 'the name box');
			expect(herdrCalls()).toEqual([]);
			await key('Escape');
		} finally {
			fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
			setHerdr(AGENTS);
			await fixture.refresh(cookie);
		}
	}, TEST_MS);
}

/** The edges of the hovered controller's explanation, with the window's height. */
const TIP_EDGES = `(() => { const box = document.querySelector('#agent-tip').getBoundingClientRect(); return { top: box.top, bottom: box.bottom, height: innerHeight }; })()`;

test.skipIf(!CHROME)('a tall explanation stays inside the window at its top and bottom; a short one stays beside its card', async () => {
	const duty = join(fixture.reportsDir, 's-lead.duty.json');
	try {
		await freshTabs();
		await visit(1280);
		await openTab();
		await tab.until(`!!document.querySelector(${JSON.stringify(CARD('s-lead'))})`, 'the list');
		const hover = async (text: string, height: number) => {
			writeFileSync(duty, JSON.stringify({ text, expected: '名冊顯示職責', time: new Date().toISOString() }));
			await fixture.refresh(cookie);
			await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height, deviceScaleFactor: 1, mobile: false });
			await tab.until(`innerHeight === ${height}`, 'the window height');
			await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
			await tab.until(`!document.querySelector('#agent-tip')`, 'no explanation');
			await tab.until(`!!document.querySelector(${JSON.stringify(CARD('s-lead'))})`, 'the card');
			const card = await tab.eval<{ top: number; bottom: number }>(`(() => { const box = document.querySelector(${JSON.stringify(CARD('s-lead'))}).getBoundingClientRect(); return { top: box.top, bottom: box.bottom }; })()`);
			await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...(await point(CARD('s-lead'), 40)) });
			await tab.until(`document.querySelector('#agent-tip')?.innerText.includes(${JSON.stringify(text.split('\n').at(-1))})`, 'the explanation, with this duty');
			await tab.until(`!!document.querySelector('#agent-tip') && document.querySelector('#agent-tip').getBoundingClientRect().height > 0`, 'it drawn');
			return { card, ...(await tab.eval<{ top: number; bottom: number; height: number }>(TIP_EDGES)) };
		};
		const tall = Array.from({ length: 60 }, (_, line) => `第${line}行職責內容`).join('\n');

		// Short: it keeps lining up with the card's top, as before.
		const short = await hover('整理看板名冊', 800);
		expect(short.top).toBeCloseTo(short.card.top, 0);

		// Not taller than the window, yet too low for it: the box moves up and is not cut.
		const medium = Array.from({ length: 38 }, (_, line) => `第${line}行職責內容`).join('\n');
		const moved = await hover(medium, 500);
		expect(moved.card.top + moved.card.bottom).toBeLessThan(moved.height);
		expect(moved.bottom - moved.top).toBeLessThan(moved.height - 16);
		expect(moved.card.top + (moved.bottom - moved.top)).toBeGreaterThan(moved.height - 8);
		expect(moved.top).toBeLessThan(moved.card.top);
		expect(moved.bottom).toBeCloseTo(moved.height - 8, 0);

		// Tall, the card in the upper half: the box would run off the bottom.
		const upper = await hover(tall, 500);
		expect(upper.card.top + upper.card.bottom).toBeLessThan(upper.height);
		expect(upper.top).toBeGreaterThanOrEqual(8 - 0.5);
		expect(upper.bottom).toBeLessThanOrEqual(upper.height - 8 + 0.5);

		// Tall, the card in the lower half: the box would run off the top.
		const lower = await hover(tall, 240);
		expect(lower.card.top + lower.card.bottom).toBeGreaterThan(lower.height);
		expect(lower.top).toBeGreaterThanOrEqual(8 - 0.5);
		expect(lower.bottom).toBeLessThanOrEqual(lower.height - 8 + 0.5);
	} finally {
		rmSync(duty, { force: true });
	}
}, TEST_MS);

for (const width of [1280, 390]) {
	const touch = width < 761;
	test.skipIf(!CHROME)(`${width}px: a controller's card adds its duty to ${touch ? 'its long-press menu' : 'its hover explanation and menu'}; the card itself does not show it`, async () => {
		const duty = join(fixture.reportsDir, 's-lead.duty.json');
		writeFileSync(duty, JSON.stringify({ text: '整理看板名冊', expected: '名冊顯示職責', time: new Date().toISOString() }));
		try {
			await freshTabs();
			await visit(width);
			if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
			await openTab();
			await tab.until(`!!document.querySelector(${JSON.stringify(CARD('s-lead'))})`, 'the list');
			expect(await tab.eval<string>(`document.querySelector(${JSON.stringify(CARD('s-lead'))}).innerText`)).not.toContain('整理看板名冊');
			expect(await tab.eval(`document.querySelector('[data-agent="s-lead"]').hasAttribute('title')`)).toBe(false);

			if (!touch) {
				await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...(await point(CARD('s-lead'), 40)) });
				await tab.until(`document.querySelector('#agent-tip')?.innerText.includes('整理看板名冊')`, "the controller's explanation");
				const tip = await tab.eval<string>(`document.querySelector('#agent-tip').innerText`);
				// Where it is first, then its duty and the result it expects.
				expect(tip.indexOf('分頁 分頁-s-lead')).toBeGreaterThan(-1);
				expect(tip.indexOf('分頁 分頁-s-lead')).toBeLessThan(tip.indexOf('整理看板名冊'));
				expect(tip).toContain('預期結果');
				// An agent that is no controller is explained without a duty.
				await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...(await point(CARD('s-plain'), 40)) });
				await tab.until(`document.querySelector('#agent-tip')?.innerText.includes('分頁-s-plain')`, "the other agent's explanation");
				expect(await tab.eval<string>(`document.querySelector('#agent-tip').innerText`)).not.toContain('預期結果');
			}

			await openMenu(touch, 's-lead');
			expect(await tab.eval<string>(`document.querySelector('.menu').innerText`)).toMatch(/^整理看板名冊\s+預期結果\s*名冊顯示職責/);
			expect(await tab.eval(`[...document.querySelectorAll('.menu button')].map((item) => item.innerText)`)).toEqual(['改分頁名稱', '關閉']);
			expect(await tab.eval(`!!document.querySelector('#agent-tip')`)).toBe(false);
			expect(await tab.eval(FITS)).toBe(true);
		} finally {
			rmSync(duty, { force: true });
		}
	}, TEST_MS);
}

test.skipIf(!CHROME)("a controller's duty links show as new-tab links in the agent list's hover explanation and menu", async () => {
	const duty = join(fixture.reportsDir, 's-lead.duty.json');
	const url = 'https://github.com/ouob-tw/LoopAgentTeams-work/issues/533';
	writeFileSync(duty, JSON.stringify({ text: `修 [#533](${url})`, expected: `看 [#533](${url})`, time: new Date().toISOString() }));
	const linksIn = (box: string) => `[...document.querySelectorAll(${JSON.stringify(box + ' a')})].map((a) => a.innerText + '|' + a.href + '|' + a.target)`;
	try {
		await freshTabs();
		await visit(1280);
		await openTab();
		await tab.until(`!!document.querySelector(${JSON.stringify(CARD('s-lead'))})`, 'the list');
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...(await point(CARD('s-lead'), 40)) });
		await tab.until(`document.querySelector('#agent-tip')?.innerText.includes('預期結果')`, "the controller's explanation");
		expect(await tab.eval(linksIn('#agent-tip'))).toEqual([`#533|${url}|_blank`, `#533|${url}|_blank`]);
		await openMenu(false, 's-lead');
		expect(await tab.eval(linksIn('.menu'))).toEqual([`#533|${url}|_blank`, `#533|${url}|_blank`]);
	} finally {
		rmSync(duty, { force: true });
	}
}, TEST_MS);

test.skipIf(!CHROME)('confirming close on an ended paused agy removes its fallback card and keeps the shell pane', async () => {
	const id = 's-ended-pause';
	const name = 'ended-pause';
	const agy = herdrAgent(id, { client: 'agy' });
	const pausedDir = join(fixture.dir, 'hcom-paused');
	const pause = join(pausedDir, `${id}.json`);
	try {
		setHerdr([...AGENTS, agy]);
		fixture.setHcom({ agents: [{ name, tool: 'antigravity', session_id: id, status: 'listening', launch_context: { pane_id: agy.pane_id } }] });
		expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === id)).toMatchObject({ hcom: 'linked', inHerdr: true });
		mkdirSync(pausedDir, { recursive: true });
		writeFileSync(pause, JSON.stringify({ session_id: id, hcom_name: name, client: 'agy', pane: agy.pane_id, paused_at: new Date().toISOString() }));
		fixture.setHcom({ agents: [] });
		setHerdr(AGENTS, { panes: [{ pane_id: agy.pane_id, tab_id: agy.tab_id, workspace_id: agy.workspace_id, cwd: agy.cwd }] });
		expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === id)).toMatchObject({
			hcom: 'paused', inHerdr: false, pausedUnconfirmed: true
		});
		rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });

		await visit(1280);
		await openTab();
		const card = `.inbox [data-agent="${id}"]`;
		await tab.until(`!!document.querySelector('${card}')`, 'the paused fallback card');
		await openAgent(id);
		await tab.until(`document.querySelector('.detail .controls')?.innerText.includes('通訊仍暫停')`, 'the paused agent page');
		const close = '.detail [data-action="close"]';
		expect(await tab.eval(`document.querySelector('${close}')?.disabled`)).toBe(false);
		await click(close);
		await tab.until(`!!document.querySelector('.detail [data-action="confirm-close"]')`, 'the close confirmation');
		expect(existsSync(pause)).toBe(true);
		await click('.detail [data-action="confirm-close"]');
		expect(await notice(`已關閉 ${name}`, 'the close notice')).toContain('保留 Herdr 原本的窗格');
		await tab.until(`!document.querySelector('${card}')`, 'the paused fallback card to leave');
		expect(existsSync(pause)).toBe(false);
		expect(herdrCalls()).toEqual([]);
	} finally {
		rmSync(pause, { force: true });
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('the pause of the HCOM link shows for a linked agent, its resume for a paused one, neither for one not linked; pausing marks the controller paused', async () => {
	const pausedDir = join(fixture.dir, 'hcom-paused');
	rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
	// Not linked to hcom, but paused from the board earlier.
	mkdirSync(pausedDir, { recursive: true });
	const pausedAt = new Date(Date.now() - 60_000).toISOString();
	writeFileSync(join(pausedDir, 's-plain.json'), JSON.stringify({ session_id: 's-plain', hcom_name: 'plai', client: 'codex', pane: 'wA:p-s-plain', paused_at: pausedAt }));
	try {
		await fixture.refresh(cookie);
		await visit(390, '?agent=s-long');
		await tab.until(`!!document.querySelector('.detail [data-action="close"]')`, 'the page of one not linked');
		expect(await tab.eval(`!!document.querySelector('.detail [data-action="pause"], .detail [data-action="unpause"]')`)).toBe(false);

		await openTab();
		await tab.until(`!!document.querySelector('.inbox [data-agent="s-plain"]')`, 'the agent list');
		expect(await tab.eval<string>(`document.querySelector('.inbox [data-agent="s-plain"]').closest('li, .row, article')?.innerText ?? document.querySelector('.inbox [data-agent="s-plain"]').innerText`)).toContain('暫停通訊');
		await openAgent('s-plain');
		await tab.until(`!!document.querySelector('.detail [data-action="unpause"]')`, 'the paused agent\'s page');
		expect(await tab.eval(`!!document.querySelector('.detail [data-action="pause"]')`)).toBe(false);
		expect((await screen()).detail).toContain('暫停通訊');
		expect((await screen()).detail).not.toContain('沒接 HCOM');
		expect(await tab.eval(FITS)).toBe(true);

		// The linked controller, opened from the Herdr tab: paused at once, its info beside.
		await openTab();
		await openAgent('s-lead');
		await tab.until(`!!document.querySelector('.detail [data-action="pause"]')`, 'the controller\'s page');
		expect(await tab.eval(`!!document.querySelector('.detail [data-action="unpause"]')`)).toBe(false);
		expect(await tab.eval(`!!document.querySelector('.detail [aria-label="暫停通訊說明"]')`)).toBe(true);
		await click('.detail [data-action="pause"]');
		await notice('已暫停 lead 的 HCOM 通訊', 'the pause notice');
		await tab.until(`!!document.querySelector('.detail [data-action="unpause"]')`, 'its resume');
		expect(JSON.parse(readFileSync(join(pausedDir, 's-lead.json'), 'utf8'))).toMatchObject({ hcom_name: 'lead', pane: 'wA:p-s-lead' });
		// Still a controller at work, marked paused, not closed.
		expect((await screen()).detail).toContain('暫停通訊');
		expect((await screen()).detail).not.toContain('已關閉');
	} finally {
		rmSync(pausedDir, { recursive: true, force: true });
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

const OPTIONS = '.dock .cmd button.options';
const MODES = '.dock .popup section[aria-label="權限"]';
const CURRENT = `document.querySelector('${MODES} [aria-current="true"]')?.innerText.replace('✓', '').trim()`;

test.skipIf(!CHROME)('a Claude agent\'s options pop-up shows the mode its screen shows, and a click switches it by Shift+Tab with no confirm', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	const rule = '─'.repeat(40);
	const lines = ['⏵⏵ bypass permissions on (shift+tab to cycle)', '⏵⏵ auto mode on (shift+tab to cycle)', '⏸ manual mode on', '⏵⏵ accept edits on', '⏸ plan mode on'];
	setHerdr(AGENTS, { screens: { 'wB:p-s-long': lines.map((line) => ['Claude Code', rule, '❯ ', rule, `  ${line}`].join('\n')) } });
	try {
		await fixture.refresh(cookie);
		await visit(1280, '?agent=s-long');
		await tab.until(`!!document.querySelector('.dock .pill-slot .picker')`, 'the model picker');
		// No permission pill beside the model any more; the options button holds it.
		expect(await tab.eval(`!!document.querySelector('.dock [data-pick="permission"]')`)).toBe(false);
		expect(await tab.eval(`!!document.querySelector(${JSON.stringify(OPTIONS)})?.getBoundingClientRect().width && !document.querySelector(${JSON.stringify(OPTIONS)}).disabled`)).toBe(true);
		await click(OPTIONS);
		await tab.until(`${CURRENT} === 'bypass permissions'`, 'the mode read off its screen');
		expect(await tab.eval(`document.querySelectorAll('${MODES} button[data-mode]').length`)).toBe(3);
		// No fixed how-to note under the modes.
		expect(await tab.eval(`document.querySelector('${MODES}').innerText.includes('點一下就切換')`)).toBe(false);
		// Only the wake has wake options.
		expect(await tab.eval(`!!document.querySelector('.dock .popup [aria-label="喚醒選項"]')`)).toBe(false);
		// The current mode does nothing.
		await click(`${MODES} [aria-current="true"]`);
		await sleep(300);
		expect(herdrCalls()).toEqual([]);
		await click(`${MODES} button[data-mode="manual"]`);
		expect(await tab.eval(`!!document.querySelector('[data-action="confirm-permission"]')`)).toBe(false);
		await notice('已把 ', 'the switch notice');
		await tab.until(`${CURRENT} === 'manual mode'`, 'the new mode shown in the pop-up');
		expect(herdrCalls()).toEqual([
			['agent', 'send-keys', 'wB:p-s-long', 'shift+tab'],
			['agent', 'send-keys', 'wB:p-s-long', 'shift+tab']
		]);
		expect(await tab.eval(FITS)).toBe(true);
		// A line naming someone else leaves nothing behind the button: the pop-up closes and stays closed.
		await type('@nobody ');
		await tab.until(`!document.querySelector('.dock .popup')`, 'the pop-up closed');
		await type('');
		await sleep(200);
		expect(await tab.eval(`!!document.querySelector('.dock .popup')`)).toBe(false);
	} finally {
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)('a Claude agent whose launch turned bypass permissions off offers it with a note, and a click restarts it at once with it added', async () => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
	const rule = '─'.repeat(40);
	const lines = ['⏵⏵ auto mode on (shift+tab to cycle)', '⏸ manual mode on', '⏵⏵ accept edits on', '⏸ plan mode on'];
	setHerdr(AGENTS, { screens: { 'wB:p-s-long': lines.map((line) => ['Claude Code', rule, '❯ ', rule, `  ${line}`].join('\n')) } });
	const launched = ['--dangerously-skip-permissions', '--settings', '{"permissions":{"disableBypassPermissionsMode":"disable"}}'];
	writeFileSync(join(fixture.dir, 'launch-args.json'), JSON.stringify({ 's-long': launched }));
	fixture.setHcom({
		agents: [
			{ name: 'lead', session_id: 's-lead', status: 'active' },
			{ name: 'lonq', session_id: 's-long', status: 'listening', launch_context: { pane_id: 'wB:p-s-long' }, launch_args: JSON.stringify(launched) }
		]
	});
	try {
		await fixture.refresh(cookie);
		await visit(1280, '?agent=s-long');
		await tab.until(`!!document.querySelector('.dock .pill-slot .picker')`, 'the model picker');
		await click(OPTIONS);
		await tab.until(`${CURRENT} === 'auto mode'`, 'the mode read off its screen');
		const bypass = `${MODES} button[data-mode="bypassPermissions"]`;
		await tab.until(`document.querySelector('${bypass}')?.innerText.includes('會重開')`, 'the restart mark on bypass permissions');
		expect(await tab.eval(`document.querySelector('${bypass}').getAttribute('aria-disabled')`)).toBe('false');
		expect(await tab.eval(`document.querySelector('${MODES}').innerText.includes(${JSON.stringify(BYPASS_RESTART_NOTE)})`)).toBe(true);
		await shot(tab, '1280-permission-bypass-restart');
		await click(bypass);
		// No confirmation: the restart goes at once.
		await notice('已重新啟動 ', 'the restart notice', 15_000);
		expect(hcomCalls()).toEqual([
			['kill', 'lonq'],
			['r', 's-long', '--terminal', 'herdr', '--no-run-here', '--go', '--settings', '{"permissions":{}}']
		]);
		expect(herdrCalls()).toEqual([]);
	} finally {
		rmSync(join(fixture.dir, 'launch-args.json'), { force: true });
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		setHerdr(AGENTS);
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test.skipIf(!CHROME)("390px: a Codex agent that cannot be switched now shows why in its options pop-up, its modes not clickable", async () => {
	await visit(390, '?agent=s-plain');
	await tab.until(`!!document.querySelector(${JSON.stringify(OPTIONS)})?.getBoundingClientRect().width`, 'the options button');
	await click(OPTIONS);
	await tab.until(`document.querySelectorAll('${MODES} button[data-mode]').length === 3`, 'the three Codex modes');
	expect(await tab.eval(`[...document.querySelectorAll('${MODES} button[data-mode]')].map((button) => button.innerText.replace('✓', '').trim())`)).toEqual(['Full Access', 'Approve for me', 'Ask for approval']);
	expect(await tab.eval(`[...document.querySelectorAll('${MODES} button[data-mode]')].every((button) => button.getAttribute('aria-disabled') === 'true')`)).toBe(true);
	// hcom does not list it.
	expect(await tab.eval<string>(`document.querySelector('${MODES} .note.blocked')?.innerText ?? ''`)).toBe(PERMISSION_NOT_LINKED_REASON);
	await click(`${MODES} button[data-mode]:not([aria-current="true"])`);
	await sleep(300);
	expect(await tab.eval(`document.querySelector('.dock .toasts')?.innerText ?? ''`)).not.toContain('切換');
	expect(await tab.eval(FITS)).toBe(true);
}, TEST_MS);

for (const [surface, first] of [['agent', 'latest'], ['agent', 'exact'], ['controller', 'latest'], ['controller', 'exact']]) {
	test.skipIf(!CHROME)(`agy ${surface} page recovers a press on LAN and after a reload (${first} first)`, async () => {
		const agy = { ...LINKED, agent: 'agy' };
		const lead = fixture.bound('lat', 'lead', { session_id: 's-lead' });
		const controller = fixture.bound('lat', 'lino', { session_id: 's-link', client: 'agy' });
		fixture.list(surface === 'controller' ? [lead, controller] : [lead]);
		setHerdr([...AGENTS, agy]);
		fixture.setHcom({ agents: [{ name: 'lino', tool: 'antigravity', session_id: 's-link', status: 'listening', launch_context: { pane_id: agy.pane_id } }] });
		const log = join(fixture.dir, 'board-state/sent-log.jsonl');
		const search = `?${surface}=s-link`;
		const endpoint = surface === 'agent' ? '/api/agents/model' : '/api/model';
		const field = surface === 'agent' ? 'session' : 'controllerId';
		let second: Browser | undefined;
		try {
			await fixture.refresh(cookie);
			await visit(390, search);
			await tab.eval(`(() => {
				Object.defineProperty(crypto, 'randomUUID', { value: undefined });
				const send = window.fetch;
				window.exactRecovery = [];
				window.fetch = (path, init) => {
					if (String(path).startsWith(${JSON.stringify(endpoint + '?')}) && String(path).includes('requestId=')) {
						return send(path, init).then(response => { window.exactRecovery.push([String(path), response.status]); return response; });
					}
					if (path !== ${JSON.stringify(endpoint)} || init?.method !== 'POST') return send(path, init);
					const body = JSON.parse(init.body);
					if (body[${JSON.stringify(field)}] !== 's-link' || body.model !== null || body.effort !== 'medium' ||
						!new RegExp('^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$').test(body.requestId ?? '')) throw Error('Unexpected model switch payload');
					window.press = body;
					return new Promise((_, reject) => { window.dropSwitch = () => reject(new TypeError('Connection lost')); });
				};
			})()`);
			const picker = surface === 'agent' ? part('effort') : '.dock .picker .part:nth-of-type(2)';
			await tab.until(`document.querySelector(${JSON.stringify(picker)})?.getAttribute('aria-disabled') === 'false'`, 'effort picker');
			await click(picker);
			await tab.until(`!!document.querySelector('.dock .picker [role="menuitemradio"]')`, 'the effort menu');
			await tab.eval(`[...document.querySelectorAll('.dock .picker [role="menuitemradio"]')].find(item => item.querySelector('small')?.innerText === 'medium').click()`);
			await click(surface === 'agent' ? APPLY : '.dock button[aria-label^="套用："]');
			await tab.until('!!window.press', 'one valid press without randomUUID');
			const { requestId } = await tab.eval<{ requestId: string }>('window.press');
			const time = new Date().toISOString();
			const entry = { kind: 'switch', id: requestId, requestId, time, controllerId: 's-link', hcomName: 'lino', client: 'agy',
				from: null, to: { model: null, effort: 'medium' }, route: 'restart', state: 'resuming', error: null, pane: agy.pane_id };
			writeFileSync(log, JSON.stringify(entry) + '\n');
			await tab.eval('window.dropSwitch()');
			await tab.until('window.exactRecovery.some(([,code]) => code === 200)', 'the original press reads its real HTTP record');
			const progress = `document.querySelector('.dock')?.innerText.includes('切換中…')`;
			expect(await tab.eval(progress)).toBe(true);

			// The test writes a legacy log to mimic the fake server. Latest lookup distinguishes
			// an active server operation from a log left behind, so emulate live activity until done.
			const recoverAfterReload = (first: string) => `(() => {
				const send = window.fetch;
				const first = ${JSON.stringify(first)};
				const pending = () => Response.json({ state: 'pending', operationId: ${JSON.stringify(requestId)} });
				window.finishedRecovery = [];
				window.fetch = async (path, init) => {
					const response = await send(path, init);
					const url = String(path);
					if (!url.startsWith(${JSON.stringify(endpoint + '?')}) || !response.ok) return response;
					const exact = url.includes('requestId=');
					const { state } = await response.clone().json();
					if (state === 'finished') {
						// The exact lookup comes first in each poll. Lose its completed response
						// to exercise settlement by latest recovery during the same poll.
						if (!window.finishedRecovery.length) {
							if (exact && first === 'latest') throw new TypeError('Connection lost');
							// A poll may have read a pending exact result just before the log changed.
							if (!exact && first === 'exact') return pending();
						}
						window.finishedRecovery.push(exact ? 'exact' : 'latest');
					}
					if (!exact && state === 'missing') return pending();
					return response;
				};
			})()`;
			const recoveryScript = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: recoverAfterReload(first) });
			await tab.eval('window.beforeReload = true');
			await tab.send('Page.navigate', { url: fixture.url + '/' + search });
			await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}`, what: 'the reloaded page' });
			await tab.until(progress, 'the reloaded page discovers the running switch');
			second = await launchChrome({ screen: SCREEN });
			const [name, value] = cookie.split('=');
			await second.tab.send('Network.setCookie', { name, value, url: fixture.url });
			await second.tab.send('Page.addScriptToEvaluateOnNewDocument', { source: recoverAfterReload('latest') });
			await second.tab.navigate(fixture.url + '/' + search);
			await second.tab.boardStarted();
			await second.tab.until(progress, 'another browser discovers the running switch');
			appendFileSync(log, JSON.stringify({ kind: 'switch-step', switchId: entry.id, time: new Date().toISOString(), state: 'done' }) + '\n');
			await second.tab.until(`document.querySelector('.dock .toast')?.innerText.includes('已切換')`, 'another browser sees completion', 8_000);
			await tab.until(`window.finishedRecovery.length >= 3 &&
				window.noticesShown.some(text => text.includes('已切換'))`, 'completion and subsequent reads of the same result', 12_000);
			expect(await tab.eval('window.finishedRecovery.slice(0, 3)')).toEqual([first, 'latest', 'latest']);
			expect(await tab.eval("window.noticesShown.filter(text => text.includes('已切換'))")).toHaveLength(1);
			expect(await tab.eval('sessionStorage.getItem("agy-unresolved-switches")')).toBeNull();
			expect(await tab.eval(progress)).toBe(false);
			expect(await second.tab.eval(progress)).toBe(false);
			await tab.send('Page.removeScriptToEvaluateOnNewDocument', recoveryScript);
			await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
				const original = window.fetch;
				window.fetch = async (path, init) => {
					const response = await original(path, init);
					if (String(path).includes('recovery=1') && (await response.clone().json()).state === 'finished') window.reloadedSwitches = (window.reloadedSwitches ?? 0) + 1;
					return response;
				};
			` });
			await tab.eval('window.beforeReload = true');
			await tab.send('Page.navigate', { url: fixture.url + '/' + search });
			await tab.boardStarted({ started: `!window.beforeReload && ${BOARD_STARTED}` });
			await tab.until(`window.reloadedSwitches >= 2`, 'the same stored result after another reload');
			expect(await tab.eval('window.noticesShown')).toEqual([]);
		} finally {
			await second?.close();
			rmSync(log, { force: true });
			fixture.list([lead]);
			setHerdr(AGENTS);
			fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
			await fixture.refresh(cookie);
		}
	}, 35_000);
}


test.skipIf(!CHROME)('a latest result settles only the matching local agy press, even if other reads are lost', async () => {
	const agy = { ...LINKED, agent: 'agy' };
	setHerdr([...AGENTS, agy]);
	fixture.setHcom({ agents: [{ name: 'lino', tool: 'antigravity', session_id: 's-link', status: 'listening', launch_context: { pane_id: agy.pane_id } }] });
	const log = join(fixture.dir, 'board-state/sent-log.jsonl');
	try {
		await fixture.refresh(cookie);
		await visit(390, '?agent=s-link');
		await tab.eval(`(() => {
			const send = window.fetch;
			window.fetch = async (path, init) => {
				if (path === '/api/agents/model' && init?.method === 'POST') {
					const body = JSON.parse(init.body);
					if (body.session !== 's-link' || body.model !== null || body.effort !== 'medium' ||
						!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(body.requestId)) throw Error('Unexpected switch payload');
					window.requestId = body.requestId;
					return new Promise((_, reject) => {
						window.dropSwitch = () => reject(new TypeError('Connection lost'));
						init.signal.addEventListener('abort', window.dropSwitch, { once: true });
					});
				}
				if (String(path).includes('requestId=') || (window.offline && String(path).includes('recovery=1'))) throw new TypeError('Connection lost');
				const response = await send(path, init);
				if (String(path).includes('recovery=1')) window.latest = await response.clone().json();
				return response;
			};
		})()`);
		await tab.until(pickable('effort'), 'effort picker');
		await pickSetting('effort', 'medium');
		await click(APPLY);
		await tab.until('!!window.requestId', 'the held POST');
		const requestId = await tab.eval<string>('window.requestId');
		const completed = (press: string, effort: string) => {
			const operationId = crypto.randomUUID();
			const time = new Date().toISOString();
			const choice = { model: null, effort };
			const entry = { kind: 'switch', id: operationId, time, controllerId: 's-link', hcomName: 'lino', client: 'agy',
				from: null, to: choice, route: 'restart', state: 'done', error: null, pane: agy.pane_id };
			return { operationId, lines: [
				{ kind: 'switch-request', id: press, session: 's-link', operationId, choice, time },
				entry,
				{ kind: 'switch-request-result', id: operationId, time, result: { status: 200, body: { ok: true, entry, operationId, reason: null, abandon: null, logError: null } } }
			].map((line) => JSON.stringify(line)).join('\n') + '\n' };
		};
		const other = completed(crypto.randomUUID(), 'low');
		writeFileSync(log, other.lines);
		await tab.until(`window.latest?.answer?.operationId === ${JSON.stringify(other.operationId)}`, 'another press finished');
		expect(await tab.eval(`document.querySelector('.dock')?.innerText.includes('切換中…') && !window.noticesShown.length`)).toBe(true);

		const own = completed(requestId, 'medium');
		appendFileSync(log, own.lines);
		await tab.until(`window.latest?.answer?.operationId === ${JSON.stringify(own.operationId)}`, 'the actual local press finished');
		await tab.eval('window.offline = true; window.dropSwitch()');
		await tab.until(`window.noticesShown.some(text => text.includes('已切換'))`, 'the known success survives the connection loss', 15_000);
		expect(await tab.eval(`window.noticesShown.length === 1 && !document.querySelector('.dock')?.innerText.includes('切換中…')`)).toBe(true);
	} finally {
		rmSync(log, { force: true });
		setHerdr(AGENTS);
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
	}
}, 35_000);


test.skipIf(!CHROME)('abandoning a switch in another tab preserves a staged choice', async () => {
	const agy = { ...LINKED, agent: 'agy' };
	setHerdr([...AGENTS, agy]);
	fixture.setHcom({ agents: [{ name: 'lino', tool: 'antigravity', session_id: 's-link', status: 'listening', launch_context: { pane_id: agy.pane_id } }] });
	const path = join(fixture.dir, 'board-state/sent-log.jsonl');
	try {
		await fixture.refresh(cookie);
		await visit(390, '?agent=s-link');
		await tab.until(pickable('effort'), 'the picker');
		await pickSetting('effort', 'medium');
		await tab.until(`!!document.querySelector(${JSON.stringify(APPLY)})`, 'the staged choice');
		const id = crypto.randomUUID();
		const operationId = crypto.randomUUID();
		const time = new Date().toISOString();
		const session = 's-link';
		const choice = { model: null, effort: 'medium' };
		const entry = { kind: 'switch', id: operationId, time, controllerId: session, hcomName: 'lino', client: 'agy',
			from: null, to: choice, route: 'restart', state: 'agy-disconnected', error: 'draft', pane: agy.pane_id };
		const lines = [
			{ kind: 'switch-request', id, operationId, time, session, choice },
			entry,
			{ kind: 'switch-request-result', id: operationId, time, result: { status: 409, body: { ok: false, operationId, entry, reason: 'draft', abandon: null, logError: null } } },
			{ kind: 'switch-step', switchId: operationId, state: 'abandoned', time }
		];
		writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
		await notice('已放棄', 'the abandonment notice', 6500);
		expect(await tab.eval(`!!document.querySelector(${JSON.stringify(APPLY)})`)).toBe(true);
	} finally {
		rmSync(path, { force: true });
		setHerdr(AGENTS);
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
	}
}, 30_000);

const switchSurfaces = [
	{ surface: 'agent', width: 390 },
	{ surface: 'agent', width: 1280 },
	{ surface: 'controller', width: 390 },
	{ surface: 'controller', width: 1280 }
];
for (const { surface, width } of switchSurfaces) {
	test.skipIf(!CHROME)(`${width}px: agy ${surface} Continue clears the applied choice and the resolved warning`, async () => {
		const agy = { ...LINKED, agent: 'agy' };
		const onController = surface === 'controller';
		const lead = fixture.bound('lat', 'lead', { session_id: 's-lead' });
		if (onController) fixture.list([lead, fixture.bound('lat', 'lino', { session_id: 's-link', client: 'agy' })]);
		const endpoint = onController ? '/api/model' : '/api/agents/model';
		const effort = onController ? '.dock .picker .part:nth-of-type(2)' : part('effort');
		const model = onController ? '.dock .picker .part:nth-of-type(1)' : part('model');
		const apply = onController ? '.dock button[aria-label^="套用："]' : APPLY;
		const status = '.dock button[aria-label="模型切換需要處理"]';
		const selectable = `document.querySelector(${JSON.stringify(effort)})?.getAttribute('aria-disabled') === 'false'`;
		setHerdr([...AGENTS, agy]);
		fixture.setHcom({ agents: [{ name: 'lino', tool: 'antigravity', session_id: 's-link', status: 'listening', launch_context: { pane_id: agy.pane_id } }] });
		const log = join(fixture.dir, 'board-state/sent-log.jsonl');
		const refusal = 'QA: a draft blocked the original exit';
		try {
			await fixture.refresh(cookie);
			await visit(width, `?${surface}=s-link`);
			await tab.eval(`(() => {
				const send = window.fetch;
				window.switchPresses = 0;
				window.fetch = (url, init) => {
					if (url !== ${JSON.stringify(endpoint)} || init?.method !== 'POST') return send(url, init);
					window.switchPresses++;
					window.press = JSON.parse(init.body);
					return new Promise(resolve => { window.answerPress = answer => resolve(Response.json(answer)); });
				};
			})()`);
			const pick = async (selector: string, value: string) => {
				await click(selector);
				await tab.until("!!document.querySelector('.dock [role=menuitemradio]')", 'picker options');
				await tab.eval(`[...document.querySelectorAll('.dock [role=menuitemradio]')].find(item => (item.querySelector('small')?.innerText ?? item.innerText.trim()) === ${JSON.stringify(value)}).click()`);
			};
			await tab.until(selectable, 'effort options');
			await pick(effort, 'medium');
			// The first press hits an earlier open switch. Its continuation applies only the effort.
			if (onController) await pick(model, 'gemini-4-carbon');
			const button = `document.querySelector(${JSON.stringify(apply)})`;
			expect(await tab.eval(`${button}.title.includes('agy 會重新啟動')`)).toBe(true);
			await shot(tab, `single-press-agy-${surface}-${width}-staged`);
			await tab.eval(`{ const button = ${button}; button.click(); button.click(); }`);
			await tab.until("window.press?.effort === 'medium'", 'the first press');
			expect(await tab.eval(`${button}.disabled && window.switchPresses === 1 && !document.querySelector('.dock [aria-label="確認切換"]')`)).toBe(true);
			await shot(tab, `single-press-agy-${surface}-${width}-sending`);
			const id = await tab.eval<string>('window.press.requestId');
			const open = { kind: 'switch', id, requestId: id, time: new Date().toISOString(), controllerId: 's-link',
				hcomName: 'lino', client: 'agy', route: 'restart', state: 'agy-disconnected', error: refusal,
				from: null, to: { model: null, effort: 'medium' }, pane: agy.pane_id };
			writeFileSync(log, JSON.stringify(open) + '\n');
			await tab.eval(`window.answerPress(${JSON.stringify({ ok: false, reason: refusal, operationId: id, entry: { ...open, open: true } })})`);
			await fixture.refresh(cookie);
			await notice(refusal, 'the refusal');
			await tab.until(`!!document.querySelector(${JSON.stringify(status)})`, 'unfinished switch');
			await click(status);
			await tab.until(`document.querySelector('.dock [aria-label="模型切換"]')?.innerText.includes('繼續切換')`, 'the recovery actions');
			await shot(tab, `single-press-agy-${surface}-${width}-recovery`);
			await tab.eval("[...document.querySelectorAll('.dock button')].find(button => button.innerText.trim() === '繼續切換').click()");
			await tab.until('window.press?.effort === null', 'the continuation');
			expect(await tab.eval('window.switchPresses')).toBe(2);
			const continued = await tab.eval<string>('window.press.requestId');
			const done = { ...open, state: 'done', error: null };
			writeFileSync(log, JSON.stringify(done) + '\n');
			await tab.eval(`window.answerPress(${JSON.stringify({ ok: true, reason: null, operationId: continued, entry: { ...done, open: false } })})`);
			await fixture.refresh(cookie);
			await notice(onController ? '已切換' : '已繼續切換', 'the successful continuation');
			await tab.until(`${selectable} && !document.querySelector(${JSON.stringify(status)})`, 'the picker reopened and warning is gone');
			expect(await tab.eval(`document.querySelector(${JSON.stringify(effort)}).classList.contains('picked')`)).toBe(false);
			expect(await tab.eval(`!!document.querySelector(${JSON.stringify(apply)})`)).toBe(onController);
			if (onController) expect(await tab.eval(`document.querySelector(${JSON.stringify(model)}).classList.contains('picked')`)).toBe(true);
			expect(await tab.eval(`!document.querySelector('.dock .toasts').innerText.includes(${JSON.stringify(refusal)})`)).toBe(true);
		} finally {
			rmSync(log, { force: true });
			if (onController) fixture.list([lead]);
			setHerdr(AGENTS);
			fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
			await fixture.refresh(cookie);
		}
	}, 35_000);
}

test.skipIf(!CHROME)('a restored missing agy press gives one notice without blocking the picker', async () => {
	const agy = { ...LINKED, agent: 'agy' };
	setHerdr([...AGENTS, agy]);
	fixture.setHcom({ agents: [{ name: 'lino', tool: 'antigravity', session_id: 's-link', status: 'listening', launch_context: { pane_id: agy.pane_id } }] });
	const log = join(fixture.dir, 'board-state/sent-log.jsonl');
	const text = '無法確認上次切換結果，請查看目前設定。';
	try {
		await fixture.refresh(cookie);
		await visit(390, '?agent=s-link');
		await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
			window.lookedUpPresses = [];
			const send = window.fetch;
			window.fetch = (url, init) => {
				if (String(url).includes('requestId=')) window.lookedUpPresses.push(new URL(url, location.href).searchParams.get('requestId'));
				return send(url, init);
			};
		` });
		await tab.eval(`(() => {
			const send = window.fetch;
			window.fetch = (url, init) => {
				if (url !== '/api/agents/model' || init?.method !== 'POST') return send(url, init);
				window.lostPress = JSON.parse(init.body).requestId;
				return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
			};
		})()`);
		await tab.until(pickable('effort'), 'effort options');
		await pickSetting('effort', 'medium');
		await click(APPLY);
		await tab.until('!!window.lostPress', 'the press lost before reaching the board');
		const press = await tab.eval<string>('window.lostPress');
		const completed = (effort: string) => {
			const id = crypto.randomUUID();
			const operationId = crypto.randomUUID();
			const time = new Date().toISOString();
			const choice = { model: null, effort };
			const entry = { kind: 'switch', id: operationId, time, controllerId: 's-link', hcomName: 'lino', client: 'agy',
				from: null, to: choice, route: 'restart', state: 'done', error: null, pane: agy.pane_id };
			return [
				{ kind: 'switch-request', id, session: 's-link', operationId, choice, time },
				entry,
				{ kind: 'switch-request-result', id: operationId, time,
					result: { status: 200, body: { ok: true, reason: null, entry, operationId, abandon: null, logError: null } } }
			].map((line) => JSON.stringify(line)).join('\n') + '\n';
		};
		// Another device applied Low while this page's Medium request never reached the board.
		writeFileSync(log, completed('low'));
		await tab.navigate(fixture.url + '/?agent=s-link');
		await tab.boardStarted();
		await tab.until(`window.lookedUpPresses?.includes(${JSON.stringify(press)})`, 'the exact lookup after navigation');
		await tab.until(pickable('effort'), 'an enabled picker during the lookup', 6_000);
		expect(await tab.eval("document.querySelector('.dock').innerText.includes('切換中…')")).toBe(false);
		await tab.until(`document.querySelector(${JSON.stringify(part('effort'))})?.title.includes('low')`, 'the other result updates the shown setting');
		await notice(text, 'one plain result notice', 18_000);
		expect(await tab.eval("window.noticesShown.some(text => text.includes('已切換'))")).toBe(false);
		expect(await tab.eval(`document.querySelector('.dock [data-kind=info]')?.innerText.includes(${JSON.stringify(text)})`)).toBe(true);
		await shot(tab, 'agy-restored-press-unconfirmed');
		appendFileSync(log, completed('high'));
		await notice('已切換為 H', 'a later watched completion identifies its applied setting');
		rmSync(log, { force: true });
		await tab.navigate(fixture.url + '/?agent=s-link');
		await tab.boardStarted();
		await tab.until(pickable('effort'), 'the picker after a second navigation');
		expect(await tab.eval('window.lookedUpPresses')).toEqual([]);
		expect(await tab.eval('window.noticesShown')).toEqual([]);
	} finally {
		rmSync(log, { force: true });
		setHerdr(AGENTS);
		fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'active' }] });
		await fixture.refresh(cookie);
	}
}, 35_000);
