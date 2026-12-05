// 「我說過的話」 in a real browser (headless Chrome over its DevTools protocol, on the built board
// with fake data): nothing of it shows until a mouse is over the long upright bar at the window's right edge
// (1280px) or a finger presses it (390px); open, it sits flush right beside the bar's handle with no times and
// no overlay, and stays steady while the mouse moves around its boundary. The grip at the right end
// of the list's title row drags bar and list at once and its place is kept in localStorage; holding
// the bar itself drags nothing. A pick scrolls to the
// message and marks it, loading earlier parts first. LAT_BOARD_SHOTS names a folder for frames.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { NODE, sleep, startFixture, type Fixture } from '../harness.ts';
import { CHROME, holdRequests, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';

const BLOCK = '[data-block="my-messages"]';
const BAR = '[data-block="my-messages-bar"]';
const KEY = 'lat-board-my-messages-bar';
const ROWS = `${BLOCK} li button`;
const SHOWN = `getComputedStyle(document.querySelector('${BLOCK}')).display !== 'none'`;
const CHIP = '.chip';
const SCREEN = `({ search: location.search, list: document.querySelector('${BLOCK}')?.innerText ?? '', transcript: document.querySelector('[data-block="transcript"]')?.innerText.slice(0, 400) ?? '' })`;
/** Nothing on the page reaches past the window's width, so nothing scrolls sideways. */
const FITS = `document.documentElement.scrollWidth <= window.innerWidth`;
/** The message with this `seq` as the conversation shows it. */
const said = (seq: number) => `document.querySelector('[data-block="transcript"] li[data-seq="${seq}"]')`;
const inView = (seq: number) => `(() => { const r = ${said(seq)}?.getBoundingClientRect(); return !!r && r.top >= 0 && r.bottom <= window.innerHeight; })()`;

let fixture: Fixture;
/** Where the fake for `hcom term inject` writes; the board's default is the real one. */
let injectDir: string | undefined;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let luna: ReturnType<Fixture['bound']>;

const line = (kind: string, text: string, time = '2026-11-13T09:00:00.000Z') => JSON.stringify({ kind, time, text }) + '\n';
const tool = () => JSON.stringify({ kind: 'tool', time: null, name: 'hcom', label: '收到 HCOM', detail: '通知', error: false }) + '\n';
/** What the user said, the controller's reply and a notice between them: three items for each message. */
const user = (index: number) => `提問 ${index} 第一行`;
const long = '很長的一句話'.repeat(40);
function conversation(count: number): string {
	return Array.from({ length: count }, (_, index) =>
		line('user', index === 3 ? `${long}\n第二行不列出` : `${user(index)}\n第二行不列出`, `2026-11-13T09:${String(index % 60).padStart(2, '0')}:00.000Z`) + tool() + line('assistant', `回覆 ${index}。`.repeat(8))
	).join('');
}
const seqOf = (index: number) => index * 3;

for (const width of [1280, 375]) test.skipIf(!CHROME)(`${width}px: an equal-count rewind updates my messages while open and after closing/reopening`, async () => {
	const agent = fixture.bound('alpha', `rewind-list-${width}`, { client: 'codex' });
	fixture.list([...fixture.listed(), agent]);
	const record = join(fixture.dir, 'transcripts', `${agent.session_id}.jsonl`);
	const write = (revision: string, prompt: string) => {
		recordOf(agent.session_id, line('user', prompt) + line('assistant', `回答：${prompt}`));
		writeFileSync(`${record}.revision`, revision);
		// The record watch catches this write with its updated revision sidecar already available.
		writeFileSync(record, line('user', prompt) + line('assistant', `回答：${prompt}`));
	};
	write('original', '撤回的提問');
	await fixture.refresh(cookie);
	await visit(width, `/?controller=${agent.session_id}`);
	const openList = () => width < 761 ? tapBar() : openByEdge();
	await openList();
	await tab.until(`document.querySelector('${ROWS} .line')?.textContent === '撤回的提問'`, 'original prompt in my messages');
	write('edited', '改寫的提問');
	await tab.until(`document.querySelector('[data-block="transcript"]')?.textContent.includes('改寫的提問')`, 'rewritten main dialogue');
	await tab.until(`document.querySelector('${ROWS} .line')?.textContent === '改寫的提問'`, 'rewritten open my messages', 5_000);
	expect(await rows()).toEqual(['改寫的提問']);
	await shot(tab, `my-messages-rewind-${width}-open`);
	if (width < 761) await tab.swipe(20, 100, 0, { steps: 1, ms: 50 });
	else await mouse(20, 100);
	await tab.until(`!(${SHOWN})`, 'my messages closed');
	write('edited-again', '再次改寫的提問');
	await tab.until(`document.querySelector('[data-block="transcript"]')?.textContent.includes('再次改寫的提問')`, 'second rewritten dialogue');
	await openList();
	await tab.until(`document.querySelector('${ROWS} .line')?.textContent === '再次改寫的提問'`, 'fresh my messages after reopening', 5_000);
	expect(await rows()).toEqual(['再次改寫的提問']);
	await shot(tab, `my-messages-rewind-${width}-reopened`);
	// A shared old pagination job can answer a new request with its old snapshot.
	await tab.eval(`(() => {
		window.__staleDelivered = false; window.__withdrawnShown = [];
		const check = () => { if (document.querySelector('${BLOCK}')?.textContent.includes('撤回的提問')) window.__withdrawnShown.push(true); };
		new MutationObserver(check).observe(document.querySelector('${BLOCK}'), { childList: true, subtree: true, characterData: true });
		const originalFetch = window.fetch;
		window.fetch = async (...args) => {
			const response = await originalFetch(...args);
			if (!String(args[0]).includes('/transcript/mine') || window.__staleDelivered) return response;
			window.__staleDelivered = true;
			return new Response(JSON.stringify({ ok: true, complete: false, revision: 'original', messages: [{ seq: 0, time: null, line: '撤回的提問' }] }), { headers: { 'content-type': 'application/json' } });
		};
	})()`);
	write('after-blocked-job', '分頁後的正確提問');
	await tab.until(`document.querySelector('${ROWS} .line')?.textContent === '分頁後的正確提問'`, 'old revision snapshot refused and new list received', 5_000);
	expect(await tab.eval('window.__staleDelivered')).toBe(true);
	expect(await tab.eval('window.__withdrawnShown')).toEqual([]);
}, TEST_MS);

function recordOf(session: string, text: string) {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), text);
}
function setHerdr(agents: { session: string }[]) {
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: agents.map(({ session }) => ({
				agent: 'codex',
				agent_session: { kind: 'id', value: session },
				agent_status: 'idle',
				cwd: `/home/someone/projects/${session}`,
				pane_id: `wA:p-${session}`,
				tab_id: `wA:t-${session}`,
				workspace_id: 'wA'
			})),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: agents.map(({ session }) => ({ tab_id: `wA:t-${session}`, workspace_id: 'wA', label: `分頁-${session}` }))
		})
	);
}

beforeAll(async () => {
	if (!CHROME) return;
	injectDir = mkdtempSync(join(tmpdir(), 'my-messages-inject-'));
	fixture = await startFixture({ env: { LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-inject.mjs'), injectDir]) } });
	cookie = await fixture.login('my-messages');
	luna = fixture.bound('alpha', 'luna', { client: 'codex' });
	fixture.list([luna]);
	recordOf(luna.session_id, conversation(130));
	recordOf('s-agent', conversation(130));
	recordOf('s-short', conversation(4));
	recordOf('s-one', conversation(1));
	// Said a lot long ago, only replies since: the newest pages hold none of it.
	recordOf('s-sparse', Array.from({ length: 100 }, (_, index) => line('user', `早先 ${index}`)).join('') + Array.from({ length: 120 }, (_, index) => line('assistant', `回覆 ${index}`)).join(''));
	setHerdr([{ session: 's-agent' }, { session: 's-short' }, { session: 's-one' }, { session: 's-sparse' }]);
	await fixture.refresh(cookie);
}, 30_000);
afterEach(async () => {
	await browser?.close();
	browser = undefined;
	heldScript = undefined;
});
afterAll(async () => {
	await fixture?.cleanup();
	if (injectDir) rmSync(injectDir, { recursive: true, force: true });
});

/** A new Chrome, logged in, on the board at `path` `width` wide. */
async function visit(width: number, path = `/?controller=${luna.session_id}`, height = 800, args: string[] = [], touch = width < 761) {
	await browser?.close();
	browser = await launchChrome({ screen: SCREEN, args });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: touch });
	if (touch) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
	await tab.navigate(fixture.url + path);
	await tab.until(`!!document.querySelector('[data-block="transcript"] li.said')`, 'the conversation');
	// The bar has moved left of a scrollbar the page has by now: it is where it stays.
	await sleep(300);
}
const rows = () => tab.eval<string[]>(`[...document.querySelectorAll('${ROWS} .line')].map((span) => span.textContent)`);
const click = (selector: string) => tab.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
const rowOf = (seq: number) => `${ROWS}[data-seq="${seq}"]`;
const mouse = (x: number, y: number) => tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, pointerType: 'mouse' });
const barBox = () => tab.eval<{ left: number; right: number; top: number; bottom: number; x: number; y: number }>(`(() => { const r = document.querySelector('${BAR}').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
/** The mouse over the long bar: the list comes up. */
async function openByEdge(..._size: number[]) {
	const bar = await barBox();
	await mouse(bar.x, bar.y);
	await tab.until(SHOWN, 'the list shown');
}
/** A tap with a finger on the bar. */
async function tapBar() {
	const bar = await barBox();
	await tab.swipe(bar.x, bar.y, 0, { steps: 1, ms: 50 });
}
/** How a finger puts down, moves and lifts (or the browser cancels), with the size of its contact. */
const finger = {
	down: (x: number, y: number, radius = 1) => tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, radiusX: radius, radiusY: radius, force: 1 }] }),
	move: (x: number, y: number, radius = 1) => tab.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, radiusX: radius, radiusY: radius, force: 1 }] }),
	up: () => tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
	cancel: () => tab.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
};
interface Point {
	x: number;
	y: number;
	id: number;
}
/** Several touch points at once: all of those down, for a start, or none, for an end or a cancel. */
const touches = (type: string, points: Point[]) => tab.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((point) => ({ ...point, radiusX: 8, radiusY: 8, force: 1 })) });
/** A picture of the bar's handle alone: what is beside it in the area is the conversation. */
const handlePicture = async (bar: { right: number; top: number; bottom: number }) =>
	((await tab.send('Page.captureScreenshot', { format: 'png', clip: { x: bar.right - 12, y: bar.top, width: 12, height: bar.bottom - bar.top, scale: 1 } })) as { data: string }).data;
/** Two frames drawn: what a press changed shows. */
const drawn = () => tab.eval(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
/** From now on: whether the latest press went to the bar, each change of the list between open and closed,
 *  clicks, menus the page did not stop, and where the conversation is scrolled to. */
const WATCH = `(() => {
	const list = document.querySelector('${BLOCK}');
	window.__flips = [];
	window.__clicks = 0;
	window.__menus = 0;
	let shown = ${SHOWN};
	new MutationObserver(() => { if (shown !== ${SHOWN}) window.__flips.push((shown = !shown)); }).observe(list, { attributes: true, attributeFilter: ['class'] });
	addEventListener('pointerdown', (event) => (window.__onBar = !!event.target.closest('${BAR}')), true);
	addEventListener('click', () => window.__clicks++, true);
	addEventListener('contextmenu', (event) => { if (!event.defaultPrevented) window.__menus++; });
})()`;
/** The copy buttons away: the browser gives a touch outside the area near one to it before the bar, and these presses are on text. */
const HIDE_COPY = `document.head.append(Object.assign(document.createElement('style'), { textContent: '.copy { visibility: hidden }' }))`;
/** The list closed with Escape, or opened with the keyboard, whatever a press left it as. */
async function setOpen(open: boolean) {
	if ((await tab.eval<boolean>(SHOWN)) === open) return;
	if (open) await tab.eval(`document.querySelector('${BAR}').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
	else await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
	await tab.until(`${SHOWN} === ${open}`, open ? 'the list open' : 'the list closed');
	await drawn();
}
const WATCHED = `({ flips: window.__flips, clicks: window.__clicks, menus: window.__menus, selected: getSelection().toString(), picked: !!document.querySelector('${CHIP}, [data-block="transcript"] li.flashed') || !!document.activeElement?.closest('${BLOCK}'), scrolled: [scrollY, document.querySelector('.detail').scrollTop] })`;
/** From now on every rendering step with the list open adds a layout read to `window.__reads`: the list's
 *  right edge and the handle's left edge, read inside that step just before paint. They are layout values, not
 *  pictures of what was painted. A probe resized in each step's requestAnimationFrame makes a ResizeObserver
 *  call back in that step; made after the page's own observers, it is called after the component has applied
 *  its width. `window.__calls` keeps the step of every call. In the first step with the list `opening` runs
 *  before the read and `after` follows it. */
const recordReads = (opening = '', after = '') => `(() => {
	const list = document.querySelector('${BLOCK}');
	const bar = document.querySelector('${BAR}');
	window.__stop?.();
	const probe = document.createElement('div');
	probe.style.cssText = 'position: fixed; left: 0; top: 0; width: 1px; height: 1px; visibility: hidden; pointer-events: none';
	document.body.append(probe);
	window.__steps = 0;
	window.__calls = [];
	window.__reads = [];
	window.__errors = [];
	const failed = (event) => window.__errors.push(event.message);
	addEventListener('error', failed);
	let opened = false;
	const observer = new ResizeObserver(() => {
		window.__calls.push(window.__steps);
		if (getComputedStyle(list).display === 'none') return;
		const first = !opened;
		opened = true;
		if (first) { ${opening} }
		window.__reads.push({ step: window.__steps, held: !window.__resumed, listRight: list.getBoundingClientRect().right, barLeft: bar.getBoundingClientRect().right - 12 });
		if (first) { ${after} }
	});
	observer.observe(probe);
	let next = requestAnimationFrame(function step() {
		probe.style.width = (++window.__steps % 2) + 1 + 'px';
		next = requestAnimationFrame(step);
	});
	window.__stop = () => {
		cancelAnimationFrame(next);
		observer.disconnect();
		removeEventListener('error', failed);
		probe.remove();
	};
})()`;
interface Read {
	step: number;
	/** Whether the script had yet to be stopped and go on (only `watchOpening` ends this). */
	held: boolean;
	listRight: number;
	barLeft: number;
}
/** The reads since `recordReads`, once there are `least`, after checking that every rendering step was read
 *  exactly once and, from the first with the list, none is missing from them. */
