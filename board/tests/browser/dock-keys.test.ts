// The phone's 按鍵 button on the command line's second row (#820): it shows the 按鍵面板 under the line,
// where the on-screen keyboard was, and puts the keyboard away; the button again, or a tap in the box,
// gives the line back with the keyboard. In a real browser with touch emulated; a shrunken visual
// viewport stands in for the keyboard (keyboard-model.ts), which does not model that a real one needs a
// user gesture to come up.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { sleep, startFixture, type Fixture } from '../harness.ts';
import { launchChrome, TEST_MS, WHEEL_WINDOW, type Browser, type Tab } from '../browser.ts';
import { keyboardModel, KEYBOARD_MS } from '../keyboard-model.ts';

const PANE = 'wA:p-s-plain';
const LINES = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join('\r\n');
const LARGEST = [`localStorage.setItem('lat-board-min-font', '24')`, `localStorage.setItem('lat-board-scale', '150')`];
/** Every key the page posts, in the order it posts them. */
const COUNT_KEYS = `(() => {
	const real = window.fetch;
	window.sentKeys = [];
	window.fetch = (...args) => {
		if (String(args[0]).includes('/api/agents/keys')) window.sentKeys.push(...JSON.parse(args[1].body).keys);
		return real(...args);
	};
})()`;

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2' } });
	cookie = await fixture.login('dock-keys');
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
			screens: { [PANE]: [LINES] }
		})
	);
	await fixture.refresh(cookie);
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
});
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});

async function visit({ width = 390, height = 844, scripts = [] as string[], args = [] as string[] } = {}) {
	browser = await launchChrome({ screen: `document.querySelector('.detail')?.innerText ?? ''`, args, scripts: [COUNT_KEYS, ...scripts] });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
	await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	// As the page a phone shows: without it the box is the active element but never matches :focus.
	await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-plain` });
	await tab.started();
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '終端').click()`);
	await tab.until(`!!document.querySelector('.screen-panel pre') && !!document.querySelector('.dock .keys-toggle')`, 'the screen');
}
/** A finger's tap at the centre of the first element matching `selector`. */
async function tap(selector: string) {
	await tab.swipeOn(selector, 0, { ms: 60, steps: 1 });
}
/** Until what `selector` matches has stayed where it is for a moment: with the keyboard down the keys may
 *  give the screen back some room once the page has measured the taller dock (a busy host draws that late). */
