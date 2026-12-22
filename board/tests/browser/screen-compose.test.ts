// Composing with an input method in a computer's direct operation on the 終端分頁, in headless Chrome
// on the built board with fake Herdr and hcom: the text being composed shows at the screen's bottom
// left, in the text box the input method itself uses, and the text it ends with goes to its own agent's pane.
// `SCREEN_COMPOSE_SHOTS` names a folder to save each step's screenshot in.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { jsonLines, sleep, startFixture, type Fixture } from '../harness.ts';
import { launchChrome, TEST_MS, type Browser, type Tab } from '../browser.ts';

const SHOTS = process.env.SCREEN_COMPOSE_SHOTS;
const MOUSE = '--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2';
const IDS = ['s-plain', 's-other'];
const pane = (id: string) => `wA:p-${id}`;
const PANE = pane('s-plain');
const SCREEN = Array.from({ length: 60 }, (_, row) => `line ${row} of what the agent wrote`).join('\r\n');
const LONG = 'ㄓㄨㄥㄨㄣˊ選字中的文字很長'.repeat(30);

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

function setHerdr(screen = SCREEN) {
	const agents = IDS.map((id) => ({ agent: 'claude', agent_session: { kind: 'id', value: id }, agent_status: 'idle', cwd: `/home/someone/projects/${id}`, pane_id: pane(id), tab_id: `wA:t-${id}`, workspace_id: 'wA' }));
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents,
			panes: agents.map(({ pane_id, cwd, tab_id }) => ({ pane_id, workspace_id: 'wA', cwd, tab_id })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: agents.map(({ tab_id }) => ({ tab_id, workspace_id: 'wA', label: tab_id })),
			screens: Object.fromEntries(IDS.map((id) => [pane(id), [screen]]))
		})
	);
}
const herdrCalls = (): string[][] => jsonLines(join(fixture.dir, 'herdr-calls.jsonl'));
async function callsReach(count: number) {
	const deadline = Date.now() + 5_000;
	while (herdrCalls().length < count && Date.now() < deadline) await sleep(50);
}

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2' } });
	cookie = await fixture.login('screen-compose');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	for (const id of IDS) writeFileSync(join(fixture.dir, 'transcripts', `${id}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '改一下這行' }) + '\n');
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
	if (!browser) return;
	try {
		expect({ errors: tab.errors, warnings: await tab.eval(`window.warnings`) }).toEqual({ errors: [], warnings: [] });
	} finally {
		await browser.close();
		browser = undefined;
	}
});

const resize = (width: number, height: number) => tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
/** Keeps what the page warns of; `tab.errors` has its errors. */
const WARNINGS = `(() => {
	window.warnings = [];
	const real = console.warn;
	console.warn = (...args) => { warnings.push(args.map(String).join(' ')); real(...args); };
})()`;
/** The page with the 終端分頁 open and direct operation started. */
async function operate() {
	browser = await launchChrome({
		scripts: [WARNINGS],
		screen: `document.querySelector('.detail')?.innerText ?? ''`,
		args: [MOUSE],
		env: { ...process.env, FONTCONFIG_FILE: process.env.LAT_SCREEN_TEST_FONTCONFIG ?? process.env.FONTCONFIG_FILE }
	});
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await resize(1280, 800);
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-plain` });
	await tab.boardStarted();
	await tab.until(`[...document.querySelectorAll('.detail [role=tab]')].length === 3`, 'the tabs');
	await tab.eval(`document.querySelector('[data-tab=screen]').click()`);
	await tab.until(`!!document.querySelector('.screen-panel pre')`, 'the screen');
	await tab.pointerClick('.screen-panel .box');
	await tab.until(`document.querySelector('.screen-panel .box').classList.contains('direct')`, 'direct operation');
}
async function shot(name: string) {
	if (!SHOTS) return;
	const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
	writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}
/** Once the page has drawn what changed. */
const drawn = () => tab.eval(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
const compose = (text: string) => tab.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
async function key(name: string, code: string, vk: number, text?: string) {
	await tab.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: name, code, windowsVirtualKeyCode: vk, ...(text && { text, unmodifiedText: text }) });
	await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk });
}
/** Chrome's background behind text being composed when the input method names none. */
const MARKED = 'rgb(255, 221, 85)';
/** How far the text's colour stands out (WCAG contrast) from its box and from `MARKED`, whichever is less. */
const contrast = () =>
	tab.eval<number>(`(() => {
		const style = getComputedStyle(document.querySelector('.screen-panel .box textarea'));
		const canvas = document.createElement('canvas').getContext('2d');
		const light = (colour) => {
			canvas.fillStyle = colour;
			canvas.fillRect(0, 0, 1, 1);
			const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((part) => (part /= 255) <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
			return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
		};
		return Math.min(...[style.backgroundColor, '${MARKED}'].map((behind) => { const pair = [light(style.color), light(behind)]; return Math.max(...pair) / Math.min(...pair); }));
	})()`);
