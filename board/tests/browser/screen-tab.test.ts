// The 終端分頁 in a real browser: headless Chrome on the built board with fake Herdr and hcom. Where
// the tab sits, the screen with its colours, the 按鍵面板 on a phone (touch emulated, not just a narrow
// window), reached by the 按鍵 button on the command line, and never on a computer, keys sent in order, a failed press emptying the queue and
// disabling the keys until the 恢復畫面, a screen that cannot be read, and a closed agent's tab.
// `SCREEN_TAB_SHOTS` names a folder to save each step's screenshot in.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { jsonLines, sleep, startFixture, type Fixture } from '../harness.ts';
import { launchChrome, TEST_MS, type Browser, type Tab } from '../browser.ts';

const SHOTS = process.env.SCREEN_TAB_SHOTS;
const ESC = '\x1b';
const PANE = 'wA:p-s-plain';
const SCREEN = [
	`${ESC}[38;5;2m●${ESC}[0m ${ESC}[1mUpdate${ESC}[0m(board/src/routes/+page.svelte)`,
	'',
	`${ESC}[38;5;4m╭──────────────────────────────────────────────────────────────────────────────╮${ESC}[0m`,
	`${ESC}[38;5;4m│${ESC}[0m ${ESC}[1mBash command${ESC}[0m`,
	`${ESC}[38;5;4m│${ESC}[0m   bun run test:unit`,
	`${ESC}[38;5;4m│${ESC}[0m Do you want to proceed?`,
	`${ESC}[38;5;4m│${ESC}[0m ${ESC}[38;5;4m❯ 1. Yes${ESC}[0m`,
	`${ESC}[38;5;4m│${ESC}[0m   2. Yes, and don't ask again for ${ESC}[33mbun run${ESC}[0m commands`,
	`${ESC}[38;5;4m│${ESC}[0m   3. No, and tell Claude what to do differently ${ESC}[2m(esc)${ESC}[0m`,
	// A line padded with blanks far past the text, as a program may draw it.
	`${ESC}[2mEsc to cancel · Tab to amend${' '.repeat(150)}${ESC}[0m`,
	`${ESC}[38;5;4m╰──────────────────────────────────────────────────────────────────────────────╯${ESC}[0m`
].join('\r\n');

const MOUSE = '--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

function herdrAgent(session: string) {
	return { agent: 'claude', agent_session: { kind: 'id', value: session }, agent_status: 'blocked', cwd: `/home/someone/projects/${session}`, pane_id: `wA:p-${session}`, tab_id: `wA:t-${session}`, workspace_id: 'wA' };
}
function setHerdr(extra: object = {}, sessions = ['s-plain']) {
	const agents = sessions.map(herdrAgent);
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents,
			panes: agents.map((agent) => ({ pane_id: agent.pane_id, workspace_id: 'wA', cwd: agent.cwd, tab_id: agent.tab_id })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: agents.map((agent) => ({ tab_id: agent.tab_id, workspace_id: 'wA', label: '分頁-plain' })),
			screens: { [PANE]: [SCREEN] },
			...extra
		})
	);
}
const herdrCalls = (): string[][] => jsonLines(join(fixture.dir, 'herdr-calls.jsonl'));

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2' } });
	cookie = await fixture.login('screen-tab');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-plain.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '跑一下單元測試' }) + '\n');
	writeFileSync(join(fixture.dir, 'transcripts', 's-gone.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '先做到這裡' }) + '\n');
	// s-gone was seen in Herdr, then closed: hcom says the user stopped it, and Herdr no longer lists it.
	fixture.setHcom({ agents: [] });
	setHerdr({}, ['s-plain', 's-gone']);
	await fixture.refresh(cookie);
	const stopped = { data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot: { name: 'gone', session_id: 's-gone', tool: 'claude', directory: '/home/someone/projects/s-gone' } }, id: 2, instance: 'gone', ts: new Date().toISOString(), type: 'life' };
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify(stopped) + '\n');
	fixture.setHcom({ agents: [] });
	setHerdr();
	await fixture.refresh(cookie);
	if (SHOTS) mkdirSync(SHOTS, { recursive: true });
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
});
beforeEach(() => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	setHerdr();
});
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});