async function still(selector: string) {
	let last = '';
	for (let tries = 0; tries < 40; tries++) {
		await sleep(150);
		const now = JSON.stringify(await rect(selector));
		if (now === last) return;
		last = now;
	}
	throw new Error(`${selector} never came to rest`);
}
const pressed = () => tab.eval<string | null>(`document.querySelector('.dock .keys-toggle').getAttribute('aria-pressed')`);
const keysShown = () => tab.eval<boolean>(`!!document.querySelector('.dock .keys-pane')`);
/** Which box has the focus, if one that brings up the keyboard does. */
const typingIn = () => tab.eval<string | null>(`(() => { const at = document.activeElement; return !['TEXTAREA', 'INPUT'].includes(at?.tagName) ? null : at.closest('.message-box') ? 'message' : at.className; })()`);
const rect = (selector: string) => tab.eval<{ top: number; bottom: number; left: number; right: number; width: number; height: number }>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) }; })()`);
/** Where the dock's top is, how far down the screen shows and how much keyboard is up, each frame for `ms`. */
const watch = (ms: number) =>
	tab.eval<{ top: number; screen: number; keyboard: number }[]>(`new Promise((done) => {
		const seen = [], begun = performance.now();
		const look = () => {
			seen.push({ top: Math.round(document.querySelector('.dock').getBoundingClientRect().top), screen: Math.round(document.querySelector('.screen-panel').getBoundingClientRect().bottom), keyboard: window.keyboardShown?.() ?? 0 });
			if (performance.now() - begun < ${ms}) requestAnimationFrame(look);
			else done(seen);
		};
		look();
	})`);

for (const [width, size] of [[360, 'usual'], [390, 'usual'], [360, 'largest'], [390, 'largest']] as const) {
	test(`${width} wide, ${size} text: the 按鍵 button sits on the second row, at least 44px square, named and pressed while the keys show; the paperclip beside it shows whole`, async () => {
		await visit({ width, height: 780, scripts: size === 'largest' ? LARGEST : [] });
		const button = await rect('.dock .keys-toggle');
		const row = await rect('.dock .cmd .controls');
		const hide = await rect('.dock .cmd .hide');
		// On the second row: level with its controls, after them and before the put-away arrow.
		expect(Math.abs(button.top + button.height / 2 - (row.top + row.height / 2))).toBeLessThanOrEqual(2);
		expect(button.left).toBeGreaterThanOrEqual(row.right);
		expect(button.right).toBeLessThanOrEqual(hide.left);
		expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(44);
		// Named, with no visible text: the icon alone.
		expect(await tab.eval(`document.querySelector('.dock .keys-toggle').getAttribute('aria-label')`)).toBe('按鍵');
		expect(await tab.eval(`document.querySelector('.dock .keys-toggle').innerText.trim()`)).toBe('');
		// The paperclip shows whole beside it. At usual text the whole row does, with nothing to scroll to.
		expect((await rect('.dock .cmd .attach-slot')).right).toBeLessThanOrEqual(row.right);
		if (size === 'usual') expect(await tab.eval(`(() => { const row = document.querySelector('.dock .cmd .controls'); return row.scrollWidth - row.clientWidth; })()`)).toBeLessThanOrEqual(1);
		expect({ pressed: await pressed(), keys: await keysShown() }).toEqual({ pressed: 'false', keys: false });
		await tap('.dock .keys-toggle');
		await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
		expect(await pressed()).toBe('true');
		await still('.dock .keys-toggle');
		await tap('.dock .keys-toggle');
		await tab.until(`!document.querySelector('.dock .keys-pane')`, 'the keys gone');
		expect(await pressed()).toBe('false');
	}, TEST_MS);
}

for (const direct of [false, true]) {
	test(`${direct ? '直打 on' : '直打 off'}, the keyboard up: the button puts it away and the keys take its place, the dock's top where it was; a key sends once and brings no keyboard; the button again brings the focus and the keyboard back`, async () => {
		const KEYBOARD = 320;
		await visit({ scripts: [keyboardModel(KEYBOARD)] });
		if (direct) {
			await tab.pointerClick('.direct-switch');
			await tab.until(`document.activeElement === document.querySelector('.direct-box')`, 'its box');
		} else await tab.pointerClick('.dock .message-box textarea');
		await tab.until(`window.keyboardShown() === ${KEYBOARD}`, 'the keyboard up');
		await sleep(200);
		const [before] = await watch(0);
		const line = await rect('.dock .cmd');
		await tap('.dock .keys-toggle');
		const going = await watch(KEYBOARD_MS + 500);
		expect(going.at(-1)!.keyboard).toBe(0);
		expect(await typingIn()).toBe(null);
		const drift = (frames: { top: number; screen: number }[]) => Math.max(...frames.map((frame) => Math.max(Math.abs(frame.top - before.top), Math.abs(frame.screen - before.screen))));
		expect(drift(going)).toBeLessThanOrEqual(1);
		// The line stays as it was, and the keys fill the keyboard's place under it, to the screen's bottom.
		expect(await rect('.dock .cmd')).toEqual(line);
		const keys = await rect('.dock .keys-area');
		expect(Math.abs(keys.top - line.bottom)).toBeLessThanOrEqual(1);
		expect(keys.bottom).toBe(844);
		await tap('.dock .keys-pane button.key');
		await sleep(KEYBOARD_MS + 100);
		expect({ typing: await typingIn(), keyboard: await tab.eval(`window.keyboardShown()`) }).toEqual({ typing: null, keyboard: 0 });
		await tab.until(`window.sentKeys.length > 0`, 'the key sent');
		await sleep(300);
		expect(await tab.eval(`window.sentKeys.length`)).toBe(1);
		await tap('.dock .keys-toggle');
		const coming = await watch(KEYBOARD_MS + 500);
		expect(await keysShown()).toBe(false);
		expect(await typingIn()).toContain(direct ? 'direct-box' : 'message');
		expect(coming.at(-1)!.keyboard).toBe(KEYBOARD);
		expect(drift(coming)).toBeLessThanOrEqual(1);
		expect(await tab.eval(`Math.round(document.querySelector('.dock').getBoundingClientRect().height)`)).toBe(Math.round(844 - KEYBOARD - before.top));
	}, TEST_MS);
}