interface Look { value: string; seen: boolean; font: number; overflow: boolean; fromLeft: number; fromBottom: number; inside: boolean; focused: boolean; layout: number[] }
/** The text box the input method composes in, against the screen's box, and where the page's parts lie. */
const look = () =>
	tab.eval<Look>(`(() => {
		const box = document.querySelector('.screen-panel .box'), catcher = box.querySelector('textarea');
		const b = box.getBoundingClientRect(), c = catcher.getBoundingClientRect(), style = getComputedStyle(catcher);
		return {
			value: catcher.value,
			seen: style.opacity === '1' && style.visibility === 'visible' && c.width > 8 && c.height >= parseFloat(style.fontSize),
			font: parseFloat(style.fontSize),
			overflow: catcher.scrollWidth > catcher.clientWidth || catcher.scrollHeight > catcher.clientHeight,
			fromLeft: Math.round(c.left - b.left),
			fromBottom: Math.round(b.bottom - c.bottom),
			inside: c.left >= b.left && c.top >= b.top && c.right <= b.right && c.bottom <= b.bottom && c.right <= innerWidth && c.bottom <= innerHeight,
			focused: document.activeElement === catcher,
			layout: [box, box.querySelector('pre'), document.querySelector('.dock')].flatMap((part) => { const r = part.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); })
		};
	})()`);
const SEEN = `getComputedStyle(document.querySelector('.screen-panel .box textarea')).opacity === '1'`;
const HIDDEN = `!(${SEEN}) && document.querySelector('.screen-panel .box textarea').value === ''`;

test('the text being composed shows whole at the bottom left, follows each update, and goes once chosen or cancelled', async () => {
	await operate();
	const before = await look();
	expect(before.seen).toBe(false);
	await shot('1-before');
	for (const text of ['ㄋ', 'ㄋㄧˇ', '你ㄏㄠˇ']) {
		await compose(text);
		await tab.until(SEEN, 'the text being composed');
		expect(await look()).toMatchObject({ value: text, seen: true, overflow: false, fromLeft: 0, fromBottom: 0, inside: true, layout: before.layout });
		await shot(`2-composing-${text.length}`);
	}
	expect(herdrCalls()).toEqual([]);
	await tab.send('Input.insertText', { text: '你好' });
	await tab.until(HIDDEN, 'nothing left once chosen');
	expect((await look()).layout).toEqual(before.layout);
	await callsReach(1);
	await shot('3-chosen');
	await compose('ㄅㄨ');
	await tab.until(SEEN, 'the text being composed');
	await compose('');
	await tab.until(HIDDEN, 'nothing left once cancelled');
	await shot('4-cancelled');
	await sleep(300);
	expect(herdrCalls()).toEqual([['pane', 'send-text', PANE, '你好']]);
});