async function readsSoFar(least: number) {
	await tab.until(`window.__reads.length >= ${least}`, `${least} reads with the list open`);
	const { steps, calls, reads, errors } = await tab.eval<{ steps: number; calls: number[]; reads: Read[]; errors: string[] }>(`({ steps: window.__steps, calls: window.__calls, reads: window.__reads, errors: window.__errors })`);
	expect(errors).toEqual([]);
	expect(calls).toEqual(Array.from({ length: steps }, (_, index) => index + 1));
	expect(reads.map((read) => read.step)).toEqual(reads.map((_, index) => reads[0].step + index));
	return reads;
}
/** The edges read in the first step with the list open since `recordReads`. */
async function firstRead() {
	const [{ listRight, barLeft }] = await readsSoFar(1);
	return { listRight, barLeft };
}
const GRIP = `${BLOCK} .grip`;
const gripBox = () => tab.eval<{ left: number; right: number; top: number; bottom: number; x: number; y: number }>(`(() => { const r = document.querySelector('${GRIP}').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
/** The list opened by the mouse over the bar, the grip pressed at once and moved so the bar's centre ends at `y`; left pressed when `release` is false. */
async function dragBar(y: number, { release = true } = {}) {
	if (!(await tab.eval(SHOWN))) await openByEdge();
	await tab.until(`!!document.querySelector('${ROWS}')`, 'the rows');
	await sleep(100);
	const bar = await barBox();
	const grip = await gripBox();
	const to = grip.y + (y - bar.y);
	await mouse(grip.x, grip.y);
	await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: grip.x, y: grip.y, button: 'left', buttons: 1, clickCount: 1 });
	for (let step = 1; step <= 5; step++) await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x, y: grip.y + ((to - grip.y) * step) / 5, button: 'left', buttons: 1 });
	if (release) await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: grip.x, y: to, button: 'left', clickCount: 1 });
	return to;
}
const stored = () => tab.eval<string | null>(`localStorage.getItem('${KEY}')`);
/** The width of the vertical scrollbar at the window's right edge, whichever element scrolls there. */
const scrollbarWidth = () => tab.eval<number>(`(() => { let el = document.elementFromPoint(innerWidth - 1, innerHeight / 2); while (el && el !== document.documentElement) { const w = el.offsetWidth - el.clientWidth; if (w > 4 && el.scrollHeight > el.clientHeight) return w; el = el.parentElement; } return innerWidth - document.documentElement.clientWidth; })()`);
/** The retry button is what a real pointer hits at its centre, not a toast or bar over it. */
const retryReachable = () => tab.eval<boolean>(`(() => { const b = document.querySelector('${CHIP} .retry'); const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return hit === b || b.contains(hit); })()`);
const boxOf = () => tab.eval<{ left: number; right: number; top: number; bottom: number }>(`(() => { const r = document.querySelector('${BLOCK}').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })()`);

const PAGES = [
	['a controller', () => `/?controller=${luna.session_id}`],
	['an agent', () => '/?agent=s-agent']
] as const;

for (const [page, path] of PAGES) {
	test.skipIf(!CHROME)(`1440px, ${page}: nothing shows at rest; the bar brings up a centred list of first lines without times`, async () => {
		await visit(1440, path(), 900);
		// At rest: no list, no button, no overlay anywhere on the right.
		expect(await tab.eval(`!(${SHOWN})`)).toBe(true);
		expect(await tab.eval(`document.querySelectorAll('${BLOCK} button, .opener, .backdrop').length`)).toBe(0);
		expect(await tab.eval(`document.elementFromPoint(1430, 450)?.closest('[data-block="transcript"]') !== null || document.elementFromPoint(1430, 450)?.closest('${BLOCK}') === null`)).toBe(true);
		await shot(tab, `my-messages-1440-${page.replace(' ', '-')}-closed`);

		await openByEdge(1440, 900);
		await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'every message of the conversation listed');
		const listed = await rows();
		expect(listed[0]).toBe(user(129));
		expect(listed.at(-1)).toBe(user(0));
		expect(listed.some((text) => text.includes('回覆') || text.includes('HCOM') || text.includes('第二行'))).toBe(false);
		// No times, and the long first line is cut to the row's width.
		expect(await tab.eval(`!document.querySelector('${BLOCK} time')`)).toBe(true);
		const cut = await tab.eval<boolean>(`(() => { const span = document.querySelector('${rowOf(seqOf(3))} .line'); return span.scrollWidth > span.clientWidth && getComputedStyle(span).textOverflow === 'ellipsis'; })()`);
		expect(cut).toBe(true);
		// Beside the bar, centred, at most the window tall, no animation, no overlay; the page still shows.
		const box = await boxOf();
		// Beside the bar, which is flush right or just left of the scrollbar there.
		const bar = await scrollbarWidth();
		const bb = await barBox();
		expect(bb.right).toBe(1440 - bar);
		expect(bb.bottom - bb.top).toBeGreaterThan(bb.right - bb.left);
		expect(Math.abs(bb.y - 450)).toBeLessThanOrEqual(1);
		expect(box.right).toBe(bb.left);
		expect(Math.abs((box.top + box.bottom) / 2 - 450)).toBeLessThanOrEqual(1);
		expect(box.bottom - box.top).toBeLessThanOrEqual(900);
		expect(await tab.eval(`getComputedStyle(document.querySelector('${BLOCK}')).animationName === 'none' && getComputedStyle(document.querySelector('${BLOCK}')).transitionDuration === '0s'`)).toBe(true);
		expect(await tab.eval(`!document.querySelector('.backdrop') && document.elementFromPoint(300, 450)?.closest('${BLOCK}') === null`)).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);
		expect(tab.errors).toEqual([]);
		await shot(tab, `my-messages-1440-${page.replace(' ', '-')}-open`);
	}, 60_000);

	test.skipIf(!CHROME)(`1280px, ${page}: a loaded message is scrolled to and marked for a moment`, async () => {
		await visit(1280, path());
		await openByEdge();
		await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the list');
		// 40 messages are loaded of the 130: one of the newest few, scrolled out of view first.
		await tab.eval(`document.querySelector('.detail').scrollTo(0, document.querySelector('.detail').scrollHeight)`);
		await sleep(300);
		await click(rowOf(seqOf(125)));
		await tab.until(`!(${SHOWN})`, 'the list closed by the pick');
		await tab.until(`${said(seqOf(125))}?.classList.contains('flashed')`, 'the message marked');
		expect(await tab.eval(inView(seqOf(125)))).toBe(true);
		await shot(tab, `my-messages-1280-${page.replace(' ', '-')}-picked`);
		await tab.until(`!${said(seqOf(125))}.classList.contains('flashed')`, 'the mark gone', 6_000);
	}, 60_000);

	test.skipIf(!CHROME)(`1280px, ${page}: a message not loaded yet is loaded for, then scrolled to and marked`, async () => {
		await visit(1280, path());
		await openByEdge();
		await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the list');
		expect(await tab.eval(`!!${said(seqOf(2))}`)).toBe(false);
		await click(rowOf(seqOf(2)));
		await tab.until(`${said(seqOf(2))}?.classList.contains('flashed')`, 'the old message marked', 20_000);
		expect(await tab.eval(inView(seqOf(2)))).toBe(true);
		await shot(tab, `my-messages-1280-${page.replace(' ', '-')}-old-picked`);
	}, 60_000);
}

test.skipIf(!CHROME)('1280px: moving around the boundary never makes the list open and close by turns', async () => {
	await visit(1280);
	await tab.eval(`window.__flips = []; new MutationObserver(() => window.__flips.push(${SHOWN})).observe(document.querySelector('${BLOCK}'), { attributes: true, attributeFilter: ['class'] })`);
	// Short of the bar, and at the edge but not at its height: nothing opens.
	for (const [x, y] of [[1200, 400], [1150, 400], [1278, 100], [1278, 700], [1279, 330], [1279, 470]]) {
		await mouse(x, y);
		await sleep(30);
		expect([x, y, await tab.eval(SHOWN)]).toEqual([x, y, false]);
	}
	await sleep(100);
	expect(await tab.eval(`!(${SHOWN})`)).toBe(true);
	await openByEdge();
	const box = await boxOf();
	// Inside the list, then through its margin (24px), up to the margin's last pixel: stays open.
	const inside: [number, number][] = [
		[1279, 400], [1279, 100], [box.left + 30, 400], [box.left + 1, box.top + 10], [box.left - 20, 400], [box.left - 24, 400],
		[box.left - 24, box.top - 24], [box.left, box.top - 24], [box.left, box.bottom + 24], [1279, 100]
	];
	for (const [x, y] of inside) {
		await mouse(x, Math.max(0, Math.min(799, y)));
		expect(await tab.eval(SHOWN)).toBe(true);
	}
	// Jittering across the margin's inner side many times: still one open and no close.
	for (let n = 0; n < 40; n++) await mouse(box.left - 20 + (n % 2) * 8, 400);
	expect(await tab.eval(SHOWN)).toBe(true);
	// Past the margin: closes at once, and does not come back until the edge is reached again.
	await mouse(box.left - 25, 400);
	expect(await tab.eval(`!(${SHOWN})`)).toBe(true);
	for (let n = 0; n < 20; n++) await mouse(box.left - 60 + (n % 2) * 20, 400);
	expect(await tab.eval(`!(${SHOWN})`)).toBe(true);
	// The only changes were one open and one close.
	expect(await tab.eval<boolean[]>('window.__flips')).toEqual([true, false]);
	await openByEdge();
	await mouse(300, 400);
	expect(await tab.eval(`!(${SHOWN})`)).toBe(true);
}, 60_000);

test.skipIf(!CHROME)('1440px: a classic scrollbar stays usable: the list sits left of it and dragging it scrolls', async () => {
	await visit(1440, undefined, 900);
	const bar = await scrollbarWidth();
	expect(bar).toBeGreaterThan(5);
	// The scrolling area under the edge, scrolled to the top first.
	const scroller = `(() => { let el = document.elementFromPoint(innerWidth - 1, innerHeight / 2); while (el && !(el.scrollHeight > el.clientHeight && el.offsetWidth - el.clientWidth > 4)) el = el.parentElement; return el; })()`;
	await tab.eval(`${scroller}.scrollTo(0, 0)`);
	// A button held while arriving at the edge is a drag: the list stays closed.
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1000, y: 450 });
	await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 1000, y: 450, button: 'left', buttons: 1, clickCount: 1 });
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1438, y: 450, button: 'left', buttons: 1 });
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1438, y: 450, button: 'left', clickCount: 1 });
	expect(await tab.eval(`!(${SHOWN})`)).toBe(true);
	// Hovering the bar opens the list; the bar sits left of the scrollbar and the list left of the bar: the scrollbar is not covered.
	await openByEdge(1440, 900);
	const box = await boxOf();
	expect((await barBox()).right).toBe(1440 - bar);
	expect(box.right).toBe((await barBox()).left);
	expect(await tab.eval(`document.elementFromPoint(1440 - ${bar / 2}, 450)?.closest('${BLOCK}') === null`)).toBe(true);
	// Along the scrollbar's inner strip the list stays open as well.
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1440 - bar + 1, y: 450 });
	expect(await tab.eval(SHOWN)).toBe(true);
	// Dragging the scrollbar thumb scrolls the conversation, and the list does not close or block it.
	const top = await tab.eval<number>(`${scroller}.scrollTop`);
	const x = 1440 - bar / 2;
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: 60 });
	await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y: 60, button: 'left', buttons: 1, clickCount: 1 });
	for (let y = 60; y <= 400; y += 40) await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: 400, button: 'left', clickCount: 1 });
	expect(await tab.eval<number>(`${scroller}.scrollTop`)).toBeGreaterThan(top);
	expect(await tab.eval(SHOWN)).toBe(true);
	await shot(tab, 'my-messages-1440-scrollbar-open');
}, 60_000);

test.skipIf(!CHROME)('1280px: a tall list is as high as the window and scrolls inside; a short one is only as high as its rows', async () => {
	await visit(1280, undefined, 600);
	await openByEdge(1280, 600);
	await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the list');
	const tall = await boxOf();
	expect(tall.top).toBeGreaterThanOrEqual(0);
	expect(tall.bottom).toBeLessThanOrEqual(600);
	expect(tall.bottom - tall.top).toBeGreaterThan(590);
	expect(await tab.eval(`(() => { const ul = document.querySelector('${BLOCK} ul'); return ul.scrollHeight > ul.clientHeight; })()`)).toBe(true);
	// Rows are at least 44px, in the regular weight.
	expect(await tab.eval(`document.querySelector('${ROWS}').getBoundingClientRect().height >= 44 && getComputedStyle(document.querySelector('${ROWS}')).fontWeight === '400'`)).toBe(true);

	const few = fixture.bound('alpha', 'few', { client: 'codex' });
	fixture.list([luna, few]);
	recordOf(few.session_id, conversation(3));
	await fixture.refresh(cookie);
	await visit(1280, `/?controller=${few.session_id}`);
	await openByEdge();
	await tab.until(`document.querySelectorAll('${ROWS}').length === 3`, 'the three rows');
	const short = await boxOf();
	expect(short.bottom - short.top).toBeLessThan(300);
	expect(Math.abs((short.top + short.bottom) / 2 - 400)).toBeLessThanOrEqual(1);
	fixture.list([luna]);
	await fixture.refresh(cookie);
}, 60_000);

test.skipIf(!CHROME)('1280px: what the user says next is at the top of the open list within 5 seconds', async () => {
	await visit(1280);
	await openByEdge();
	await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the list');
	const record = join(fixture.dir, 'transcripts', `${luna.session_id}.jsonl`);
	const before = Date.now();
	appendFileSync(record, line('user', '新說的一句話\n第二行'));
	await tab.until(`document.querySelector('${ROWS} .line')?.textContent === '新說的一句話'`, 'the new message at the top', 5_000);
	expect(Date.now() - before).toBeLessThan(5_000);
	// Put back for the tests after this one.
	recordOf(luna.session_id, conversation(130));
}, TEST_MS);

test.skipIf(!CHROME)('1440px: earlier parts that cannot be loaded say why at the edge, and the retry goes on to the message', async () => {
	await visit(1440, undefined, 900);
	await openByEdge(1440, 900);
	await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the list');
	const fail = join(fixture.dir, 'transcripts', `${luna.session_id}.fail`);
	writeFileSync(fail, '紀錄暫時讀不到');
	try {
		await click(rowOf(seqOf(1)));
		await tab.until(`!(${SHOWN}) && document.querySelector('${CHIP}')?.innerText.includes('紀錄暫時讀不到')`, 'the reason shown', 15_000);
		expect(await tab.eval(`!!document.querySelector('${CHIP} .retry')`)).toBe(true);
		await sleep(2_000);
		expect(await retryReachable()).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, 'my-messages-1440-failed');
	} finally {
		rmSync(fail, { force: true });
	}
	await tab.pointerClick(`${CHIP} .retry`);
	await tab.until(`${said(seqOf(1))}?.classList.contains('flashed')`, 'the message after the retry', 20_000);
	expect(await tab.eval(`!document.querySelector('${CHIP}')`)).toBe(true);
}, 60_000);

test.skipIf(!CHROME)('1280px: a conversation of thousands of texts lists within a second and reaches its oldest message', async () => {
	const big = fixture.bound('alpha', 'big', { client: 'codex' });
	fixture.list([luna, big]);
	recordOf(big.session_id, conversation(800));
	await fixture.refresh(cookie);
	await visit(1280, `/?controller=${big.session_id}`);
	await tab.eval(`window.__gaps = 0; let last = performance.now(); setInterval(() => { const now = performance.now(); window.__gaps = Math.max(window.__gaps, now - last); last = now; }, 50)`);
	const opened = await tab.eval<number>(`performance.now()`);
	await openByEdge();
	await tab.until(`document.querySelectorAll('${ROWS}').length > 0`, 'the list showing', 1_000);
	expect((await tab.eval<number>(`performance.now()`)) - opened).toBeLessThan(1_000);
	await tab.until(`document.querySelectorAll('${ROWS}').length === 800`, 'the whole list', 30_000);

	await click(rowOf(seqOf(0)));
	await tab.until(`${said(seqOf(0))}?.classList.contains('flashed')`, 'the oldest message marked', 60_000);
	expect(await tab.eval(inView(seqOf(0)))).toBe(true);
	// The page kept answering while it loaded and listed.
	expect(await tab.eval<number>('window.__gaps')).toBeLessThan(1_500);
	fixture.list([luna]);
	await fixture.refresh(cookie);
}, 120_000);

for (const [page, path] of PAGES) {
	test.skipIf(!CHROME)(`390px, ${page}: no button at rest; a press on the bar brings up the list, one beside it at the edge does not, a pick closes it and jumps`, async () => {
		await visit(390, path());
		expect(await tab.eval(`!(${SHOWN}) && document.querySelectorAll('${BLOCK} button, .opener, .backdrop').length === 0`)).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `my-messages-390-${page.replace(' ', '-')}-closed`);
		// A swipe left that starts on the bar opens the list as the finger goes down (#789); one that starts at
		// the edge above or below it, or a tap there, brings up nothing.
		await tab.swipe(388, 400, -150);
		expect(await tab.eval(SHOWN)).toBe(true);
		await setOpen(false);
		await tab.swipe(388, 100, -150);
		await tab.swipe(388, 600, -20);
		await tab.swipe(388, 100, 0, { steps: 1, ms: 50 });
		expect(await tab.eval(`!(${SHOWN})`)).toBe(true);
		const bar = await barBox();
		expect(bar.right).toBe(390);
		expect(bar.right - bar.left).toBe(30);

		await tab.eval(recordReads());
		await tapBar();
		expect(await firstRead()).toEqual({ listRight: bar.right - 12, barLeft: bar.right - 12 });
		await tab.until(`${SHOWN} && document.querySelectorAll('${ROWS}').length === 130`, 'the list');
		const box = await boxOf();
		expect(box.right).toBe(bar.right - 12);
		expect(box.left).toBeGreaterThan(30);
		expect(Math.abs((box.top + box.bottom) / 2 - 400)).toBeLessThanOrEqual(1);
		expect(await tab.eval(`!document.querySelector('${BLOCK} time') && !document.querySelector('.backdrop')`)).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `my-messages-390-${page.replace(' ', '-')}-open`);

		await click(rowOf(seqOf(2)));
		await tab.until(`!(${SHOWN})`, 'the list closed');
		await tab.until(`${said(seqOf(2))}?.classList.contains('flashed')`, 'the message marked', 20_000);
		expect(await tab.eval(inView(seqOf(2)))).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);
		expect(tab.errors).toEqual([]);
		await shot(tab, `my-messages-390-${page.replace(' ', '-')}-picked`);
	}, 90_000);
}

// #789: the user asked for a larger area than #652's 22px, with the same 12px handle and no protection against accidental touches.
test.skipIf(!CHROME)('390px: the bar is 30px wide to a finger, open or closed, and drawn 12px wide; a press 29px left of the right edge opens the list, flush against the handle; the point 31px left is not the bar', async () => {
	await visit(390);
	const bar = await barBox();
	expect(bar.right - bar.left).toBe(30);
	expect(await tab.eval(`getComputedStyle(document.querySelector('${BAR}'), '::after').width`)).toBe('12px');
	await tab.eval(recordReads());
	// What is under the point: 29px in is the bar, 31px in is not. A touch there can still be given to it by the browser.
	const onBar = (inset: number) => tab.eval<boolean>(`!!document.elementFromPoint(${bar.right - inset}, ${bar.y})?.closest('${BAR}')`);
	expect([await onBar(29), await onBar(31)]).toEqual([true, false]);
	await tab.swipe(bar.right - 29, bar.y, 0, { steps: 1, ms: 50 });
	await tab.until(`${SHOWN}`, 'the list opened by a press 29px in');
	expect(await firstRead()).toEqual({ listRight: bar.right - 12, barLeft: bar.right - 12 });
	expect((await boxOf()).right).toBe(bar.right - 12);
	expect(await barBox()).toEqual(bar);
}, 60_000);

// #789: the browser gives the bar touches that land left of it. Each one it gives the bar toggles the list, and
// any other leaves the bar as it was drawn.
for (const width of [360, 390, 820]) {
	test.skipIf(!CHROME)(`${width}px, touch: a press at every px from 12px left of the area to the edge, of any size, toggles the list or leaves the bar as drawn; a second one in the area closes it and picks nothing`, async () => {
		await visit(width, undefined, 800, [], true);
		expect(await tab.eval(`matchMedia('(pointer: coarse)').matches`)).toBe(true);
		const bar = await barBox();
		const area = bar.right - 30;
		await tab.eval(HIDE_COPY);
		const picture = () => handlePicture(bar);
		await tab.eval(WATCH);
		await drawn();
		const atRest = await picture();
		const before = await tab.eval<{ scrolled: number[] }>(WATCHED);
		const wrong: object[] = [];
		let beside = 0;
		for (const radius of [1, 8, 12, 20]) {
			for (let x = area - 12; x < bar.right; x++) {
				await tab.eval(`window.__flips.length = 0; window.__onBar = null; window.__clicks = 0`);
				await finger.down(x, bar.y, radius);
				await drawn();
				const onBar = await tab.eval<boolean>('window.__onBar');
				const shown = await tab.eval<boolean>(SHOWN);
				if (shown !== onBar || (x >= area && !shown)) wrong.push({ radius, x: x - area, onBar, shown });
				if (!shown) {
					// Nothing else lights the bar. An emulated touch never draws the browser's own highlight: the
					// test of the bar's styles below stands for that.
					await sleep(150);
					if ((await picture()) !== atRest) wrong.push({ radius, x: x - area, lit: true });
				}
				await finger.up();
				await drawn();
				if (x < area) {
					if (onBar) beside++;
				} else {
					await finger.down(x, bar.y, radius);
					await finger.up();
					await drawn();
					const flips = await tab.eval<boolean[]>('window.__flips');
					const clicks = await tab.eval<number>('window.__clicks');
					if (flips.join() !== 'true,false' || clicks) wrong.push({ radius, x: x - area, flips, clicks });
				}
				await setOpen(false);
			}
		}
		expect(wrong).toEqual([]);
		// Some touches beside the area were the bar's, or nothing here was at risk.
		expect(beside).toBeGreaterThan(0);
		expect(await tab.eval(WATCHED)).toMatchObject({ menus: 0, selected: '', picked: false, scrolled: before.scrolled });
		expect(tab.errors).toEqual([]);
	}, 180_000);
}

// #789: the user's recording: the bar lit up and no list came. The browser gave the bar the press and the page
// dropped it. An emulated touch never draws the highlight (nor sets :hover), so this checks what led to it: a press
// the bar gets opens the list, and the browser may not draw its own highlight on the bar.
test.skipIf(!CHROME)('360px: a press just left of the old 22px that the browser gives the bar opens the list, and the bar has no tap highlight', async () => {
	await visit(360);
	await tab.eval(HIDE_COPY);
	await tab.eval(WATCH);
	const bar = await barBox();
	const given: object[] = [];
	for (const radius of [8, 12, 20]) {
		for (const inset of [24, 27, 30]) {
			await setOpen(false);
			await tab.eval(`window.__onBar = null`);
			await finger.down(bar.right - inset, bar.y, radius);
			await sleep(150);
			await finger.up();
			await sleep(100);
			given.push({ radius, inset, ...(await tab.eval<object>(`({ onBar: window.__onBar, open: ${SHOWN} })`)) });
		}
	}
	// No style of the bar depends on :hover, which a touch can leave on.
	expect(await tab.eval(`[...document.styleSheets].flatMap(function all(from) { return [...from.cssRules].flatMap((rule) => [rule, ...(rule.cssRules ? all(rule) : [])]); }).filter((rule) => rule.selectorText?.split(',').some((one) => one.includes(':hover') && document.querySelector('${BAR}').matches(one.replaceAll(':hover', '').replace(/::?(before|after)/g, '').trim() || 'none'))).map((rule) => rule.selectorText)`)).toEqual([]);
	expect({ given, highlight: await tab.eval(`getComputedStyle(document.querySelector('${BAR}')).webkitTapHighlightColor`) }).toEqual({
		given: [8, 12, 20].flatMap((radius) => [24, 27, 30].map((inset) => ({ radius, inset, onBar: true, open: true }))),
		highlight: 'rgba(0, 0, 0, 0)'
	});
	expect(tab.errors).toEqual([]);
}, 60_000);

// #789: the press itself toggles the list; nothing that comes after it does anything more. The 0.7s hold shows
// that the time does not matter, not what a long press does: an emulated touch held for up to 3s on ordinary
// text selected nothing and brought up no menu (measured on 2026-11-30), so that is for a real phone.
test.skipIf(!CHROME)('390px: a press toggles the list once, as the finger goes down: held, moved, cancelled or lifted, it does nothing more', async () => {
	await visit(390);
	const bar = await barBox();
	await tab.eval(WATCH);
	await tab.eval(`window.__reports = []; new ReportingObserver((list) => window.__reports.push(...list.map((one) => one.body?.message)), { buffered: true }).observe()`);
	const { scrolled } = await tab.eval<{ scrolled: number[] }>(WATCHED);
	const after: Record<string, (x: number) => Promise<unknown>> = {
		lifted: () => finger.up(),
		'held 0.7s': async () => {
			await sleep(700);
			await finger.up();
		},
		'moved up 60px': async (x) => {
			for (let step = 1; step <= 6; step++) await finger.move(x, bar.y - step * 10, 12);
			await finger.up();
		},
		'moved left 60px': async (x) => {
			for (let step = 1; step <= 6; step++) await finger.move(x - step * 10, bar.y, 12);
			await finger.up();
		},
		cancelled: () => finger.cancel()
	};
	// Each way on its own, so that what fails names it: what the press did as it went down, and after it ended.
	const wrong: object[] = [];
	for (const [how, end] of Object.entries(after)) {
		// Beside the area too, where the browser gives the touch to the bar; with the list open, a press there is a row's.
		for (const x of [bar.left - 3, bar.left + 2, bar.x, bar.right - 13, bar.right - 2]) {
			for (const opens of x < bar.left ? [true] : [true, false]) {
				await setOpen(!opens);
				await tab.eval(`window.__flips.length = 0; window.__clicks = 0; window.__menus = 0`);
				await finger.down(x, bar.y, 12);
				await drawn();
				const down = await tab.eval<boolean[]>('[...window.__flips]');
				await end(x);
				await sleep(150);
				const got = { down, ...(await tab.eval<object>(WATCHED)) };
				const right = { down: [opens], flips: [opens], clicks: 0, menus: 0, selected: '', picked: false, scrolled };
				if (!Bun.deepEquals(got, right)) wrong.push({ how, x: x - bar.left, opens, ...got });
			}
		}
	}
	expect(wrong).toEqual([]);
	// No touch that cannot be cancelled was cancelled, which the browser reports as an error.
	await sleep(500);
	expect(await tab.eval<string[]>('window.__reports')).toEqual([]);
	expect(tab.errors).toEqual([]);
}, 120_000);

// #789: a wide contact can be reported as two touch points: while one is on the bar, another there toggles
// nothing. Chrome's own test input sends each point in an event of its own; both in one event are made below.
// One elsewhere (the hand that holds the phone) does not stop the bar, and nothing is left over after a cancel.
for (const [name, start] of [
	['two points on the bar sent together', async (on: Point, also: Point) => touches('touchStart', [on, also])],
	['a second point on the bar a few ms after the first', async (on: Point, also: Point) => {
		await touches('touchStart', [on]);
		await sleep(8);
		await touches('touchStart', [on, also]);
	}],
	['a finger elsewhere, then one on the bar', async (on: Point, _also: Point, away: Point) => {
		await touches('touchStart', [away]);
		await sleep(30);
		await touches('touchStart', [away, on]);
	}],
	['a finger elsewhere and one on the bar sent together', async (on: Point, _also: Point, away: Point) => touches('touchStart', [away, on])]
] as [string, (on: Point, also: Point, away: Point) => Promise<unknown>][]) {
	for (const end of ['touchEnd', 'touchCancel']) {
		test.skipIf(!CHROME)(`390px: ${name} (${end}) toggle the list once, and the next press toggles it again`, async () => {
			await visit(390);
			await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
			const bar = await barBox();
			await tab.eval(WATCH);
			await start({ x: bar.right - 8, y: bar.y - 10, id: 1 }, { x: bar.right - 24, y: bar.y + 10, id: 2 }, { x: 30, y: 300, id: 3 });
			await drawn();
			const down = await tab.eval<boolean[]>('[...window.__flips]');
			await touches(end, []);
			await sleep(100);
			const lifted = await tab.eval<boolean[]>('[...window.__flips]');
			await finger.down(bar.x, bar.y, 12);
			await finger.up();
			await sleep(100);
			expect({ down, lifted, next: await tab.eval<boolean[]>('window.__flips') }).toEqual({ down: [true], lifted: [true], next: [true, false] });
			expect(tab.errors).toEqual([]);
		}, TEST_MS);
	}
}

// #789: the same with both points in one event, as a phone may send them.
test.skipIf(!CHROME)('390px: one touchstart with two points on the bar, or with one there and one elsewhere, toggles the list once; a later point beside one on the bar does not', async () => {
	await visit(390);
	await tab.eval(WATCH);
	const send = (changed: string, onBar: string, all: string) => tab.eval(`(() => {
		const bar = document.querySelector('${BAR}');
		const touch = (identifier, target) => new Touch({ identifier, target });
		const points = { a: touch(1, bar), b: touch(2, bar), away: touch(3, document.body) };
		const pick = (names) => names.split(',').map((one) => points[one]);
		const event = new TouchEvent('touchstart', { bubbles: true, cancelable: true, changedTouches: pick('${changed}'), targetTouches: pick('${onBar}'), touches: pick('${all}') });
		bar.dispatchEvent(event);
		return event.defaultPrevented;
	})()`);
	const flips = async () => {
		await drawn();
		return tab.eval<boolean[]>('[...window.__flips]');
	};
	expect([await send('a,b', 'a,b', 'a,b'), await flips()]).toEqual([true, [true]]);
	expect([await send('b', 'a,b', 'a,b'), await flips()]).toEqual([true, [true]]);
	expect([await send('a,away', 'a', 'a,away'), await flips()]).toEqual([true, [true, false]]);
	expect([await send('a', 'a', 'away,a'), await flips()]).toEqual([true, [true, false, true]]);
	expect(tab.errors).toEqual([]);
}, TEST_MS);

// #789: a pen that comes without touch events (as from a tablet plugged into a computer).
test.skipIf(!CHROME)('1280px: a pen without touch events toggles the list once a press', async () => {
	await visit(1280);
	const bar = await barBox();
	await tab.eval(WATCH);
	const pen = async () => {
		for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x: bar.x, y: bar.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, pointerType: 'pen' });
		await sleep(150);
		return tab.eval<boolean[]>('[...window.__flips]');
	};
	expect([await pen(), await pen()]).toEqual([[true], [true, false]]);
	expect(tab.errors).toEqual([]);
}, TEST_MS);

// #789: the browser gives a wide touch on the bar to a button or link beside it (radius 20, a few px into the area).
// The bar is what is on top there, so the press is the bar's: it toggles the list once, and nothing else comes of it.
// Tried are four radii, at the button's height and just below it, every px of the area's first 20 and every second
// after that.
/** From now on `window.__copied` counts copies (a stand-in clipboard) and `window.__probed` clicks on what `probe` puts beside the area. */
const COUNT = `window.__copied = window.__probed = 0; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { window.__copied++; } } })`;
/** The fifth copy button level with the bar's middle. */
const levelCopy = async (bar: { y: number; top: number; bottom: number; left: number }) => {
	const copy = await tab.eval<{ left: number; right: number; bottom: number; y: number }>(`(() => {
		const button = [...document.querySelectorAll('[data-block="transcript"] li.said .copy')][4];
		const r = button.getBoundingClientRect();
		const by = r.y + r.height / 2 - ${bar.y};
		window.scrollBy(0, by);
		if (Math.abs(button.getBoundingClientRect().y - r.y) < 1) document.querySelector('.detail').scrollBy(0, by);
		const now = button.getBoundingClientRect();
		return { left: now.left, right: now.right, bottom: now.bottom, y: now.y + now.height / 2 };
	})()`);
	await sleep(200);
	// Level with the bar, and at the area or beside it, or nothing is at risk.
	expect(copy.y).toBeGreaterThan(bar.top + 10);
	expect(copy.y).toBeLessThan(bar.bottom - 10);
	expect(copy.right).toBeGreaterThan(bar.left - 16);
	return copy;
};
/** A tap at each place; those that did not toggle the list once, or did anything else, and how many the browser gave to something else. */
async function taps(places: { x: number; y: number; radius: number }[], opens = true) {
	const wrong: object[] = [];
	let strays = 0;
	await tab.eval(`window.__to = ''; if (!window.__listening) { window.__listening = true; addEventListener('pointerdown', (event) => (window.__to = event.target.closest('${BAR}') ? 'bar' : 'other'), true); }`);
	const { scrolled } = await tab.eval<{ scrolled: number[] }>(WATCHED);
	for (const { x, y, radius } of places) {
		await setOpen(!opens);
		await tab.eval(`window.__flips.length = 0; window.__copied = window.__probed = window.__clicks = window.__menus = 0`);
		await finger.down(x, y, radius);
		await drawn();
		const down = await tab.eval<boolean[]>('[...window.__flips]');
		const to = await tab.eval<string>('window.__to');
		if (to !== 'bar') strays++;
		await finger.up();
		await drawn();
		const got = { down, ...(await tab.eval<object>(WATCHED)), copied: await tab.eval('window.__copied'), probed: await tab.eval('window.__probed') };
		const right = { down: [opens], flips: [opens], clicks: 0, menus: 0, selected: '', picked: false, scrolled, copied: 0, probed: 0 };
		if (!Bun.deepEquals(got, right)) wrong.push({ x, y, radius, to, ...got });
	}
	return { wrong, strays };
}
for (const [width, scale, font] of [[360, 130, 0], [360, 150, 0], [390, 150, 24]] as const) {
	test.skipIf(!CHROME)(`${width}px, touch, overall size ${scale}%, smallest text ${font || 'usual'}: with a copy button level with the bar, each tap tried in the area toggles the list once and copies nothing`, async () => {
		await visit(width, undefined, 800, [], true);
		await tab.eval(`localStorage.setItem('lat-board-scale', '${scale}'); ${font ? `localStorage.setItem('lat-board-min-font', '${font}')` : ''}`);
		await tab.reload();
		await tab.until(`!!document.querySelector('[data-block="transcript"] li.said .copy')`, 'the copy buttons');
		await sleep(500);
		const bar = await barBox();
		const copy = await levelCopy(bar);
		await tab.eval(`${WATCH}; ${COUNT}`);
		const xs = Array.from({ length: 25 }, (_, i) => bar.left + (i < 20 ? i : 20 + (i - 20) * 2));
		const places = [1, 8, 12, 20].flatMap((radius) => [copy.y, copy.bottom + 4].flatMap((y) => xs.map((x) => ({ x, y, radius }))));
		const { wrong, strays } = await taps(places);
		expect(wrong).toEqual([]);
		// Some went to the button, or nothing here was at risk.
		expect(strays).toBeGreaterThan(0);
		// Held 0.7s there, or moved, as anywhere on the bar.
		for (const move of [0, 60]) {
			await setOpen(false);
			await tab.eval(`window.__flips.length = window.__copied = window.__menus = 0`);
			await finger.down(bar.left + (scale === 130 ? 4 : 7), copy.y, 20);
			if (move) for (let step = 1; step <= 6; step++) await finger.move(bar.left + 7, copy.y - step * 10, 20);
			else await sleep(700);
			await finger.up();
			await sleep(150);
			expect<object>({ move, ...(await tab.eval<object>(`({ flips: window.__flips, copied: window.__copied, menus: window.__menus, selected: getSelection().toString() })`)) }).toEqual({ move, flips: [true], copied: 0, menus: 0, selected: '' });
		}
		expect(tab.errors).toEqual([]);
	}, 120_000);
}

// #789: most other tests press at the bar's middle. These press near its top and bottom, where they are at other
// heights of the open list's rows, and both open and close the list.
test.skipIf(!CHROME)('360px, touch: near the top and the bottom of the bar each tap tried toggles the list once, opening and closing', async () => {
	await visit(360, undefined, 800, [], true);
	await tab.eval(`${WATCH}; ${COUNT}`);
	const bar = await barBox();
	const places = [1, 12, 20].flatMap((radius) => [bar.top + 1, bar.top + 17, bar.bottom - 19, bar.bottom - 2].flatMap((y) => [1, 8, 20, 28].map((x) => ({ x: bar.left + x, y, radius }))));
	for (const opens of [true, false]) expect({ opens, wrong: (await taps(places, opens)).wrong }).toEqual({ opens, wrong: [] });
	expect(tab.errors).toEqual([]);
}, 60_000);

/** A small link or fold button of made-up text that ends `ends` px into the area, level with the bar. */
const probe = (kind: 'a' | 'button', bar: { left: number; y: number }, ends: number) =>
	tab.eval(`(() => {
		document.querySelector('#probe')?.remove();
		const e = document.createElement('${kind}');
		e.id = 'probe';
		e.textContent = '測試';
		if (e.tagName === 'A') e.href = '#made-up';
		e.addEventListener('click', () => window.__probed++);
		e.style.cssText = 'position:absolute;margin:0;padding:0;border:0;box-sizing:border-box;display:block;overflow:hidden;width:24px;height:18px;left:' + (${bar.left + ends - 24} + scrollX) + 'px;top:' + (${bar.y - 9} + scrollY) + 'px';
		document.querySelector('[data-block="transcript"]').append(e);
	})()`);
for (const kind of ['a', 'button'] as const) {
	test.skipIf(!CHROME)(`360px, touch: with a ${kind === 'a' ? 'link' : 'fold button'} that ends at the area or in it, each tap tried there toggles the list once and does not click it`, async () => {
		await visit(360);
		await tab.eval(`${HIDE_COPY}; ${WATCH}; ${COUNT}`);
		const bar = await barBox();
		let given = 0;
		for (const ends of [0, 4, 8]) {
			await probe(kind, bar, ends);
			const places = [0, 13].flatMap((dy) => Array.from({ length: 9 }, (_, x) => ({ x: bar.left + x, y: bar.y + dy, radius: 20 })));
			const { wrong, strays } = await taps(places);
			expect({ ends, wrong }).toEqual({ ends, wrong: [] });
			given += strays;
		}
		// Some went to it, or nothing here was at risk. Left of the area, its own taps stay its own.
		expect(given).toBeGreaterThan(0);
		await setOpen(false);
		await probe(kind, bar, 0);
		await tab.eval(`window.__flips.length = 0; window.__probed = 0`);
		await finger.down(bar.left - 14, bar.y, 8);
		await finger.up();
		await tab.until('window.__probed === 1', 'its own click');
		expect(await tab.eval(`window.__flips`)).toEqual([]);
		expect(await tab.eval('location.hash')).toBe(kind === 'a' ? '#made-up' : '');
		expect(tab.errors).toEqual([]);
	}, 60_000);
}

test.skipIf(!CHROME)('360px, touch: what is on top of the bar, a dialog or a layer above it, keeps its presses, and the list stays as it is', async () => {
	await visit(360);
	await tab.eval(`${WATCH}; ${COUNT}`);
	const bar = await barBox();
	for (const cover of [
		`const e = document.createElement('dialog'); document.body.append(e); e.showModal();`,
		`const e = document.createElement('div'); document.body.append(e); e.style.zIndex = '50';`
	]) {
		await tab.eval(`(() => { ${cover} e.id = 'cover'; e.style.cssText += ';position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;margin:0;opacity:0.5'; e.addEventListener('click', () => window.__probed++); })()`);
		await drawn();
		for (const x of [bar.left + 2, bar.x, bar.right - 6]) {
			await tab.eval(`window.__flips.length = 0; window.__probed = 0`);
			await finger.down(x, bar.y, 20);
			await finger.up();
			await tab.until('window.__probed === 1', 'the click on what is on top');
			expect(await tab.eval('window.__flips')).toEqual([]);
		}
		await tab.eval(`document.querySelector('#cover').remove()`);
		await drawn();
		// Gone, the next press is the bar's again.
		await finger.down(bar.x, bar.y, 12);
		await finger.up();
		await tab.until(SHOWN, 'the list');
		await setOpen(false);
	}
	expect(tab.errors).toEqual([]);
}, 60_000);

/** Whether a touchend listener is left on what `expression` gives. */
async function quieted(expression: string) {
	const { result } = await tab.send('Runtime.evaluate', { expression });
	const { listeners } = (await tab.send('DOMDebugger.getEventListeners', { objectId: result.objectId })) as { listeners: { type: string }[] };
	return listeners.some((one) => one.type === 'touchend');
}
// Made-up events, one for each thing touched with the same changedTouches: Chrome 144 sends touches that began
// together on two things so (touch_event_manager.cc, lines 443 to 448 and 472 to 478, at tag 144.0.7559.109). A
// browser whose events hold only their own target's points is not covered.
test.skipIf(!CHROME)('360px, touch: a touch the browser gave to the copy button and one on the bar toggle the list once; after a lost end, the same identifier elsewhere is not the bar\'s, and no listener is left', async () => {
	await visit(360, undefined, 800, [], true);
	const bar = await barBox();
	const copy = await levelCopy(bar);
	await tab.eval(`${WATCH}; ${COUNT}; window.__button = [...document.querySelectorAll('[data-block="transcript"] li.said .copy')][4]`);
	/** What began (`changed`), on which of them an event goes out (`at`), and what is down (`all`); then the list's changes. */
	const start = async (changed: string, at = changed, all = changed) => {
		await tab.eval(`(() => {
			window.__flips.length = 0;
			const touch = (identifier, target, clientX, clientY) => new Touch({ identifier, target, clientX, clientY });
			const points = { bar: touch(1, document.querySelector('${BAR}'), ${bar.right - 8}, ${bar.y}), copy: touch(2, window.__button, ${bar.left + 7}, ${copy.y}), again: touch(3, window.__button, ${bar.left + 7}, ${copy.y}), beside: touch(2, window.__button, ${bar.left - 30}, ${copy.y}) };
			const pick = (names) => names.split(',').map((one) => points[one]);
			for (const name of '${at}'.split(',')) points[name].target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, changedTouches: pick('${changed}'), targetTouches: [points[name]], touches: pick('${all}') }));
		})()`);
		await drawn();
		return tab.eval<boolean[]>('[...window.__flips]');
	};
	/** Whether the touchend of identifier 2 on the copy button is cancelled. */
	const endCancelled = () => tab.eval<boolean>(`!window.__button.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, changedTouches: [new Touch({ identifier: 2, target: window.__button })] }))`);
	expect(await start('copy,bar')).toEqual([true]);
	expect(await endCancelled()).toBe(true);
	// Those two never ended, as far as the page knows: the next press still toggles.
	expect(await start('again')).toEqual([false]);
	expect(await start('bar,copy')).toEqual([true]);
	// A press while the other is down does nothing; begun alone, each toggles.
	expect(await start('copy', 'copy', 'bar,copy')).toEqual([]);
	expect(await start('bar')).toEqual([false]);
	expect(await start('copy')).toEqual([true]);
	expect(await start('bar', 'bar', 'copy,bar')).toEqual([]);
	// The copy button's identifier again, its end lost, for a touch on the same button left of the area: it is
	// the button's, so its touchend is not cancelled, and the bar's listener on the button is gone.
	await setOpen(false);
	expect(await quieted('window.__button')).toBe(true);
	expect(await start('beside')).toEqual([]);
	expect(await endCancelled()).toBe(false);
	expect(await quieted('window.__button')).toBe(false);
	expect(tab.errors).toEqual([]);
}, TEST_MS);

// #789: the browser sends the touchend of a removed element to that element alone; the click after it landed on a
// row of the list just opened, which was picked.
for (const replaced of [false, true]) {
	test.skipIf(!CHROME)(`360px, touch: a link that is ${replaced ? 'replaced' : 'removed'} while a touch on the bar that was given to it is down: the list opens once, and nothing is clicked or picked`, async () => {
		await visit(360);
		await tab.eval(`${HIDE_COPY}; ${WATCH}; ${COUNT}`);
		const bar = await barBox();
		const { scrolled } = await tab.eval<{ scrolled: number[] }>(WATCHED);
		// 2px in and beyond, the browser keeps this touch for the bar (30px wide).
		for (const x of [0, 1]) {
			await setOpen(false);
			await probe('a', bar, 0);
			await tab.eval(`window.__probed = window.__clicks = window.__flips.length = 0; document.querySelector('#probe').addEventListener('touchstart', () => (window.__given = true)); window.__given = false`);
			await finger.down(bar.left + x, bar.y, 20);
			await drawn();
			// Given to the link, or nothing here was at risk.
			expect(await tab.eval('window.__given')).toBe(true);
			if (replaced) await probe('a', bar, 0);
			else await tab.eval(`document.querySelector('#probe').remove()`);
			await drawn();
			await finger.up();
			await sleep(500);
			expect<object>({ x, probed: await tab.eval('window.__probed'), ...(await tab.eval<object>(WATCHED)) }).toEqual({ x, probed: 0, flips: [true], clicks: 0, menus: 0, selected: '', picked: false, scrolled });
		}
		expect(tab.errors).toEqual([]);
	}, TEST_MS);
}

test.skipIf(!CHROME)('360px, touch: the listener on what a touch on the bar was given to goes with the next touch, after a lift and a cancel, and with the bar', async () => {
	await visit(360);
	await tab.eval(`${HIDE_COPY}; ${WATCH}; ${COUNT}`);
	const bar = await barBox();
	await probe('a', bar, 0);
	for (const end of [() => finger.up(), () => finger.cancel()]) {
		await setOpen(false);
		await finger.down(bar.left + 1, bar.y, 20);
		expect(await quieted(`document.querySelector('#probe')`)).toBe(true);
		await end();
		await finger.down(40, 300, 1);
		await finger.up();
		expect(await quieted(`document.querySelector('#probe')`)).toBe(false);
	}
	// The bar goes away while it is down: the link, moved out of the conversation, stays.
	await setOpen(false);
	await finger.down(bar.left + 1, bar.y, 20);
	await tab.eval(`window.__probe = document.querySelector('#probe'); document.body.append(window.__probe)`);
	expect(await quieted('window.__probe')).toBe(true);
	await tab.eval(`document.querySelector('.topbar button, .topbar a').click()`);
	await tab.until(`!document.querySelector('${BAR}')`, 'the bar gone');
	expect(await quieted('window.__probe')).toBe(false);
	await finger.up();
	expect(tab.errors).toEqual([]);
}, TEST_MS);

test.skipIf(!CHROME)('360px, touch: of the touchstart and touchmove listeners on the window, the document, its body and the bar, only the bar\'s own can hold up scrolling', async () => {
	await visit(360);
	const found: string[] = [];
	for (const what of ['window', 'document', 'document.body', `document.querySelector('${BAR}')`]) {
		const { result } = await tab.send('Runtime.evaluate', { expression: what });
		const { listeners } = (await tab.send('DOMDebugger.getEventListeners', { objectId: result.objectId })) as { listeners: { type: string; passive: boolean }[] };
		for (const one of listeners) if (/^touch(start|move)$/.test(one.type)) found.push(`${what.includes('query') ? 'the bar' : what} ${one.type} ${one.passive ? 'passive' : 'blocking'}`);
	}
	expect(found.filter((one) => one.endsWith('blocking'))).toEqual(['the bar touchstart blocking']);
	expect(found.filter((one) => one.startsWith('window touchstart')).length).toBeGreaterThan(0);
}, TEST_MS);

// #789: a long press looks again at what is under the finger after the list toggled: a row just opened got focus
// and a menu, and the text under a list just closed was selected (Android's Chrome 124 on the emulator). An emulated
// touch makes no long press, so these show the listeners: what they cancel while a press on the bar is down, what
// they leave alone, and each end. The long press itself was shown only on an Android emulator.
/** On ordinary text: whether a selection, a touch menu and a mouse menu starting now would be cancelled. */
const STOPPED = `(() => {
	const text = document.querySelector('[data-block="transcript"] li.said p');
	const stopped = (event) => !text.dispatchEvent(event);
	return {
		select: stopped(new Event('selectstart', { bubbles: true, cancelable: true })),
		touchMenu: stopped(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'touch' })),
		mouseMenu: stopped(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'mouse' }))
	};
})()`;
type Stopped = { select: boolean; touchMenu: boolean; mouseMenu: boolean };
const NONE: Stopped = { select: false, touchMenu: false, mouseMenu: false };
const WHILE_DOWN: Stopped = { select: true, touchMenu: true, mouseMenu: false };
const stopped = () => tab.eval<Stopped>(STOPPED);
/** From now on, whether each pointerdown was cancelled, read after the page's own listeners. */
const DOWNS = `window.__downs = []; addEventListener('pointerdown', (event) => window.__downs.push(event.pointerType + (event.defaultPrevented ? ' cancelled' : '')))`;
const downs = async () => tab.eval<string[]>('window.__downs.splice(0)');

test.skipIf(!CHROME)('360px, touch: while a press on the bar is down, a selection, a touch menu and its pointerdown are cancelled; after its lift or cancel they are not, and a press on text keeps them', async () => {
	await visit(360, undefined, 800, [], true);
	const bar = await barBox();
	await tab.eval(`${WATCH}; ${DOWNS}`);
	expect(await tab.eval(STOPPED)).toEqual(NONE);
	for (const end of ['lift', 'cancel'] as const) {
		await finger.down(bar.right - 6, bar.y);
		await drawn();
		expect(await downs()).toEqual(['touch cancelled']);
		expect(await tab.eval(STOPPED)).toEqual(WHILE_DOWN);
		await (end === 'lift' ? finger.up() : finger.cancel());
		await drawn();
		expect({ end, ...(await stopped()) }).toEqual({ end, ...NONE });
	}
	// Opened by the first press, closed by the second: one toggle each, and nothing else.
	expect(await tab.eval<boolean[]>('window.__flips')).toEqual([true, false]);
	// A press on ordinary text: its pointerdown, selection and menu are its own.
	await finger.down(40, 300);
	await drawn();
	expect(await downs()).toEqual(['touch']);
	expect(await tab.eval(STOPPED)).toEqual(NONE);
	await finger.up();
	// Another finger down beside a press on the bar is held back too; once the bar's press ends, it is not.
	const bar2 = { x: bar.right - 6, y: bar.y, id: 1 };
	const text = { x: 40, y: 300, id: 2 };
	await tab.eval(`addEventListener('touchstart', (event) => { const t = [...event.touches].find((touch) => touch.target.closest?.('${BAR}')); if (t) window.__barTouch = t.identifier; }, true)`);
	await touches('touchStart', [bar2]);
	await touches('touchStart', [bar2, text]);
	await drawn();
	expect(await tab.eval(STOPPED)).toEqual(WHILE_DOWN);
	// The bar's finger lifts and the other stays (the protocol lifts all fingers at once, so this end is made in the page).
	await tab.eval(`(() => { const bar = document.querySelector('${BAR}'); const id = window.__barTouch; bar.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, changedTouches: [new Touch({ identifier: id, target: bar })] })); })()`);
	await drawn();
	expect(await tab.eval(STOPPED)).toEqual(NONE);
	await touches('touchEnd', []);
	expect(tab.errors).toEqual([]);
}, TEST_MS);

test.skipIf(!CHROME)('360px, touch: a press on the bar whose end never comes is let go by a key, a mouse, the page hidden or left, or the next touch', async () => {
	await visit(360, undefined, 800, [], true);
	const bar = await barBox();
	await tab.eval(WATCH);
	const ends: Record<string, () => Promise<unknown>> = {
		key: () => tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }),
		mouse: () => tab.eval(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse' }))`),
		pen: () => tab.eval(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'pen' }))`),
		hidden: () => tab.eval(`document.dispatchEvent(new Event('visibilitychange'))`),
		left: () => tab.eval(`dispatchEvent(new PageTransitionEvent('pagehide'))`),
		// A touchstart whose touches no longer hold the press: its end was lost.
		touch: () => tab.eval(`(() => { const t = new Touch({ identifier: 7, target: document.body, clientX: 40, clientY: 300 }); document.body.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, changedTouches: [t], touches: [t] })); })()`)
	};
	for (const [name, end] of Object.entries(ends)) {
		await finger.down(bar.right - 6, bar.y);
		await drawn();
		expect({ name, ...(await stopped()) }).toEqual({ name, ...WHILE_DOWN });
		await end();
		await drawn();
		expect({ name, ...(await stopped()) }).toEqual({ name, ...NONE });
		await finger.up();
		await setOpen(false);
	}
	expect(tab.errors).toEqual([]);
}, TEST_MS);

test.skipIf(!CHROME)('360px, touch: a finger\'s pointerdown that the browser will give to the bar is cancelled, beside the area it is not, and a mouse\'s never', async () => {
	await visit(360, undefined, 800, [], true);
	const bar = await barBox();
	const copy = await levelCopy(bar);
	const cancelled = (pointerType: string, x: number) => tab.eval<string>(`(() => {
		const button = [...document.querySelectorAll('[data-block="transcript"] li.said .copy')][4];
		const under = document.elementFromPoint(${x}, ${copy.y})?.closest('${BAR}') ? 'bar' : 'other';
		const event = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: '${pointerType}', clientX: ${x}, clientY: ${copy.y} });
		return under + ' ' + !button.dispatchEvent(event);
	})()`);
	expect(await cancelled('touch', bar.left + 7)).toBe('bar true');
	expect(await cancelled('touch', bar.left - 30)).toBe('other false');
	expect(await cancelled('mouse', bar.left + 7)).toBe('bar false');
	expect(tab.errors).toEqual([]);
}, TEST_MS);

/** How many listeners of `type` are on what `expression` gives. */
async function listenersOf(expression: string, type: string) {
	const { result } = await tab.send('Runtime.evaluate', { expression });
	const { listeners } = (await tab.send('DOMDebugger.getEventListeners', { objectId: result.objectId })) as { listeners: { type: string }[] };
	return listeners.filter((one) => one.type === type).length;
}
// Made-up events, as in the test of a touch given to the copy button above: two touches begun together, one on the
// bar and one given to the copy button beside it, come as a touchstart on each with the same changedTouches.
test.skipIf(!CHROME)('360px, touch: two presses begun together and heard on two targets are held once each, and both ends let them go', async () => {
	await visit(360, undefined, 800, [], true);
	const bar = await barBox();
	const copy = await levelCopy(bar);
	await tab.eval(`${WATCH}; window.__button = [...document.querySelectorAll('[data-block="transcript"] li.said .copy')][4]; window.__bar = document.querySelector('${BAR}')`);
	const cancels = async () => [await listenersOf('window.__bar', 'touchcancel'), await listenersOf('window.__button', 'touchcancel')];
	await tab.eval(`(() => {
		window.__points = [new Touch({ identifier: 1, target: window.__bar, clientX: ${bar.right - 8}, clientY: ${bar.y} }), new Touch({ identifier: 2, target: window.__button, clientX: ${bar.left + 7}, clientY: ${copy.y} })];
		for (const target of [window.__bar, window.__button]) target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, changedTouches: window.__points, touches: window.__points }));
	})()`);
	await drawn();
	expect(await tab.eval<boolean[]>('window.__flips')).toEqual([true]);
	expect(await cancels()).toEqual([1, 1]);
	expect(await stopped()).toEqual(WHILE_DOWN);
	await tab.eval(`window.__points.forEach((touch) => touch.target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, changedTouches: [touch] })))`);
	await drawn();
	expect(await cancels()).toEqual([0, 0]);
	// The presses are over; the touch given to the copy button keeps its menu cancelled until the next touch, as a stray did before.
	expect(await stopped()).toEqual({ ...NONE, touchMenu: true });
	await finger.down(40, 300);
	await finger.up();
	await drawn();
	expect(await stopped()).toEqual(NONE);
	expect(tab.errors).toEqual([]);
}, TEST_MS);


test.skipIf(!CHROME)('390px: the bar pressed by another finger during a grip drag closes the list and ends the drag, and the next ones work', async () => {
	await visit(390);
	await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	await setOpen(true);
	await tab.until(`!!document.querySelector('${ROWS}')`, 'the rows');
	const grip = await gripBox();
	const held = { x: grip.x, y: grip.y + 60, id: 1 };
	await touches('touchStart', [{ x: grip.x, y: grip.y, id: 1 }]);
	await touches('touchMove', [held]);
	await drawn();
	const bar = await barBox();
	await touches('touchStart', [held, { x: bar.x, y: bar.y, id: 2 }]);
	await tab.until(`!(${SHOWN})`, 'the list closed by the press');
	await touches('touchEnd', []);
	await drawn();
	expect(await stored()).not.toBeNull();
	expect(await tab.eval(`document.querySelector('${BAR}').classList.contains('dragging')`)).toBe(false);
	// The next press, Escape and drag work.
	await finger.down(bar.x, bar.y, 12);
	await finger.up();
	await tab.until(SHOWN, 'the list opened again');
	await setOpen(false);
	await setOpen(true);
	await tab.until(`!!document.querySelector('${ROWS}')`, 'the rows again');
	const again = await gripBox();
	const from = (await barBox()).y;
	await finger.down(again.x, again.y, 12);
	for (let step = 1; step <= 4; step++) await finger.move(again.x, again.y + step * 10, 12);
	await finger.up();
	await drawn();
	expect(Math.abs((await barBox()).y - from)).toBeGreaterThan(20);
	expect(tab.errors).toEqual([]);
}, 60_000);

// #789: what a list closed during a drag leaves. The stuck state, if any, is the page's: Esc and the next
// drag are tried before a reload, the stored place after one.
test.skipIf(!CHROME)('390px: a second finger outside the list during a grip drag closes it: the place shown is the one stored, also after a reload, and Esc and the next drag work', async () => {
	await visit(390);
	await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	/** The grip dragged by `by` with one finger, then the list closed by a second one outside it; both lifted. */
	const closedInDrag = async (by: number) => {
		await setOpen(true);
		await tab.until(`!!document.querySelector('${ROWS}')`, 'the rows');
		const grip = await gripBox();
		const held = { x: grip.x, y: grip.y + by, id: 1 };
		await touches('touchStart', [{ x: grip.x, y: grip.y, id: 1 }]);
		await touches('touchMove', [held]);
		await drawn();
		const outside = { x: 20, y: 500, id: 2 };
		expect(await tab.eval(`!!document.elementFromPoint(${outside.x}, ${outside.y})?.closest('${BLOCK}, ${BAR}')`)).toBe(false);
		await touches('touchStart', [held, outside]);
		await tab.until(`!(${SHOWN})`, 'the list closed by the second finger');
		await touches('touchEnd', []);
		await drawn();
	};
	const from = (await barBox()).y;
	await closedInDrag(60);
	const shown = (await barBox()).y;
	expect(Math.abs(shown - from - 60)).toBeLessThanOrEqual(2);
	expect(Math.abs(Number(await stored()) * 800 - shown)).toBeLessThanOrEqual(1);
	expect(await tab.eval(`document.querySelector('${BAR}').classList.contains('dragging')`)).toBe(false);
	// Before any reload: Esc closes the list, and the grip drags again.
	await setOpen(true);
	await setOpen(false);
	await setOpen(true);
	await tab.until(`!!document.querySelector('${ROWS}')`, 'the rows again');
	const again = await gripBox();
	await finger.down(again.x, again.y, 12);
	for (let step = 1; step <= 4; step++) await finger.move(again.x, again.y - step * 10, 12);
	await finger.up();
	await drawn();
	expect(Math.abs((await barBox()).y - shown + 40)).toBeLessThanOrEqual(2);
	// Closed in a drag once more, then reloaded: the same place.
	await setOpen(false);
	await closedInDrag(30);
	const last = (await barBox()).y;
	await tab.reload();
	await tab.until(`!!document.querySelector('${BAR}')`, 'the bar');
	await sleep(300);
	expect(Math.abs((await barBox()).y - last)).toBeLessThanOrEqual(1);
	expect(tab.errors).toEqual([]);
}, 60_000);

test.skipIf(!CHROME)('360px, touch, overall size 150%: the title stays on one line beside the grip', async () => {
	await visit(360);
	await tab.eval(`localStorage.setItem('lat-board-scale', '150')`);
	await placed(0);
	await setOpen(true);
	await tab.until(`!!document.querySelector('${ROWS}')`, 'the rows');
	expect(await tab.eval(`(() => { const h = document.querySelector('${BLOCK} h3'); const range = document.createRange(); range.selectNodeContents(h); return { lines: range.getClientRects().length, clear: h.getBoundingClientRect().right <= document.querySelector('${GRIP}').getBoundingClientRect().left }; })()`)).toEqual({ lines: 1, clear: true });
	expect((await gripBox()).right).toBeLessThanOrEqual((await barBox()).left);
	expect(await tab.eval(FITS)).toBe(true);
	await shot(tab, 'my-messages-360-scale-150-open');
}, TEST_MS);

/** The bar kept at `place` of the window's height, as a drag would have left it. */
async function placed(place: number) {
	await tab.eval(`localStorage.setItem('${KEY}', '${place}')`);
	await tab.reload();
	await tab.until(`!!document.querySelector('[data-block="transcript"] li.said')`, 'the conversation');
	await sleep(300);
}

// #789: the bar's area lies over the open list's right end, where the title row's grip would be.
for (const width of [360, 390]) {
	test.skipIf(!CHROME)(`${width}px: level with the bar, the grip is clear of the 30px area and still drags, the title is whole, and a row is picked left of the area`, async () => {
		await visit(width, '/?agent=s-short');
		// At the window's top, the list's title row is beside the bar.
		await placed(0);
		await tapBar();
		await tab.until(`document.querySelectorAll('${ROWS}').length === 4`, 'the rows');
		const bar = await barBox();
		const grip = await gripBox();
		expect(grip.y).toBeGreaterThan(bar.top);
		expect(grip.y).toBeLessThan(bar.bottom);
		expect(grip.right).toBeLessThanOrEqual(bar.left);
		expect(grip.right - grip.left).toBeGreaterThanOrEqual(44);
		for (const x of [grip.left + 1, grip.x, grip.right - 1]) expect(await tab.eval(`!!document.elementFromPoint(${x}, ${grip.y}).closest('.grip')`)).toBe(true);
		for (const font of ['', '24px']) {
			await tab.eval(`document.documentElement.style.setProperty('--min-font', '${font || '0px'}')`);
			expect(await tab.eval(`(() => { const h = document.querySelector('${BLOCK} h3'); const g = document.querySelector('${GRIP}').getBoundingClientRect(); return h.scrollWidth <= h.clientWidth && h.getBoundingClientRect().right <= g.left; })()`)).toBe(true);
			expect(await tab.eval(FITS)).toBe(true);
			await shot(tab, `my-messages-${width}-title-row-level${font && '-largest'}`);
		}
		await tab.eval(`document.documentElement.style.removeProperty('--min-font')`);
		await finger.down(grip.x, grip.y, 12);
		for (let step = 1; step <= 5; step++) await finger.move(grip.x, grip.y + step * 20, 12);
		await finger.up();
		await drawn();
		expect(await tab.eval(SHOWN)).toBe(true);
		expect((await barBox()).y).toBeGreaterThan(bar.y + 50);
		expect(Number(await stored())).toBeGreaterThan(0);
		const row = await tab.eval<number>(`(() => { const r = document.querySelector('${ROWS}').getBoundingClientRect(); return r.y + r.height / 2; })()`);
		// Chrome sends no click for a tap right after this drag (before #789 too); a second later it does.
		await sleep(1_000);
		await tab.swipe(bar.left - 30, row, 0, { steps: 1, ms: 50 });
		await tab.until(`!(${SHOWN}) && !!document.querySelector('[data-block="transcript"] li.flashed')`, 'the row picked');
		expect(tab.errors).toEqual([]);
	}, 60_000);
}

// #789: the grip moved left so that all of it can be dragged. The whole grip is beside the bar here, where the
// area would cover its old place. Wide contacts too: near the area the browser may give one to the bar.
for (const width of [360, 390, 820]) for (const [size, scale, font] of [['usual sizes', 100, 0], ['the largest text and overall size', 150, 24]] as const) {
	test.skipIf(!CHROME)(`${width}px, touch, ${size}: level with the bar, the grip drags from its middle, and from near each edge and corner`, async () => {
		await visit(width, '/?agent=s-agent', 800, [], true);
		await tab.eval(`localStorage.setItem('lat-board-scale', '${scale}'); ${font ? `localStorage.setItem('lat-board-min-font', '${font}')` : ''}`);
		await placed(0.07);
		await setOpen(true);
		await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the rows');
		await tab.eval(`addEventListener('touchstart', (event) => (window.__onGrip = !!event.target.closest('${GRIP}')), { capture: true, passive: true })`);
		const bar = await barBox();
		const grip = await gripBox();
		expect([grip.top >= bar.top, grip.bottom <= bar.bottom, grip.right <= bar.left, Math.round(grip.right - grip.left)]).toEqual([true, true, true, scale * 0.44]);
		const drag = async (x: number, y: number, by: number, radius: number) => {
			await finger.down(x, y, radius);
			const onGrip = await tab.eval<boolean>('window.__onGrip');
			for (let step = 1; step <= 3; step++) await finger.move(x, y + (by * step) / 3, radius);
			await finger.up();
			await drawn();
			return { onGrip, open: await tab.eval<boolean>(SHOWN), y: (await barBox()).y, kept: Number(await stored()) * 800 };
		};
		const wrong: object[] = [];
		for (const radius of [1, 12, 20]) for (const x of [grip.left + 1, grip.x, grip.right - 1]) for (const y of [grip.top + 1, grip.y, grip.bottom - 1]) {
			const got = await drag(x, y, 60, radius);
			if (!got.onGrip || !got.open || Math.abs(got.y - bar.y - 60) > 2 || Math.abs(got.kept - got.y) > 1) wrong.push({ radius, fromLeft: x - grip.left, fromTop: y - grip.top, ...got });
			// Back to where it was, from the grip's middle; a start that failed may have closed the list.
			await setOpen(true);
			const there = await gripBox();
			await drag(there.x, there.y, bar.y - (await barBox()).y, 1);
			const back = await gripBox();
			if (Math.abs(back.x - grip.x) > 1 || Math.abs(back.y - grip.y) > 1) {
				await placed(0.07);
				await setOpen(true);
				await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the rows again');
				await tab.eval(`addEventListener('touchstart', (event) => (window.__onGrip = !!event.target.closest('${GRIP}')), { capture: true, passive: true })`);
			}
		}
		expect(wrong).toEqual([]);
		expect(tab.errors).toEqual([]);
	}, 120_000);
}

// #789: overall sizes between those above, with the widest contacts tried. The 9px between the grip and the area:
// a touch there that the browser gives to the bar toggles the list once; any other does nothing to it.
test.skipIf(!CHROME)('360px, touch, sizes in between: level with the bar, the grip drags from each corner', async () => {
	await visit(360, '/?agent=s-agent', 800, [], true);
	const wrong: object[] = [];
	for (const [scale, font] of [[80, 0], [80, 24], [110, 0], [130, 0], [130, 24]]) {
		await tab.eval(`localStorage.setItem('lat-board-scale', '${scale}'); localStorage.${font ? `setItem('lat-board-min-font', '${font}')` : `removeItem('lat-board-min-font')`}`);
		for (const radius of [20, 24]) for (const corner of ['top left', 'top right', 'bottom left', 'bottom right']) {
			await placed(0.07);
			await setOpen(true);
			await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the rows');
			const bar = await barBox();
			const grip = await gripBox();
			expect([grip.top >= bar.top, grip.bottom <= bar.bottom, bar.left - grip.right]).toEqual([true, true, 9]);
			const x = corner.includes('left') ? grip.left + 1 : grip.right - 1;
			const y = corner.includes('top') ? grip.top + 1 : grip.bottom - 1;
			await finger.down(x, y, radius);
			for (let step = 1; step <= 3; step++) await finger.move(x, y + step * 20, radius);
			await finger.up();
			await drawn();
			const got = { open: await tab.eval<boolean>(SHOWN), moved: Math.round((await barBox()).y - bar.y) };
			if (!got.open || Math.abs(got.moved - 60) > 2) wrong.push({ scale, font, radius, corner, ...got });
		}
	}
	expect(wrong).toEqual([]);
	expect(tab.errors).toEqual([]);
}, 120_000);

test.skipIf(!CHROME)('360px, touch: in the 9px between the grip and the 30px area, a tap given to the bar toggles the list once, and any other leaves it as it is', async () => {
	await visit(360, '/?agent=s-agent', 800, [], true);
	await placed(0.07);
	await setOpen(true);
	await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the rows');
	await tab.eval(`${WATCH}; addEventListener('touchstart', (event) => (window.__onBar = !!event.target.closest('${BAR}')), { capture: true, passive: true })`);
	const bar = await barBox();
	const grip = await gripBox();
	expect([bar.right - bar.left, bar.left - grip.right]).toEqual([30, 9]);
	const wrong: object[] = [];
	let toBar = 0;
	for (const radius of [1, 24]) for (const y of [grip.top + 1, grip.y, grip.bottom - 1]) for (let x = grip.right; x < bar.left + 2; x++) {
		await setOpen(true);
		await tab.eval('window.__flips.length = 0');
		await finger.down(x, y, radius);
		await drawn();
		await finger.up();
		await sleep(60);
		const onBar = await tab.eval<boolean>('window.__onBar');
		if (onBar) toBar++;
		// Not `picked` of WATCHED: this page has another `.chip`.
		const got = await tab.eval<{ flips: boolean[]; marked: boolean; selected: string }>(`({ flips: window.__flips, marked: !!document.querySelector('p.chip[role="status"], [data-block="transcript"] li.flashed'), selected: getSelection().toString() })`);
		if (got.marked || got.selected || JSON.stringify(got.flips) !== (onBar ? '[false]' : '[]') || (x >= bar.left && !onBar)) wrong.push({ radius, y, x: x - bar.left, onBar, ...got });
	}
	expect(wrong).toEqual([]);
	// Some taps in the gap go to the bar, beyond the 12 in the area.
	expect(toBar).toBeGreaterThan(12);
	expect(tab.errors).toEqual([]);
}, 120_000);

test.skipIf(!CHROME)('390px: level with the bar, the 重試 in the open list is pressed left of the 30px area', async () => {
	await visit(390);
	await placed(0.1);
	await tapBar();
	await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the list');
	const fail = join(fixture.dir, 'transcripts', `${luna.session_id}.fail`);
	writeFileSync(fail, '紀錄暫時讀不到');
	try {
		await click(rowOf(seqOf(1)));
		await tab.until(`!(${SHOWN}) && !!document.querySelector('${CHIP} .retry')`, 'the failure at the edge', 15_000);
		await tapBar();
		await tab.until(`!!document.querySelector('${BLOCK} .retry')`, 'the 重試 in the list');
		await shot(tab, 'my-messages-390-list-retry');
	} finally {
		rmSync(fail, { force: true });
	}
	const bar = await barBox();
	const retry = await tab.eval<{ left: number; y: number; top: number; bottom: number }>(`(() => { const r = document.querySelector('${BLOCK} .retry').getBoundingClientRect(); return { left: r.left, y: r.y + r.height / 2, top: r.top, bottom: r.bottom }; })()`);
	expect(retry.bottom).toBeGreaterThan(bar.top);
	expect(retry.top).toBeLessThan(bar.bottom);
	// Enough of it is left of the area for a finger.
	expect(bar.left - retry.left).toBeGreaterThanOrEqual(24);
	await tab.swipe(retry.left + 12, retry.y, 0, { steps: 1, ms: 50 });
	await tab.until(`${said(seqOf(1))}?.classList.contains('flashed')`, 'the message after the retry', 20_000);
	expect(tab.errors).toEqual([]);
}, 60_000);

test.skipIf(!CHROME)('390px: the keyboard opens the list, reaches every row and picks one', async () => {
	await visit(390, '/?agent=s-short');
	const key = async (name: string, code: number, text?: string) => {
		await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: code, text });
		await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code });
	};
	await tab.eval(`document.querySelector('${BAR}').focus()`);
	await key('Enter', 13);
	await tab.until(`document.querySelectorAll('${ROWS}').length === 4`, 'the rows');
	const reached: (string | null)[] = [];
	for (let n = 0; n < 4; n++) {
		await key('Tab', 9);
		reached.push(await tab.eval(`document.activeElement.closest('${ROWS}')?.dataset.seq ?? null`));
	}
	expect(reached).toEqual([3, 2, 1, 0].map((index) => String(seqOf(index))));
	await key('Enter', 13, '\r');
	await tab.until(`!(${SHOWN}) && ${said(seqOf(0))}?.classList.contains('flashed')`, 'the row picked');
	expect(tab.errors).toEqual([]);
}, 60_000);

test.skipIf(!CHROME)('390px: a touch outside the open list closes it', async () => {
	await visit(390);
	await tapBar();
	await tab.until(SHOWN, 'the list');
	await tab.swipe(40, 300, 0, { steps: 1 });
	await tab.until(`!(${SHOWN})`, 'the list closed by the outside touch');
	expect(await tab.eval(FITS)).toBe(true);
}, TEST_MS);

// #747: the click the browser sent after a tap on the bar landed on a row of the list just opened: it got focus,
// was picked and closed the list.
test.skipIf(!CHROME)('390px: a tap anywhere on the bar, the strip left of the handle too, opens the list and it stays open', async () => {
	await visit(390);
	const bar = await barBox();
	const search = await tab.eval<string>('location.search');
	for (let x = Math.ceil(bar.left); x < bar.right; x += 3) {
		await tab.swipe(x, bar.y, 0, { steps: 1, ms: 50 });
		await sleep(300);
		expect({ x: x - bar.left, shown: await tab.eval<boolean>(SHOWN), picked: await tab.eval<boolean>(`!!document.querySelector('${CHIP}') || location.search !== ${JSON.stringify(search)} || !!document.activeElement?.closest('${BLOCK}')`) }).toEqual({ x: x - bar.left, shown: true, picked: false });
		if (x === Math.ceil(bar.left)) await shot(tab, 'my-messages-390-tapped-left-of-handle');
		await tab.swipe(40, 300, 0, { steps: 1 });
		await tab.until(`!(${SHOWN})`, 'the list closed by the outside touch');
	}
	expect(tab.errors).toEqual([]);
}, 60_000);

// #754: a touch screen with a mouse. The primary pointer is coarse, so the bar is 30px wide, and it stays over
// the open list's right end: no row is under a mouse that opened the list (the bar used to shrink, and one was).
// Scrollbars take no room there, as on a touch screen.
const COARSE_WITH_MOUSE = ['--blink-settings=primaryPointerType=2,primaryHoverType=1,availablePointerTypes=6,availableHoverTypes=3', '--hide-scrollbars'];
const press = async (x: number, y: number) => {
	await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
};
/** The mouse brought to a place on the closed bar: the list open with every row and flush beside the handle; every close from now on is noted. */
async function openedUnder(x: number, y: number) {
	await mouse(x, y);
	await tab.until(`${SHOWN} && document.querySelectorAll('${ROWS}').length === 130 && document.querySelector('${BAR}').getBoundingClientRect().width === 30 && document.querySelector('${BLOCK}').getBoundingClientRect().right === document.querySelector('${BAR}').getBoundingClientRect().right - 12`, 'the list under the mouse');
	await sleep(200);
	await tab.eval(`window.__closed = false; window.__watch?.disconnect(); window.__watch = new MutationObserver(() => { if (!(${SHOWN})) window.__closed = true; }); window.__watch.observe(document.querySelector('${BLOCK}'), { attributes: true, attributeFilter: ['class'] })`);
}
/** What a pick or a focused row would show. */
const PICKED = `({ closed: window.__closed, shown: !!(${SHOWN}), marked: !!document.querySelector('[data-block="transcript"] li.flashed, ${CHIP}'), focused: !!document.activeElement?.closest('${BLOCK}'), scrolled: document.querySelector('.detail').scrollTop, search: location.search })`;
async function awayAndClosed(y: number) {
	await mouse(100, y);
	await tab.until(`!(${SHOWN})`, 'the list closed with the mouse away');
}

test.skipIf(!CHROME)('1280px, coarse pointer with a mouse: a press without moving after the hover picks nothing, anywhere across the bar', async () => {
	await visit(1280, undefined, 800, COARSE_WITH_MOUSE);
	expect(await tab.eval(`matchMedia('(pointer: coarse)').matches`)).toBe(true);
	const bar = await barBox();
	expect(bar.right - bar.left).toBe(30);
	const scrolled = await tab.eval<number>(`document.querySelector('.detail').scrollTop`);
	const search = await tab.eval<string>('location.search');
	const untouched = { closed: false, shown: true, marked: false, focused: false, scrolled, search };
	let overRows = 0;
	for (let x = Math.ceil(bar.left); x < bar.right; x++) {
		await openedUnder(x, bar.y);
		if (await tab.eval(`!!document.elementFromPoint(${x}, ${bar.y})?.closest('${ROWS}')`)) overRows++;
		// Twice: the second press of a double click has not moved either.
		await press(x, bar.y);
		await press(x, bar.y);
		await sleep(300);
		expect({ x: x - bar.left, ...(await tab.eval<object>(PICKED)) }).toEqual({ x: x - bar.left, ...untouched });
		if (x === Math.ceil(bar.left)) await shot(tab, 'my-messages-1280-coarse-mouse-stationary-press');
		await awayAndClosed(bar.y);
	}
	// The bar stays on top there: no place across it ends up on a row.
	expect(overRows).toBe(0);
	expect(tab.errors).toEqual([]);
}, 90_000);

test.skipIf(!CHROME)('1280px, coarse pointer with a mouse: once the mouse has moved, a click on a row picks it', async () => {
	await visit(1280, undefined, 800, COARSE_WITH_MOUSE);
	const bar = await barBox();
	const strip = Math.ceil(bar.left) + 2;
	const picks = async (x: number, y: number) => {
		const seq = await tab.eval<number | null>(`Number(document.elementFromPoint(${x}, ${y})?.closest('${ROWS}')?.dataset.seq ?? NaN)`);
		expect(seq).not.toBeNull();
		await press(x, y);
		await tab.until(`!(${SHOWN}) || window.__closed`, 'the list closed by the pick');
		await tab.until(`${said(seq!)}?.classList.contains('flashed')`, 'the picked message marked', 20_000);
	};
	// Moved to another row.
	await openedUnder(strip, bar.y);
	await mouse(strip - 100, bar.y + 60);
	await shot(tab, 'my-messages-1280-coarse-mouse-moved-to-row');
	await picks(strip - 100, bar.y + 60);
	await shot(tab, 'my-messages-1280-coarse-mouse-row-picked');
	// Moved just off the bar, after a press that picked nothing.
	await awayAndClosed(bar.y);
	await openedUnder(strip, bar.y);
	await press(strip, bar.y);
	await mouse(strip - 3, bar.y);
	await picks(strip - 3, bar.y);
	expect(tab.errors).toEqual([]);
}, 90_000);

test.skipIf(!CHROME)('1280px: a mouse click anywhere on the bar leaves the list open', async () => {
	await visit(1280);
	const bar = await barBox();
	for (let x = Math.ceil(bar.left); x < bar.right; x += 3) {
		await mouse(100, bar.y);
		await tab.until(`!(${SHOWN})`, 'the list closed with the mouse away');
		await mouse(x, bar.y);
		await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y: bar.y, button: 'left', buttons: 1, clickCount: 1 });
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: bar.y, button: 'left', clickCount: 1 });
		await sleep(200);
		expect({ x: x - bar.left, shown: await tab.eval<boolean>(SHOWN) }).toEqual({ x: x - bar.left, shown: true });
		if (x === Math.ceil(bar.left)) await shot(tab, 'my-messages-1280-clicked-bar');
	}
	// Closed by Escape with the mouse still on the bar: a click there opens it again.
	await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
	await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
	await tab.until(`!(${SHOWN})`, 'the list closed by Escape');
	await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: bar.x, y: bar.y, button: 'left', buttons: 1, clickCount: 1 });
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bar.x, y: bar.y, button: 'left', clickCount: 1 });
	await tab.until(SHOWN, 'the list opened by a click on the bar');
	expect(tab.errors).toEqual([]);
}, 60_000);

test.skipIf(!CHROME)('1280px: the conversation is read once on load for the bar, and a closed or open list stops reading while nothing changes', async () => {
	const start = fixture.helperArgs('transcript').length;
	await visit(1280);
	// Count the list's own requests: Codex's live feed separately polls for replacement rollouts.
	const mine = () => tab.eval<string[]>(`performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => name.includes('/transcript/mine'))`);
	await sleep(1_000);
	const before = fixture.helperArgs('transcript').length;
	const asked = await mine();
	expect(before).toBeGreaterThan(0);
	await sleep(1_500);
	expect(await mine()).toEqual(asked);
	// Closed, only the newest part was read: no request for an older one, though the conversation has more.
	expect(fixture.helperArgs('transcript').slice(start, before).some((args) => args.some((arg) => arg.startsWith('--before')))).toBe(false);
	// The bar is full already: a new message while closed asks the server for no more of the list.
	expect(asked.length).toBeGreaterThan(0);
	expect(asked.every((name) => name.includes('newest=12'))).toBe(true);
	appendFileSync(join(fixture.dir, 'transcripts', `${luna.session_id}.jsonl`), line('user', '又說了一句'));
	await tab.until(`document.querySelector('[data-block="transcript"]').innerText.includes('又說了一句')`, 'the new message in the conversation');
	await sleep(1_500);
	expect(await mine()).toEqual(asked);
	recordOf(luna.session_id, conversation(130));
	await openByEdge();
	await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the list');
	await sleep(1_000);
	const calls = await mine();
	await sleep(2_500);
	expect(await mine()).toEqual(calls);
}, TEST_MS);

test.skipIf(!CHROME)('390px: a failed load for a picked message shows its reason and retry at the edge, with the list closed', async () => {
	await visit(390);
	await tapBar();
	await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the list');
	const fail = join(fixture.dir, 'transcripts', `${luna.session_id}.fail`);
	writeFileSync(fail, '紀錄暫時讀不到');
	try {
		await click(rowOf(seqOf(1)));
		await tab.until(`!(${SHOWN}) && document.querySelector('${CHIP}')?.innerText.includes('紀錄暫時讀不到')`, 'the reason at the edge', 15_000);
		await sleep(2_000);
		expect(await retryReachable()).toBe(true);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, 'my-messages-390-failed');
	} finally {
		rmSync(fail, { force: true });
	}
	await click(`${CHIP} .retry`);
	await tab.until(`${said(seqOf(1))}?.classList.contains('flashed')`, 'the message after the retry', 20_000);
}, 60_000);

test.skipIf(!CHROME)('1280px: only the long bar brings up the list, and with no stored place it is in the middle of the window', async () => {
	await visit(1280);
	expect(await tab.eval<string | null>(`localStorage.getItem('${KEY}')`)).toBeNull();
	const bar = await barBox();
	expect(bar.right).toBeLessThanOrEqual(1280);
	expect(bar.bottom - bar.top).toBeGreaterThan((bar.right - bar.left) * 2);
	expect(Math.abs(bar.y - 400)).toBeLessThanOrEqual(1);
	expect(await tab.eval(`getComputedStyle(document.querySelector('${BAR}')).display !== 'none'`)).toBe(true);
	// Just right of the 12px bar is not the bar.
	expect(bar.right - bar.left).toBe(12);
	expect(await tab.eval(`document.elementFromPoint(${bar.right} + 0.5, ${bar.y})?.closest('${BAR}') ?? null`)).toBeNull();
	// The whole right edge, bar's height excepted, and just above and below the bar: nothing.
	for (const y of [5, 100, 300, bar.top - 3, bar.bottom + 3, 700, 795]) {
		await mouse(1279, y);
		await sleep(30);
		expect([y, await tab.eval(SHOWN)]).toEqual([y, false]);
	}
	await mouse(bar.left - 5, bar.y);
	await sleep(150);
	expect(await tab.eval(`!(${SHOWN})`)).toBe(true);
	// Over the bar itself it opens.
	await mouse(bar.x, bar.y);
	await tab.until(SHOWN, 'the list over the bar');
	await shot(tab, 'my-messages-1280-bar-hovered');
	expect(tab.errors).toEqual([]);
}, TEST_MS);

test.skipIf(!CHROME)('1280px: the list has a grip at the right end of its title row, big enough for a finger', async () => {
	await visit(1280);
	await openByEdge();
	const grip = await gripBox();
	const box = await boxOf();
	const title = await tab.eval<{ right: number; top: number; bottom: number }>(`(() => { const r = document.querySelector('${BLOCK} h3').getBoundingClientRect(); return { right: r.right, top: r.top, bottom: r.bottom }; })()`);
	expect(grip.right - grip.left).toBeGreaterThanOrEqual(44);
	expect(grip.bottom - grip.top).toBeGreaterThanOrEqual(44);
	// The far right of the title's own row, after the title.
	expect(box.right - grip.right).toBeLessThanOrEqual(2);
	expect(grip.left).toBeGreaterThanOrEqual(title.right);
	expect(grip.y).toBeGreaterThan(title.top);
	expect(grip.y).toBeLessThan(title.bottom);
	expect(await tab.eval(`document.querySelector('${GRIP}').getAttribute('aria-label')`)).toBeTruthy();
	expect(await tab.eval(`getComputedStyle(document.querySelector('${GRIP}')).cursor`)).toBe('grab');
	expect(await tab.eval(`getComputedStyle(document.querySelector('${GRIP}')).touchAction`)).toBe('none');
	await shot(tab, 'my-messages-1280-grip');
	expect(tab.errors).toEqual([]);
}, TEST_MS);

test.skipIf(!CHROME)('1280px: the grip drags bar and list together at once, with the list open and nothing selected, kept inside the window, and kept across reloads and conversations', async () => {
	await visit(1280);
	await shot(tab, 'my-messages-1280-bar-default');
	await openByEdge();
	const bar0 = await barBox();
	expect(await stored()).toBeNull();

	// Pressed and moved at once, no hold: the bar and the list follow, the list stays, nothing is selected.
	const heldAt = await dragBar(220, { release: false });
	const during = await barBox();
	expect(Math.abs(during.y - 220)).toBeLessThanOrEqual(2);
	expect(await tab.eval(`(${SHOWN}) && window.getSelection().toString() === ''`)).toBe(true);
	// The mouse far from the list while dragging does not close it.
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 100, y: heldAt, button: 'left', buttons: 1 });
	await sleep(100);
	expect(await tab.eval(SHOWN)).toBe(true);
	expect(await stored()).toBeNull();
	await shot(tab, 'my-messages-1280-bar-dragging');
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 100, y: heldAt, button: 'left', clickCount: 1 });
	expect(await tab.eval(SHOWN)).toBe(true);
	expect(Number(await stored())).toBeCloseTo(220 / 800, 1);
	expect(bar0.y).toBeGreaterThan(during.y);

	// Dragged far out of the window: held inside it.
	await dragBar(-500);
	const top = await barBox();
	expect(top.top).toBeGreaterThanOrEqual(0);
	expect((await boxOf()).top).toBeGreaterThanOrEqual(0);
	await dragBar(5000);
	const bottom = await barBox();
	expect(bottom.bottom).toBeLessThanOrEqual(800);
	expect(bottom.bottom).toBeGreaterThan(780);
	expect((await boxOf()).bottom).toBeLessThanOrEqual(800);
	await dragBar(220);

	// Reloaded, and in another conversation: the same place; a smaller window keeps it inside.
	await tab.reload();
	await tab.until(`!!document.querySelector('${BAR}')`, 'the bar');
	expect(Math.abs((await barBox()).y - 220)).toBeLessThanOrEqual(2);
	await shot(tab, 'my-messages-1280-bar-after-reload');
	await tab.navigate(fixture.url + '/?agent=s-agent');
	await tab.until(`!!document.querySelector('[data-block="transcript"] li.said')`, 'the agent conversation');
	expect(Math.abs((await barBox()).y - 220)).toBeLessThanOrEqual(2);
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 150, deviceScaleFactor: 1, mobile: false });
	await sleep(200);
	const small = await barBox();
	expect(small.top).toBeGreaterThanOrEqual(0);
	expect(small.bottom).toBeLessThanOrEqual(150);
	expect(tab.errors).toEqual([]);
}, 60_000);

test.skipIf(!CHROME)('1280px: Escape while the grip is held does not stop the drag from ending, and the bar still opens the list afterwards', async () => {
	await visit(1280);
	await dragBar(250, { release: false });
	await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
	await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
	expect(await tab.eval(SHOWN)).toBe(true);
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1230, y: 250, button: 'left', clickCount: 1 });
	expect(await stored()).not.toBeNull();
	await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
	await tab.until(`!(${SHOWN})`, 'the list closed by Escape');
	await openByEdge();
	expect(tab.errors).toEqual([]);
}, TEST_MS);

test.skipIf(!CHROME)('1280px: with a short list the grip stays under the pointer during a drag, and the bar and list stay inside the window', async () => {
	await visit(1280, '/?agent=s-short');
	await openByEdge();
	await tab.until(`!!document.querySelector('${ROWS}')`, 'the rows');
	await sleep(100);
	const list = await boxOf();
	expect(list.bottom - list.top).toBeLessThan(400);
	const grip = await gripBox();
	await mouse(grip.x, grip.y);
	await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: grip.x, y: grip.y, button: 'left', buttons: 1, clickCount: 1 });
	for (const dy of [-60, -150, -200, -100, 100, 200]) {
		const y = grip.y + dy;
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x, y, button: 'left', buttons: 1 });
		const now = await gripBox();
		expect([dy, Math.abs(now.y - y) <= 4]).toEqual([dy, true]);
		expect(await tab.eval(SHOWN)).toBe(true);
	}
	await shot(tab, 'my-messages-1280-short-dragging');
	// Dragged right down: a short list goes to the window's bottom.
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x, y: 790, button: 'left', buttons: 1 });
	expect((await boxOf()).bottom).toBeGreaterThan(790);
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: grip.x, y: 790, button: 'left', clickCount: 1 });
	const after = await boxOf();
	expect(after.top).toBeGreaterThanOrEqual(0);
	expect(after.bottom).toBeLessThanOrEqual(800);
	expect(await stored()).not.toBeNull();
	expect(tab.errors).toEqual([]);
}, TEST_MS);

/** The bar's height and how many dots it draws (one every 8px). */
const dots = () => tab.eval<{ height: number; dots: number }>(`(() => { const bar = document.querySelector('${BAR}'); return { height: bar.getBoundingClientRect().height, dots: parseFloat(getComputedStyle(bar).getPropertyValue('--dots-h')) / 8 }; })()`);

test.skipIf(!CHROME)('1280px: the bar has a dot for each thing said, at least 44px tall and at most 110px, and grows with a new message', async () => {
	await visit(1280, '/?agent=s-one');
	await tab.until(`parseFloat(getComputedStyle(document.querySelector('${BAR}')).getPropertyValue('--dots-h')) === 8`, 'one dot');
	expect((await dots()).height).toBe(44);
	await shot(tab, 'my-messages-1280-bar-one');
	await visit(1280, '/?agent=s-short');
	await tab.until(`parseFloat(getComputedStyle(document.querySelector('${BAR}')).getPropertyValue('--dots-h')) === 32`, 'four dots');
	expect((await dots()).height).toBe(46);
	await shot(tab, 'my-messages-1280-bar-four');
	// A new thing said: one more dot, without the list ever having been opened.
	appendFileSync(join(fixture.dir, 'transcripts', 's-short.jsonl'), line('user', '又說了一句'));
	await tab.until(`parseFloat(getComputedStyle(document.querySelector('${BAR}')).getPropertyValue('--dots-h')) === 40`, 'five dots', 8_000);
	expect((await dots()).height).toBe(54);
	recordOf('s-short', conversation(4));
	await visit(1280);
	await tab.until(`parseFloat(getComputedStyle(document.querySelector('${BAR}')).getPropertyValue('--dots-h')) === 96`, 'twelve dots');
	// The newest pages hold none of what was said: twelve dots all the same, without the list opened.
	await visit(1280, '/?agent=s-sparse');
	await tab.until(`parseFloat(getComputedStyle(document.querySelector('${BAR}')).getPropertyValue('--dots-h')) === 96`, 'twelve dots from older pages');
	expect(await tab.eval(SHOWN)).toBe(false);
	expect(await dots()).toEqual({ height: 110, dots: 12 });
	await shot(tab, 'my-messages-1280-bar-many');
	expect(tab.errors).toEqual([]);
}, 60_000);

test.skipIf(!CHROME)('1280px: with a tall list the grip stays under the pointer during a drag too, the list scrolls inside the room below it, and letting go moves nothing', async () => {
	await visit(1280);
	await openByEdge();
	await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the whole list');
	await sleep(100);
	const list = await boxOf();
	expect(list.bottom - list.top).toBeGreaterThan(700);
	const grip = await gripBox();
	const bar0 = await barBox();
	await mouse(grip.x, grip.y);
	await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: grip.x, y: grip.y, button: 'left', buttons: 1, clickCount: 1 });
	for (const dy of [50, 150, 300, 450, 250, 100]) {
		const y = grip.y + dy;
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x, y, button: 'left', buttons: 1 });
		const now = await gripBox();
		expect([dy, Math.abs(now.y - y) <= 4]).toEqual([dy, true]);
		const box = await boxOf();
		expect(box.top).toBeGreaterThanOrEqual(0);
		expect(box.bottom).toBeLessThanOrEqual(800);
		// The bar goes as far as the pointer does, beside the list.
		expect(Math.abs((await barBox()).y - Math.min(bar0.y + dy, 800 - 55))).toBeLessThanOrEqual(2);
		expect(await tab.eval(SHOWN)).toBe(true);
	}
	await shot(tab, 'my-messages-1280-tall-dragging');
	const before = await boxOf();
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: grip.x, y: grip.y + 100, button: 'left', clickCount: 1 });
	expect(await boxOf()).toEqual(before);
	expect(await stored()).not.toBeNull();
	expect(tab.errors).toEqual([]);
}, TEST_MS);

test.skipIf(!CHROME)('1280px: the bar held for a second drags nothing and the list still opens over it', async () => {
	await visit(1280);
	const bar = await barBox();
	await mouse(bar.x, bar.y);
	await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: bar.x, y: bar.y, button: 'left', buttons: 1, clickCount: 1 });
	await sleep(900);
	for (let step = 1; step <= 5; step++) await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: bar.x, y: bar.y - step * 40, button: 'left', buttons: 1 });
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bar.x, y: bar.y - 200, button: 'left', clickCount: 1 });
	expect(Math.abs((await barBox()).y - bar.y)).toBeLessThanOrEqual(1);
	expect(await stored()).toBeNull();
	expect(await tab.eval(`window.getSelection().toString() === ''`)).toBe(true);
	await mouse(bar.x, bar.y);
	await tab.until(SHOWN, 'the list over the bar');
	expect(tab.errors).toEqual([]);
}, TEST_MS);

test.skipIf(!CHROME)('1280px: a stored place that is not a number from 0 to 1 puts the bar in the middle, and storage that throws does not break it', async () => {
	await visit(1280);
	for (const bad of ['abc', '', '-1', '1.5', 'NaN', 'Infinity', '[0.2]']) {
		await tab.eval(`localStorage.setItem('${KEY}', ${JSON.stringify(bad)})`);
		await tab.reload();
		await tab.until(`!!document.querySelector('${BAR}')`, 'the bar');
		expect(Math.abs((await barBox()).y - 400)).toBeLessThanOrEqual(1);
	}
	await tab.eval(`localStorage.setItem('${KEY}', '0.25')`);
	await tab.reload();
	await tab.until(`!!document.querySelector('${BAR}')`, 'the bar');
	expect(Math.abs((await barBox()).y - 200)).toBeLessThanOrEqual(1);
	// Storage that throws: the bar is in the middle and still drags and opens.
	await tab.send('Page.addScriptToEvaluateOnNewDocument', {
		source: `Object.defineProperty(window, 'localStorage', { get() { throw new Error('no storage'); } })`
	});
	await tab.reload();
	await tab.until(`!!document.querySelector('${BAR}')`, 'the bar');
	expect(Math.abs((await barBox()).y - 400)).toBeLessThanOrEqual(1);
	await dragBar(300);
	expect(Math.abs((await barBox()).y - 300)).toBeLessThanOrEqual(2);
}, 60_000);

test.skipIf(!CHROME)('390px: a finger drags the bar and the list by the grip and keeps the place; a press on the bar opens the list and a second one closes it', async () => {
	await visit(390);
	const bar = await barBox();
	expect(Math.abs(bar.y - 400)).toBeLessThanOrEqual(1);
	// Held on the bar itself and moved: nothing drags; the press opened the list as it went down, once (#789).
	await tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bar.x, y: bar.y }] });
	await sleep(650);
	for (let step = 1; step <= 5; step++) await tab.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: bar.x, y: bar.y - step * 40 }] });
	await tab.liftFinger();
	await sleep(100);
	expect(Math.abs((await barBox()).y - bar.y)).toBeLessThanOrEqual(1);
	expect(await stored()).toBeNull();
	// Its grip, touched and moved up, takes bar and list along with the list open.
	expect(await tab.eval(SHOWN)).toBe(true);
	await tab.until(`!!document.querySelector('${ROWS}')`, 'the rows');
	await sleep(100);
	const grip = await gripBox();
	await tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: grip.x, y: grip.y }] });
	for (let step = 1; step <= 5; step++) await tab.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: grip.x, y: grip.y - step * 40 }] });
	await sleep(100);
	expect(await tab.eval(SHOWN)).toBe(true);
	// The bar follows the finger.
	expect(Math.abs((await barBox()).y - 200)).toBeLessThanOrEqual(2);
	await shot(tab, 'my-messages-390-bar-dragging');
	await tab.liftFinger();
	await sleep(100);
	expect(await tab.eval(SHOWN)).toBe(true);
	const kept = Number(await stored());
	expect(kept).toBeLessThan(0.5);
	await tab.reload();
	await tab.until(`!!document.querySelector('${BAR}')`, 'the bar');
	expect(Math.abs((await barBox()).y - kept * 800)).toBeLessThanOrEqual(2);
	await shot(tab, 'my-messages-390-bar-after-reload');
	// Pressed: opens, beside the handle and inside the window; pressed again: closes.
	await tapBar();
	await tab.until(SHOWN, 'the list');
	const box = await boxOf();
	expect(box.top).toBeGreaterThanOrEqual(0);
	expect(box.bottom).toBeLessThanOrEqual(800);
	await shot(tab, 'my-messages-390-list');
	await tapBar();
	await tab.until(`!(${SHOWN})`, 'the list closed by the second tap');
	expect(await tab.eval(FITS)).toBe(true);
	expect(tab.errors).toEqual([]);
}, 60_000);

test.skipIf(!CHROME)('1280px: the bar can be reached with the keyboard: Enter opens the list and Enter again closes it', async () => {
	await visit(1280);
	await tab.eval(`document.querySelector('${BAR}').focus()`);
	await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
	await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
	await tab.until(SHOWN, 'the list opened by Enter');
	await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
	await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
	await tab.until(`!(${SHOWN})`, 'the list closed by Enter');
}, TEST_MS);

// The dots before the server answers: the count it gave last time in this browser.
const COUNTS = 'lat-board-my-messages-counts';
const DOTS_H = `parseFloat(getComputedStyle(document.querySelector('${BAR}')).getPropertyValue('--dots-h'))`;
/** Load `path` (a reload when null) with the answers of /mine held until `window.release()`; `window.firstFrame` is the dots the bar has on the first frame it is drawn.
 *  `storage` is run in the new document before the page's own scripts: the page still open reads again whenever
 *  its conversation changes and writes the counts back, so what the test wrote into storage just before the load could be overwritten by it. */
let heldScript: string | undefined;
async function loadHeld(path: string | null, storage = '') {
	const first = `(() => { window.firstFrame = null; const look = () => { const bar = document.querySelector('${BAR}'); if (bar) window.firstFrame = { dots: parseFloat(getComputedStyle(bar).getPropertyValue('--dots-h')) / 8, height: bar.getBoundingClientRect().height }; else requestAnimationFrame(look); }; requestAnimationFrame(look); })()`;
	if (heldScript) await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: heldScript });
	heldScript = ((await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `${storage}; ${holdRequests('/transcript/mine')}; ${first}` })) as { identifier: string }).identifier;
	if (path === null) await tab.reload();
	else await tab.navigate(fixture.url + path);
	await tab.until(`window.firstFrame !== null`, 'the bar');
}

// #754, where a row still comes to lie under a mouse that has not moved: the bar is drawn tall for a remembered
// count, the mouse opens the list near its top, and the server's smaller count makes it short.
test.skipIf(!CHROME)('1280px, coarse pointer with a mouse: when the bar gets shorter under a still mouse, a press on the row now there picks nothing; after a move it picks', async () => {
	await visit(1280, '/?agent=s-short', 800, COARSE_WITH_MOUSE);
	await loadHeld(null, `localStorage.setItem('${COUNTS}', JSON.stringify([['agent:s-short', 50]]))`);
	await tab.until(`!!document.querySelector('[data-block="transcript"] li.said')`, 'the conversation');
	await sleep(300);
	const tall = await barBox();
	expect(tall.bottom - tall.top).toBe(110);
	const [x, y] = [tall.right - 20, tall.top + 6];
	await mouse(x, y);
	await tab.until(SHOWN, 'the list');
	await tab.eval(`window.release()`);
	await tab.until(`document.querySelectorAll('${ROWS}').length >= 4 && document.querySelector('${BAR}').getBoundingClientRect().height < 60`, 'the rows and the short bar');
	await sleep(200);
	const under = () => tab.eval<string | null>(`document.elementFromPoint(${x}, ${y})?.closest('${ROWS}')?.dataset.seq ?? null`);
	expect(await under()).not.toBeNull();
	await press(x, y);
	await sleep(300);
	expect(await tab.eval(`({ shown: ${SHOWN}, focused: !!document.activeElement?.closest('${BLOCK}'), marked: !!document.querySelector('[data-block="transcript"] li.flashed') })`)).toEqual({ shown: true, focused: false, marked: false });
	await mouse(x - 1, y);
	await press(x - 1, y);
	await tab.until(`!(${SHOWN}) && !!document.querySelector('[data-block="transcript"] li.flashed')`, 'the row picked after a move');
	expect(tab.errors).toEqual([]);
}, 60_000);

test.skipIf(!CHROME)('1280px: a conversation seen before draws its remembered dots before the server answers, and the server count replaces them', async () => {
	await visit(1280, '/?agent=s-short');
	await tab.until(`${DOTS_H} === 32`, 'four dots');
	await loadHeld(null);
	expect(await tab.eval(`window.firstFrame`)).toEqual({ dots: 4, height: 46 });
	await shot(tab, 'my-messages-1280-first-frame-reload');
	// Said once more while the answer is still on its way: the answer's count wins.
	appendFileSync(join(fixture.dir, 'transcripts', 's-short.jsonl'), line('user', '又說了一句'));
	await sleep(500);
	expect((await dots()).dots).toBe(4);
	await tab.eval(`window.release()`);
	await tab.until(`${DOTS_H} === 40`, 'five dots from the server');
	expect(JSON.parse(await tab.eval<string>(`localStorage.getItem('${COUNTS}')`))).toContainEqual(['agent:s-short', 5]);
	// Away to another conversation and back: the first frame of the one seen again has its dots.
	await loadHeld('/?agent=s-one');
	expect((await tab.eval<{ dots: number }>(`window.firstFrame`)).dots).toBe(0);
	await tab.eval(`window.release()`);
	await tab.until(`${DOTS_H} === 8`, 'one dot from the server');
	await loadHeld('/?agent=s-short');
	expect(await tab.eval(`window.firstFrame`)).toEqual({ dots: 5, height: 54 });
	await shot(tab, 'my-messages-1280-first-frame-switched-back');
	expect(tab.errors).toEqual([]);
	recordOf('s-short', conversation(4));
}, 60_000);

test.skipIf(!CHROME)('1280px: a conversation not seen before waits for the server, and the remembered counts are capped', async () => {
	await visit(1280, '/?agent=s-short');
	await tab.until(`${DOTS_H} === 32`, 'four dots');
	await loadHeld(null, `localStorage.removeItem('${COUNTS}')`);
	expect(await tab.eval(`window.firstFrame`)).toEqual({ dots: 0, height: 44 });
	await tab.eval(`window.release()`);
	await tab.until(`${DOTS_H} === 32`, 'four dots from the server');
	// 200 are kept: the longest unseen one goes when another is added.
	await tab.eval(`localStorage.setItem('${COUNTS}', JSON.stringify(Array.from({ length: 200 }, (_, index) => ['agent:old-' + index, 3])))`);
	await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: heldScript });
	await tab.navigate(fixture.url + '/?agent=s-one');
	await tab.until(`JSON.parse(localStorage.getItem('${COUNTS}') ?? '[]').some(([key]) => key === 'agent:s-one')`, 'the count kept');
	const kept = JSON.parse(await tab.eval<string>(`localStorage.getItem('${COUNTS}')`)) as [string, number][];
	expect(kept.length).toBe(200);
	expect(kept.some(([key]) => key === 'agent:old-0')).toBe(false);
	expect(kept.at(-1)).toEqual(['agent:s-one', 1]);
}, 60_000);

test.skipIf(!CHROME)('1280px: storage that throws or holds rubbish draws no remembered dots and the server count still shows', async () => {
	await visit(1280, '/?agent=s-short');
	await tab.until(`${DOTS_H} === 32`, 'four dots');
	await loadHeld(null, `localStorage.setItem('${COUNTS}', '{not json')`);
	expect((await tab.eval<{ dots: number }>(`window.firstFrame`)).dots).toBe(0);
	await tab.eval(`window.release()`);
	await tab.until(`${DOTS_H} === 32`, 'four dots from the server');
	await tab.send('Page.addScriptToEvaluateOnNewDocument', {
		source: `Object.defineProperty(window, 'localStorage', { get() { throw new Error('no storage'); } })`
	});
	await loadHeld(null);
	expect((await tab.eval<{ dots: number }>(`window.firstFrame`)).dots).toBe(0);
	await tab.eval(`window.release()`);
	await tab.until(`${DOTS_H} === 32`, 'four dots from the server');
	expect(tab.errors).toEqual([]);
}, 60_000);

// #755: the open list is flush against the bar when it opens, and stays. A layout read inside
// requestAnimationFrame comes before the bar's new width has reached the list, so two other things are judged:
// a screenshot taken with the script stopped (`debugger`) soon after the step that opens the list, and a layout
// read inside every rendering step, just before paint (`recordReads`). Known limit: taking the screenshot may itself render, so it is not
// proof of the first frame painted in normal running, and an offset that lasts one frame may be missed.
// The list and the handle get colours of their own, so the list is found by its pixels wherever it is; a square
// in the corner turns from 0 to 1 in the opening step and to 2 once the script goes on.
const PAINT = `(() => {
	const style = document.createElement('style');
	style.textContent = '${BLOCK} { background: rgb(255, 230, 255) !important; border-color: rgb(150, 0, 150) !important; box-shadow: none !important } ${BAR}::after { background: rgb(220, 255, 220) !important; border-color: rgb(0, 110, 0) !important }';
	const square = document.createElement('div');
	square.style.cssText = 'position: fixed; left: 0; top: 0; width: 8px; height: 8px; z-index: 999; pointer-events: none';
	window.__mark = (n) => (square.style.background = 'rgb(200, 100, ' + n * 20 + ')');
	window.__mark(0);
	document.head.append(style);
	document.body.append(square);
})()`;
/** As `recordReads`, marking the opening step and then stopping the script in a task of its own. With `off`,
 *  the control: the list is drawn `off` px left of its place from that step until the script goes on. */
const watchOpening = (off: number) =>
	`window.__mark(0); window.__resumed = false; ${recordReads(
		`window.__mark(1); list.style.translate = '${-off}px';`,
		`scheduler.postTask(() => { debugger; window.__mark(2); list.style.translate = ''; window.__resumed = true; }, { priority: 'user-blocking' });`
	)}`;
interface Picture {
	/** The number in the corner square; -1 when the picture has none. */
	n: number;
	/** Whether any pixel of the list is in the picture. */
	shown: boolean;
	/** The list's right edge and the handle's left edge on the row through the bar's middle. */
	listRight: number | null;
	barLeft: number | null;
	png: string;
}
/** The pixels of a screenshot's PNG: 8 bits a channel, RGB or RGBA, not interlaced, as Chrome writes them. */
function pixels(png: Buffer) {
	const width = png.readUInt32BE(16);
	const height = png.readUInt32BE(20);
	const [depth, colour, , , interlace] = png.subarray(24, 29);
	if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0) throw new Error(`a PNG this cannot read: depth ${depth}, colour type ${colour}, interlace ${interlace}`);
	const parts: Buffer[] = [];
	for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
	const packed = inflateSync(Buffer.concat(parts));
	const size = colour === 6 ? 4 : 3;
	const line = width * size;
	const data = new Uint8Array(line * height);
	for (let y = 0; y < height; y++) {
		const filter = packed[y * (line + 1)];
		for (let i = 0; i < line; i++) {
			const at = y * line + i;
			const left = i < size ? 0 : data[at - size];
			const up = y ? data[at - line] : 0;
			const corner = y && i >= size ? data[at - line - size] : 0;
			// Paeth: whichever of the three is nearest to left + up - corner.
			const [dl, du, dc] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
			const predicted = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : dl <= du && dl <= dc ? left : du <= dc ? up : corner;
			data[at] = packed[y * (line + 1) + 1 + i] + predicted;
		}
	}
	return { width, height, size, data };
}
/** What a screenshot shows, on the row `y` through the bar's middle. */
function readPicture(png: string, y: number): Picture {
	const { width, height, size, data } = pixels(Buffer.from(png, 'base64'));
	const is = (at: number, r: number, g: number, b: number) => Math.abs(data[at] - r) <= 2 && Math.abs(data[at + 1] - g) <= 2 && Math.abs(data[at + 2] - b) <= 2;
	const list = (at: number) => is(at, 255, 230, 255) || is(at, 150, 0, 150);
	const handle = (at: number) => is(at, 220, 255, 220) || is(at, 0, 110, 0);
	let shown = false;
	for (let at = 0; !shown && at < width * height * size; at += size) shown = list(at);
	let listRight: number | null = null;
	let barLeft: number | null = null;
	for (let x = 0; x < width; x++) {
		const at = (y * width + x) * size;
		if (list(at)) listRight = x + 1;
		if (barLeft === null && handle(at)) barLeft = x;
	}
	const corner = (4 * width + 4) * size;
	const n = Math.abs(data[corner] - 200) <= 2 && Math.abs(data[corner + 1] - 100) <= 2 ? Math.round(data[corner + 2] / 20) : -1;
	return { n, shown, listRight, barLeft, png };
}
/** Screenshots before `open`, with the script stopped after the opening step, and at rest with every row;
 *  and the layout reads taken meanwhile. */
async function stoppedOpening(open: () => Promise<unknown>, y: number, off = 0) {
	const pages = (await (await fetch(`http://127.0.0.1:${browser!.debugPort}/json/list`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
	// A second connection to the same tab: the debugger says by an event that it stopped, which `Tab` does not hand on.
	const socket = new WebSocket(pages.find((page) => page.type === 'page' && page.url.startsWith(fixture.url))!.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', () => reject(new Error('the debugger connection did not open')), { once: true });
	});
	let sent = 0;
	let stopped = false;
	const send = (method: string) => socket.send(JSON.stringify({ id: ++sent, method }));
	socket.addEventListener('message', (event) => {
		if (JSON.parse(String(event.data)).method === 'Debugger.paused') stopped = true;
	});
	const picture = async () => readPicture(((await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string }).data, y);
	try {
		send('Debugger.enable');
		await tab.eval(watchOpening(off));
		const before = await picture();
		// Not awaited yet: input to a page whose script is stopped may not be answered until it goes on.
		const opening = open();
		opening.catch(() => {});
		const deadline = Date.now() + 10_000;
		while (!stopped) {
			if (Date.now() > deadline) throw new Error('the script did not stop after the step that opened the list');
			await sleep(20);
		}
		const halted = await picture();
		send('Debugger.resume');
		await opening;
		await tab.until(`document.querySelectorAll('${ROWS}').length === 130`, 'the whole list');
		await tab.until(`window.__resumed`, 'the script going on');
		const listed = await tab.eval<number>(`window.__reads.length`);
		await readsSoFar(listed + 5);
		const resting = await picture();
		return { before, halted, resting, reads: await readsSoFar(1) };
	} finally {
		// Closing the connection also lets a stopped script go on.
		socket.close();
	}
}