test('the keyboard up: a tap in the box while the keys show gives the line back, typing, with the keyboard and the dock where they were', async () => {
	const KEYBOARD = 320;
	await visit({ scripts: [keyboardModel(KEYBOARD)] });
	await tab.pointerClick('.dock .message-box textarea');
	await tab.until(`window.keyboardShown() === ${KEYBOARD}`, 'the keyboard up');
	await sleep(200);
	const [before] = await watch(0);
	await tap('.dock .keys-toggle');
	await tab.until(`window.keyboardShown() === 0`, 'the keyboard down');
	await tap('.dock .message-box textarea');
	const coming = await watch(KEYBOARD_MS + 500);
	expect({ keys: await keysShown(), pressed: await pressed(), typing: await typingIn() }).toEqual({ keys: false, pressed: 'false', typing: 'message' });
	expect(coming.at(-1)!.keyboard).toBe(KEYBOARD);
	expect(Math.max(...coming.map((frame) => Math.abs(frame.top - before.top)))).toBeLessThanOrEqual(1);
}, TEST_MS);

test('the keyboard down: the keys show under the line, the dock growing upward by them and never past half the screen; none brings the keyboard up, and the button again leaves it down', async () => {
	await visit({ scripts: [keyboardModel(320)] });
	const [before] = await watch(0);
	const line = await rect('.dock .cmd');
	await tap('.dock .keys-toggle');
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	await sleep(200);
	const keys = await rect('.dock .keys-area');
	const dock = await rect('.dock');
	expect(Math.abs(keys.top - (await rect('.dock .cmd')).bottom)).toBeLessThanOrEqual(1);
	expect(keys.bottom).toBe(844);
	expect(dock.top).toBe(before.top - keys.height);
	expect((await rect('.dock .cmd')).height).toBe(line.height);
	expect(keys.height).toBeGreaterThan(80);
	expect(keys.height).toBeLessThanOrEqual(844 / 2);
	await tap('.dock .keys-pane button.key');
	await tap('.dock .keys-toggle');
	await sleep(KEYBOARD_MS + 100);
	expect({ keys: await keysShown(), typing: await typingIn(), keyboard: await tab.eval(`window.keyboardShown()`), top: (await watch(0))[0].top }).toEqual({ keys: false, typing: null, keyboard: 0, top: before.top });
}, TEST_MS);

test('the largest text on a short screen: keys that do not fit scroll up and down, the line staying put, and the drag presses no key', async () => {
	await visit({ width: 360, height: 440, scripts: [...LARGEST, keyboardModel(200)] });
	await tap('.dock .keys-toggle');
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	await sleep(200);
	const room = await tab.eval<{ scroll: number; client: number }>(`(() => { const pane = document.querySelector('.dock .keys-pane'); return { scroll: pane.scrollHeight, client: pane.clientHeight }; })()`);
	expect(room.scroll).toBeGreaterThan(room.client + 10);
	const line = await rect('.dock .cmd');
	const pane = await rect('.dock .keys-pane');
	await tab.swipe(pane.left + 30, pane.bottom - 20, 0, { dy: -(pane.height - 40), ms: 400 });
	await tab.until(`document.querySelector('.dock .keys-pane').scrollTop > 0`, 'the keys scrolled');
	expect(await rect('.dock .cmd')).toEqual(line);
	await sleep(300);
	expect(await tab.eval(`window.sentKeys.length`)).toBe(0);
	expect(await typingIn()).toBe(null);
}, TEST_MS);

