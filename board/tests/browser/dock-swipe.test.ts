// The phone's dock while a 終端分頁 is open: a swipe left on the command line brings the 按鍵面板 in
// its place, a swipe right brings the line back. In a real browser with touch emulated, finger moves
// sent as touch events: the panel follows one to one, goes past a quarter of the width or a quick
// flick (the ticket's numbers, also pinned in unit/swipe), a mostly vertical drag does nothing, the box keeps its own
// drags while it has the focus and the on-screen keyboard is up (a shrunken visual viewport stands in for
// one), and only then, whatever text it holds, a swipe over the screen scrolls it and never switches, the dots show
// the panel that shows. `SCREEN_TAB_SHOTS` names a folder for screenshots.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { sleep, startFixture, type Fixture } from '../harness.ts';
import { launchChrome, TEST_MS, WHEEL_WINDOW, type Browser, type Tab } from '../browser.ts';
import { keyboardModel, KEYBOARD_MS } from '../keyboard-model.ts';
/** The ticket's numbers, written here as they are: a quarter of the width, 0.3px/ms. */
const QUARTER = 0.25;
const FLICK = 0.3;

const SHOTS = process.env.SCREEN_TAB_SHOTS;
const PANE = 'wA:p-s-plain';
const WIDE = Array.from({ length: 50 }, (_, index) => `row ${index + 1} ${'x'.repeat(120)}`).join('\r\n');

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2' } });
	cookie = await fixture.login('dock-swipe');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-plain.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '跑一下單元測試' }) + '\n');
	fixture.setHcom({ agents: [] });
	const agent = { agent: 'claude', agent_session: { kind: 'id', value: 's-plain' }, agent_status: 'idle', cwd: '/home/someone/projects/s-plain', pane_id: PANE, tab_id: 'wA:t-s-plain', workspace_id: 'wA' };
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: [agent],
			panes: [{ pane_id: PANE, workspace_id: 'wA', cwd: agent.cwd, tab_id: agent.tab_id }],
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: [{ tab_id: agent.tab_id, workspace_id: 'wA', label: '分頁-plain' }],
			screens: { [PANE]: [WIDE] }
		})
	);
	await fixture.refresh(cookie);
	if (SHOTS) mkdirSync(SHOTS, { recursive: true });
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
});
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});

async function visit(args: string[] = [], { width = 390, height = 844, scripts = [] as string[] } = {}) {
	browser = await launchChrome({ screen: `document.querySelector('.detail')?.innerText ?? ''`, args, scripts });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
	await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	// As the page a phone shows: without it the box is the active element but never matches :focus.
	await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-plain` });
	// A tap before the page has started does nothing.
	await tab.started();
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '終端').click()`);
	await tab.until(`!!document.querySelector('.screen-panel pre') && !!document.querySelector('.dock .keys-pane')`, 'the screen');
}
async function shot(name: string) {
	if (!SHOTS) return;
	const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
	writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}