const LEAVE: Record<string, () => Promise<unknown>> = {
	'a click elsewhere': () => tab.pointerClick('.detail .screen-bar b'),
	'a click on the screen': () => tab.pointerClick('.screen-panel .box'),
	'another tab': () => tab.pointerClick('.detail [role=tab]:not([data-tab=screen])'),
	'the tab changed without a click': () => tab.eval(`document.querySelector('.detail [role=tab]:not([data-tab=screen])').click()`),
	'another agent': () => tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`),
	'the focus taken away': () => tab.eval(`document.activeElement.blur()`)
};
/** The ways that take the focus before anything else changes, so the composition ends on its own agent. */
const FOCUS_LEAVES_FIRST = ['a click elsewhere', 'a click on the screen', 'another tab', 'the focus taken away'];
/** Direct operation with ㄋㄧˇ being composed, and the agent list beside it. */
async function midway() {
	await operate();
	await tab.until(`(document.querySelector('[data-middle="agents"]').click(), !!document.querySelector('.inbox [data-agent="s-other"]'))`, 'the agent list');
	await tab.pointerClick('.screen-panel .box');
	await compose('ㄋㄧˇ');
	await tab.until(SEEN, 'the text being composed');
}

for (const [way, leave] of Object.entries(LEAVE)) {
	test(`leaving in the middle of a composition leaves no text, and none goes to another agent: ${way}`, async () => {
		await midway();
		const { layout } = await look();
		await shot(`8-leaving-${way.replaceAll(' ', '-')}-1-before`);
		await leave();
		await shot(`8-leaving-${way.replaceAll(' ', '-')}-2-during`);
		if (way === 'another agent') await tab.until(`location.search.includes('s-other')`, 'the other agent');
		await tab.until(`(() => { const catcher = document.querySelector('.screen-panel .box textarea'); return !catcher || (${HIDDEN}); })()`, 'nothing left');
		if (FOCUS_LEAVES_FIRST.includes(way)) await callsReach(1);
		await sleep(400);
		await shot(`8-leaving-${way.replaceAll(' ', '-')}-3-after`);
		// A known limit: when the focus goes first, the browser ends the composition as if chosen, and that goes.
		expect(herdrCalls()).toEqual(FOCUS_LEAVES_FIRST.includes(way) ? [['pane', 'send-text', PANE, 'ㄋㄧˇ']] : []);
		if (FOCUS_LEAVES_FIRST.includes(way) && way !== 'another tab') expect((await look()).layout).toEqual(layout);
	}, TEST_MS);

	// The same text too, one way: the input method's own choice may be what it already showed.
	for (const chosen of way === 'the focus taken away' ? ['你', 'ㄋㄧˇ'] : ['你']) {
		test(`text chosen just before leaving still goes, once, to its own agent: ${chosen}, ${way}`, async () => {
			await midway();
			await tab.send('Input.insertText', { text: chosen });
			await leave();
			await callsReach(1);
			await sleep(300);
			expect(herdrCalls()).toEqual([['pane', 'send-text', PANE, chosen]]);
		}, TEST_MS);
	}
}

test('a composition given up for another agent stays given up on coming back; the next one goes', async () => {
	await midway();
	await LEAVE['another agent']();
	await tab.until(`location.search.includes('s-other')`, 'the other agent');
	await tab.eval(`document.querySelector('.inbox [data-agent="s-plain"]').click()`);
	await tab.until(`location.search.includes('s-plain') && !!document.querySelector('.screen-panel pre')`, 'the first agent again');
	await sleep(400);
	expect(herdrCalls()).toEqual([]);
	await tab.pointerClick('.screen-panel .box');
	await tab.until(`document.activeElement === document.querySelector('.screen-panel .box textarea')`, 'direct operation again');
	await compose('ㄏㄠˇ');
	await tab.send('Input.insertText', { text: '好' });
	await callsReach(1);
	await sleep(300);
	expect(herdrCalls()).toEqual([['pane', 'send-text', PANE, '好']]);
}, TEST_MS);

for (const bar of ['right', 'bottom'] as const) {
	test(`dragging the screen's own scroll bar slides it and does not cut a composition short: ${bar}`, async () => {
		// Wider than the screen, so both scroll bars show.
		setHerdr(Array.from({ length: 60 }, (_, row) => `line ${row} of what the agent wrote `.repeat(3)).join('\r\n'));
		await operate();
		await tab.until(`(() => { const s = document.querySelector('.screen-panel .scroller'); return s.offsetWidth > s.clientWidth && s.offsetHeight > s.clientHeight; })()`, 'both scroll bars');
		await compose('你ㄏㄠˇ');
		await tab.until(SEEN, 'the text being composed');
		const { layout: [boxX, boxY, boxWidth, boxHeight] } = await look();
		// The middle of the thumb: along the bottom it starts at the left, upright it ends at the bottom.
		const { x, y } = await tab.eval<{ x: number; y: number }>(`(() => {
			const s = document.querySelector('.screen-panel .scroller'), r = s.getBoundingClientRect();
			return ${bar === 'right'}
				? { x: r.right - 3, y: r.top + s.clientHeight - (s.clientHeight * s.clientHeight) / s.scrollHeight / 2 }
				: { x: r.left + (s.clientWidth * s.clientWidth) / s.scrollWidth / 2, y: r.bottom - 3 };
		})()`);
		const [dx, dy] = bar === 'right' ? [0, -10] : [8, 0];
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
		await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
		// On the thumb: a press on the track would slide the screen by itself.
		await sleep(200);
		expect(await tab.eval<number[]>(`(() => { const s = document.querySelector('.screen-panel .scroller'); return [s.scrollLeft, s.scrollTop]; })()`)).toEqual([0, 0]);
		for (let step = 1; step <= 10; step++) await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + step * dx, y: y + step * dy, button: 'left', buttons: 1 });
		await tab.until(`(() => { const s = document.querySelector('.screen-panel .scroller'); return ${bar === 'right' ? 's.scrollTop < -20' : 's.scrollLeft > 20'}; })()`, 'the screen slid');
		await shot(`9-bar-${bar}-during`);
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + 10 * dx, y: y + 10 * dy, button: 'left', clickCount: 1 });
		await drawn();
		const after = await look();
		expect(after).toMatchObject({ value: '你ㄏㄠˇ', seen: true, inside: true, focused: true });
		expect(after.layout.slice(0, 4)).toEqual([boxX, boxY, boxWidth, boxHeight]);
		expect(herdrCalls()).toEqual([]);
		await tab.send('Input.insertText', { text: '你好' });
		await callsReach(1);
		await sleep(300);
		expect(herdrCalls()).toEqual([['pane', 'send-text', PANE, '你好']]);
	}, TEST_MS);
}