test('a tablet (touch, 820 wide): the 按鍵 button is there, at least 44px square, and shows the keys under the line and takes them away', async () => {
	await visit({ width: 820, height: 1180 });
	const button = await rect('.dock .keys-toggle');
	expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(44);
	await tap('.dock .keys-toggle');
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	expect(await pressed()).toBe('true');
	expect(Math.abs((await rect('.dock .keys-area')).top - (await rect('.dock .cmd')).bottom)).toBeLessThanOrEqual(1);
	await tap('.dock .keys-toggle');
	await tab.until(`!document.querySelector('.dock .keys-pane')`, 'the keys gone');
	expect(await pressed()).toBe('false');
}, TEST_MS);

/** Put this text in the message box as typing would, with or without the focus left in it. */
const fill = (text: string, focused: boolean) =>
	tab.eval(`(() => {
		const box = document.querySelector('.dock .message-box textarea');
		box.value = ${JSON.stringify(text)};
		box.dispatchEvent(new Event('input', { bubbles: true }));
		box[${JSON.stringify(focused ? 'focus' : 'blur')}]();
		return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))));
	})()`);
const boxValue = () => tab.eval<string>(`document.querySelector('.dock .message-box textarea').value`);

test('attached files and the text stay through showing the keys and back, the phone upright or on its side', async () => {
	await visit();
	await tab.eval(`(() => {
		const data = new DataTransfer();
		data.items.add(new File(['notes'], 'notes.txt'));
		document.querySelector('.dock .message-box textarea').dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
	})()`);
	await tab.until(`document.querySelector('.dock .tray .name')?.textContent === 'notes.txt'`, 'the attached file');
	for (const [width, height] of [[390, 844], [844, 390]]) {
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
		await tab.until(`innerWidth === ${width}`, 'the new size');
		await fill('跑一下測試', true);
		await tap('.dock .keys-toggle');
		await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
		await tap('.dock .keys-toggle');
		await tab.until(`!document.querySelector('.dock .keys-pane')`, 'the line');
		expect(await boxValue()).toBe('跑一下測試');
		expect(await tab.eval(`document.querySelector('.dock .tray .name')?.textContent`)).toBe('notes.txt');
	}
}, TEST_MS);

test('long text still scrolls up and down in the box, with or without the focus, and brings no keys', async () => {
	// The drag is up and down, low on the set screen: Chrome's own window has to reach it.
	await visit({ args: WHEEL_WINDOW });
	const LONG = Array.from({ length: 30 }, (_, index) => `第 ${index + 1} 行`).join('\n');
	for (const focused of [false, true]) {
		await fill(LONG, focused);
		await tab.eval(`document.querySelector('.dock .message-box textarea').scrollTop = 0`);
		const box = await rect('.dock .message-box textarea');
		const x = box.left + box.width / 2, middle = box.top + box.height / 2;
		await tab.swipe(x, middle + 40, 0, { dy: -80, ms: 400 });
		await tab.until(`document.querySelector('.dock .message-box textarea').scrollTop > 20`, 'the text to scroll');
		const down = await tab.eval<number>(`document.querySelector('.dock .message-box textarea').scrollTop`);
		await tab.swipe(x, middle - 40, 0, { dy: 80, ms: 400 });
		await tab.until(`document.querySelector('.dock .message-box textarea').scrollTop < ${down - 20}`, 'the text to scroll back');
		expect(await keysShown()).toBe(false);
	}
}, TEST_MS);

test('another tab (對話紀錄) takes the key panel away and gives the line back', async () => {
	await visit();
	await tap('.dock .keys-toggle');
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '對話紀錄').click()`);
	await tab.until(`!document.querySelector('.dock .keys-pane') && !document.querySelector('.dock .keys-toggle')`, 'the panel gone');
	expect(await tab.eval(`document.querySelector('.dock textarea').getBoundingClientRect().left >= 0`)).toBe(true);
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '終端').click()`);
	await tab.until(`!!document.querySelector('.dock .keys-toggle')`, 'the 按鍵 button again');
	expect({ keys: await keysShown(), pressed: await pressed() }).toEqual({ keys: false, pressed: 'false' });
}, TEST_MS);