/** How far the key panel's left edge lies from the dock's right edge: the dock's width while the line shows, 0 for the keys. */
const offset = () => tab.eval<number>(`(() => { const dock = document.querySelector('.dock').getBoundingClientRect(); return Math.round((document.querySelector('.dock .keys-pane').getBoundingClientRect().left - dock.left) * 10) / 10; })()`);
const dockWidth = () => tab.eval<number>(`document.querySelector('.dock').getBoundingClientRect().width`);
const dots = () => tab.eval<number[]>(`[...document.querySelectorAll('.dock .dots i')].map((dot) => (dot.classList.contains('on') ? 1 : 0))`);
const showing = async () => ((await offset()) < 2 ? 'keys' : 'bar');
/** After the finger is up: the panel's slide to where it rests has run out. A busy host draws the slide late, so the wait is for it to end, not a fixed time. */
const settle = async () => {
	await sleep(350);
	await tab.until(`!document.querySelector('.dock .swipe.dragging') && document.querySelector('.dock .track').getAnimations().length === 0`, 'the panel to come to rest');
};
/** A point of the command line that is not its box: the strip under the controls. */
const edge = () => tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('.dock .cmd').getBoundingClientRect(); return { x: r.right - 6, y: r.bottom - 5 }; })()`);
const box = () => tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('.dock textarea').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);

test('a slow swipe left past a quarter of the width shows the keys, a slow swipe right shows the line; the dots follow', async () => {
	await visit();
	const width = await dockWidth();
	const start = await box();
	expect(await showing()).toBe('bar');
	expect(await dots()).toEqual([1, 0]);
	const far = Math.ceil(width * QUARTER) + 12;
	await tab.swipe(start.x, start.y, -far, { ms: 700 });
	await settle();
	expect(await showing()).toBe('keys');
	expect(await offset()).toBeLessThan(2);
	expect(await dots()).toEqual([0, 1]);
	await shot('swipe-keys-dark');
	// Back: from the keys, right.
	await tab.swipe(width / 2, (await edge()).y, far, { ms: 700 });
	await settle();
	expect(await showing()).toBe('bar');
	expect(await dots()).toEqual([1, 0]);
}, TEST_MS);

test('a slow swipe short of a quarter of the width goes back; a quick flick of the same distance switches', async () => {
	await visit();
	const width = await dockWidth();
	const start = await box();
	const short = Math.floor(width * QUARTER) - 12;
	// Slow: about 0.04px per ms.
	await tab.swipe(start.x, start.y, -short, { ms: 2_000, steps: 20 });
	await settle();
	expect(await showing()).toBe('bar');
	// Quick: the same distance in 60ms is 1.5px per ms, five times the flick speed.
	expect(short / 60).toBeGreaterThan(FLICK * 4);
	await tab.swipe(start.x, start.y, -short, { ms: 60, steps: 6 });
	await settle();
	expect(await showing()).toBe('keys');
	// And a quick flick right brings the line back.
	await tab.swipe(width / 2, (await edge()).y, short, { ms: 60, steps: 6 });
	await settle();
	expect(await showing()).toBe('bar');
}, TEST_MS);

test('while the finger is down the panel is where the finger moved it, to the pixel, with no pull back; past the end it stays at the end', async () => {
	await visit();
	const width = await dockWidth();
	const start = await box();
	await tab.swipe(start.x, start.y, -120, { ms: 300, hold: true });
	await sleep(100);
	expect(await offset()).toBeCloseTo(width - 120, 0);
	await shot('swipe-mid-drag');
	await tab.liftFinger();
	await settle();
	expect(await showing()).toBe('keys');
	// Dragging the keys further left, where there is nothing after them: they stay at the end.
	await tab.swipe(width - 40, (await edge()).y, -150, { ms: 300, hold: true });
	await sleep(100);
	expect(await offset()).toBeCloseTo(0, 0);
	await tab.liftFinger();
	await settle();
	// Back to the line by a slow swipe right, then:
	await tab.swipe(30, (await edge()).y, width - 60, { ms: 600 });
	await settle();
	// Dragging the line right, where there is nothing before it: it does not move.
	expect(await showing()).toBe('bar');
	await tab.swipe(80, start.y, 150, { ms: 300, hold: true });
	await sleep(100);
	expect(await offset()).toBeCloseTo(width, 0);
	await tab.liftFinger();
}, TEST_MS);

test('a drag that is mostly vertical does nothing, and no key panel appears', async () => {
	await visit();
	const start = await edge();
	await tab.swipe(start.x - 100, start.y, -9, { dy: -80, ms: 300 });
	await settle();
	expect(await showing()).toBe('bar');
	await tab.swipe(start.x - 100, start.y, -60, { dy: -90, ms: 300 });
	await settle();
	expect(await showing()).toBe('bar');
}, TEST_MS);

/** The phone's on-screen keyboard, `px` tall, as the visual viewport shows it (Chrome shows none here); 0 takes it away.
 *  `pannedTo` is how far the visible part has moved down the page, as iOS moves it to show the box. */
const keyboard = (px: number, pannedTo = 0) =>
	tab.eval(`(() => {
		const proto = VisualViewport.prototype;
		window.realHeight ??= Object.getOwnPropertyDescriptor(proto, 'height');
		window.realTop ??= Object.getOwnPropertyDescriptor(proto, 'offsetTop');
		Object.defineProperty(proto, 'height', ${px} ? { configurable: true, get: () => innerHeight - ${px} } : window.realHeight);
		Object.defineProperty(proto, 'offsetTop', ${pannedTo} ? { configurable: true, get: () => ${pannedTo} } : window.realTop);
		visualViewport.dispatchEvent(new Event('resize'));
		return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))));
	})()`);
/** Put this text in the box as typing would, with or without the focus left in it. */
const fill = (text: string, focused: boolean) =>
	tab.eval(`(() => {
		const box = document.querySelector('.dock textarea');
		box.value = ${JSON.stringify(text)};
		box.dispatchEvent(new Event('input', { bubbles: true }));
		box[${JSON.stringify(focused ? 'focus' : 'blur')}]();
		return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))));
	})()`);
const boxValue = () => tab.eval<string>(`document.querySelector('.dock textarea').value`);
const boxFocused = () => tab.eval<boolean>(`document.activeElement === document.querySelector('.dock textarea')`);

const LONG = Array.from({ length: 30 }, (_, index) => `第 ${index + 1} 行`).join('\n');
for (const [name, text] of [['no text', ''], ['one line', '跑一下測試'], ['several lines', '一\n二\n三'], ['more than the box shows', LONG]] as const) {
	for (const focused of [false, true]) {
		test(`keyboard down, ${name}, ${focused ? 'the focus left in the box' : 'no focus'}: a swipe from the box shows the keys, one back the line, the text kept`, async () => {
			await visit();
			const width = await dockWidth();
			await fill(text, focused);
			if (text === LONG) expect(await tab.eval(`(() => { const box = document.querySelector('.dock textarea'); return box.scrollHeight > box.clientHeight; })()`)).toBe(true);
			const start = await box();
			await tab.eval(`(() => { window.sent = 0; document.querySelector('.dock form').addEventListener('submit', () => window.sent++, true); })()`);
			const prefix = `box-${name.replaceAll(' ', '-')}-${focused ? 'focused' : 'unfocused'}`;
			await shot(`${prefix}-1-before`);
			await tab.swipe(start.x, start.y, -(width / 2), { ms: 400, hold: true });
			await sleep(100);
			expect(await offset()).toBeCloseTo(width / 2, 0);
			await shot(`${prefix}-2-mid`);
			await tab.liftFinger();
			await settle();
			expect(await showing()).toBe('keys');
			expect(await boxFocused()).toBe(false);
			await shot(`${prefix}-3-keys`);
			await tab.swipe(60, start.y, width / 2, { ms: 400 });
			await settle();
			expect(await showing()).toBe('bar');
			// Nothing sent, nothing lost, and no focus, which would bring up the keyboard.
			expect(await boxValue()).toBe(text);
			expect(await boxFocused()).toBe(false);
			expect(await tab.eval<number>('window.sent')).toBe(0);
			await shot(`${prefix}-4-back`);
		}, TEST_MS);
	}
}

test('attached files stay through a swipe there and back, and a phone held sideways swipes from a box with text too', async () => {
	await visit();
	await tab.eval(`(() => {
		const data = new DataTransfer();
		data.items.add(new File(['notes'], 'notes.txt'));
		document.querySelector('.dock textarea').dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
	})()`);
	await tab.until(`document.querySelector('.dock .tray .name')?.textContent === 'notes.txt'`, 'the attached file');
	for (const [width, height] of [[390, 844], [844, 390]]) {
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
		await tab.until(`innerWidth === ${width}`, 'the new size');
		await fill('跑一下測試', true);
		const across = await dockWidth();
		const start = await box();
		await tab.swipe(start.x, start.y, -across * 0.4, { ms: 400 });
		await settle();
		expect(await showing()).toBe('keys');
		await shot(`attached-${width}-keys`);
		// The dock does not start at the page's left edge beside the roster.
		await tab.swipe(start.x - across * 0.2, start.y, across * 0.4, { ms: 400 });
		await settle();
		expect(await showing()).toBe('bar');
		expect(await boxValue()).toBe('跑一下測試');
		expect(await tab.eval(`document.querySelector('.dock .tray .name')?.textContent`)).toBe('notes.txt');
		await shot(`attached-${width}-back`);
	}
}, TEST_MS);

/** Note where a touch about to start at this point will land, the box as it is, and every pointer, touch and scroll event after. */
const watchTouch = (finger: { x: number; y: number }) =>
	tab.eval(`(() => {
		const name = (node) => node === document ? 'document' : node.tagName + '.' + (node.getAttribute?.('class') ?? '');
		const look = () => {
			const box = document.querySelector('.dock textarea');
			const { x, y, width, height } = box.getBoundingClientRect();
			const style = getComputedStyle(box);
			return { rect: { x, y, width, height }, scrollHeight: box.scrollHeight, clientHeight: box.clientHeight, scrollTop: box.scrollTop, font: style.font, lineHeight: style.lineHeight, overflow: style.overflow, touchAction: style.touchAction, window: [innerWidth, innerHeight, devicePixelRatio], view: [visualViewport.height, visualViewport.offsetTop, visualViewport.scale] };
		};
		window.touchSeen = { finger: ${JSON.stringify(finger)}, hit: document.elementsFromPoint(${finger.x}, ${finger.y}).slice(0, 4).map(name), before: look(), events: [], look };
		if (window.watching) return;
		window.watching = true;
		for (const type of ['pointerdown', 'pointermove', 'pointercancel', 'pointerup', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'scroll'])
			document.addEventListener(type, (event) => {
				const at = event.touches?.[0] ?? event;
				window.touchSeen.events.push([type, name(event.target), at.clientX === undefined ? '' : Math.round(at.clientX) + ',' + Math.round(at.clientY)].join(' '));
			}, { capture: true, passive: true });
	})()`);
const touchSeen = () => tab.eval(`(() => { const { look, ...seen } = window.touchSeen; return { ...seen, after: look() }; })()`);

test('long text still scrolls up and down in the box', async () => {
	// The drag is up and down, low on the set screen: Chrome's own window has to reach it.
	await visit(WHEEL_WINDOW);
	for (const focused of [false, true]) {
		await fill(LONG, focused);
		await tab.eval(`document.querySelector('.dock textarea').scrollTop = 0`);
		const start = await box();
		const finger = { x: start.x, y: start.y + 40 };
		await watchTouch(finger);
		await tab.swipe(finger.x, finger.y, 0, { dy: -80, ms: 400 });
		await tab.until(`document.querySelector('.dock textarea').scrollTop > 20`, 'the text to scroll').catch(async (error) => {
			throw new Error(`${focused ? 'focused' : 'unfocused'}: ${JSON.stringify(await touchSeen().catch(String))}`, { cause: error });
		});
		await settle();
		expect(await showing()).toBe('bar');
	}
}, TEST_MS);

for (const focused of [false, true]) {
	test(`long text part way down scrolls back when dragged down, ${focused ? 'the focus in the box' : 'no focus'}`, async () => {
		await visit(WHEEL_WINDOW);
		await fill(LONG, focused);
		// Part way down before the finger goes down; from then on only the drag moves it.
		const from = await tab.eval<number>(`new Promise((done) => {
			const box = document.querySelector('.dock textarea');
			box.scrollTop = 300;
			requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => done(box.scrollTop), 200)));
		})`);
		expect(from).toBe(300);
		expect(await boxFocused()).toBe(focused);
		const start = await box();
		const finger = { x: start.x, y: start.y - 40 };
		await watchTouch(finger);
		await tab.swipe(finger.x, finger.y, 0, { dy: 80, ms: 400 });
		await tab.until(`document.querySelector('.dock textarea').scrollTop < ${from - 20}`, 'the text to scroll back').catch(async (error) => {
			throw new Error(`${focused ? 'focused' : 'unfocused'}: ${JSON.stringify(await touchSeen().catch(String))}`, { cause: error });
		});
		await settle();
		expect(await showing()).toBe('bar');
	}, TEST_MS);
}

test('while the box has the focus and the keyboard is up its drags are the text\'s; from the rest of the line, or with the keyboard down, a swipe switches', async () => {
	await visit();
	const width = await dockWidth();
	// The second keyboard is one iOS has moved the visible part down for, all the way to the page's bottom.
	for (const pannedTo of [0, 340]) {
		for (const text of ['', '跑一下測試', LONG]) {
			await fill(text, true);
			await keyboard(340, pannedTo);
			const start = await box();
			expect(await tab.eval(`getComputedStyle(document.querySelector('.dock textarea')).touchAction`)).toBe('auto');
			for (const dx of [-(width / 2), width / 2]) {
				await tab.swipe(start.x, start.y, dx * 0.8, { ms: 400 });
				await settle();
				expect(await showing()).toBe('bar');
			}
			expect(await boxFocused()).toBe(true);
			expect(await boxValue()).toBe(text);
			await keyboard(0);
		}
	}
	// Another part of the line still switches, with the keyboard up.
	await fill('跑一下測試', true);
	await keyboard(340);
	const rest = await edge();
	await tab.swipe(rest.x, rest.y, -(width / 2), { ms: 400 });
	await settle();
	expect(await showing()).toBe('keys');
	await keyboard(0);
	await tab.swipe(width / 2, (await edge()).y, width / 2, { ms: 400 });
	await settle();
	// The keyboard put away with the focus still in the box (a phone's back key): a swipe from it switches.
	await fill('跑一下測試', true);
	await keyboard(340);
	await keyboard(0);
	expect(await boxFocused()).toBe(true);
	const start = await box();
	await tab.swipe(start.x, start.y, -(width / 2), { ms: 400 });
	await settle();
	expect(await showing()).toBe('keys');
}, TEST_MS);

test('a swipe over the screen scrolls a long line and never switches the panel', async () => {
	await visit();
	const before = await tab.eval<number>(`document.querySelector('.screen-panel .scroller').scrollLeft`);
	const middle = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('.screen-panel .scroller').getBoundingClientRect(); return { x: r.x + r.width - 40, y: r.y + r.height / 2 }; })()`);
	await tab.swipe(middle.x, middle.y, -250, { ms: 400 });
	await settle();
	expect(await showing()).toBe('bar');
	expect(await tab.eval<number>(`document.querySelector('.screen-panel .scroller').scrollLeft`)).toBeGreaterThan(before + 50);
	await shot('swipe-over-screen');
}, TEST_MS);