/** A mouse as the only pointer; the scrollbar stays. */
const FINE_WITH_MOUSE = ['--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2'];
const OPENINGS = [
	{ name: '390px, a finger tap', width: 390, args: [] as string[], coarse: true, finger: true, scale: 100 },
	{ name: '1280px, coarse pointer, mouse hover', width: 1280, args: COARSE_WITH_MOUSE, coarse: true, finger: false, scale: 100 },
	{ name: '1280px, coarse pointer, mouse hover, overall size 150%', width: 1280, args: COARSE_WITH_MOUSE, coarse: true, finger: false, scale: 150 },
	{ name: '1280px, fine pointer, mouse hover, beside a scrollbar', width: 1280, args: FINE_WITH_MOUSE, coarse: false, finger: false, scale: 100 }
];

for (const { name, width, args, coarse, finger: byFinger, scale } of OPENINGS) {
	test.skipIf(!CHROME)(`${name}: the list is flush against the bar in the stopped-page screenshot and the layout reads, and stays`, async () => {
		await visit(width, undefined, 800, args);
		if (scale !== 100) {
			await tab.eval(`localStorage.setItem('lat-board-scale', '${scale}')`);
			await tab.reload();
			await tab.until(`!!document.querySelector('[data-block="transcript"] li.said')`, 'the conversation');
		}
		// What the closed list has read: it opens with rows, not with a turning "loading" mark.
		await tab.until(`${DOTS_H} === 96`, 'twelve dots');
		expect(await tab.eval(`matchMedia('(pointer: coarse)').matches`)).toBe(coarse);
		expect(await tab.eval(`matchMedia('(pointer: fine)').matches`)).toBe(!coarse);
		const closed = await barBox();
		expect(closed.right - closed.left).toBe(coarse ? 30 : 12);
		if (!coarse) {
			expect(await scrollbarWidth()).toBeGreaterThan(5);
			expect(width - closed.right).toBe(await scrollbarWidth());
		}
		await tab.eval(PAINT);
		// The mouse goes to where the bar is now: it can have moved left of a scrollbar since it was read.
		const open = async () => (byFinger ? tapBar() : mouse((await barBox()).x, closed.y));

		/** Closed again, for the control. */
		const close = async () => {
			if (byFinger) await tab.swipe(40, 300, 0, { steps: 1 });
			else await mouse(100, closed.y);
			await tab.until(`!(${SHOWN})`, 'the list closed');
		};
		for (const off of [0, 10]) {
			const { before, halted, resting, reads } = await stoppedOpening(open, Math.round(closed.y), off);
			// As wide as it was closed, wherever it is now (left of a scrollbar first seen as it opens); the
			// list is flush against the 12px handle at its right.
			const box = await barBox();
			expect(box.right - box.left).toBe(closed.right - closed.left);
			const bar = { left: box.right - 12 };
			expect((await boxOf()).right).toBe(bar.left);
			// Nothing of the list before; the picture taken at the stop shows it, marked by the opening step.
			expect({ n: before.n, shown: before.shown }).toEqual({ n: 0, shown: false });
			// Flush in the pixels, or, for the control, the gap it holds over the stop.
			expect({ n: halted.n, shown: halted.shown, listRight: halted.listRight, barLeft: halted.barLeft }).toEqual({ n: 1, shown: true, listRight: bar.left - off, barLeft: bar.left });
			expect({ n: resting.n, listRight: resting.listRight, barLeft: resting.barLeft }).toEqual({ n: 2, listRight: bar.left, barLeft: bar.left });
			// The read in every rendering step: neither edge moves (the control's holds until the script goes on).
			expect(reads[0].held).toBe(true);
			expect(reads).toEqual(reads.map(({ step, held }) => ({ step, held, listRight: bar.left - (held ? off : 0), barLeft: bar.left })));
			if (process.env.LAT_BOARD_SHOTS) {
				mkdirSync(process.env.LAT_BOARD_SHOTS, { recursive: true });
				const file = (what: string, picture: Picture) => writeFileSync(join(process.env.LAT_BOARD_SHOTS!, `755 ${name} - ${what}.png`), Buffer.from(picture.png, 'base64'));
				if (off) file('control stopped-page screenshot', halted);
				else {
					file('stopped-page screenshot', halted);
					file('resting', resting);
				}
				const edges = (picture: Picture) => `${picture.listRight}/${picture.barLeft}`;
				console.log(`${name}, ${off ? 'control' : 'product'} (list right/handle left): stopped-page screenshot ${edges(halted)}, resting ${edges(resting)}; ${reads.length} layout reads, first ${reads[0].listRight}/${reads[0].barLeft}, others ${JSON.stringify([...new Set(reads.slice(1).map((read) => `${read.listRight}/${read.barLeft}`))])}`);
			}
			await close();
		}
		expect(tab.errors).toEqual([]);
	}, 90_000);
}