test('the largest text, the keyboard up, the screen kept at its least height under the dock: the keys move the dock down only as far as shows its last line, and no further (#811)', async () => {
	await visit({ width: 360, height: 780, scripts: [...LARGEST, keyboardModel(300)] });
	await tab.pointerClick('.dock .message-box textarea');
	await tab.until(`window.keyboardShown() === 300`, 'the keyboard up');
	await sleep(200);
	const [before] = await watch(0);
	// Its last lines are under the dock while the keyboard is up.
	expect(before.screen).toBeGreaterThan(before.top + 40);
	await tap('.dock .keys-toggle');
	await sleep(KEYBOARD_MS + 300);
	const [after] = await watch(0);
	expect(after.keyboard).toBe(0);
	expect(after.top).toBeGreaterThanOrEqual(before.top);
	// Its last line shows above the dock, and the keys still have the room under it.
	expect(Math.abs(after.screen - after.top)).toBeLessThanOrEqual(1);
	expect(after.top).toBeLessThan(780 - 200);
}, TEST_MS);

test('the largest text, the keyboard down: the keys give the screen its least height back, its last line in sight above the dock, and scroll', async () => {
	await visit({ width: 360, height: 800, scripts: [...LARGEST, keyboardModel(300)] });
	await tap('.dock .keys-toggle');
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	await sleep(800);
	const [now] = await watch(0);
	expect(now.screen - now.top).toBeLessThanOrEqual(1);
	expect(await tab.eval(`(() => { const pane = document.querySelector('.dock .keys-pane'); return pane.scrollHeight > pane.clientHeight; })()`)).toBe(true);
	expect((await rect('.dock .keys-area')).height).toBeGreaterThanOrEqual(120);
}, TEST_MS);

test('a focus the page gives the box itself, with no keyboard coming up (a voice transcript on a phone), leaves the keys showing', async () => {
	await visit();
	await tap('.dock .keys-toggle');
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await sleep(300);
	expect({ keys: await keysShown(), pressed: await pressed() }).toEqual({ keys: true, pressed: 'true' });
}, TEST_MS);

test('whatever brings the keyboard up while the keys show puts them away, even a focus the page gives itself', async () => {
	await visit({ scripts: [keyboardModel(320)] });
	await tap('.dock .keys-toggle');
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await tab.until(`window.keyboardShown() === 320 && !document.querySelector('.dock .keys-pane')`, 'the keyboard up, the keys away');
	expect(await pressed()).toBe('false');
}, TEST_MS);

for (const keyboardFirst of [false, true]) {
	test(`${keyboardFirst ? 'the keys shown from the keyboard' : 'the keys shown with the keyboard down'}: the 直打 switch gives the line back with its box typed in, the keys gone before the keyboard is up`, async () => {
		await visit({ scripts: [keyboardModel(320)] });
		if (keyboardFirst) {
			await tab.pointerClick('.dock .message-box textarea');
			await tab.until(`window.keyboardShown() === 320`, 'the keyboard up');
			await sleep(200);
		}
		await tap('.dock .keys-toggle');
		await tab.until(`!!document.querySelector('.dock .keys-pane') && window.keyboardShown() === 0`, 'the keys, the keyboard down');
		await tab.eval(`(() => { window.both = 0; const look = () => { if (document.querySelector('.dock .keys-pane') && window.keyboardShown() > 0) window.both++; requestAnimationFrame(look); }; look(); })()`);
		await tap('.direct-switch');
		await tab.until(`window.keyboardShown() === 320`, 'the keyboard up');
		await sleep(200);
		expect({ keys: await keysShown(), pressed: await pressed(), both: await tab.eval(`window.both`) }).toEqual({ keys: false, pressed: 'false', both: 0 });
		expect(await typingIn()).toContain('direct-box');
	}, TEST_MS);
}