test('the swipe ending on a key does not press it; another tab gives the line back; a press on a key still goes', async () => {
	await visit();
	const width = await dockWidth();
	const start = await box();
	await tab.swipe(start.x, start.y, -(width / 2), { ms: 400 });
	await settle();
	expect(await showing()).toBe('keys');
	// A swipe right that starts on a key is a swipe, not a press.
	await tab.swipeOn('.dock .keys-pane button.key', width / 2, { ms: 400 });
	await settle();
	expect(await showing()).toBe('bar');
	await tab.swipe(start.x, start.y, -(width / 2), { ms: 400 });
	await settle();
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '對話紀錄').click()`);
	await tab.until(`!document.querySelector('.dock .keys-pane')`, 'the panel gone');
	expect(await tab.eval(`document.querySelector('.dock textarea').getBoundingClientRect().left >= 0`)).toBe(true);
}, TEST_MS);

const LARGEST = [`localStorage.setItem('lat-board-min-font', '24')`, `localStorage.setItem('lat-board-scale', '150')`];
/** Where the second row's model button is, and whether the row can still scroll to the right. */
const secondRow = () =>
	tab.eval<{ x: number; y: number; more: boolean }>(`(() => {
		const row = document.querySelector('.cmd .controls'), r = row.querySelector('button').getBoundingClientRect();
		return { x: r.x + r.width / 2, y: r.y + r.height / 2, more: row.scrollLeft + row.clientWidth < row.scrollWidth - 1 };
	})()`);

for (const [width, size] of [[360, 'usual'], [390, 'usual'], [360, 'largest']] as const) {
	test(`${width} wide, ${size} text: a swipe left on the second row, once it is scrolled to its end, shows the keys and presses nothing; right shows the line; a tap there still works (#811)`, async () => {
		await visit([], { width, height: 780, scripts: size === 'largest' ? LARGEST : [] });
		await tab.eval(`(window.clicked = [], document.addEventListener('click', (event) => event.target.closest?.('.cmd .controls button') && window.clicked.push(event.target.closest('button').className), true), true)`);
		// A row too long for the screen scrolls first, as far as it goes.
		for (let tries = 0; (await secondRow()).more; tries++) {
			expect(tries).toBeLessThan(5);
			const { x, y } = await secondRow();
			await tab.swipe(Math.min(x + 40, width - 20), y, -(width / 2), { ms: 400 });
			await settle();
			expect(await showing()).toBe('bar');
		}
		const { x, y } = await secondRow();
		await tab.swipe(Math.max(x, width / 2), y, -(width / 2), { ms: 400 });
		await settle();
		expect(await showing()).toBe('keys');
		await tab.swipe(width / 2, y, width / 2, { ms: 400 });
		await settle();
		expect(await showing()).toBe('bar');
		expect(await tab.eval(`window.clicked`)).toEqual([]);
		// A tap on the model button opens its menu, as before.
		await tab.swipe(x, y, 0, { ms: 60, steps: 1 });
		await tab.until(`window.clicked.length === 1`, 'the tap');
	}, TEST_MS);
}