/** A logged-in Chrome on the agent's page; `phone` emulates a touch screen as the main pointer. */
async function visit({ width, height, phone, agent = 's-plain' }: { width: number; height: number; phone: boolean; agent?: string }) {
	// A computer's main pointer is a mouse that can hover; headless Chrome has none unless told.
	browser = await launchChrome({ screen: `document.querySelector('.detail')?.innerText ?? ''`, args: phone ? [] : [MOUSE] });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: phone });
	if (phone) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	// The screen colours checked are the dark theme's; a test Chrome has no system preference of its own.
	await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=${agent}` });
	await tab.boardStarted();
}
async function shot(name: string) {
	if (!SHOTS) return;
	const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
	writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}
/** Each tab's label, its count left out, and whether it is open. */
const TABS = `[...document.querySelectorAll('.detail [role=tab]')].map((tab) => [tab.firstChild.textContent.trim(), tab.getAttribute('aria-selected')])`;
const openScreen = async () => {
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '終端').click()`);
	await tab.until(`!!document.querySelector('.screen-panel pre')`, 'the screen');
};
const MENU = `document.querySelector('.dock .keys-pane')`;
const KEYS = `[...document.querySelectorAll('.dock .keys-pane button.key')]`;
const TOGGLE = `document.querySelector('.dock .keys-toggle')`;
/** The key panel shows under the line, or is not there at all. */
const SHOWN = `!!${MENU}`;
const GONE = `${MENU} === null`;
const toggleKeys = () => tab.eval(`${TOGGLE}.click()`);
/** The 按鍵 button on the command line's second row: the 按鍵面板 shows under the line. */
const openMenu = async () => {
	await tab.until(`!!${TOGGLE}`, 'the 按鍵 button');
	await toggleKeys();
	await tab.until(`${KEYS}.length === 17 && ${SHOWN}`, 'the 按鍵面板');
};
const press = (label: string) => tab.eval(`${KEYS}.find((button) => button.innerText === ${JSON.stringify(label)}).click()`);
const keysEnabled = () => tab.eval<boolean>(`${KEYS}.length > 0 && ${KEYS}.every((button) => !button.disabled)`);

test("computer: the tab comes after the conversation, shows the screen in colour at the board's size, and no 按鍵面板 even in a narrow window", async () => {
	await visit({ width: 1280, height: 800, phone: false });
	await tab.until(`${TABS}.length === 4`, 'the tabs');
	expect(await tab.eval(TABS)).toEqual([
		['對話紀錄', 'true'],
		['語音', 'false'],
		['終端', 'false'],
		['操作紀錄', 'false']
	]);
	await openScreen();
	const look = await tab.eval<{ text: string; colours: string[]; fontSize: string; status: boolean }>(`(() => {
		const pre = document.querySelector('.screen-panel pre');
		return { text: pre.innerText, colours: [...pre.querySelectorAll('span[style]')].map((span) => getComputedStyle(span).color), fontSize: getComputedStyle(pre).fontSize, status: !!document.querySelector('.screen-panel .state') };
	})()`);
	expect(look.text).toContain('❯ 1. Yes');
	expect(look.text).toContain('3. No, and tell Claude');
	// 256-colour 4 is xterm's blue; 33 its yellow.
	expect(look.colours).toContain('rgb(36, 114, 200)');
	expect(look.colours).toContain('rgb(229, 229, 16)');
	expect(look.fontSize).toBe('16px');
	// All is well: nothing is said about it.
	expect(look.status).toBe(false);
	expect(await tab.eval(`document.querySelector('.detail').innerText.includes('即時')`)).toBe(false);
	expect(await tab.eval(`document.querySelectorAll('.dock .keys-pane').length`)).toBe(0);
	// Text can be selected.
	expect(await tab.eval(`getComputedStyle(document.querySelector('.screen-panel pre')).userSelect`)).not.toBe('none');
	await shot('desktop-screen-tab');

	// A narrow window on a computer is still a computer: no 按鍵面板, the screen scrolls inside its box.
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: false });
	await sleep(300);
	expect(await tab.eval(`document.querySelectorAll('.dock .keys-pane').length`)).toBe(0);
	const box = await tab.eval<{ scroll: number; client: number; page: number; viewport: number }>(`(() => { const box = document.querySelector('.screen-panel .scroller'); return { scroll: box.scrollWidth, client: box.clientWidth, page: document.documentElement.scrollWidth, viewport: innerWidth }; })()`);
	expect(box.scroll).toBeGreaterThan(box.client);
	expect(box.page).toBeLessThanOrEqual(box.viewport);
	await shot('desktop-narrow-no-menu');
});