test('Alt+M and ⌫ send alt+m and backspace once each, bring no keyboard, and the keys stay', async () => {
	await visit({ scripts: [keyboardModel(320)] });
	await tap('.dock .keys-toggle');
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	await still('.dock .keys-area');
	await tap('.dock .keys-pane .row:nth-child(3) button:nth-child(1)');
	await tap('.dock .keys-pane button[aria-label="Backspace"]');
	await tab.until(`window.sentKeys.length >= 2`, 'the keys sent');
	await sleep(KEYBOARD_MS + 100);
	expect(await tab.eval(`window.sentKeys`)).toEqual([{ key: 'alt+m' }, { key: 'backspace' }]);
	expect({ keys: await keysShown(), typing: await typingIn(), keyboard: await tab.eval(`window.keyboardShown()`) }).toEqual({ keys: true, typing: null, keyboard: 0 });
}, TEST_MS);

for (const [width, height, size] of [[360, 780, 'usual'], [390, 844, 'usual'], [360, 780, 'largest'], [390, 844, 'largest'], [820, 1180, 'usual']] as const) {
	test(`${width} wide, ${size} text: every key of the panel is there, at least 44px each way, its label on one line and whole`, async () => {
		await visit({ width, height, scripts: size === 'largest' ? LARGEST : [] });
		await tap('.dock .keys-toggle');
		await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
		await still('.dock .keys-area');
		const keys = await tab.eval<{ name: string; width: number; height: number; over: number }[]>(`[...document.querySelectorAll('.dock .keys-pane button')].map((key) => { const r = key.getBoundingClientRect(); return { name: key.getAttribute('aria-label') ?? key.innerText, width: r.width, height: r.height, over: key.scrollWidth - key.clientWidth }; })`);
		expect(keys.map((key) => key.name)).toEqual(['Tab', '⇧Tab', 'Ctrl+C', '1', '2', 'Enter', 'Ctrl+Enter', '3', '4', 'Alt+M', 'Backspace', 'Shift', '↑', 'Esc', '←', '↓', '→']);
		for (const key of keys) {
			expect({ name: key.name, small: Math.min(key.width, key.height) < 44, over: key.over > 0 }).toEqual({ name: key.name, small: false, over: false });
		}
	}, TEST_MS);
}

test('typing in another box of the page puts the line away, and the keys with it: they never show alone', async () => {
	await visit({ scripts: [keyboardModel(320)] });
	await tap('.dock .keys-toggle');
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	await tab.eval(`(() => { const box = document.createElement('input'); box.id = 'elsewhere'; document.querySelector('.detail').prepend(box); box.focus(); })()`);
	await tab.until(`window.keyboardShown() === 320 && !document.querySelector('.dock .keys-pane')`, 'the line and the keys away');
	await tab.eval(`document.getElementById('elsewhere').blur()`);
	await tab.until(`window.keyboardShown() === 0 && !!document.querySelector('.dock .keys-toggle')`, 'the line back');
	expect(await keysShown()).toBe(false);
}, TEST_MS);

test('260 wide (a 390 phone at 150% zoom): the second row stays one line with the 按鍵 button, nothing overlapping or cut', async () => {
	await visit({ width: 260, height: 560 });
	const parts = await tab.eval<{ name: string; left: number; right: number; top: number; bottom: number }[]>(`[...document.querySelectorAll('.dock .cmd .pill-slot, .dock .cmd .attach-slot, .dock .cmd .options, .dock .keys-toggle, .dock .cmd .hide')].filter((part) => part.getClientRects().length).map((part) => { const r = part.getBoundingClientRect(); return { name: part.className, left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })`);
	expect(parts.length).toBe(5);
	const middle = (part: (typeof parts)[number]) => (part.top + part.bottom) / 2;
	for (const part of parts) {
		expect(Math.abs(middle(part) - middle(parts[0]))).toBeLessThanOrEqual(4);
		expect(part.left).toBeGreaterThanOrEqual(0);
		expect(part.right).toBeLessThanOrEqual(260);
	}
	for (let index = 1; index < parts.length; index++) expect(parts[index].left).toBeGreaterThanOrEqual(parts[index - 1].right - 0.5);
}, TEST_MS);