/** Where the dock's top is, how far down the screen shows and how much keyboard is up, each frame for `ms`. */
const watch = (ms: number) =>
	tab.eval<{ top: number; screen: number; keyboard: number }[]>(`new Promise((done) => {
		const seen = [], begun = performance.now();
		const look = () => {
			seen.push({ top: Math.round(document.querySelector('.dock').getBoundingClientRect().top), screen: Math.round(document.querySelector('.screen-panel').getBoundingClientRect().bottom), keyboard: window.keyboardShown() });
			if (performance.now() - begun < ${ms}) requestAnimationFrame(look);
			else done(seen);
		};
		look();
	})`);
/** Which box has the focus, if one that brings up the keyboard does. */
const typingIn = () => tab.eval<string | null>(`(() => { const at = document.activeElement; return !['TEXTAREA', 'INPUT'].includes(at?.tagName) ? null : at.closest('.message-box') ? 'message' : at.className; })()`);

for (const direct of [false, true]) {
	test(`${direct ? '直打 on' : '直打 off'}, the keyboard up: the keys take its place with the dock's top where it was, a key brings no keyboard, and the line coming back brings the focus and the keyboard back (#811)`, async () => {
		const KEYBOARD = 320;
		await visit([], { scripts: [keyboardModel(KEYBOARD)] });
		if (direct) {
			await tab.pointerClick('.direct-switch');
			await tab.until(`document.activeElement === document.querySelector('.direct-box')`, 'its box');
		} else await tab.pointerClick('.dock .message-box textarea');
		await tab.until(`window.keyboardShown() === ${KEYBOARD}`, 'the keyboard up');
		await sleep(200);
		const [before] = await watch(0);
		const width = await dockWidth();
		const rest = await edge();
		await tab.swipe(rest.x, rest.y, -(width / 2), { ms: 300 });
		const going = await watch(KEYBOARD_MS + 500);
		expect(await showing()).toBe('keys');
		expect(going.at(-1)!.keyboard).toBe(0);
		expect(await typingIn()).toBe(null);
		// The dock's top, and the screen's bottom with it, stay within a pixel all the way.
		const drift = (frames: { top: number; screen: number }[]) => Math.max(...frames.map((frame) => Math.max(Math.abs(frame.top - before.top), Math.abs(frame.screen - before.screen))));
		expect(drift(going)).toBeLessThanOrEqual(1);
		// The keys fill the room down to the screen's bottom.
		expect(await tab.eval(`Math.round(document.querySelector('.dock .keys-pane').getBoundingClientRect().bottom)`)).toBe(844);
		await tab.swipeOn('.dock .keys-pane button.key', 0, { ms: 60, steps: 1 });
		await sleep(KEYBOARD_MS + 100);
		expect({ typing: await typingIn(), keyboard: await tab.eval(`window.keyboardShown()`) }).toEqual({ typing: null, keyboard: 0 });
		await tab.swipeOn('.dock .keys-pane', width / 2, { ms: 300 });
		const coming = await watch(KEYBOARD_MS + 500);
		expect(await showing()).toBe('bar');
		expect(await typingIn()).toContain(direct ? 'direct-box' : 'message');
		expect(coming.at(-1)!.keyboard).toBe(KEYBOARD);
		expect(drift(coming)).toBeLessThanOrEqual(1);
		expect(await tab.eval(`Math.round(document.querySelector('.dock').getBoundingClientRect().height)`)).toBe(Math.round(844 - KEYBOARD - before.top));
	}, TEST_MS);
}