test('phone: the 按鍵 button, only on the 終端 tab, shows every key in its place; taps go in order and the panel stays; another tab gives the line back', async () => {
	await visit({ width: 390, height: 844, phone: true });
	await tab.until(`[...document.querySelectorAll('.detail [role=tab]')].length === 4`, 'the tabs');
	// Not on the conversation tab: no key panel, and no 按鍵 button.
	expect(await tab.eval(`${MENU} === null && ${TOGGLE} === null`)).toBe(true);
	await openScreen();
	await tab.until(`!!${TOGGLE}`, 'the 按鍵 button on the line');
	expect(await tab.eval(GONE)).toBe(true);
	await shot('phone-screen-tab-line');
	await openMenu();
	await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled');
	expect(await tab.eval<string[]>(`${KEYS}.map((button) => button.ariaLabel ?? button.innerText)`)).toEqual(['Tab', '⇧Tab', 'Ctrl+C', '1', '2', 'Enter', 'Ctrl+Enter', '3', '4', 'Alt+M', 'Backspace', 'Shift', '↑', 'Esc', '←', '↓', '→']);
	await shot('phone-screen-tab-keys');

	await press('↓');
	await press('2');
	await press('Enter');
	await press('Ctrl+Enter');
	const deadline = Date.now() + 5_000;
	while (herdrCalls().length < 4 && Date.now() < deadline) await sleep(50);
	expect(herdrCalls()).toEqual([
		['pane', 'send-keys', PANE, 'down'],
		['pane', 'send-text', PANE, '2'],
		['pane', 'send-keys', PANE, 'enter'],
		['pane', 'send-text', PANE, '\x1b[13;5u']
	]);
	// Still the keys after a press.
	expect(await tab.eval(SHOWN)).toBe(true);

	// A reload starts on the command line again: nothing is remembered.
	await tab.reload();
	await openScreen();
	await tab.until(`!!${TOGGLE} && ${GONE}`, 'the line after a reload');

	// Another tab: the line is the only thing in the dock, and keys are not reachable.
	await openMenu();
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '對話紀錄').click()`);
	await tab.until(`${MENU} === null`, 'the key panel gone');
	expect(await tab.eval(`document.querySelector('.dock textarea').getBoundingClientRect().left >= 0`)).toBe(true);
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '終端').click()`);
	await tab.until(`!!${TOGGLE} && ${GONE}`, 'the line again on returning');
	// A phone on its side has it too, all of it inside the screen's width.
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: true });
	await sleep(300);
		await openMenu();
	const landscape = await tab.eval<{ left: number; right: number; width: number }>(`(() => { const panel = ${MENU}.getBoundingClientRect(); return { left: panel.left, right: panel.right, width: innerWidth}; })()`);
	expect(landscape.left).toBeGreaterThanOrEqual(0);
	expect(landscape.right).toBeLessThanOrEqual(landscape.width + 2);
	await shot('phone-landscape-keys');
});

test('phone: a press that fails empties the queue and disables the keys until the screen is read again; nothing is sent again', async () => {
	await visit({ width: 390, height: 844, phone: true });
	await openScreen();
	await openMenu();
	await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled');
	// The key fails, and Herdr cannot be read for a while: the keys stay disabled.
	setHerdr({ fail: { 'pane send-keys': { exit: 1, stderr: JSON.stringify({ error: { code: 'x', message: 'pane is busy' } }) }, 'pane read': { exit: 1, stderr: 'herdr is down' } } });
	await press('Esc');
	await tab.until(`document.querySelector('.dock')?.innerText.includes('按鍵可能沒送到，請看畫面確認')`, 'the notice');
	await tab.until(`${KEYS}.every((button) => button.disabled)`, 'the keys disabled');
	await shot('phone-key-failed-disabled');
	await sleep(1_500);
	expect(await keysEnabled()).toBe(false);
	// Why reading the screen again fails is shown too.
	const state = await tab.eval<string>(`document.querySelector('.screen-panel .state').innerText`);
	expect(state).toContain('按鍵可能沒送到');
	expect(state).toContain('herdr is down');
	// Herdr answers again with the same screen: the 恢復畫面 lets keys go again.
	setHerdr();
	await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled again');
	expect(herdrCalls()).toEqual([['pane', 'send-keys', PANE, 'esc']]);
	await shot('phone-key-recovered');
});