test('no key goes while composing; the text chosen goes once, ahead of the keys typed right after it', async () => {
	await operate();
	await compose('ㄋㄧˇ');
	for (const [name, code] of [['Enter', 'Enter'], ['Escape', 'Escape'], ['Backspace', 'Backspace'], ['ArrowDown', 'ArrowDown'], ['ArrowLeft', 'ArrowLeft']]) await key(name, code, 229);
	await sleep(300);
	expect(herdrCalls()).toEqual([]);
	await Promise.all([tab.send('Input.insertText', { text: '你' }), key('a', 'KeyA', 65, 'a')]);
	await key('Enter', 'Enter', 13, '\r');
	await callsReach(3);
	await sleep(300);
	expect(herdrCalls()).toEqual([
		['pane', 'send-text', PANE, '你'],
		['pane', 'send-text', PANE, 'a'],
		['pane', 'send-keys', PANE, 'enter']
	]);
});

test('a screen update, a slide and a new window size do not cut a composition short, and long text stays on the screen at every font size and theme', async () => {
	await operate();
	for (const font of [10, 16, 28]) {
		for (const theme of ['dark', 'light']) {
			await tab.eval(`(document.documentElement.style.setProperty('--screen-font', '${font}px'), document.documentElement.dataset.theme = '${theme}')`);
			for (const [width, height] of [[1280, 800], [800, 600], [375, 700]]) {
				await resize(width, height);
				await drawn();
				const { layout } = await look();
				for (const [name, text] of [['short', '你ㄏㄠˇ'], ['long', LONG]]) {
					await compose(text);
					await tab.until(SEEN, 'the text being composed');
					const now = await look();
					expect({ ...now, at: { font, theme, width, name } }).toMatchObject({ font: Math.max(16, font), value: text, seen: true, fromLeft: 0, fromBottom: 0, inside: true, focused: true, layout });
					expect(await contrast()).toBeGreaterThanOrEqual(4.5);
					if (name === 'long') {
						// On several lines, none cut at the side; what is above the top slides off, the end in view.
						const wrap = await tab.eval<{ lines: number; wide: boolean; below: number }>(`(() => { const c = document.querySelector('.screen-panel .box textarea'); return { lines: c.clientHeight / parseFloat(getComputedStyle(c).lineHeight), wide: c.scrollWidth > c.clientWidth, below: c.scrollHeight - c.clientHeight - c.scrollTop }; })()`);
						expect(wrap.lines).toBeGreaterThan(3);
						expect(wrap.wide).toBe(false);
						expect(wrap.below).toBeLessThan(8);
					}
					if (name === 'short') expect(now.overflow).toBe(false);
					await shot(`5-${name}-${font}px-${theme}-${width}`);
				}
				await compose('');
				await tab.until(HIDDEN, 'nothing left once cancelled');
			}
		}
	}
	await tab.eval(`document.documentElement.style.setProperty('--screen-font', '16px')`);
	await compose('ㄋㄧˇ');
	await tab.until(SEEN, 'the text being composed');
	setHerdr(`${SCREEN}\r\nthe agent wrote more`);
	await tab.until(`document.querySelector('.screen-panel pre').innerText.includes('the agent wrote more')`, 'the updated screen');
	const slid = () => tab.eval<number>(`document.querySelector('.screen-panel .scroller').scrollTop`);
	const at = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('.screen-panel .box').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: -100 });
	await tab.until(`document.querySelector('.screen-panel .scroller').scrollTop < 0`, 'the screen slid up');
	await drawn();
	expect(await slid()).toBeLessThan(0);
	expect(await look()).toMatchObject({ value: 'ㄋㄧˇ', seen: true, fromLeft: 0, fromBottom: 0, inside: true, focused: true });
	await shot('6-after-update-slide');
	await resize(1000, 700);
	await drawn();
	expect(await look()).toMatchObject({ value: 'ㄋㄧˇ', seen: true, fromLeft: 0, fromBottom: 0, inside: true, focused: true });
	await shot('7-after-resize');
	expect(herdrCalls()).toEqual([]);
	await tab.send('Input.insertText', { text: '你' });
	await callsReach(1);
	expect(herdrCalls()).toEqual([['pane', 'send-text', PANE, '你']]);
}, 90_000);