test('the keyboard down: the keys bring none up, and the line coming back leaves it down (#811)', async () => {
	await visit([], { scripts: [keyboardModel(320)] });
	const [before] = await watch(0);
	const width = await dockWidth();
	await tab.swipe((await edge()).x, (await edge()).y, -(width / 2), { ms: 300 });
	await settle();
	await tab.swipeOn('.dock .keys-pane button.key', 0, { ms: 60, steps: 1 });
	await tab.swipeOn('.dock .keys-pane', width / 2, { ms: 300 });
	await settle();
	await sleep(KEYBOARD_MS + 100);
	expect({ typing: await typingIn(), keyboard: await tab.eval(`window.keyboardShown()`), top: (await watch(0))[0].top }).toEqual({ typing: null, keyboard: 0, top: before.top });
}, TEST_MS);

test('the largest text, the keyboard up, the screen kept at its least height under the dock: the keys move the dock down only as far as shows its last line, and no further (#811)', async () => {
	await visit([], { width: 360, height: 780, scripts: [...LARGEST, keyboardModel(300)] });
	await tab.pointerClick('.dock .message-box textarea');
	await tab.until(`window.keyboardShown() === 300`, 'the keyboard up');
	await sleep(200);
	const [before] = await watch(0);
	// Its last lines are under the dock while the keyboard is up.
	expect(before.screen).toBeGreaterThan(before.top + 40);
	const width = await dockWidth();
	await tab.swipe((await edge()).x, (await edge()).y, -(width / 2), { ms: 300 });
	await settle();
	await sleep(KEYBOARD_MS + 300);
	const [after] = await watch(0);
	expect(after.keyboard).toBe(0);
	expect(after.top).toBeGreaterThanOrEqual(before.top);
	// Its last line shows above the dock, and the keys still have the room under it.
	expect(Math.abs(after.screen - after.top)).toBeLessThanOrEqual(1);
	expect(after.top).toBeLessThan(780 - 200);
}, TEST_MS);