test('a screen that cannot be read says why, and the keys stay disabled', async () => {
	setHerdr({ screens: {} });
	await visit({ width: 390, height: 844, phone: true });
	await openScreen().catch(() => {});
	await tab.until(`document.querySelector('.screen-panel .state')?.innerText.includes('讀不到它的 Herdr 畫面')`, 'the reason');
	await openMenu();
	await tab.until(`${KEYS}.every((button) => button.disabled)`, 'the keys disabled');
	await shot('phone-screen-unreadable');
});

test("a closed agent's 終端 tab says it must be brought back first", async () => {
	await visit({ width: 1280, height: 800, phone: false, agent: 's-gone' });
	await tab.until(`!!document.querySelector('.detail [data-closed-agent]')`, "the closed agent's page");
	expect(await tab.eval(TABS)).toEqual([
		['對話紀錄', 'true'],
		['語音', 'false'],
		['終端', 'false']
	]);
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '終端').click()`);
	await tab.until(`document.querySelector('.detail [role=tabpanel]:not([hidden])')?.innerText.includes('已關閉，先接回才能看畫面')`, 'the closed text');
	expect(jsonLines(join(fixture.dir, 'herdr-socket-calls.jsonl')).some((args: string[]) => args[1] === 'get' && args[2] === 'wA:p-s-gone')).toBe(false);
	await shot('desktop-closed-agent-screen');
});

test('after the connection drops and comes back, the tab shows the latest screen by itself', async () => {
	await visit({ width: 1280, height: 800, phone: false });
	await openScreen();
	await fixture.stop();
	setHerdr({ screens: { [PANE]: ['$ back after the drop'] } });
	await fixture.start();
	await tab.until(`document.querySelector('.screen-panel pre')?.innerText.includes('back after the drop')`, 'the latest screen', 20_000);
	await shot('desktop-after-reconnect');
}, TEST_MS);

test('phone: a press made offline stays refused after the connection comes back, until the server takes its recovery request and reads the screen again', async () => {
	await visit({ width: 390, height: 844, phone: true });
	await openScreen();
	await openMenu();
	await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled');
	const offline = (on: boolean) => tab.send('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
	await offline(true);
	await press('Esc');
	await tab.until(`document.querySelector('.dock')?.innerText.includes('按鍵可能沒送到，請看畫面確認')`, 'the notice');
	await tab.until(`${KEYS}.every((button) => button.disabled)`, 'the keys disabled');
	// The panel goes and comes back, as a reconnect may make it: the press still waits.
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '對話紀錄').click()`);
	await tab.until(`!document.querySelector('.screen-panel')?.hasAttribute('data-status')`, 'the panel closed');
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '終端').click()`);
	// Back online, but the recovery request does not get through yet: the screen comes back, the keys stay refused.
	await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/agents/screen/recover*' }] });
	await offline(false);
	const failing = setInterval(() => {
		for (const id of tab.paused.splice(0)) void tab.send('Fetch.failRequest', { requestId: id, errorReason: 'ConnectionRefused' }).catch(() => {});
	}, 50);
	try {
		await tab.until(`document.querySelector('.screen-panel .state')?.innerText.includes('按鍵可能沒送到') && !!document.querySelector('.screen-panel pre')`, 'the screen back while waiting', 15_000);
		await sleep(3_000);
		expect(await keysEnabled()).toBe(false);
	} finally {
		clearInterval(failing);
	}
	await tab.send('Fetch.disable');
	// It gets through now: the server reads the screen again, and that 恢復畫面 lets keys go. Nothing was sent.
	await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled again', 10_000);
	expect(herdrCalls()).toEqual([]);
	await shot('phone-offline-press-recovered');
}, TEST_MS);

test('phone on its side (844x390, touch): every one of the 17 keys is whole inside the screen and tappable, the page does not scroll and the screen box is still above the dock', async () => {
	await visit({ width: 844, height: 390, phone: true });
	await openScreen();
	await tab.until(`!!${TOGGLE}`, 'the 按鍵 button');
	const lineHeight = await tab.eval<number>(`document.querySelector('.dock').getBoundingClientRect().height`);
	await shot('phone-landscape-line');
	await openMenu();
	await sleep(300);
	// The dock grows by the keys under the line.
	expect(await tab.eval<number>(`document.querySelector('.dock').getBoundingClientRect().height`)).toBeGreaterThan(lineHeight);
	const at = await tab.eval<{ hidden: string[]; outside: string[]; tall: number; inner: number; boxBottom: number; dockTop: number; boxHeight: number }>(`(() => {
		const keys = ${KEYS};
		const outside = keys.filter((key) => { const r = key.getBoundingClientRect(); return r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth; }).map((key) => key.innerText);
		const hidden = keys.filter((key) => { const r = key.getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button') !== key; }).map((key) => key.innerText);
		const box = document.querySelector('.screen-panel .box').getBoundingClientRect();
		// The taller dock leaves the box its least height: what does not fit is cut off by the column it
		// scrolls in, which ends above the dock.
		let seen = box.bottom;
		for (let parent = document.querySelector('.screen-panel .box').parentElement; parent; parent = parent.parentElement) if (getComputedStyle(parent).overflowY !== 'visible') seen = Math.min(seen, parent.getBoundingClientRect().bottom);
		return { hidden, outside, tall: document.documentElement.scrollHeight, inner: innerHeight, boxBottom: seen, dockTop: document.querySelector('.dock').getBoundingClientRect().top, boxHeight: box.height };
	})()`);
	expect(at.outside).toEqual([]);
	expect(at.hidden).toEqual([]);
	expect(at.tall).toBeLessThanOrEqual(at.inner);
	expect(at.boxBottom).toBeLessThanOrEqual(at.dockTop + 2);
	expect(at.boxHeight).toBeGreaterThan(120);
	await shot('phone-landscape-keys-whole');
	// A tap on one of the second row's keys goes through.
	await press('Enter');
	const deadline = Date.now() + 5_000;
	while (herdrCalls().length < 1 && Date.now() < deadline) await sleep(50);
	expect(herdrCalls().at(-1)).toEqual(['pane', 'send-keys', PANE, 'enter']);
});

const SHIFT = `document.querySelector('.dock .keys-pane button.shift')`;
const lit = () => tab.eval<boolean>(`${SHIFT}.getAttribute('aria-pressed') === 'true'`);
const light = async () => {
	await tab.eval(`${SHIFT}.click()`);
	await tab.until(`${SHIFT}.getAttribute('aria-pressed') === 'true'`, 'Shift lit');
};
const UNLIT = `${SHIFT}?.getAttribute('aria-pressed') === 'false'`;
const calls = async (count: number) => {
	const deadline = Date.now() + 5_000;
	while (herdrCalls().length < count && Date.now() < deadline) await sleep(50);
	// Long enough for one more than expected to show.
	await sleep(200);
	return herdrCalls();
};

test('phone: Shift sends nothing itself, goes with the one next key, and is cancelled by another press; keys without a pair send nothing', async () => {
	await visit({ width: 390, height: 844, phone: true });
	await openScreen();
	await openMenu();
	await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled');
	expect(await lit()).toBe(false);
	// Twice: lit, then cancelled; nothing sent, and the next key goes as itself.
	await light();
	expect(await tab.eval(`${KEYS}.filter((button) => button.disabled).map((button) => button.innerText)`)).toEqual(['⇧Tab', 'Ctrl+C', '1', '2', 'Ctrl+Enter', '3', '4', 'Alt+M', '⌫', 'Esc']);
	expect(await tab.eval(`${SHIFT}.querySelector('svg').getAttribute('fill')`)).toBe('currentColor');
	for (const label of ['⇧Tab', 'Ctrl+C', '1', '2', 'Ctrl+Enter', '3', '4', 'Alt+M', '⌫', 'Esc']) await press(label);
	expect(await lit()).toBe(true);
	await tab.eval(`${SHIFT}.click()`);
	await tab.until(UNLIT, 'Shift cancelled');
	expect(await tab.eval(`${SHIFT}.querySelector('svg').getAttribute('fill')`)).toBe('none');
	expect(await calls(0)).toEqual([]);
	await press('Enter');
	const expected: string[][] = [['pane', 'send-keys', PANE, 'enter']];
	expect(await calls(1)).toEqual(expected);
	// Each pair, then the same key again at once, which goes plain.
	for (const [label, pair, plain] of [
		['Tab', ['send-keys', 'shift+tab'], 'tab'],
		['Enter', ['send-text', '\x1b[13;2u'], 'enter'],
		['↑', ['send-keys', 'shift+up'], 'up'],
		['↓', ['send-keys', 'shift+down'], 'down'],
		['←', ['send-keys', 'shift+left'], 'left'],
		['→', ['send-keys', 'shift+right'], 'right']
	] as const) {
		await light();
		await tab.eval(`(() => { const key = ${KEYS}.find((button) => button.innerText === ${JSON.stringify(label)}); key.click(); key.click(); })()`);
		await tab.until(UNLIT, 'Shift off after one key');
		expected.push(['pane', pair[0], PANE, pair[1]], ['pane', 'send-keys', PANE, plain]);
		expect(await calls(expected.length)).toEqual(expected);
	}
}, TEST_MS);

test('phone: Shift goes off on going back to the line, on another tab, and when the keys are disabled; a failed pair is not sent again', async () => {
	await visit({ width: 390, height: 844, phone: true });
	await openScreen();
	await openMenu();
	await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled');
	// Back to the line by the 按鍵 button.
	await light();
	await toggleKeys();
	await tab.until(GONE, 'the line');
	await openMenu();
	expect(await lit()).toBe(false);
	// Another tab and back.
	await light();
	await tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '對話紀錄').click()`);
	await tab.until(`${MENU} === null`, 'the key panel gone');
	await openScreen();
	await openMenu();
	expect(await lit()).toBe(false);
	// The pair fails: off, and nothing sent again once the screen is read.
	await light();
	// Only the key fails: were reads failing too, one before the press would disable it.
	setHerdr({ fail: { 'pane send-keys': { exit: 1, stderr: JSON.stringify({ error: { code: 'x', message: 'pane is busy' } }) } } });
	await press('↑');
	await tab.until(`document.querySelector('.dock')?.innerText.includes('按鍵可能沒送到，請看畫面確認') && ${UNLIT}`, 'the notice, Shift off');
	setHerdr();
	await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled again');
	expect(await calls(1)).toEqual([['pane', 'send-keys', PANE, 'shift+up']]);
	// Lit, and then the screen cannot be read: off, and it stays off when it can.
	await light();
	setHerdr({ screens: {} });
	await tab.until(`${KEYS}.every((button) => button.disabled) && ${UNLIT}`, 'the keys disabled, Shift off');
	setHerdr();
	await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled again');
	expect(await lit()).toBe(false);
}, TEST_MS);