// #789: a long press left the row it ended on grey, as `:hover` stays on after a finger lifts.
for (const [name, args, grey] of [['coarse pointer with a mouse', COARSE_WITH_MOUSE, false], ['fine pointer', FINE_WITH_MOUSE, true]] as const) {
	test.skipIf(!CHROME)(`1280px, ${name}: a row under the mouse ${grey ? 'is' : 'is not'} grey, and one reached with the keyboard is`, async () => {
		await visit(1280, undefined, 800, [...args], false);
		await openByEdge();
		await tab.until(`document.querySelectorAll('${ROWS}').length > 3`, 'rows');
		const row = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelectorAll('${ROWS}')[2].getBoundingClientRect(); return { x: r.x + 40, y: r.y + r.height / 2 }; })()`);
		await mouse(row.x, row.y);
		await drawn();
		const background = (index: number) => tab.eval<string>(`getComputedStyle(document.querySelectorAll('${ROWS}')[${index}]).backgroundColor`);
		expect(await tab.eval<boolean>(`document.querySelectorAll('${ROWS}')[2].matches(':hover')`)).toBe(true);
		expect((await background(2)) !== 'rgba(0, 0, 0, 0)').toBe(grey);
		await tab.eval(`document.querySelectorAll('${ROWS}')[3].focus({ focusVisible: true })`);
		await drawn();
		expect(await tab.eval<boolean>(`document.querySelectorAll('${ROWS}')[3].matches(':focus-visible')`)).toBe(true);
		expect(await background(3)).not.toBe('rgba(0, 0, 0, 0)');
		expect(tab.errors).toEqual([]);
	}, TEST_MS);
}

// #789: a long press in the title row's empty space beside the grip selected text.
for (const [name, width, args, coarse] of [['360px, touch', 360, [], true], ['1280px, fine pointer', 1280, FINE_WITH_MOUSE, false]] as const) {
	test.skipIf(!CHROME)(`${name}: the title row ${coarse ? 'computes user-select none and its title computes text' : 'and its title compute user-select auto, neither rule applies'}`, async () => {
		await visit(width, undefined, 800, [...args], coarse);
		await setOpen(true);
		const styles = await tab.eval<Record<string, unknown>>(`(() => { const head = getComputedStyle(document.querySelector('${BLOCK} .head')); const h3 = getComputedStyle(document.querySelector('${BLOCK} h3')); return { coarse: matchMedia('(pointer: coarse)').matches, head: head.userSelect, headWebkit: head.webkitUserSelect, h3: h3.userSelect, h3Webkit: h3.webkitUserSelect }; })()`);
		expect(styles).toEqual(coarse
			? { coarse: true, head: 'none', headWebkit: 'none', h3: 'text', h3Webkit: 'text' }
			: { coarse: false, head: 'auto', headWebkit: 'auto', h3: 'auto', h3Webkit: 'auto' });
		expect(tab.errors).toEqual([]);
	}, TEST_MS);
}