test('a phone on its side: going straight to another agent, its 終端 tab open, puts Shift out', async () => {
	const both = ['s-plain', 's-other'];
	setHerdr({ screens: { [PANE]: [SCREEN], 'wA:p-s-other': ['$ the other agent'] } }, both);
	await fixture.refresh(cookie);
	try {
		await visit({ width: 844, height: 390, phone: true });
		await openScreen();
		await openMenu();
		await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled');
		await light();
		// Whether the panel ever went, which would put Shift out by itself.
		await tab.eval(`(() => { const panel = ${MENU}; window.gone = false; new MutationObserver(() => { if (!panel.isConnected) window.gone = true; }).observe(document.body, { childList: true, subtree: true }); })()`);
		await tab.eval(`document.querySelector('button.agent[data-agent="s-other"]').click()`);
		await tab.until(`document.querySelector('.screen-panel pre')?.innerText.includes('the other agent') && !${SHIFT}.disabled`, "the other agent's screen");
		expect(await tab.eval(`window.gone`)).toBe(false);
		expect(await tab.eval(SHOWN)).toBe(true);
		expect(await lit()).toBe(false);
	} finally {
		setHerdr();
		await fixture.refresh(cookie);
	}
}, TEST_MS);

for (const [width, height] of [[360, 740], [390, 844], [844, 390], [1280, 800]]) {
	for (const [size, settings] of [
		['usual', {}],
		['min24', { 'lat-board-min-font': '24' }],
		['scale150', { 'lat-board-scale': '150' }],
		['both', { 'lat-board-min-font': '24', 'lat-board-scale': '150' }]
	] as const) {
		test(`phone ${width}x${height}, ${size}: every key is whole, its label inside it, and tappable; nothing overflows sideways and the panel does not cover the screen`, async () => {
			await visit({ width, height, phone: true });
			await tab.eval(`Object.entries(${JSON.stringify(settings)}).forEach(([key, value]) => localStorage.setItem(key, value))`);
			await tab.reload();
			await openScreen();
			await tab.until(`!!${TOGGLE}`, 'the 按鍵 button');
			const line = await tab.eval<number>(`document.querySelector('.dock').getBoundingClientRect().height`);
			await shot(`keys-${width}-${size}-line`);
			await openMenu();
			await tab.until(`${KEYS}.every((button) => !button.disabled)`, 'the keys enabled');
			// The box above makes room for the taller dock a frame or two later.
			await sleep(300);
			// The light theme also borders disabled keys and strikes their labels through.
			for (const theme of ['dark', 'light']) {
				await tab.eval(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
				for (const on of [false, true]) {
					if (on) await light();
					const at = await tab.eval<{ outside: string[]; cut: string[]; covered: string[]; small: string[]; page: number; width: number; boxBottom: number; dockTop: number }>(`(() => {
						const name = (key) => key.ariaLabel ?? key.innerText;
						const dock = document.querySelector('.dock').getBoundingClientRect();
						const keys = ${KEYS};
						// Beside the lists the content scrolls in its own column, which cuts the box off.
						const seenBottom = (box) => {
							let bottom = box.getBoundingClientRect().bottom;
							for (let parent = box.parentElement; parent; parent = parent.parentElement) if (getComputedStyle(parent).overflowY !== 'visible') bottom = Math.min(bottom, parent.getBoundingClientRect().bottom);
							return bottom;
						};
						const textBox = (key) => { const range = document.createRange(); range.selectNodeContents(key); return range.getBoundingClientRect(); };
						// Where they do not all fit the keys scroll: each is looked at scrolled into sight.
						const look = (key) => {
							const pane = key.closest('.keys-pane'), p = pane.getBoundingClientRect(), r = key.getBoundingClientRect();
							if (r.bottom > p.bottom) pane.scrollTop += r.bottom - p.bottom;
							else if (r.top < p.top) pane.scrollTop -= p.top - r.top;
							return key.getBoundingClientRect();
						};
						return {
							outside: keys.filter((key) => { const r = look(key); return r.top < dock.top || r.bottom > innerHeight + 0.5 || r.left < dock.left || r.right > Math.min(dock.right, innerWidth) + 0.5; }).map(name),
							cut: keys.filter((key) => { const r = look(key); const t = textBox(key); return t.left < r.left + 1 || t.right > r.right - 1 || t.top < r.top || t.bottom > r.bottom; }).map(name),
							covered: keys.filter((key) => !key.disabled).filter((key) => { const r = look(key); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button') !== key; }).map(name),
							small: keys.filter((key) => { const r = look(key); return r.width < 24 || r.height < 34; }).map(name),
							page: document.documentElement.scrollWidth, width: innerWidth,
							boxBottom: seenBottom(document.querySelector('.screen-panel .box')), dockTop: dock.top
						};
					})()`);
					await shot(`keys-${width}-${size}-${theme}-${on ? 'lit' : 'off'}`);
					expect(at).toMatchObject({ outside: [], cut: [], covered: [], small: [] });
					// Adding Ctrl+Enter (#851) left the number keys as wide as they were: 31.4px and 35.7px then.
					if (width === 390 && size === 'usual') expect(Math.min(...(await tab.eval<number[]>(`${KEYS}.filter((key) => /^[1-4]$/.test(key.innerText)).map((key) => key.getBoundingClientRect().width)`)))).toBeGreaterThanOrEqual(31);
					expect(at.page).toBeLessThanOrEqual(at.width);
					expect(at.boxBottom).toBeLessThanOrEqual(at.dockTop + 2);
				}
				await tab.eval(`${SHIFT}.click()`);
				await tab.until(UNLIT, 'Shift off');
			}
			// Back on the line the dock is as tall as it was: no gap is left above it.
			await toggleKeys();
			await tab.until(`${GONE} && Math.abs(document.querySelector('.dock').getBoundingClientRect().height - ${line}) < 1`, 'the line as it was');
		}, TEST_MS);
	}
}
