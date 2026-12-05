// 直打 on a phone's 終端分頁: headless Chrome with touch on the built board, with fake Herdr, hcom and
// inject commands. What the box types reaches the pane once and in order, what cannot be sent stays, and
// only the agent it was typed for ever gets it. Text goes in as a phone's keyboard puts it in (inserted,
// or composed), never as key presses. `DIRECT_TYPING_SHOTS` names a folder for screenshots.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { jsonLines, sleep, startFixture, type Fixture } from '../harness.ts';
import { addOwned } from '../../src/lib/server/devices.ts';
import { standIns } from '../stand-ins.ts';
import { launchChrome, TEST_MS, type Browser, type Tab } from '../browser.ts';

const SHOTS = process.env.DIRECT_TYPING_SHOTS;
const IDS = ['s-plain', 's-other'];
const pane = (id: string) => `wA:p-${id}`;
const PANE = pane('s-plain');
const programs = standIns();

let fixture: Fixture;
/** What Herdr says the page's agent is doing. */
let status = 'idle';
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

function setHerdr(extra: object = {}) {
	const agents = IDS.map((id) => ({ agent: 'claude', agent_session: { kind: 'id', value: id }, agent_status: id === 's-plain' ? status : 'idle', cwd: `/home/someone/projects/${id}`, pane_id: pane(id), tab_id: `wA:t-${id}`, workspace_id: 'wA' }));
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents,
			panes: agents.map(({ pane_id, cwd, tab_id }) => ({ pane_id, workspace_id: 'wA', cwd, tab_id })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: agents.map(({ tab_id }) => ({ tab_id, workspace_id: 'wA', label: tab_id })),
			screens: Object.fromEntries(IDS.map((id) => [pane(id), [Array.from({ length: 40 }, (_, row) => `line ${row}`).join('\r\n')]])),
			...extra
		})
	);
}
const herdrCalls = (): string[][] => jsonLines(join(fixture.dir, 'herdr-calls.jsonl'));
/** Exactly these calls, and no more a moment later. */
async function expectCalls(calls: string[][]) {
	const deadline = Date.now() + 5_000;
	while (herdrCalls().length < calls.length && Date.now() < deadline) await sleep(50);
	await sleep(300);
	expect(herdrCalls()).toEqual(calls);
}

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2', ...programs.env } });
	cookie = await fixture.login('direct-typing');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	for (const id of IDS) writeFileSync(join(fixture.dir, 'transcripts', `${id}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '改一下這行' }) + '\n');
	fixture.setHcom({ agents: [] });
	setHerdr();
	await fixture.refresh(cookie);
	if (SHOTS) mkdirSync(SHOTS, { recursive: true });
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
	const called = programs.calls();
	programs.remove();
	expect(called).toEqual([]);
});
beforeEach(() => {
	rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
	status = 'idle';
	setHerdr();
});
afterEach(async () => {
	if (!browser) return;
	try {
		expect(tab.errors).toEqual([]);
	} finally {
		await browser.close();
		browser = undefined;
	}
});

/** Holds the answers to the page's key requests while `window.holding`, until `window.release()`. */
const HOLD = `(() => {
	const real = fetch;
	const held = [];
	window.release = () => { window.holding = false; for (const go of held.splice(0)) go(); };
	window.fetch = async (...args) => {
		const answer = await real(...args);
		if (window.holding && String(args[0]).includes('/api/agents/keys')) await new Promise((go) => held.push(go));
		return answer;
	};
})()`;

async function visit({ width = 390, height = 844, scripts = [] as string[] } = {}) {
	browser = await launchChrome({ scripts: [HOLD, ...scripts], screen: `document.querySelector('.dock')?.innerText ?? ''` });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
	await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-plain` });
	await tab.started();
	await openScreen();
}
async function openScreen() {
	await tab.until(`!!document.querySelector('[data-tab=screen]')`, 'the 終端 tab');
	await tab.eval(`document.querySelector('[data-tab=screen]').click()`);
	await tab.until(`!!document.querySelector('.screen-panel pre') && !!document.querySelector('.direct-switch')`, 'the screen');
}
async function shot(name: string) {
	if (!SHOTS) return;
	const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
	writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}
const drawn = () => tab.eval(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
const toggle = () => tab.pointerClick('.direct-switch');
async function turnOn() {
	await toggle();
	await tab.until(`document.activeElement?.className.includes('direct-box')`, 'its box with the focus');
}
const insert = (text: string) => tab.send('Input.insertText', { text });
const compose = (text: string) => tab.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
const enter = () => tab.eval(`document.execCommand('insertLineBreak')`);
/** As Gboard tells of a Backspace in an empty box. */
const backspace = () => tab.eval(`document.querySelector('.direct-box').dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }))`);
const value = () => tab.eval<string | undefined>(`document.querySelector('.direct-box')?.value`);
const draft = () => tab.eval<string>(`document.querySelector('.dock .message-box textarea').value`);
/** What the area of unsent text shows; null without it. */
const area = () =>
	tab.eval<{ title: string; text: string; keys: string; why: string; add: 'on' | 'off' | 'none' } | null>(`(() => {
		const part = document.querySelector('.kept section');
		if (!part) return null;
		const said = (selector) => part.querySelector(selector)?.textContent ?? '';
		const add = part.querySelector('button.add');
		return { title: said('.title'), text: said('.text'), keys: said('.keys'), why: said('.why'), add: !add ? 'none' : add.disabled ? 'off' : 'on' };
	})()`);
const areaWith = (what: string) => tab.until(`document.querySelector('.kept section .text')?.textContent === ${JSON.stringify(what)}`, `the area with ${JSON.stringify(what)}`);
/** The line on other pages. */
const elsewhere = () => tab.eval<string>(`document.querySelector('.kept .elsewhere')?.innerText ?? ''`);
const open = async (id: string) => {
	await tab.eval(`document.querySelector('.inbox [data-agent="${id}"]').click()`);
	await tab.until(`location.search.includes('${id}')`, id);
};
const pressArea = (button: 'add' | 'discard') => tab.eval(`document.querySelector('.kept button.${button}').click()`);
/** Press a button of the area in the frame in which its shown words first hold `what`. */
const pressAtOnce = (what: string, button: 'add' | 'discard') =>
	tab.eval(`new Promise((done) => {
		const look = () => {
			if (!document.querySelector('.kept section')?.innerText.includes(${JSON.stringify(what)})) return requestAnimationFrame(look);
			document.querySelector('.kept button.${button}').click();
			done();
		};
		look();
	})`);
/** Neither of its buttons does anything just after the area appeared or changed. */
const settled = () => sleep(700);
const focused = () => tab.eval<boolean>(`document.activeElement === document.querySelector('.direct-box')`);
const isOn = () => tab.eval<boolean>(`document.querySelector('.direct-switch')?.getAttribute('aria-checked') === 'true'`);
const paused = () => tab.until(`!!document.querySelector('.direct-note.paused')`, 'the pause');
/** The phone's on-screen keyboard, as the visual viewport shows it: headless Chrome has none. */
const keyboard = (px: number) =>
	tab.eval(`(() => {
		Object.defineProperty(VisualViewport.prototype, 'height', { configurable: true, get: () => innerHeight - ${px} });
		visualViewport.dispatchEvent(new Event('resize'));
	})()`);
const STOP = '.dock [data-action="interrupt"]';
const text = (what: string, to = PANE) => ['pane', 'send-text', to, what];
const pressed = (key: string) => ['pane', 'send-keys', PANE, key];

test('off at first; on, text, Enter and Backspace go in order and the box empties; off again, the draft is as it was', async () => {
	await visit();
	expect(await isOn()).toBe(false);
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await insert('草稿');
	await turnOn();
	expect(await tab.eval(`getComputedStyle(document.querySelector('.dock .send:not(.stop)')).display`)).toBe('none');
	expect(await tab.eval(`document.querySelector('.direct-box').placeholder`)).toBe('打的字會直接進終端');
	await insert('今');
	await insert('row ');
	await enter();
	await backspace();
	await backspace();
	await insert('地');
	expect(await value()).toBe('');
	await expectCalls([text('今'), text('row '), pressed('enter'), pressed('backspace'), pressed('backspace'), text('地')]);
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	expect(await draft()).toBe('草稿');
	expect(await tab.eval(`document.activeElement === document.querySelector('.dock .message-box textarea')`)).toBe(true);
	// Leaving the 終端分頁 ends it, and it is off on coming back.
	await turnOn();
	await tab.eval(`document.querySelector('.detail [role=tab]:not([data-tab=screen])').click()`);
	await tab.until(`!document.querySelector('.direct-box')`, 'it off with the tab');
	await openScreen();
	expect(await isOn()).toBe(false);
}, TEST_MS);

/** Whether 直打's note takes room on the screen: the keys' own takes none while they are away. */
const noteShows = () =>
	tab.eval<boolean>(`[...document.querySelectorAll('.direct-note')].some((note) => { const r = note.getBoundingClientRect(); return r.height > 0 && r.left < innerWidth && r.right > 0; })`);
const dockHeight = () => tab.eval<number>(`document.querySelector('.dock').getBoundingClientRect().height`);

test('on: the box itself says what it does, looks disabled and takes no row over the dock; a tap keeps the focus and the mode, and nothing goes (#810)', async () => {
	await visit();
	await keyboard(300);
	await drawn();
	const off = await dockHeight();
	await turnOn();
	await drawn();
	expect(await noteShows()).toBe(false);
	expect(await dockHeight()).toBeLessThanOrEqual(off + 4);
	expect(
		await tab.eval(`(() => {
			const box = document.querySelector('.direct-box');
			return { hint: box.matches(':placeholder-shown') && box.placeholder, disabled: box.disabled, readOnly: box.readOnly, caret: getComputedStyle(box).caretColor };
		})()`)
	).toEqual({ hint: '打的字會直接進終端', disabled: false, readOnly: false, caret: 'rgba(0, 0, 0, 0)' });
	await tap('.direct-box', 20);
	await drawn();
	expect({ focused: await focused(), on: await isOn() }).toEqual({ focused: true, on: true });
	// What is being composed takes the hint's place.
	await compose('ㄋㄧˇ');
	await drawn();
	expect(await tab.eval(`document.querySelector('.direct-box').matches(':placeholder-shown')`)).toBe(false);
	await expectCalls([]);
}, TEST_MS);

test('the key panel shows the note at its top, with the dots on it, only while it shows; a tap leaves the caret at the end of a word not yet sent; paused, the note stays over both (#810)', async () => {
	await visit();
	await keyboard(300);
	await turnOn();
	const on = await dockHeight();
	await tab.swipeOn('.direct-box', -200);
	await tab.until(`document.querySelector('.dock .keys-pane').getBoundingClientRect().left < 2 && document.querySelector('.track').getAnimations().length === 0 && document.querySelector('.direct-note.keys').getAnimations().length === 0`, 'the key panel and its note');
	expect(
		await tab.eval(`(() => {
			const note = document.querySelector('.direct-note.keys');
			const r = note.getBoundingClientRect(), keys = document.querySelector('.keys-pane').getBoundingClientRect();
			const dot = document.querySelector('.dots i.on').getBoundingClientRect();
			const lit = getComputedStyle(document.querySelector('.dots i.on')).backgroundColor;
			return { text: note.innerText.trim(), seen: r.height > 20 && r.left > -1 && r.right <= innerWidth + 1 && r.bottom <= keys.top + 1, dotOnIt: dot.top >= r.top && dot.bottom <= r.bottom, dotTold: lit !== getComputedStyle(note).backgroundColor };
		})()`)
	).toEqual({ text: '打的字會直接進終端', seen: true, dotOnIt: true, dotTold: true });
	// The keys take the focus from the box, so no key brings up the keyboard (#811).
	expect(await focused()).toBe(false);
	await tab.swipeOn('.keys-pane', 200);
	await tab.until(`Math.abs(document.querySelector('.dock .bar-pane').getBoundingClientRect().left) < 2 && document.querySelector('.track').getAnimations().length === 0 && document.querySelector('.direct-note.keys').getAnimations().length === 0`, 'the box, the note put away');
	expect(await noteShows()).toBe(false);
	expect(await tab.eval(`getComputedStyle(document.querySelector('.direct-note.keys')).visibility`)).toBe('hidden');
	expect(Math.abs((await dockHeight()) - on)).toBeLessThan(1);
	await tab.eval(`document.querySelector('.direct-box').focus()`);
	// A Latin word waits in the box for its space.
	await insert('abcdef');
	await tab.eval(`document.querySelector('.direct-box').setSelectionRange(0, 0)`);
	await tap('.direct-box', 14);
	await drawn();
	expect(await tab.eval(`(() => { const box = document.querySelector('.direct-box'); return [box.selectionStart, box.selectionEnd, box.value]; })()`)).toEqual([6, 6, 'abcdef']);
	expect({ focused: await focused(), on: await isOn() }).toEqual({ focused: true, on: true });
	await insert(' ');
	await expectCalls([text('abcdef ')]);
	setHerdr({ fail: { 'pane send-text': { exit: 1, stderr: 'refused' } } });
	await insert('一');
	await paused();
	expect(await tab.eval(`document.querySelector('.direct-box').placeholder`)).toBe('直打已暫停');
	await tab.swipeOn('.direct-box', -200);
	await tab.until(`document.querySelector('.dock .keys-pane').getBoundingClientRect().left < 2`, 'the key panel');
	expect(await tab.eval(`[...document.querySelectorAll('.direct-note')].filter((note) => note.getBoundingClientRect().height > 0).map((note) => note.className.includes('over') && note.innerText.includes('直打已暫停'))`)).toEqual([true]);
	await expectCalls([text('abcdef '), text('一')]);
}, TEST_MS);

test('what is being composed shows and does not go; the text chosen goes once', async () => {
	await visit();
	await turnOn();
	await compose('ㄋㄧˇ');
	expect(await value()).toBe('ㄋㄧˇ');
	await expectCalls([]);
	await insert('你');
	await expectCalls([text('你')]);
	expect(await value()).toBe('');
}, TEST_MS);

/** A real tap, as a finger makes it. */
/** A finger's tap on the first shown match of `selector`: at its centre, or `fromLeft` px in from its left. */
async function tap(selector: string, fromLeft?: number) {
	const at = await tab.eval<{ x: number; y: number; hit: boolean } | null>(`(() => {
		const part = [...document.querySelectorAll(${JSON.stringify(selector)})].find((one) => one.getClientRects().length);
		if (!part) return null;
		const { left, top, width, height } = part.getBoundingClientRect();
		const [x, y] = [left + ${fromLeft ?? 'width / 2'}, top + height / 2];
		const hit = document.elementFromPoint(x, y);
		return { x, y, hit: part.contains(hit) };
	})()`);
	expect({ selector, hit: at?.hit }).toEqual({ selector, hit: true });
	await tab.swipe(at!.x, at!.y, 0, { ms: 60, steps: 1 });
}
/** Counts the compositions that end, from now. */
const countEnds = () => tab.eval(`(() => { window.ended = 0; document.addEventListener('compositionend', () => window.ended++, true); })()`);
/** The keyboard ends the composition with its text as it stands, the focus staying; nothing when it has ended. */
const commit = async () => {
	if (!(await tab.eval(`window.ended`))) await insert('ㄋㄧ');
};
const hide = (hidden: boolean) =>
	tab.eval(`(() => {
		Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} });
		document.dispatchEvent(new Event('visibilitychange'));
	})()`);
/** Ways a composition ends without its text being chosen. Headless Chrome ends it by itself only
 *  when the box loses the focus; where a phone's keyboard would, `commit` does. */
const UNCHOSEN: Record<string, () => Promise<unknown>> = {
	'a tap on the model control': () => tap('.cmd .pill-slot button').then(commit),
	'a tap on 選項': () => tap('.cmd button.options').then(commit),
	'a tap on 收起': () => tap('.cmd button.hide'),
	'a tap on the screen': () => tap('.screen-panel pre'),
	'a tap in the box': () => tap('.direct-box').then(commit),
	'the focus moved by the page': () => tab.eval(`document.querySelector('.detail [role=tab]').focus()`),
	'the box losing the focus right after': () => tab.eval(`document.querySelector('.direct-box').blur()`),
	'the page already hidden': () => hide(true).then(commit),
	'the page hidden right after': () =>
		tab.eval(`document.querySelector('.direct-box').addEventListener('compositionend', () => queueMicrotask(() => {
			Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
			document.dispatchEvent(new Event('visibilitychange'));
		}))`).then(commit),
	// Seen again before what was held is sent: only being told that it was hidden says so.
	'the page hidden right after, and seen again at once,': () =>
		tab.eval(`document.querySelector('.direct-box').addEventListener('compositionend', () => queueMicrotask(() => {
			for (const hidden of [true, false]) {
				Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
				document.dispatchEvent(new Event('visibilitychange'));
			}
		}))`).then(commit)
};
for (const [way, end] of Object.entries(UNCHOSEN)) {
	test(`what is being composed is not typed when ${way} ends it`, async () => {
		await visit();
		await turnOn();
		await countEnds();
		await compose('ㄋㄧ');
		await end();
		await sleep(700);
		await expectCalls([]);
		// It did end, or this shows nothing: its text is in the paused box, unless 直打 ended too.
		expect(await tab.eval(`window.ended`)).toBe(1);
		if (await isOn()) {
			await paused();
			expect(await value()).toBe('ㄋㄧ');
		}
	}, TEST_MS);
}

/** Each alone: nothing else that tells of an interruption happens. */
const ALONE: Record<string, () => Promise<unknown>> = {
	'a finger still down after a long press': async () => {
		const { x, y } = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('.direct-box').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
		await tab.eval(`(window.presses = [], ['pointerdown', 'pointerup', 'pointercancel', 'touchend', 'click', 'blur'].forEach((type) => addEventListener(type, (event) => window.presses.push(type), true)))`);
		await tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
		await sleep(1_000);
		expect(await tab.eval(`window.presses`)).toEqual(['pointerdown']);
		expect(await focused()).toBe(true);
		await commit();
	},
	'a page without the focus': () => tab.eval(`(document.hasFocus = () => false, true)`).then(commit),
	'another element with the focus': () => tab.eval(`(Object.defineProperty(document, 'activeElement', { configurable: true, get: () => document.body }), true)`).then(commit)
};
for (const [way, end] of Object.entries(ALONE)) {
	test(`what is being composed is not typed when it ends with ${way}, and nothing else says so`, async () => {
		await visit();
		await turnOn();
		await countEnds();
		await compose('ㄋㄧ');
		await end();
		await sleep(700);
		await expectCalls([]);
		expect(await tab.eval(`window.ended`)).toBe(1);
		await paused();
		expect(await value()).toBe('ㄋㄧ');
		if (way.includes('finger')) await tab.liftFinger();
	}, TEST_MS);
}

test('text that waits is not joined onto a digit pressed on the panel, nor past what one input may hold', async () => {
	await visit();
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await expectCalls([text('甲')]);
	await showKeys();
	await panelKey('1');
	await backToBox();
	await insert('乙');
	await insert('丙');
	await tab.eval(`window.release()`);
	await expectCalls([text('甲'), text('1'), text('乙丙')]);
	await tab.eval(`window.holding = true`);
	await insert('丁');
	await expectCalls([text('甲'), text('1'), text('乙丙'), text('丁')]);
	await insert('地'.repeat(6_000));
	await insert('玄'.repeat(6_000));
	await tab.eval(`window.release()`);
	await expectCalls([text('甲'), text('1'), text('乙丙'), text('丁'), text('地'.repeat(6_000)), text('玄'.repeat(6_000))]);
	expect(await isOn()).toBe(true);
}, TEST_MS);

for (const [way, end] of [
	['stop', STOP],
	["a notice's close button", '.toast button']
] as const) {
	test(`what is being composed is not typed when a tap on ${way} ends it`, async () => {
		await visit();
		try {
			if (way === 'stop') await agentIs('working');
			else {
				setHerdr({ fail: { 'pane send-text': { exit: 1, stderr: 'refused' } } });
				await turnOn();
				await insert('地');
				await paused();
				setHerdr();
				await toggle();
				await tab.until(`!document.querySelector('.direct-box') && !document.querySelector('.direct-switch').disabled`, 'it off');
			}
			await turnOn();
			const before = herdrCalls().filter((call) => call[1] === 'send-text').length;
			await countEnds();
			await compose('ㄋㄧ');
			await tap(end);
			await commit();
			await sleep(700);
			expect(herdrCalls().filter((call) => call[1] === 'send-text').length).toBe(before);
			await paused();
			expect(await value()).toBe('ㄋㄧ');
		} finally {
			status = 'idle';
			setHerdr();
			await fixture.refresh(cookie);
		}
	}, TEST_MS);
}

for (const [way, press] of Object.entries<() => Promise<unknown>>({
	'a swipe on the screen': () => tab.swipeOn('.screen-panel pre', 0, { dy: -80 }),
	'a tap in the box': () => tap('.direct-box')
})) {
	test(`${way} that the composition outlives does not stop what is chosen later: it goes once`, async () => {
		await visit();
		await turnOn();
		await compose('ㄋㄧ');
		await press();
		await sleep(800);
		expect(await value()).toBe('ㄋㄧ');
		await insert('你');
		await insert('地');
		await expectCalls([text('你'), text('地')]);
		expect(await value()).toBe('');
		expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(false);
	}, TEST_MS);
}

test('a failed request pauses with one notice: its text may have arrived and is not put back, what is typed next stays, and nothing goes again', async () => {
	await visit();
	await turnOn();
	setHerdr({ fail: { 'pane send-text': { exit: 1, stderr: 'refused' } } });
	await insert('一');
	await paused();
	await insert('二');
	await enter();
	await insert('三');
	expect(await value()).toBe('二\n三');
	expect(await tab.eval(`[...document.querySelectorAll('.dock *')].filter((part) => !part.children.length && part.textContent.includes('按鍵可能沒送到')).length`)).toBe(1);
	// Sending works again: 直打 still waits for the user, and its text then shows, not in the draft.
	setHerdr();
	await sleep(1_000);
	await expectCalls([text('一')]);
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	await areaWith('二\n三');
	expect(await draft()).toBe('');
	await expectCalls([text('一')]);
}, TEST_MS);

test('with no answer, the text under way is not put back, as it may have arrived; what was queued behind it is', async () => {
	await visit({ scripts: [`(() => { const real = fetch; window.fetch = async (...args) => { if (!String(args[0]).includes('/api/agents/keys')) return real(...args); await new Promise((go) => (window.drop = go)); throw new TypeError('Failed to fetch'); }; })()`] });
	await turnOn();
	await insert('甲');
	await insert('乙');
	await tab.until(`!!window.drop`, 'the request');
	await tab.eval(`window.drop()`);
	await paused();
	expect(await value()).toBe('乙');
	await expectCalls([]);
}, TEST_MS);

/** Answers the page's key requests itself, once `window.answer()` is called, as `answered` says; none reaches the board. */
const answering = (answered: string) => `(() => {
	const real = fetch;
	window.fetch = async (...args) => {
		if (!String(args[0]).includes('/api/agents/keys')) return real(...args);
		await new Promise((go) => (window.answer = go));
		return ${answered};
	};
})()`;
for (const [name, answered, back] of [
	['the board refuses it whole', `new Response('{"error":"invalid_keys"}', { status: 400 })`, '甲乙丙'],
	['a proxy answers', `new Response('Bad Gateway', { status: 502 })`, '乙丙']
] as const) {
	test(`${name}: what is proven not sent comes back once, before what is being composed, which goes on; its keys are named, not sent`, async () => {
		await visit({ scripts: [answering(answered)] });
		await turnOn();
		await insert('甲');
		await insert('乙');
		await enter();
		await insert('丙');
		await backspace();
		await tab.until(`!!window.answer`, 'the request');
		await compose('ㄋㄧ');
		await tab.eval(`window.answer()`);
		await paused();
		expect(await value()).toBe('ㄋㄧ');
		expect(await tab.eval(`document.querySelector('.direct-note').innerText`)).toContain('沒有送出：Enter、Backspace');
		await compose('ㄋㄧˇ');
		expect(await value()).toBe('ㄋㄧˇ');
		await insert('你');
		expect(await value()).toBe(`${back}你`);
		await insert('later');
		expect(await value()).toBe(`${back}你later`);
		await shot(`paused-text-keys-${back}`);
		await expectCalls([]);
	}, TEST_MS);
}

/** Everything both storages hold. */
const stored = () => tab.eval<string>(`JSON.stringify([{ ...sessionStorage }, { ...localStorage }])`);

test("turned off or left with a request under way: the rest is taken back, and a failure then leaves the other agent's 直打 alone; none of it is written down", async () => {
	await visit({ scripts: [answering(`new Response('', { status: 502 })`)] });
	await turnOn();
	await insert('甲甲甲');
	await insert('秘密');
	await enter();
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
	await tab.until(`location.search.includes('s-other')`, 'the other agent');
	await openScreen();
	await turnOn();
	await compose('ㄏㄠ');
	await tab.eval(`window.answer()`);
	await tab.until(`document.body.innerText.includes('按鍵可能沒送到')`, 'the failure');
	expect(await value()).toBe('ㄏㄠ');
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(false);
	await compose('');
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	expect(await draft()).toBe('');
	await tab.eval(`document.querySelector('.inbox [data-agent="s-plain"]').click()`);
	await areaWith('秘密');
	expect(await area()).toEqual({ title: '直打沒送出', text: '秘密', keys: '沒送出的按鍵：Enter', why: '', add: 'on' });
	// Screen readers are told of it, never of the text.
	expect(await tab.eval(`[...document.querySelectorAll('.dock [role=status], .dock [role=alert], .dock [aria-live]')].map((part) => part.textContent).join('|')`)).not.toContain('秘密');
	expect(await tab.eval(`(({ textContent, ariaLive, ariaAtomic }) => [textContent, ariaLive, ariaAtomic])(document.querySelector('.said'))`)).toEqual(['直打有沒送出的內容', 'polite', 'true']);
	expect(await draft()).toBe('');
	await drawn();
	expect(await stored()).not.toContain('秘密');
	await expectCalls([]);
}, TEST_MS);

test('switching agents with a request under way: each pane gets only what was typed for it, and what was queued goes nowhere', async () => {
	await visit();
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await expectCalls([text('甲')]);
	await insert('乙');
	await compose('ㄋㄧ');
	await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
	await tab.until(`location.search.includes('s-other')`, 'the other agent');
	await openScreen();
	expect(await isOn()).toBe(false);
	expect(await draft()).toBe('');
	await tab.eval(`window.release()`);
	await turnOn();
	await insert('丙');
	await expectCalls([text('甲'), text('丙', pane('s-other'))]);
	await tab.eval(`document.querySelector('.inbox [data-agent="s-plain"]').click()`);
	await areaWith('乙ㄋㄧ');
	expect(await draft()).toBe('');
	await expectCalls([text('甲'), text('丙', pane('s-other'))]);
}, TEST_MS);

test('unsent text goes into the draft only by the press, on a line of its own; from then on it is what the user typed', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await insert('草稿');
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	expect(await value()).toBe('秘密');
	expect(await stored()).not.toContain('秘密');
	await toggle();
	await areaWith('秘密');
	// The user's own edits are saved meanwhile, and the text is in none of it.
	await insert('!');
	await drawn();
	expect(await draft()).toBe('草稿!');
	expect(await stored()).toContain('草稿!');
	expect(await stored()).not.toContain('秘密');
	await settled();
	await pressArea('add');
	await tab.until(`document.querySelector('.dock .message-box textarea').value === '草稿!\\n秘密' && !document.querySelector('.kept')`, 'the text in the draft');
	await tab.until(`document.activeElement === document.querySelector('.dock .message-box textarea')`, 'the box with the focus');
	await insert('?');
	await drawn();
	expect(await stored()).toContain('秘密?');
	await expectCalls([]);
}, TEST_MS);

for (const button of ['add', 'discard'] as const) {
	test(`${button} does nothing just after the area appears, its text or its keys change, or a line opens it; then it works`, async () => {
		const stays = async (what: string) => {
			await drawn();
			expect((await area())?.text).toBe(what);
			expect(await draft()).toBe('');
		};
		for (const [late, after, seen] of [
			['text', '甲乙', '甲乙'],
			['key', '乙', 'Enter']
		] as const) {
			await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
			await turnOn();
			if (late === 'text') await insert('甲');
			else await enter();
			await tab.until(`!!window.answer`, 'the request');
			await insert('乙');
			await toggle();
			await pressAtOnce('乙', button);
			await stays('乙');
			await settled();
			// What was under way fails only now.
			await tab.eval(`window.answer()`);
			await pressAtOnce(seen, button);
			await stays(after);
			if (late === 'text') {
				await open('s-other');
				await tab.until(`!!document.querySelector('.kept a.elsewhere')`, 'the line');
				await settled();
				await tab.eval(`document.querySelector('.kept a.elsewhere').click()`);
				await pressAtOnce(after, button);
				await stays(after);
			}
			await settled();
			await pressArea(button);
			await tab.until(`!document.querySelector('.kept')`, 'it gone');
			expect(await draft()).toBe(button === 'add' ? after : '');
			await browser!.close();
			browser = undefined;
		}
	}, TEST_MS);
}

/** In the page: `cause`, then a press of 丟掉 two frames later, and how far its button had moved. */
const pressAfter = (cause: string) =>
	tab.eval<{ moved: number; left: boolean }>(`(async () => {
		const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
		const top = () => document.querySelector('.kept .discard').getBoundingClientRect().top;
		const before = top();
		${cause};
		await frame();
		const moved = Math.abs(top() - before);
		document.querySelector('.kept .discard').click();
		await frame();
		return { moved, left: !!document.querySelector('.kept') };
	})()`);
const MOVES: Record<string, string> = {
	'the keyboard goes down': `(Object.defineProperty(VisualViewport.prototype, 'height', { configurable: true, get: () => innerHeight }), visualViewport.dispatchEvent(new Event('resize')))`,
	'the draft gets another line': `(() => { const box = document.querySelector('.dock .message-box textarea'); box.focus(); document.execCommand('insertText', false, '一\\n二\\n三'); })()`,
	'the text gets larger': `(document.documentElement.style.fontSize = '22px')`
};
for (const [cause, script] of Object.entries(MOVES)) {
	test(`丟掉 does nothing just after its button moved as ${cause}, then works`, async () => {
		await visit({ width: 360, height: 780, scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
		await turnOn();
		await insert('secret '.repeat(20));
		await enter();
		await tab.until(`!!window.answer`, 'the request');
		await tab.eval(`window.answer()`);
		await paused();
		await toggle();
		await tab.until(`!!document.querySelector('.kept section .text') && !!document.querySelector('.toasts .toast')`, 'the area and the notice');
		await tab.eval(`document.querySelector('.toasts .toast button').click()`);
		await keyboard(cause === 'the keyboard goes down' ? 300 : 0);
		await settled();
		await settled();
		const { moved, left } = await pressAfter(script);
		expect(moved).toBeGreaterThan(5);
		expect(left).toBe(true);
		await settled();
		await pressArea('discard');
		await tab.until(`!document.querySelector('.kept')`, 'it gone');
	}, TEST_MS);
}

test('its buttons work again after 3 s although they go on moving', async () => {
	await visit({ width: 360, height: 780, scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await toggle();
	await tab.until(`!!document.querySelector('.kept section .text')`, 'the area');
	await settled();
	await settled();
	// The keyboard goes up and down by a little each 200 ms, with a press each time: when one works.
	const worked = await tab.eval<number>(`(async () => {
		const begun = performance.now();
		let px = 0;
		Object.defineProperty(VisualViewport.prototype, 'height', { configurable: true, get: () => innerHeight - px });
		while (performance.now() - begun < 6000) {
			px = px ? 0 : 40;
			visualViewport.dispatchEvent(new Event('resize'));
			await new Promise((done) => setTimeout(done, 200));
			document.querySelector('.kept .discard').click();
			await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
			if (!document.querySelector('.kept')) return performance.now() - begun;
		}
		return -1;
	})()`);
	expect(worked).toBeGreaterThan(2_900);
	expect(worked).toBeLessThan(4_000);
}, TEST_MS);

test('what moves no button does not make them wait again: data read again, events, a scroll', async () => {
	await visit({ width: 360, height: 780, scripts: [...SIZES[1][1], answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('secret '.repeat(20));
	await enter();
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await toggle();
	await tab.until(`!!document.querySelector('.kept section .text')`, 'the area');
	await keyboard(300);
	await settled();
	await settled();
	for (let n = 0; n < 3; n++) {
		await fixture.refresh(cookie);
		await tab.eval(`(visualViewport.dispatchEvent(new Event('resize')), dispatchEvent(new Event('resize')), true)`);
		await sleep(150);
	}
	expect(await tab.eval(`(async () => {
		const kept = document.querySelector('.kept');
		const scrolls = kept.scrollHeight > kept.clientHeight + 1;
		kept.scrollTop = kept.scrollHeight;
		await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
		kept.querySelector('.discard').click();
		await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
		return [scrolls, !!document.querySelector('.kept')];
	})()`)).toEqual([true, false]);
}, TEST_MS);

test('added while the key panel shows, the box comes back with the text and the focus, and nothing is typed', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await toggle();
	await areaWith('秘密');
	await tab.swipeOn('.dock .message-box textarea', -200);
	await tab.until(`document.querySelector('.dock .keys-pane').getBoundingClientRect().left < 2`, 'the key panel');
	expect(await tab.eval(`document.querySelector('.dock .bar-pane').inert`)).toBe(true);
	await settled();
	await tab.pointerClick('.kept button.add');
	await tab.until(`Math.abs(document.querySelector('.dock .bar-pane').getBoundingClientRect().left) < 2`, 'the box');
	expect(await draft()).toBe('秘密');
	expect(await tab.eval(`(() => {
		const box = document.querySelector('.dock .message-box textarea');
		const at = box.getBoundingClientRect();
		return { inert: !!box.closest('[inert]'), focus: document.activeElement === box, seen: document.elementFromPoint(at.left + 10, at.top + 10) === box };
	})()`)).toEqual({ inert: false, focus: true, seen: true });
	expect(await tab.eval(`document.querySelector('.dock .keys-pane').inert`)).toBe(true);
	await expectCalls([]);
}, TEST_MS);

test('what comes back late goes to its own round, before what that round has, with a line break between rounds; nothing is doubled', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	const on = async () => {
		await tab.until(`!document.querySelector('.direct-switch').disabled`, 'the switch');
		await turnOn();
	};
	const fail = () => tab.eval(`(() => { const answer = window.answer; window.answer = null; answer(); })()`);
	const sending = () => tab.until(`!!window.answer`, 'the request');
	await on();
	await insert('地');
	await sending();
	await fail();
	await paused();
	await toggle();
	await areaWith('地');
	// The next round, off with one under way, which fails only now.
	await on();
	await insert('甲');
	await sending();
	await insert('乙');
	await toggle();
	await areaWith('地\n乙');
	await fail();
	await areaWith('地\n甲乙');
	// Again, but it fails with another round on, which has text behind it.
	await on();
	await enter();
	await sending();
	await insert('丁');
	await toggle();
	await areaWith('地\n甲乙\n丁');
	await on();
	await insert('戊');
	await fail();
	await paused();
	expect(await value()).toBe('戊');
	await toggle();
	await areaWith('地\n甲乙\n丁\n戊');
	expect((await area())!.keys).toContain('Enter');
	await on();
	await insert('己');
	await sending();
	await insert('庚');
	await toggle();
	await areaWith('地\n甲乙\n丁\n戊\n庚');
	await on();
	await insert('辛');
	await fail();
	await paused();
	expect(await value()).toBe('辛');
	await toggle();
	await areaWith('地\n甲乙\n丁\n戊\n己庚\n辛');
	await expectCalls([]);
}, TEST_MS);

test("each agent's unsent text can be reached, and the page's own stays while another's is open", async () => {
	const ids = ['s-plain', 's-other', 's-gone-1', 's-gone-2'];
	await visit({ scripts: [`if (!sessionStorage.getItem('test-written')) {
		sessionStorage.setItem('test-written', '1');
		sessionStorage.setItem('lat-board:direct-unsent', JSON.stringify({ at: Date.now(), kept: Object.fromEntries(` + JSON.stringify(ids) + `.map((id) => [id, { text: 'text of ' + id, keys: [] }])) }));
	}`] });
	await areaWith('text of s-plain');
	const shown = () => tab.eval<string[]>(`[...document.querySelectorAll('.kept section .text')].map((one) => one.textContent)`);
	const lines = () => tab.eval<string[]>(`[...document.querySelectorAll('.kept .elsewhere')].map((one) => one.tagName)`);
	expect(await lines()).toEqual(['A', 'BUTTON', 'BUTTON']);
	await shot('kept-several-1-lines');
	const at = await switchAt();
	// One that is open has no line, and the next takes its place.
	for (const [line, text] of [[1, 'text of s-gone-1'], [1, 'text of s-gone-2']] as const) {
		await tab.eval(`document.querySelectorAll('.kept .elsewhere')[${line}].click()`);
		await tab.until(`[...document.querySelectorAll('.kept section .text')].some((one) => one.textContent === ${JSON.stringify(text)})`, text);
		expect((await shown()).sort()).toEqual([text, 'text of s-plain']);
		expect(await lines()).toEqual(['A', 'BUTTON']);
		expect(await switchAt()).toEqual(at);
	}
	await shot('kept-several-2-two');
	// Each has its own buttons, and a name that says whose it is.
	expect(await tab.eval(`[...document.querySelectorAll('.kept section')].map((part) => [document.getElementById(part.getAttribute('aria-labelledby')).closest('section') === part, part.querySelectorAll('button.discard').length])`)).toEqual([[true, 1], [true, 1]]);
	await settled();
	await tab.eval(`[...document.querySelectorAll('.kept section')].find((part) => part.innerText.includes('s-gone-2')).querySelector('button.discard').click()`);
	await tab.until(`document.querySelectorAll('.kept section').length === 1`, 'one left');
	expect(await shown()).toEqual(['text of s-plain']);
	expect(await lines()).toEqual(['A', 'BUTTON']);
	await tab.eval(`document.querySelector('.kept a.elsewhere').click()`);
	await tab.until(`location.search.includes('s-other')`, 'its page');
	await areaWith('text of s-other');
	expect(await shown()).toEqual(['text of s-other']);
	expect(await lines()).toEqual(['A', 'BUTTON']);
	await expectCalls([]);
}, TEST_MS);

test('unsent text stays while 直打 is on again and types nothing; 丟掉 does nothing just after the area appeared, then ends it', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	const at = await switchAt();
	await toggle();
	await areaWith('秘密');
	expect(await switchAt()).toEqual(at);
	await pressArea('discard');
	await drawn();
	expect((await area())?.text).toBe('秘密');
	await tab.until(`!document.querySelector('.direct-switch').disabled`, 'the switch');
	await turnOn();
	expect(await area()).toBeNull();
	expect(await switchAt()).toEqual(at);
	expect(await value()).toBe('');
	await toggle();
	await areaWith('秘密');
	await settled();
	await pressArea('discard');
	await tab.until(`!document.querySelector('.kept')`, 'it gone');
	expect(await switchAt()).toEqual(at);
	expect(await draft()).toBe('');
	await expectCalls([]);
}, TEST_MS);

test('a line for someone else takes no unsent text: the button is off and says why, until the name is gone', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	// Also as the first line of a draft saved before.
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await insert('@someone 你好');
	await drawn();
	await tab.reload();
	await openScreen();
	expect(await draft()).toBe('@someone 你好');
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await toggle();
	await areaWith('秘密');
	expect(await area()).toMatchObject({ add: 'off', why: '要先改掉輸入列開頭的 @' });
	expect(await tab.eval(`document.getElementById(document.querySelector('.kept button.add').getAttribute('aria-describedby')).textContent`)).toContain('輸入列開頭的 @');
	await pressArea('add');
	expect(await draft()).toBe('@someone 你好');
	await tab.eval(`(() => { const box = document.querySelector('.dock .message-box textarea'); box.focus(); box.select(); document.execCommand('delete'); })()`);
	await tab.until(`!document.querySelector('.kept button.add').disabled`, 'the button');
	expect(await area()).toMatchObject({ why: '' });
}, TEST_MS);

test('text that starts with @ is not added where it would go to that name', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('@someone 甲');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await toggle();
	await areaWith('@someone 甲');
	expect(await area()).toMatchObject({ add: 'off', why: '這段字開頭是 @，加了會傳給別人' });
}, TEST_MS);

test('on other pages one line leads to it, without the text, and moves nothing below; with no page left it opens there, to read or copy', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	try {
		await turnOn();
		await insert('秘密');
		await tab.until(`!!window.answer`, 'the request');
		await tab.eval(`window.answer()`);
		await paused();
		await open('s-other');
		await openScreen();
		const at = await switchAt();
		expect(await elsewhere()).toContain('還有直打沒送出的字');
		expect(await tab.eval(`document.querySelector('.dock').innerText.includes('秘密')`)).toBe(false);
		expect(await area()).toBeNull();
		await tab.eval(`document.querySelector('.kept a.elsewhere').click()`);
		await tab.until(`location.search.includes('s-plain')`, 'its page');
		await areaWith('秘密');
		await open('s-other');
		await openScreen();
		// Its agent goes, from Herdr and the board.
		const plan = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
		const others = (list: { pane_id: string }[]) => list.filter((one) => one.pane_id !== PANE);
		writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...plan, agents: others(plan.agents), panes: others(plan.panes) }));
		await fixture.refresh(cookie);
		await tab.until(`!!document.querySelector('.kept button.elsewhere, .kept a.elsewhere') && !document.querySelector('.inbox [data-agent="s-plain"]')`, 'the agent gone');
		if (await tab.eval(`!!document.querySelector('.kept button.elsewhere')`)) {
			await tab.eval(`document.querySelector('.kept button.elsewhere').click()`);
			await areaWith('秘密');
			expect(await area()).toMatchObject({ add: 'off', why: '它的頁面已經不在，只能複製' });
			expect((await area())!.title).toContain('直打沒送出：');
			expect(await tab.eval(`getComputedStyle(document.querySelector('.kept .text')).userSelect`)).toBe('text');
			await shot('kept-no-page');
			expect(await switchAt()).toEqual(at);
			await settled();
			await pressArea('discard');
			await tab.until(`!document.querySelector('.kept')`, 'it gone');
			expect(await switchAt()).toEqual(at);
		} else throw new Error('the agent still has a page');
		expect(await draft()).toBe('');
		await expectCalls([]);
	} finally {
		setHerdr();
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test('a login that is over: the text is written down for the reload alone, put back once, and deleted as it is read', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"unpaired"}', { status: 401 })`)] });
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	expect(await stored()).not.toContain('秘密');
	// The fake refuses without ending the real login, so the reload is back on the board at once.
	await tab.eval(`(delete document.body.dataset.hydrated, window.old = true, window.answer())`);
	await tab.until(`!window.old && document.body.dataset.hydrated !== undefined`, 'the page again');
	await areaWith('秘密');
	await drawn();
	expect(await draft()).toBe('');
	expect(await stored()).not.toContain('秘密');
	await tab.reload();
	await drawn();
	expect(await area()).toBeNull();
	await expectCalls([]);
}, TEST_MS);

test("登出 deletes it, and text written down for the page's boxes is never put into 直打's, which would type it", async () => {
	const own = cookie;
	cookie = await fixture.login('direct-typing-logout');
	try {
		await visit({ scripts: [`window.__latStandalone = true`, `sessionStorage.setItem('lat-board:kept-text', JSON.stringify({ at: Date.now(), texts: { 'textarea|直打|0': 'rm' }, states: {} }))`] });
		await turnOn();
		await sleep(500);
		expect(await value()).toBe('');
		await expectCalls([]);
		await tab.eval(`sessionStorage.setItem('lat-board:direct-unsent', JSON.stringify({ at: Date.now(), kept: {} }))`);
		await tab.eval(`document.querySelector('button.logout').click()`);
		await tab.until(`location.pathname === '/login'`, 'the login screen');
		expect(await tab.eval(`sessionStorage.getItem('lat-board:direct-unsent')`)).toBeNull();
	} finally {
		cookie = own;
	}
}, TEST_MS);

/** Gboard's held Backspace: one delete about every 50 ms in the empty box, for `ms` or until it
 *  pauses. How many came before the pause. */
const holdBackspace = (ms: number, every = 50) => tab.eval<number>(`new Promise((done) => {
	const box = document.querySelector('.direct-box');
	const begun = performance.now();
	let sent = 0;
	const timer = setInterval(() => {
		if (performance.now() - begun > ${ms} || document.querySelector('.direct-note.paused')) return clearInterval(timer), done(sent);
		sent++;
		box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
	}, ${every});
})`, 20_000);
/** The most that may pass between the last press and the last Backspace going in. */
const BOUND_MS = 1_000;
/** How late a busy host may make what a test sees. */
const SLACK_MS = 400;

test('a held Backspace that Herdr cannot keep up with: soon after the release none goes in, those left are named, and text typed next stays', async () => {
	await visit();
	await turnOn();
	setHerdr({ slowMs: { 'pane send-keys': 300 } });
	const sent = await holdBackspace(2_500);
	await sleep(BOUND_MS + SLACK_MS);
	const gone = herdrCalls().length;
	await insert('later');
	await sleep(2_000);
	expect(herdrCalls().length).toBe(gone);
	await paused();
	const note = await tab.eval<string>(`document.querySelector('.direct-note').innerText`);
	const named = Number(/Backspace ×(\d+)/.exec(note)?.[1]);
	expect({ sent, gone, named, sum: gone + named }).toMatchObject({ sum: sent });
	expect(herdrCalls().every((call) => call[1] === 'send-keys')).toBe(true);
	expect(await value()).toBe('later');
}, TEST_MS);

test('a held Backspace that is turned off goes on for no more than the request under way', async () => {
	await visit();
	await turnOn();
	setHerdr({ slowMs: { 'pane send-keys': 300 } });
	await holdBackspace(500);
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	const gone = herdrCalls().length;
	await sleep(2_500);
	expect(herdrCalls().length - gone).toBeLessThanOrEqual(1);
}, TEST_MS);

/** Keeps each key request's inputs and how long it lets typing take, and how many are still under way. */
const COUNTING = `(() => {
	window.requests = [];
	window.bodies = [];
	window.open = 0;
	const real = fetch;
	window.fetch = async (...args) => {
		if (!String(args[0]).includes('/api/agents/keys')) return real(...args);
		const body = JSON.parse(args[1].body);
		window.bodies.push([body.keys, body.stopAfterMs ?? null]);
		window.requests.push(body.keys.length);
		window.open++;
		try {
			return await real(...args);
		} finally {
			window.open--;
		}
	};
})()`;
/** A key request leaves the page only `window.way` ms after it was made; the fields of each, and what else the page asks the board for, are kept. */
const SLOW_WAY = `(() => {
	window.way = 0;
	window.fields = [];
	window.asked = [];
	const real = fetch;
	window.fetch = async (...args) => {
		const path = new URL(args[0]?.url ?? args[0], location.href).pathname;
		if (path !== '/api/agents/keys') {
			window.asked.push(path);
			return real(...args);
		}
		window.fields.push(Object.keys(JSON.parse(args[1].body)).sort());
		if (window.way) await new Promise((go) => setTimeout(go, window.way));
		return real(...args);
	};
})()`;
test('a Backspace and text whose request takes more than a second to reach the board are typed, with no times in it', async () => {
	await visit({ scripts: [SLOW_WAY] });
	await turnOn();
	await tab.eval(`window.way = 1_500`);
	await backspace();
	await expectCalls([pressed('backspace')]);
	await insert('甲');
	await expectCalls([pressed('backspace'), text('甲')]);
	expect(await isOn()).toBe(true);
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(false);
	expect(await tab.eval(`window.fields`)).toEqual(Array(2).fill(['keys', 'recovery', 'session', 'stopAfterMs']));
}, TEST_MS);

/** The wall clock may jump by `window.wallBy` ms: forward, as when only the page's stood still in a sleep. */
const WALL = `(() => {
	const real = Date.now.bind(Date);
	window.wallBy = 0;
	Date.now = () => real() + window.wallBy;
})()`;
for (const [what, type, left, keys] of [
	['text and Enter', async () => (await insert('乙'), await enter()), '乙', ['Enter']],
	// Its first part is from before the sleep, the second from after it.
	['text joined since', async () => (await insert('乙'), await tab.eval(`window.wallBy = 60_000`), await insert('丙')), '乙丙', []],
	['a Backspace', async () => await backspace(), '', ['Backspace']]
] as const) {
	test(`the page's clock stood still in a sleep, and nothing told the page: ${what} that waited comes back as the request ends`, async () => {
		await visit({ scripts: [WALL] });
		await turnOn();
		await tab.eval(`window.holding = true`);
		await insert('甲');
		await expectCalls([text('甲')]);
		await type();
		await tab.eval(`(window.wallBy = 60_000, window.release(), true)`);
		await drawn();
		await sleep(100);
		expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(true);
		expect(await value()).toBe(left);
		for (const key of keys) expect(await noteText()).toContain(key);
		await expectCalls([text('甲')]);
	}, TEST_MS);
}

test('a request without an answer, and a sleep only the wall clock saw: the timer of something typed before it pauses, without the 3 s of its own', async () => {
	await visit({ scripts: [WALL] });
	await turnOn();
	await insert('甲');
	await expectCalls([text('甲')]);
	await sleep(1_500);
	await tab.eval(`window.holding = true`);
	await insert('乙');
	await expectCalls([text('甲'), text('乙')]);
	const typed = Date.now();
	await tab.eval(`window.wallBy = 60_000`);
	await tab.until(`document.querySelector('.direct-note').innerText.includes('太久沒有回應')`, 'the stall');
	expect(Date.now() - typed).toBeLessThan(1_800);
	await tab.eval(`window.release()`);
}, TEST_MS);

test("the wall clock set back while a Backspace waits: the page's own still pauses it, and it is not sent", async () => {
	await visit({ scripts: [WALL] });
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await expectCalls([text('甲')]);
	await backspace();
	await tab.eval(`window.wallBy = -60_000`);
	await paused();
	expect(await noteText()).toContain('Backspace');
	await tab.eval(`window.release()`);
	await expectCalls([text('甲')]);
}, TEST_MS);

test('hidden while a request is under way: what waits behind it comes back, its keys named, and never goes; what is under way does', async () => {
	await visit();
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await expectCalls([text('甲')]);
	await insert('乙');
	await enter();
	await showKeys();
	await panelKey('Esc');
	// Last, and hidden at once: well before its own 0.6 s, or the 3 s of the others.
	await backspace();
	await hide(true);
	await drawn();
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(true);
	expect(await value()).toBe('乙');
	for (const key of ['Enter', 'Backspace', 'Esc']) expect(await noteText()).toContain(key);
	expect(await noteText()).not.toContain('太久沒有回應');
	await hide(false);
	await tab.eval(`window.release()`);
	await expectCalls([text('甲')]);
	expect(await value()).toBe('乙');
}, TEST_MS);

test('hidden with nothing waiting, it goes on, also with a request under way; a panel key alone that waits comes back', async () => {
	await visit();
	await turnOn();
	await hide(true);
	await hide(false);
	expect(await isOn()).toBe(true);
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await expectCalls([text('甲')]);
	await hide(true);
	await hide(false);
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(false);
	await tab.eval(`window.release()`);
	await sleep(300);
	await insert('乙');
	await expectCalls([text('甲'), text('乙')]);
	await sleep(300);
	await tab.eval(`window.holding = true`);
	await insert('丙');
	await expectCalls([text('甲'), text('乙'), text('丙')]);
	await showKeys();
	await panelKey('Esc');
	await hide(true);
	await drawn();
	// Not by the 3 s of what is under way.
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(true);
	expect(await noteText()).toContain('Esc');
	expect(await noteText()).not.toContain('太久沒有回應');
	expect(await value()).toBe('');
	await hide(false);
	await tab.eval(`window.release()`);
	await expectCalls([text('甲'), text('乙'), text('丙')]);
}, TEST_MS);

test('hidden once it has paused, a key pressed on the panel since then still goes in', async () => {
	await visit();
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await expectCalls([text('甲')]);
	await insert('乙');
	await tab.until(`document.querySelector('.direct-note').innerText.includes('太久沒有回應')`, 'the stall');
	await showKeys();
	await panelKey('Enter');
	const note = await noteText();
	await hide(true);
	await hide(false);
	expect(await noteText()).toBe(note);
	await tab.eval(`window.release()`);
	await expectCalls([text('甲'), pressed('enter')]);
	expect(await value()).toBe('乙');
}, TEST_MS);

test('nothing asks the board for its clock, when it is turned on or the page is seen again', async () => {
	await visit({ scripts: [SLOW_WAY] });
	await sleep(1_000);
	await tab.eval(`window.asked = []`);
	await turnOn();
	await sleep(500);
	expect(await tab.eval<string[]>(`window.asked`)).toEqual([]);
	await compose('ㄋㄧ');
	await tab.eval(`window.moves = [], addEventListener('focusin', (event) => window.moves.push(event.target.className)), addEventListener('focusout', (event) => window.moves.push(event.target.className))`);
	await hide(true);
	await hide(false);
	await sleep(1_000);
	expect((await tab.eval<string[]>(`window.asked`)).filter((path) => path.startsWith('/api/'))).toEqual([]);
	expect(await tab.eval(`window.moves`)).toEqual([]);
	expect(await focused()).toBe(true);
	expect(await value()).toBe('ㄋㄧ');
	await expectCalls([]);
}, TEST_MS);

const ENDS = {
	'it pauses': async () => {},
	'it is turned off': async () => {
		await toggle();
		await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	},
	'the agent is switched': async () => {
		await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
		await tab.until(`location.search.includes('s-other') && !document.querySelector('.direct-box')`, 'the other agent');
	}
};
for (const [way, end] of Object.entries(ENDS)) {
	test(`commands that slow down in a request already sized, then ${way}: of that request only the input under way still goes in, and nothing behind it, then or when it ends`, async () => {
		await visit({ scripts: [COUNTING] });
		await turnOn();
		setHerdr({ slowMs: { 'pane send-keys': 900 } });
		// In one task, so all wait in the queue: a text answered quickly lets the next request hold more,
		// and the other two texts are one input there.
		await tab.eval(`(() => {
			const box = document.querySelector('.direct-box');
			for (const text of ['甲', '乙', '丙']) {
				box.value = text;
				box.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true }));
			}
			for (let press = 0; press < 10; press++) box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
		})()`);
		await tab.until(`window.requests.length === 2 && window.open === 1`, 'the request with Backspaces under way');
		await end();
		if (way === 'it pauses') await paused();
		const sizes = await tab.eval<number[]>(`window.requests`);
		// More than the text and one Backspace, or this shows nothing a shorter request would not.
		expect(sizes[0]).toBe(1);
		expect(sizes[1]).toBeGreaterThan(2);
		expect(sizes[1]).toBeLessThanOrEqual(9);
		await tab.until(`window.open === 0`, 'the request to end');
		await sleep(1_500);
		expect(await tab.eval<number[]>(`window.requests`)).toEqual(sizes);
		expect(herdrCalls()).toEqual([text('甲'), text('乙丙'), pressed('backspace')]);
		// The rest of that request was never tried, so it comes back with what was behind it.
		if (way === 'it pauses') expect(await tab.eval(`document.querySelector('.direct-note').innerText`)).toContain('Backspace ×9');
	}, TEST_MS);
}

const noteText = () => tab.eval<string>(`document.querySelector('.direct-note').innerText`);
const showKeys = async () => {
	await tab.swipeOn('.dock .direct-box', -200);
	await tab.until(`document.querySelector('.dock .keys-pane').getBoundingClientRect().left < 2`, 'the key panel');
};
/** Back from the panel to the box, and into it as a tap would: with no keyboard up when the keys
 *  came, the focus does not come back by itself. */
const backToBox = async () => {
	await tab.swipeOn('.dock .keys-pane', 200);
	await tab.until(`Math.abs(document.querySelector('.dock .bar-pane').getBoundingClientRect().left) < 2`, 'the box');
	await tab.eval(`document.querySelector('.direct-box').focus()`);
};
const panelKey = (label: string) => tab.eval(`[...document.querySelectorAll('.dock .keys-pane button.key')].find((key) => key.innerText.trim() === ${JSON.stringify(label)}).click()`);

/** The box's own focus moves, from now: 'out' and 'in'. */
const watchMoves = () =>
	tab.eval(`(() => {
		window.moves = [];
		for (const [type, name] of [['focusout', 'out'], ['focusin', 'in']]) document.addEventListener(type, (event) => event.target.classList?.contains('direct-box') && window.moves.push(name), true);
	})()`);
const moves = () => tab.eval<string[]>(`window.moves`);
/** A Backspace as a phone's keyboard asks for one: deleting what is selected, or the character before the cursor. */
const deleteKey = () => tab.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).then(() => tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }));

test('a word stays in the box until it is finished and goes once; Gboard correcting it, as recorded, types it once, corrected (#792)', async () => {
	await visit();
	await turnOn();
	for (const letter of 'frined') await insert(letter);
	expect(await value()).toBe('frined');
	await expectCalls([]);
	// Gboard 14.2, the suggestion 'friend' tapped: the part that differs selected and deleted, then the rest and a space.
	await tab.eval(`document.querySelector('.direct-box').setSelectionRange(3, 6)`);
	await deleteKey();
	expect(await value()).toBe('fri');
	await insert('end ');
	expect(await value()).toBe('');
	await expectCalls([text('friend ')]);
	// A Backspace inside a word only changes the box; Enter sends the word, then one Enter.
	for (const letter of 'lsx') await insert(letter);
	await deleteKey();
	await enter();
	await expectCalls([text('friend '), text('ls'), pressed('enter')]);
	expect(await value()).toBe('');
}, TEST_MS);

test('after each send the page moves the focus out of the box and back, which is no leaving it: nothing pauses, comes back or is taken back (#792)', async () => {
	await visit();
	await turnOn();
	await watchMoves();
	for (const letter of 'cat') await insert(letter);
	expect(await moves()).toEqual([]);
	await insert(' ');
	// The keyboard reads the box again only when the focus moves: its Backspaces then reach the box.
	expect(await moves()).toEqual(['out', 'in']);
	expect(await focused()).toBe(true);
	// Nothing emptied, nothing moved: a Backspace in the empty box, and one in a word.
	await backspace();
	await insert('a');
	await deleteKey();
	expect(await moves()).toEqual(['out', 'in']);
	// A chosen composition's text waits a moment, in which leaving the box would pause it as not chosen.
	await compose('ㄋㄧˇ');
	await insert('你');
	expect(await moves()).toEqual(['out', 'in', 'out', 'in']);
	await sleep(300);
	await expectCalls([text('cat '), pressed('backspace'), text('你')]);
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(false);
	expect(await isOn()).toBe(true);
	expect(await focused()).toBe(true);
	expect(await area()).toBeNull();
}, TEST_MS);

test('a key of the 按鍵面板 goes after the word typed before it, which goes first (#792)', async () => {
	await visit();
	await turnOn();
	await insert('y');
	await expectCalls([]);
	await showKeys();
	await panelKey('1');
	await expectCalls([text('y'), text('1')]);
	expect(await value()).toBe('');
	await panelKey('Esc');
	await expectCalls([text('y'), text('1'), pressed('esc')]);
}, TEST_MS);

test('a word that fails comes back whole, before the word still in the box, and none of it goes later (#792)', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	for (const letter of 'ok') await insert(letter);
	await insert(' ');
	await tab.until(`!!window.answer`, 'the request');
	for (const letter of 'go') await insert(letter);
	await tab.eval(`window.answer()`);
	await paused();
	expect(await value()).toBe('ok go');
	await expectCalls([]);
}, TEST_MS);

test('a Latin word typed letter by letter is never sent, written down or told by hiding the page, turning 直打 off or another agent: it stays, or reaches the area once (#792)', async () => {
	await visit();
	await turnOn();
	for (const letter of 'qz') await insert(letter);
	await hide(true);
	await hide(false);
	expect(await value()).toBe('qz');
	expect(await stored()).not.toContain('qz');
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	await areaWith('qz');
	// Once, in the area only; screen readers are told of it, never of the text; nothing written down.
	expect(await tab.eval<number>(`document.body.innerText.split('qz').length - 1`)).toBe(1);
	expect(await tab.eval(`[...document.querySelectorAll('[role=status], [role=alert], [aria-live]')].map((part) => part.textContent).join('|')`)).not.toContain('qz');
	expect(await stored()).not.toContain('qz');
	// Another word, then another agent: kept for this one, in its own round, and never typed into the other's pane.
	await turnOn();
	for (const letter of 'vk') await insert(letter);
	await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
	await tab.until(`location.search.includes('s-other')`, 'the other agent');
	await openScreen();
	expect(await isOn()).toBe(false);
	await tab.eval(`document.querySelector('.inbox [data-agent="s-plain"]').click()`);
	await areaWith('qz\nvk');
	await sleep(300);
	expect(herdrCalls()).toEqual([]);
}, TEST_MS);

for (const [way, stopIt, back] of [
	['the screen cannot be read', () => (setHerdr({ fail: { 'pane read': { exit: 1, stderr: 'herdr is down' } } }), Promise.resolve()), '乙丙'],
	['a composition is interrupted', () => compose('ㄋㄧ').then(() => tap('.screen-panel pre')), '乙丙ㄋㄧ']
] as const) {
	test(`paused as ${way}: what no request carries comes back, its Enter named, and none of it goes when the request ends`, async () => {
		await visit();
		await turnOn();
		await tab.eval(`window.holding = true`);
		await insert('甲');
		await expectCalls([text('甲')]);
		await insert('乙');
		await enter();
		await insert('丙');
		await stopIt();
		await paused();
		expect(await value()).toBe(back);
		expect(await noteText()).toContain('沒有送出：Enter');
		// By this, not by the stall that would come later.
		expect(await noteText()).not.toContain('太久沒有回應');
		setHerdr();
		await tab.eval(`window.release()`);
		await sleep(1_000);
		await expectCalls([text('甲')]);
		expect(await value()).toBe(back);
	}, TEST_MS);
}

test('a request that hangs, then succeeds: after 3 s it pauses, says that what is under way may still arrive, and only that does', async () => {
	await visit();
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await insert('乙');
	await enter();
	await sleep(2_000);
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(false);
	await paused();
	expect(await value()).toBe('乙');
	expect(await noteText()).toContain('送出中的可能還會打進去');
	expect(await noteText()).toContain('沒有送出：Enter');
	await tab.eval(`window.release()`);
	await sleep(1_000);
	await expectCalls([text('甲')]);
	expect(await value()).toBe('乙');
}, TEST_MS);

test('a request that hangs, then fails: what it proves not typed comes back once, before what came back when it paused', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('甲');
	await insert('乙');
	await paused();
	expect(await value()).toBe('乙');
	await insert('丙');
	await tab.eval(`window.answer()`);
	await tab.until(`document.querySelector('.direct-box').value === '甲乙丙'`, 'all of it, in order');
	await expectCalls([]);
}, TEST_MS);

for (const [way, end] of Object.entries<() => Promise<unknown>>({
	'a stall': () => Promise.resolve(),
	'a screen that cannot be read': () => (setHerdr({ fail: { 'pane read': { exit: 1, stderr: 'herdr is down' } } }), Promise.resolve()),
	'turning it off': () => tab.eval(`document.querySelector('.direct-switch').click()`)
})) {
	test(`keys pressed on the panel ahead of what is typed, or with nothing typed behind a request, are taken back and named by ${way}; none goes in later`, async () => {
		for (const behind of ['', 'b']) {
			rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true });
			setHerdr();
			await visit();
			await turnOn();
			await tab.eval(`window.holding = true`);
			await insert('甲');
			await expectCalls([text('甲')]);
			await showKeys();
			for (const label of ['Enter', '1']) await panelKey(label);
			if (behind) {
				await backToBox();
				await insert(behind);
			}
			await end();
			if (way === 'turning it off') await tab.until(`!!document.querySelector('.kept section')`, 'the area');
			else await paused();
			const said = way === 'turning it off' ? (await area())!.keys : await noteText();
			expect({ behind, said }).toMatchObject({ said: expect.stringContaining('Enter、1') });
			expect(way === 'turning it off' ? (await area())!.text : await value()).toBe(behind);
			setHerdr();
			await tab.eval(`window.release()`);
			await sleep(1_000);
			await expectCalls([text('甲')]);
			await browser!.close();
			browser = undefined;
		}
	}, TEST_MS);
}

for (const [side, after] of [
	['before', 500],
	['after', 1_500]
] as const) {
	test(`a key pressed on the panel once it has paused goes in when the request ends, pressed ${side} the timer of what was typed later`, async () => {
		await visit();
		await turnOn();
		await tab.eval(`window.holding = true`);
		await insert('甲');
		await expectCalls([text('甲')]);
		// Its own timer comes a second after that of "a", which pauses it.
		await sleep(1_000);
		await insert('乙');
		await tab.until(`document.querySelector('.direct-note').innerText.includes('太久沒有回應')`, 'the stall');
		expect(await value()).toBe('乙');
		await showKeys();
		const note = await noteText();
		await sleep(Math.max(0, after - 400));
		await panelKey('Enter');
		await sleep(2_000);
		expect(await noteText()).toBe(note);
		await tab.eval(`window.release()`);
		await expectCalls([text('甲'), pressed('enter')]);
		expect(await value()).toBe('乙');
	}, TEST_MS);
}

test("keys pressed on the panel after it was turned off go in, though what it had under way hangs for long", async () => {
	await visit();
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await expectCalls([text('甲')]);
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	await tab.swipeOn('.dock .message-box textarea', -200);
	await tab.until(`document.querySelector('.dock .keys-pane').getBoundingClientRect().left < 2`, 'the key panel');
	await panelKey('Enter');
	// Past the stall's time, with the press still queued.
	await sleep(3_500);
	expect(await area()).toBeNull();
	await tab.eval(`window.release()`);
	await expectCalls([text('甲'), pressed('enter')]);
}, TEST_MS);

for (const [way, end] of Object.entries<() => Promise<unknown>>({
	'a stall': () => Promise.resolve(),
	'a failure': () => tab.eval(`window.answer()`)
})) {
	test(`keys pressed on the panel behind what is typed and taken back by ${way} are named, its 1 too, and are never text`, async () => {
		await visit({ scripts: [answering(`new Response('', { status: 502 })`)] });
		await turnOn();
		await insert('甲');
		await insert('乙');
		await showKeys();
		for (const label of ['1', 'Esc', '1']) await panelKey(label);
		await end();
		await paused();
		expect(await noteText()).toContain('沒有送出：1 ×2、Esc');
		expect(await value()).toBe('乙');
		await expectCalls([]);
	}, TEST_MS);
}

test('only what 直打 types asks for typing to stop once it is slow: the key panel does not', async () => {
	await visit({ scripts: [COUNTING] });
	await tab.swipeOn('.dock textarea', -200);
	await tab.until(`document.querySelector('.dock .keys-pane').getBoundingClientRect().left < 2`, 'the key panel');
	await tab.eval(`[...document.querySelectorAll('.dock .keys-pane button.key')].find((key) => key.innerText.trim() === 'Esc').click()`);
	await expectCalls([pressed('esc')]);
	await tab.swipeOn('.dock .keys-pane', 250);
	await tab.until(`Math.abs(document.querySelector('.dock .bar-pane').getBoundingClientRect().left) < 2`, 'the command line');
	await turnOn();
	await insert('地');
	await expectCalls([pressed('esc'), text('地')]);
	expect(await tab.eval(`window.bodies`)).toEqual([[[{ key: 'esc' }], null], [[{ text: '地' }], 500]]);
}, TEST_MS);

test('single presses at a quick, usual speed do not pause it, and none is lost', async () => {
	await visit();
	await turnOn();
	const sent = await holdBackspace(2_000, 150);
	expect(sent).toBeGreaterThan(8);
	await insert('地');
	await expectCalls([...Array.from({ length: sent }, () => pressed('backspace')), text('地')]);
	expect(await tab.eval(`!!document.querySelector('.direct-note.paused')`)).toBe(false);
}, TEST_MS);

test('text that comes back while the user composes in the normal draft leaves that alone', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await toggle();
	await tab.until(`document.activeElement === document.querySelector('.dock .message-box textarea')`, 'the draft with the focus');
	await compose('ㄋㄧ');
	await tab.eval(`window.answer()`);
	await tab.until(`document.body.innerText.includes('按鍵可能沒送到')`, 'the failure');
	await drawn();
	expect(await draft()).toBe('ㄋㄧ');
	await compose('ㄋㄧˇ');
	expect(await draft()).toBe('ㄋㄧˇ');
	await areaWith('秘密');
	await insert('你');
	expect(await draft()).toBe('你');
}, TEST_MS);

/** Everything written into the tab's storage, by this page and the ones before it. */
const LAST = `(() => {
	const real = Storage.prototype.setItem;
	if (sessionStorage.getItem('test-last') === null) real.call(sessionStorage, 'test-last', 'writes:');
	Storage.prototype.setItem = function (key, value) {
		real.call(sessionStorage, 'test-last', sessionStorage.getItem('test-last') + '|' + key + '=' + value);
		real.call(this, key, value);
	};
})()`;

for (const [who, testLogin] of [['a test login', true], ['a usual login', false]] as const) {
	test(`${who} that is over ${testLogin ? 'writes nothing down' : 'does, which is how the other is told apart'}`, async () => {
		const own = cookie;
		if (testLogin) {
			const issued = await fixture.cli('test-login', '--label', 'direct-typing', '--url', fixture.url);
			const redeemed = await fixture.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: issued.stdout.match(/login\/test#(\S+)/)![1] }) });
			cookie = redeemed.headers.getSetCookie()[0].split(';')[0];
			addOwned(join(fixture.dir, 'board-state'), issued.stdout.match(/裝置 ([0-9a-f]{8})/)![1], 's-plain');
		}
		try {
			await visit({ scripts: [answering(`new Response('{"error":"unpaired"}', { status: 401 })`), LAST] });
			await turnOn();
			await insert('秘密');
			await tab.until(`!!window.answer`, 'the request');
			await tab.eval(`(delete document.body.dataset.hydrated, window.old = true, window.answer())`);
			await tab.until(`!window.old && document.body.dataset.hydrated !== undefined`, 'the page again');
			expect((await tab.eval<string>(`sessionStorage.getItem('test-last')`)).includes('秘密')).toBe(!testLogin);
		} finally {
			cookie = own;
		}
	}, TEST_MS);
}

test('the login screen deletes what was written down too long ago', async () => {
	await visit({ scripts: [`if (location.pathname === '/login') sessionStorage.setItem('lat-board:direct-unsent', JSON.stringify({ at: Date.now() - 11 * 60_000, kept: { 's-plain': { text: 'secret', keys: [] } } }))`] });
	await tab.send('Network.clearBrowserCookies');
	await tab.send('Page.navigate', { url: `${fixture.url}/login` });
	await tab.until(`location.pathname === '/login' && sessionStorage.getItem('lat-board:direct-unsent') === null`, 'it deleted');
}, TEST_MS);

test('putting the line away ends 直打: nothing more is typed, and what was not sent shows', async () => {
	await visit();
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await expectCalls([text('甲')]);
	await insert('乙');
	await tap('.cmd button.hide');
	await tab.until(`!!document.querySelector('.reopen')?.getClientRects().length`, 'the line away');
	await areaWith('乙');
	await tab.eval(`window.release()`);
	await tab.eval(`document.querySelector('.reopen').click()`);
	await tab.until(`!!document.querySelector('.direct-switch')?.getClientRects().length`, 'the line back');
	expect(await isOn()).toBe(false);
	await expectCalls([text('甲')]);
}, TEST_MS);

/** A computer's pointer: headless Chrome has none. */
const MOUSE = '--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2';
test('a computer has no switch', async () => {
	browser = await launchChrome({ args: [MOUSE], screen: `document.querySelector('.dock')?.innerText ?? ''` });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-plain` });
	await tab.started();
	expect(await tab.eval(`matchMedia('(pointer: fine) and (hover: hover)').matches`)).toBe(true);
	await tab.until(`!!document.querySelector('[data-tab=screen]')`, 'the 終端 tab');
	await tab.eval(`document.querySelector('[data-tab=screen]').click()`);
	await tab.until(`!!document.querySelector('.screen-panel pre')`, 'the screen');
	await drawn();
	expect(await tab.eval(`!!document.querySelector('.direct-switch')`)).toBe(false);
}, TEST_MS);

test('a Backspace behind a request that hangs pauses by its own clock, well before a stall', async () => {
	await visit();
	await turnOn();
	await tab.eval(`window.holding = true`);
	await insert('甲');
	await expectCalls([text('甲')]);
	await tab.eval(`(() => {
		const begun = performance.now();
		new MutationObserver(() => {
			if (document.querySelector('.direct-note.paused')) window.pausedAfter ??= performance.now() - begun;
		}).observe(document.body, { subtree: true, childList: true, attributes: true });
		document.querySelector('.direct-box').dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
	})()`);
	await tab.until(`window.pausedAfter !== undefined`, 'the pause');
	const after = await tab.eval<number>(`window.pausedAfter`);
	expect(after).toBeGreaterThanOrEqual(590);
	expect(after).toBeLessThan(2_000);
	expect(await noteText()).toContain('沒有送出：Backspace');
	await tab.eval(`window.release()`);
	await expectCalls([text('甲')]);
}, TEST_MS);

test('a reload that is not for login writes nothing down: the text kept for an agent is gone', async () => {
	await visit({ scripts: [answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`), LAST] });
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await tab.reload();
	expect(await tab.eval<string | null>(`sessionStorage.getItem('test-last')`)).not.toBeNull();
	expect(await tab.eval<string>(`sessionStorage.getItem('test-last')`)).not.toContain('秘密');
	await sleep(500);
	expect(await draft()).toBe('');
	expect(await stored()).not.toContain('秘密');
}, TEST_MS);

/** A newer build at the server as the page sees it, a clock that can be moved on, and how often the page loaded. */
const NEWER = `(() => {
	sessionStorage.setItem('test-loads', String(Number(sessionStorage.getItem('test-loads') ?? 0) + 1));
	window.skew = 0;
	const now = Date.now;
	Date.now = () => now() + window.skew;
	const real = fetch;
	window.fetch = (...args) => (window.newer && String(args[0]).includes('version.json') ? Promise.resolve(Response.json({ version: 'newer' })) : real(...args));
})()`;
const LOADS = `Number(sessionStorage.getItem('test-loads'))`;
const newBuild = () => tab.eval(`(window.newer = true, document.dispatchEvent(new Event('visibilitychange')))`);

test('an automatic reload for a new build waits for unsent text, and goes on once it is gone', async () => {
	await visit({ scripts: [NEWER, answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await newBuild();
	await sleep(2_500);
	expect(await tab.eval<number>(LOADS)).toBe(1);
	await toggle();
	await areaWith('秘密');
	await sleep(1_500);
	expect(await tab.eval<number>(LOADS)).toBe(1);
	await pressArea('discard');
	await tab.until(`${LOADS} === 2`, 'the reload');
}, TEST_MS);

test('a reload for a new build waits while what was typed has no answer, 直打 off too: it may still come back', async () => {
	await visit({ scripts: [NEWER, answering(`Response.json({ ok: true, reason: null, results: ['sent'] })`)] });
	await turnOn();
	await insert('甲');
	await tab.until(`!!window.answer`, 'the request');
	await toggle();
	await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	await newBuild();
	await sleep(2_500);
	expect(await tab.eval<number>(LOADS)).toBe(1);
	expect(await area()).toBeNull();
	await tab.eval(`window.answer()`);
	await tab.until(`${LOADS} === 2`, 'the reload');
}, TEST_MS);

test('text of an agent whose page is not open holds the reload however long, and the line says where it is', async () => {
	await visit({ scripts: [NEWER, answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
	await tab.until(`location.search.includes('s-other')`, 'the other agent');
	await newBuild();
	await sleep(2_500);
	expect(await tab.eval<number>(LOADS)).toBe(1);
	await tab.eval(`window.skew = 11 * 60_000`);
	await sleep(2_500);
	expect(await tab.eval<number>(LOADS)).toBe(1);
	expect(await elsewhere()).toContain('還有直打沒送出的字');
}, TEST_MS);

test('installed app: a link to the board itself asks first only while there is unsent text', async () => {
	await visit({ scripts: [`window.__latStandalone = true`, answering(`new Response('{"error":"invalid_keys"}', { status: 400 })`)] });
	await tab.eval(`(() => { const link = document.createElement('a'); link.id = 'own'; link.href = '/manifest.webmanifest'; link.target = '_blank'; link.textContent = 'own'; document.body.append(link); })()`);
	await turnOn();
	await insert('秘密');
	await tab.until(`!!window.answer`, 'the request');
	await tab.eval(`window.answer()`);
	await paused();
	await tab.eval(`document.getElementById('own').click()`);
	await tab.until(`document.querySelector('dialog[open]')?.innerText.includes('直打沒送出的字')`, 'the prompt');
	expect(await tab.eval(`document.querySelector('dialog[open]').innerText.includes('秘密')`)).toBe(false);
	await tab.eval(`document.querySelector('dialog[open] button.stay').click()`);
	expect(await value()).toBe('秘密');
	await toggle();
	await areaWith('秘密');
	await settled();
	// The prompt says whose it is.
	const whose = await tab.eval<string>(`document.querySelector('.inbox [data-agent="s-plain"]').innerText`);
	await tab.eval(`document.getElementById('own').click()`);
	await tab.until(`document.querySelector('dialog[open]')?.innerText.includes('直打沒送出的字（')`, 'the prompt');
	const named = /直打沒送出的字（([^）]+)）/.exec(await tab.eval<string>(`document.querySelector('dialog[open]').innerText`))![1];
	expect(whose).toContain(named);
	await tab.eval(`document.querySelector('dialog[open] button.stay').click()`);
	await pressArea('discard');
	await drawn();
	await tab.eval(`document.getElementById('own').click()`);
	await tab.until(`location.pathname === '/manifest.webmanifest'`, 'the link opened without asking');
}, TEST_MS);

test('with the keyboard up, a swipe in its box shows the keys, which take the focus, and back, which gives it back; a key pressed brings no focus to a box; nothing goes but the key (#811)', async () => {
	await visit();
	await turnOn();
	await keyboard(300);
	await drawn();
	const keysShown = `(() => { const dock = document.querySelector('.dock').getBoundingClientRect(); return Math.abs(document.querySelector('.keys-pane').getBoundingClientRect().left - dock.left) < 2; })()`;
	await shot('swipe-1-before');
	await tab.swipeOn('.direct-box', -160, { ms: 300, hold: true });
	await drawn();
	await shot('swipe-2-during');
	await tab.liftFinger();
	await tab.until(keysShown, 'the keys');
	await shot('swipe-3-keys');
	expect(await focused()).toBe(false);
	await tab.swipeOn('.keys-pane', 160, { ms: 300 });
	await tab.until(`!${keysShown} && document.querySelector('.track').getAnimations().length === 0`, 'the line');
	await tab.until(`document.activeElement === document.querySelector('.direct-box')`, 'the focus back in the box');
	await expectCalls([]);
	await tab.swipeOn('.direct-box', -160, { ms: 300 });
	await tab.until(keysShown, 'the keys again');
	await tab.until(`document.querySelector('.track').getAnimations().length === 0`, 'the keys at rest');
	await tap('.keys-pane button.key:not(.shift)');
	await drawn();
	expect(await tab.eval(`['TEXTAREA', 'INPUT'].includes(document.activeElement?.tagName)`)).toBe(false);
	await expectCalls([pressed('esc')]);
}, TEST_MS);

for (const [size, scripts] of [['usual', []], ['largest', [`localStorage.setItem('lat-board-min-font', '24')`, `localStorage.setItem('lat-board-scale', '150')`]]] as [string, string[]][]) {
	test(`the swipe in the dark theme at ${size} text: the keys' own note shows over them, and the focus leaves the box`, async () => {
		await visit({ scripts });
		await tab.eval(`(document.documentElement.dataset.theme = 'dark', true)`);
		await turnOn();
		await keyboard(300);
		await drawn();
		await tab.swipeOn('.direct-box', -160, { ms: 300, hold: true });
		await drawn();
		await shot(`swipe-dark-${size}-1-during`);
		await tab.liftFinger();
		await tab.until(`(() => { const dock = document.querySelector('.dock').getBoundingClientRect(); return Math.abs(document.querySelector('.keys-pane').getBoundingClientRect().left - dock.left) < 2 && document.querySelector('.track').getAnimations().length === 0; })()`, 'the keys');
		await drawn();
		await shot(`swipe-dark-${size}-2-keys`);
		expect(await focused()).toBe(false);
		expect(await tab.eval(`(() => { const r = document.querySelector('.direct-note').getBoundingClientRect(); return r.top >= 0 && r.width === innerWidth; })()`)).toBe(true);
		await expectCalls([]);
	}, TEST_MS);
}

/** Usual text, the board's largest, and about 1.3 times the system's. */
const SIZES: [string, string[]][] = [
	['usual', []],
	['largest', [`localStorage.setItem('lat-board-min-font', '24')`, `localStorage.setItem('lat-board-scale', '150')`]],
	['system130', [`localStorage.setItem('lat-board-scale', '130')`]]
];

/** What looks wrong now, each found by eye on a frame first. */
const wrong = () =>
	tab.eval<string[]>(`(() => {
		const found = [];
		const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
		const light = (colour) => {
			canvas.fillStyle = colour;
			canvas.fillRect(0, 0, 1, 1);
			const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((part) => (part /= 255) <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
			return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
		};
		const contrast = (a, b) => { const pair = [light(a), light(b)]; return Math.max(...pair) / Math.min(...pair); };
		const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect();
		const direct = document.querySelector('.direct-box');
		const box = direct ?? document.querySelector('.dock .message-box textarea');
		const own = box.getBoundingClientRect();
		const beside = rect('.direct-switch');
		if (own.left < beside.right && beside.left < own.right && own.top < beside.bottom && beside.top < own.bottom) found.push('the switch overlaps the box');
		const send = direct ? 0 : (rect('.dock .send:not(.stop)')?.width ?? 0);
		const room = (own.width - send) / parseFloat(getComputedStyle(box).fontSize);
		if (room < 5) found.push('room for ' + room.toFixed(1) + ' characters in the box');
		const note = document.querySelector('.direct-note.over');
		if (direct?.matches(':placeholder-shown')) {
			const shown = direct.offsetHeight, hint = direct.placeholder;
			direct.placeholder = '';
			const bare = direct.offsetHeight;
			direct.placeholder = hint;
			if (shown > bare + 1) found.push('the hint in the box takes ' + shown + 'px, not ' + bare);
		}
		const notices = document.querySelector('.toasts');
		if (innerWidth <= 760) for (const notice of notices.querySelectorAll('.toast')) {
			const p = notice.querySelector('p');
			const line = p.clientWidth / parseFloat(getComputedStyle(p).fontSize);
			if (line < 8) found.push('a notice with ' + line.toFixed(1) + ' characters a line');
			const shown = Math.min(notice.getBoundingClientRect().bottom, getComputedStyle(notices).overflowY === 'visible' ? Infinity : notices.getBoundingClientRect().bottom);
			const under = Math.min(...[...document.querySelectorAll('.cmd .send, .cmd .direct-switch')].filter((part) => part.getClientRects().length && getComputedStyle(part).visibility !== 'hidden').map((part) => part.getBoundingClientRect().top));
			if (shown > under) found.push('a notice reaches ' + Math.round(shown - under) + 'px over the send button, the stop or the switch');
			const bar = rect('.screen-bar'), top = notice.getBoundingClientRect();
			// Its shadow (4px down, 16px of blur) is cut by what it slides in, but for the screen's edges.
			const clip = notices.getBoundingClientRect();
			if (clip.left > 0 && top.left - clip.left < 16 || clip.right < innerWidth && clip.right - top.right < 16 || notices.scrollHeight <= notices.clientHeight && clip.bottom - top.bottom < 20) found.push('a cut shadow');
			for (const button of document.querySelectorAll('.screen-bar button')) {
				const r = button.getBoundingClientRect();
				if (top.left < r.right && r.left < top.right && top.top < r.bottom && r.top < top.bottom) found.push('a notice covers ' + button.innerText.trim());
			}
		}
		if (note) {
			const gap = rect('.dock .cmd').top - note.getBoundingClientRect().bottom;
			if (gap > 1) found.push('a gap of ' + gap + 'px under the note');
			const dot = contrast(getComputedStyle(document.querySelector('.dots i.on')).backgroundColor, getComputedStyle(note).backgroundColor);
			if (dot < 3) found.push('the lit dot has a contrast of ' + dot.toFixed(1) + ' on the note');
		}
		// Chrome's background behind text being composed when the input method names none.
		if (direct?.value && (direct.classList.contains('composing') || !document.querySelector('.direct-note.paused'))) {
			const text = contrast(getComputedStyle(direct).color, 'rgb(255, 221, 85)');
			if (text < 4.5) found.push('text being composed has a contrast of ' + text.toFixed(1));
		}
		return found;
	})()`);

test('360 wide, the largest text, the keyboard up: three notices with long reasons stay above the send button and the switch, and each can be closed', async () => {
	await visit({ width: 360, height: 780, scripts: SIZES[1][1] });
	await keyboard(280);
	// Herdr's own words never reach a notice, so the long reason is put in the answer the page gets.
	await tab.eval(`(() => {
		const real = fetch;
		window.fetch = async (...args) => {
			const answer = await real(...args);
			if (!String(args[0]).includes('/api/agents/keys')) return answer;
			return new Response(JSON.stringify({ ...(await answer.json()), reason: window.longReason }), { status: answer.status, headers: { 'content-type': 'application/json' } });
		};
	})()`);
	for (const letter of ['甲', '乙', '丙']) {
		setHerdr({ fail: { 'pane send-text': { exit: 1, stderr: 'refused' } } });
		await tab.eval(`(window.longReason = ${JSON.stringify(`reason ${letter} `.repeat(40))}, true)`);
		await tab.until(`!document.querySelector('.direct-switch').disabled`, 'the switch');
		await turnOn();
		await insert(letter);
		await paused();
		await drawn();
		expect(await wrong()).toEqual([]);
		await shot(`notices-${letter}`);
		await toggle();
		await tab.until(`!document.querySelector('.direct-box')`, 'it off');
	}
	for (const left of [2, 1, 0]) {
		const found = await tab.eval<{ x: number; y: number; hit: boolean }>(`(() => {
			const button = document.querySelector('.toasts .toast button[aria-label="關閉"]');
			button.scrollIntoView({ block: 'nearest' });
			const r = button.getBoundingClientRect();
			const x = r.x + r.width / 2, y = r.y + r.height / 2;
			return { x, y, hit: button.contains(document.elementFromPoint(x, y)) };
		})()`);
		expect(found.hit).toBe(true);
		for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x: found.x, y: found.y, button: 'left', clickCount: 1 });
		await tab.until(`document.querySelectorAll('.toasts .toast').length === ${left}`, 'the notice closed');
	}
}, TEST_MS);

/** Where each control lay, and how many px of it showed, with the row not slid: measured on dev
 *  727eb3a2cf83f2deeb5a4517ca0c6099492fce34, before there was a switch (#792, B), by the same
 *  reading as `row` below, on an idle Claude agent's page with the fixture here. */
const BEFORE: { width: number; size: string; mic: boolean; row: Record<string, [number, number]> }[] = [
	{ width: 360, size: 'usual', mic: false, row: { picker: [9.6, 95.2], attach: [112.8, 42], options: [162.8, 38.8] } },
	{ width: 360, size: 'usual', mic: true, row: { picker: [9.6, 95.2], attach: [112.8, 42], mic: [162.8, 83], options: [253.8, 38.8] } },
	{ width: 360, size: 'system130', mic: false, row: { picker: [12.5, 110.5], attach: [133.4, 54], options: [197.8, 49.8] } },
	{ width: 360, size: 'system130', mic: true, row: { picker: [12.5, 110.5], attach: [133.4, 54], mic: [197.8, 107], options: [315.1, 0] } },
	{ width: 360, size: 'largest', mic: false, row: { picker: [14.4, 140], attach: [166.4, 62], options: [240.4, 56.5] } },
	{ width: 360, size: 'largest', mic: true, row: { picker: [14.4, 140], attach: [166.4, 62], mic: [240.4, 56.5], options: [375.4, 0] } },
	{ width: 390, size: 'usual', mic: false, row: { picker: [9.6, 95.2], attach: [112.8, 42], options: [162.8, 38.8] } },
	{ width: 390, size: 'usual', mic: true, row: { picker: [9.6, 95.2], attach: [112.8, 42], mic: [162.8, 83], options: [253.8, 38.8] } },
	{ width: 390, size: 'system130', mic: false, row: { picker: [12.5, 110.5], attach: [133.4, 54], options: [197.8, 49.8] } },
	{ width: 390, size: 'system130', mic: true, row: { picker: [12.5, 110.5], attach: [133.4, 54], mic: [197.8, 107], options: [315.1, 20.7] } },
	{ width: 390, size: 'largest', mic: false, row: { picker: [14.4, 140], attach: [166.4, 62], options: [240.4, 57.2] } },
	{ width: 390, size: 'largest', mic: true, row: { picker: [14.4, 140], attach: [166.4, 62], mic: [240.4, 86.5], options: [375.4, 0] } }
];
/** Each control's left edge and how much of it shows. */
const row = () =>
	tab.eval<Record<string, [number, number]>>(`(() => {
		const clip = document.querySelector('.controls').getBoundingClientRect();
		const tenth = (value) => Math.round(value * 10) / 10;
		return Object.fromEntries(Object.entries({ picker: '.pill-slot', attach: '.attach-slot', mic: '.voice-slot', options: '.options' }).flatMap(([name, selector]) => {
			const part = document.querySelector('.controls ' + selector);
			if (!part || !part.getClientRects().length) return [];
			const r = part.getBoundingClientRect();
			return [[name, [tenth(r.left), tenth(Math.max(0, Math.min(r.right, clip.right) - Math.max(r.left, clip.left)))]]];
		}));
	})()`);
type Place = { left: number; top: number; width: number; height: number };
const switchAt = () => tab.eval<Place>(`(() => { const r = document.querySelector('.direct-switch').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
/** What is wrong under a place of the switch, looked at all over: another button anywhere, or not the
 *  switch itself within its rounded corners. */
const under = (at: Place) =>
	tab.eval<string[]>(`(() => {
		const at = ${JSON.stringify(at)}, found = [];
		for (let x = 1; x < at.width; x += 3) for (let y = 1; y < at.height; y += 3) {
			const button = document.elementFromPoint(at.left + x, at.top + y)?.closest('button');
			if (button?.matches('.direct-switch')) continue;
			const inside = Math.min(x, y, at.width - x, at.height - y) >= 8;
			if (button || inside) found.push(x + ',' + y + ': ' + (button ? (button.getAttribute('aria-label') ?? button.innerText) : 'nothing'));
		}
		return found;
	})()`);
/** Two presses at one place, with a draft waiting to be sent: on, then off, and nothing sent. The
 *  switch lies in sight, in one place and size, all the while. */
async function pressTwice() {
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await insert('一\n二\n三');
	await drawn();
	const at = await switchAt();
	const screen = await tab.eval<{ width: number; height: number }>(`({ width: innerWidth, height: innerHeight })`);
	expect(at.left >= 0 && at.top >= 0 && at.left + at.width <= screen.width && at.top + at.height <= screen.height).toBe(true);
	expect(await under(at)).toEqual([]);
	const x = at.left + at.width - 6;
	const y = at.top + at.height / 2;
	for (const on of [true, false]) {
		for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
		await tab.until(`!!document.querySelector('.direct-box') === ${on}`, on ? 'it on' : 'it off');
		await drawn();
		expect(await switchAt()).toEqual(at);
		expect(await under(at)).toEqual([]);
	}
	expect(await draft()).toBe('一\n二\n三');
	await expectCalls([]);
	return at;
}

for (const { width, size, mic, row: before } of BEFORE) {
	test(`${width} wide, ${size} text, ${mic ? 'with' : 'without'} the mic: the row is as it was before the switch, which is all in sight beside the box; a second press finds it again`, async () => {
		const scripts = [...SIZES.find(([name]) => name === size)![1], `localStorage.setItem('lat-board-voice', '${mic ? 1 : 0}')`];
		await visit({ width, height: width === 360 ? 780 : 844, scripts });
		await sleep(300);
		const asBefore = async () => {
			const now = await row();
			expect(Object.keys(now)).toEqual(Object.keys(before));
			for (const [name, [left, seen]] of Object.entries(before)) {
				expect({ name, same: Math.abs(now[name][0] - left) <= 0.5 && Math.abs(now[name][1] - seen) <= 0.5, now: now[name] }).toMatchObject({ name, same: true });
			}
		};
		await asBefore();
		expect(await tab.eval(`(() => { const b = document.querySelector('.direct-switch'); return [b.innerText.trim(), b.getAttribute('aria-checked'), b.title === b.getAttribute('aria-label'), b.title.includes('直打')]; })()`)).toEqual(['', 'false', true, true]);
		const at = await pressTwice();
		expect([at.width, at.height]).toEqual([44, 44]);
		expect(await tab.eval(`document.querySelector('.cmd .box').getBoundingClientRect().left`)).toBeCloseTo(at.left + 44 + 8, 0);
		await turnOn();
		await drawn();
		// On, the rest of the row keeps its places, the paperclip and the mic disabled.
		await asBefore();
		expect(await tab.eval(`[...document.querySelectorAll('.controls .attach-slot button, .controls .voice-slot button:first-child')].every((button) => button.disabled)`)).toBe(true);
		if (mic) await shot(`mic-${width}-${size}-on`);
		await toggle();
		await tab.until(`!document.querySelector('.direct-box')`, 'it off');
		await tab.eval(`document.activeElement.blur()`);
		await drawn();
		await asBefore();
		if (mic) await shot(`mic-${width}-${size}-off`);
	}, TEST_MS);
}

for (const [size, scripts] of SIZES) {
	test(`a tablet, ${size} text: turning it on and off moves none of the other controls, and a second press finds it again`, async () => {
		await visit({ width: 820, height: 1180, scripts });
		const places = () => tab.eval<Record<string, number[]>>(`Object.fromEntries(['.attach-slot', '.pill-slot', '.options', '.direct-switch'].map((selector) => { const r = document.querySelector('.cmd ' + selector).getBoundingClientRect(); return [selector, [Math.round(r.left), Math.round(r.right), Math.round(r.top - document.querySelector('.cmd .attach-slot').getBoundingClientRect().top)]]; }))`);
		const off = await places();
		expect(await tab.eval(`document.querySelector('.direct-switch').innerText.trim()`)).toBe('直打：關');
		await turnOn();
		await drawn();
		expect(await places()).toEqual(off);
		await toggle();
		await tab.until(`!document.querySelector('.direct-box')`, 'it off');
		await pressTwice();
	}, TEST_MS);
}

test('a drag that starts on the switch never presses it, off or on: a flick left shows the keys, anything less nothing', async () => {
	await visit();
	const at = (pane: string) => `(() => { const dock = document.querySelector('.dock').getBoundingClientRect(); return Math.abs(document.querySelector('${pane}').getBoundingClientRect().left - dock.left) < 2 && document.querySelector('.track').getAnimations().length === 0; })()`;
	for (const on of [false, true]) {
		if (on) await turnOn();
		for (const [dx, ms] of [[-20, 600], [120, 300]]) {
			await tab.swipeOn('.direct-switch', dx, { ms });
			await sleep(300);
			await tab.until(at('.bar-pane'), 'the command line still');
			expect(await isOn()).toBe(on);
		}
		// It lies at the left edge: a finger has only this far to go.
		await tab.swipeOn('.direct-switch', -26, { ms: 40 });
		await tab.until(at('.keys-pane'), 'the keys');
		expect(await isOn()).toBe(on);
		if (on) expect(await focused()).toBe(false);
		await tab.swipeOn('.keys-pane', 250);
		await tab.until(at('.bar-pane'), 'the command line again');
		expect(await isOn()).toBe(on);
	}
	await expectCalls([]);
}, TEST_MS);

test('a tablet: the command line still steps aside when it is to, with the switch in it', async () => {
	await visit({ width: 820, height: 1180 });
	expect(await tab.eval(`getComputedStyle(document.querySelector('.dock .cmd')).display`)).not.toBe('none');
	expect(await tab.eval(`(() => { const line = document.querySelector('.dock .cmd'); line.classList.add('away'); return getComputedStyle(line).display; })()`)).toBe('none');
}, TEST_MS);

for (const [width, height] of [[360, 780], [390, 844], [820, 1180]] as const) {
	test(`${width} wide: the switch, the note and the box fit at every text size and theme`, async () => {
		const problems: string[] = [];
		for (const [size, scripts] of SIZES) {
			await visit({ width, height, scripts });
			for (const theme of ['dark', 'light']) {
				const name = `${width}-${size}-${theme}`;
				setHerdr();
				await tab.eval(`(() => { document.documentElement.dataset.theme = '${theme}'; const row = document.querySelector('.controls'); if (row) row.scrollLeft = 0; return true; })()`);
				await drawn();
				await shot(`${name}-1-off`);
				const check = async () => {
					const look = await tab.eval<{ wide: boolean; cut: string[]; button: number[] }>(`(() => {
						const parts = [...document.querySelectorAll('.direct-switch, .direct-note.over, .direct-note.over span, .direct-box')];
						const out = (part) => { const r = part.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth || r.bottom > innerHeight || part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).display !== 'inline'; };
						const r = document.querySelector('.direct-switch').getBoundingClientRect();
						return { wide: document.documentElement.scrollWidth > innerWidth, cut: parts.filter(out).map((part) => part.className), button: [r.width, r.height] };
					})()`);
					expect({ name, ...look }).toMatchObject({ name, wide: false, cut: [] });
					expect(Math.min(...look.button)).toBeGreaterThanOrEqual(44);
					const now = await wrong();
					if (now.length) problems.push(`${name} ${await isOn() ? 'on' : 'off'}: ${now.join(', ')}`);
				};
				await check();
				await turnOn();
				await drawn();
				await check();
				await shot(`${name}-2-on`);
				await compose('ㄋㄧˇㄏㄠˇ');
				await drawn();
				const composing = await wrong();
				if (composing.length) problems.push(`${name} composing: ${composing.join(', ')}`);
				await shot(`${name}-3-composing`);
				setHerdr({ fail: { 'pane send-text': { exit: 1, stderr: 'refused' } } });
				await insert('你好');
				await paused();
				await drawn();
				await check();
				await shot(`${name}-4-refused`);
				setHerdr();
				await tab.until(`!document.querySelector('.screen-panel [role=status]')`, 'sending again');
				await tab.eval(`document.querySelectorAll('.dock .toast button, .dock [aria-label="關閉"]').forEach((button) => button.click())`);
				await drawn();
				await check();
				await shot(`${name}-5-paused`);
				await toggle();
				await tab.until(`!document.querySelector('.direct-box')`, 'it off');
				await tab.eval(`(() => { const box = document.querySelector('.dock .message-box textarea'); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); box.blur(); })()`);
			}
			await browser!.close();
			browser = undefined;
		}
		expect([...new Set(problems)]).toEqual([]);
	}, TEST_MS * 3);
}

/** What is wrong with the area or the line of unsent text, and where its buttons are. */
const keptLook = () =>
	tab.eval<string[]>(`(() => {
		const found = [];
		const kept = document.querySelector('.kept').getBoundingClientRect();
		const top = visualViewport.offsetTop, bottom = top + visualViewport.height;
		if (document.documentElement.scrollWidth > innerWidth) found.push('the page is too wide');
		if (kept.left < 0 || kept.right > innerWidth + 0.5 || kept.top < top) found.push('it leaves the screen: ' + [kept.left, kept.top, kept.right, kept.bottom].map(Math.round));
		const line = document.querySelector('.direct-switch').getBoundingClientRect();
		if (line.bottom > bottom || kept.bottom > line.top) found.push('it covers the switch, or that is off the screen');
		const gap = document.querySelector('.dock .cmd').getBoundingClientRect().top - kept.bottom;
		if (gap > 1) found.push('a gap of ' + gap + 'px under it');
		for (const part of document.querySelectorAll('.kept p, .kept .text, .kept button, .kept .elsewhere')) {
			const r = part.getBoundingClientRect(), name = part.className || part.tagName;
			if (parseFloat(getComputedStyle(part).fontSize) < 16) found.push(name + ' is too small');
			if (r.left < kept.left || r.right > kept.right + 0.5) found.push(name + ' is cut');
			if (part.matches('button, .elsewhere') && Math.min(r.width, r.height) < 43.9) found.push(name + ' is hard to press: ' + r.width + 'x' + r.height);
			if (part.matches('button') && part.scrollWidth > part.clientWidth + 1) found.push(name + ' has its words cut');
			if (part.matches('button') && !part.disabled && !part.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) found.push(name + ' is covered');
		}
		const what = document.querySelector('.kept .elsewhere .what');
		if (what && (what.scrollWidth > what.clientWidth + 1 || what.getBoundingClientRect().right > kept.right)) found.push('what the line says is cut');
		const at = (selector) => document.querySelector(selector)?.getBoundingClientRect();
		const meets = (a, b) => a && b && a.width && b.width && a.left < b.right && b.left < a.right;
		// One above the other would come under a finger as the box grows or shrinks.
		for (const other of ['.kept .add', '.dock .send']) if (meets(at('.kept .discard'), at(other))) found.push('丟掉 is above or below ' + other);
		return found;
	})()`);

for (const [width, height] of [[360, 780], [390, 844], [820, 1180]] as const) {
	test(`${width} wide: a stall, the unsent text's area and its line fit at every text size and theme, the keyboard up too`, async () => {
		const problems: string[] = [];
		const long = '這是一段還沒送出的字 unsent-text-without-a-break-0123456789-0123456789 '.repeat(6);
		for (const [size, scripts] of SIZES) {
			await visit({ width, height, scripts: [...scripts, answering(`new Response('', { status: 502 })`)] });
			await turnOn();
			await insert('甲');
			await insert(long);
			await enter();
			await backspace();
			await paused();
			const look = async (name: string) => {
				for (const theme of ['dark', 'light']) {
					await tab.eval(`(document.documentElement.dataset.theme = '${theme}', true)`);
					await drawn();
					for (const what of [...(await tab.eval(`!!document.querySelector('.kept')`) ? await keptLook() : []), ...(await wrong())]) problems.push(`${width}-${size}-${theme} ${name}: ${what}`);
					await shot(`kept-${width}-${size}-${theme}-${name}`);
				}
			};
			// Paused by the Backspace's own clock first; the stall adds its words.
			await tab.until(`document.querySelector('.direct-note').innerText.includes('太久沒有回應')`, 'the stall');
			await look('1-stall');
			await toggle();
			await areaWith(long);
			await look('2-area');
			await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
			await insert('@someone 你好');
			await tab.until(`document.querySelector('.kept button.add').disabled`, 'the button off');
			await look('3-off');
			// A tablet's layout, as before, does not move for the keyboard.
			if (width < 761) {
				await keyboard(280);
				await look('4-off-keyboard');
				await keyboard(0);
			}
			await tab.eval(`(document.querySelector('.dock .message-box textarea').select(), document.execCommand('delete'), document.activeElement.blur())`);
			await open('s-other');
			await openScreen();
			await look('5-elsewhere');
			await browser!.close();
			browser = undefined;
		}
		expect([...new Set(problems)]).toEqual([]);
	}, TEST_MS * 3);
}

/** The first key request of the page fails, with no answer that can be read; the others go as usual. */
const FAIL_FIRST = `(() => {
	const real = fetch;
	let first = true;
	window.fetch = async (...args) => {
		if (!first || !String(args[0]).includes('/api/agents/keys')) return real(...args);
		first = false;
		return new Response('', { status: 502 });
	};
})()`;
/** The server's own answer to the first key request, with a reason so long that its notice must slide. Herdr
 *  must refuse the key (`REFUSE_KEYS`), so that the server answers a failure and then reads the screen again:
 *  a made-up answer would leave the keys waiting for that reading for ever. */
const LONG_REASON = `(() => {
	const real = fetch;
	let first = true;
	window.fetch = async (...args) => {
		const answer = await real(...args);
		if (!first || !String(args[0]).includes('/api/agents/keys')) return answer;
		first = false;
		return new Response(JSON.stringify({ ...(await answer.json()), reason: '這是測試用的很長的原因。'.repeat(60) }), { status: answer.status, headers: { 'content-type': 'application/json' } });
	};
})()`;
const REFUSE_KEYS = { fail: { 'pane send-keys': { exit: 1, stderr: 'refused' } } };
/** Unsent text of these agents, as read back after a login. */
const keptOf = (ids: string[]) => `if (!sessionStorage.getItem('test-written')) {
	sessionStorage.setItem('test-written', '1');
	sessionStorage.setItem('lat-board:direct-unsent', JSON.stringify({ at: Date.now(), kept: Object.fromEntries(${JSON.stringify(ids)}.map((id) => [id, { text: 'text of ' + id, keys: [] }])) }));
}`;
const CLOSE = `document.querySelector('.toasts .toast button')`;
const KEYS_IN = `Math.abs(document.querySelector('.dock .keys-pane').getBoundingClientRect().left) < 2 && document.querySelector('.track').getAnimations().length === 0`;
const LINE_IN = `Math.abs(document.querySelector('.dock .bar-pane').getBoundingClientRect().left) < 2 && document.querySelector('.track').getAnimations().length === 0`;
const keyOf = (label: string) => `[...document.querySelectorAll('.dock .keys-pane button.key')].find((key) => key.innerText.trim() === ${JSON.stringify(label)})`;
/** A failure notice, with nothing typed, the command line showing and keys that can be sent again. */
async function failNotice() {
	await tab.swipeOn('.dock .message-box textarea', -200);
	await tab.until(KEYS_IN, 'the key panel');
	await panelKey('Esc');
	await tab.until(`!!${CLOSE}`, 'the notice');
	await tab.swipeOn('.dock .keys-pane', 250);
	await tab.until(LINE_IN, 'the command line');
	await tab.until(`!document.querySelector('.direct-switch').disabled`, 'keys that can be sent');
}
/** A tap with a finger on the middle of what `find` gives: a script's own click has no `detail`. */
async function tapOn(find: string) {
	const { x, y, on } = await tab.eval<{ x: number; y: number; on: boolean }>(`(() => {
		const part = ${find}, r = part.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
		return { x, y, on: part.contains(document.elementFromPoint(x, y)) };
	})()`);
	expect(on).toBe(true);
	await tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
	await tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
/** When each click reached the page, from here on. */
const timeClicks = () => tab.eval(`(window.clicks = [], window.timed ??= (addEventListener('click', (event) => window.clicks.push({ at: performance.now(), detail: event.detail }), true), true))`);
/** How long after the first click the last one came. A finger's both, or this proves nothing. */
async function apart() {
	await tab.until(`window.clicks.length >= 2`, 'both clicks');
	const clicks = await tab.eval<{ at: number; detail: number }[]>(`window.clicks`);
	expect(clicks.every(({ detail }) => detail > 0)).toBe(true);
	return clicks.at(-1)!.at - clicks[0].at;
}

// As P1664 was found (box2b, 48f3bd01): nothing unsent, but a long draft makes the dock tall.
test('360 wide, the largest text, the keyboard at its highest, a long draft, nothing unsent: a notice can be closed (P1664)', async () => {
	await visit({ width: 360, height: 780, scripts: [...SIZES[1][1], FAIL_FIRST] });
	await failNotice();
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await insert('這是草稿。'.repeat(40));
	await keyboard(320);
	await drawn();
	expect(
		await tab.eval(`(() => {
			const button = ${CLOSE}, r = button.getBoundingClientRect();
			let hits = 0;
			for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) hits += +button.contains(document.elementFromPoint(r.left + 3 + (r.width - 6) * i / 4, r.top + 3 + (r.height - 6) * j / 4));
			return hits;
		})()`)
	).toBe(25);
	await tapOn(CLOSE);
	await tab.until(`!${CLOSE}`, 'the notice closed');
}, TEST_MS);

// Where the command line alone does not fit above the keyboard, the unsent text yields: the second row (the
// attachment and the microphone) stays above the keyboard, where it is and as much in sight as without the text,
// and nothing of the text lies over the command line. r6 pushed that row under the keyboard (HEHE-792-BOX r7).
for (const [size, scripts] of SIZES.filter(([size]) => size !== 'usual')) {
	test(`360x640, ${size} text, the keyboard at its highest, a long draft: with unsent text the second row is as without it`, async () => {
		await visit({ width: 360, height: 640, scripts: [`localStorage.setItem('lat-board-voice', '1')`, ...scripts, keptOf(['s-plain'])] });
		await areaWith('text of s-plain');
		await keyboard(320);
		await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
		await insert('這是草稿。'.repeat(40));
		await settled();
		const look = () =>
			tab.eval<{ row: [string, number[], number][]; box: number; over: number }>(`(() => {
				const visible = innerHeight - 320;
				const grid = (r) => { const out = []; for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) out.push([r.left + 3 + (r.width - 6) * i / 4, r.top + 3 + (r.height - 6) * j / 4]); return out; };
				const hits = (el, points) => points.filter(([x, y]) => y < visible && el.contains(document.elementFromPoint(x, y))).length;
				const row = [...document.querySelectorAll('.cmd .controls button')].filter((el) => el.getClientRects().length).map((el) => { const r = el.getBoundingClientRect(); return [el.getAttribute('aria-label') || el.innerText.trim(), [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10), hits(el, grid(r))]; });
				const box = document.querySelector('.dock .message-box textarea'), b = box.getBoundingClientRect();
				const top = [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => [b.left + b.width * f, Math.max(b.top, 0) + 2]);
				return { row, box: hits(box, top), over: top.filter(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.kept-frame')).length };
			})()`);
		const withText = await look();
		expect(withText.row.length).toBeGreaterThan(0);
		// Above the keyboard; a row wider than the screen slides sideways, without the text as with it.
		expect(withText.row.filter(([, at]) => at[1] + at[3] > 320.5)).toEqual([]);
		expect([withText.box, withText.over]).toEqual([5, 0]);
		await pressArea('discard');
		await tab.until(`!document.querySelector('.kept')`, 'nothing unsent');
		await settled();
		expect((await look()).row).toEqual(withText.row);
	}, TEST_MS);
}

// A view so short that the cap leaves the notices nothing (120 px in sight, the cap 156 px at the largest
// text): they still keep × and one line of text.
test('a very short view, the largest text, the keyboard up: a notice still shows × whole and one line', async () => {
	await visit({ width: 360, height: 400, scripts: [...SIZES[1][1], FAIL_FIRST] });
	await failNotice();
	await keyboard(280);
	await drawn();
	const seen = await tab.eval<{ hits: number; shown: number; line: number }>(`(() => {
		const list = document.querySelector('.toasts'), button = ${CLOSE}, r = button.getBoundingClientRect();
		let hits = 0;
		for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) hits += +button.contains(document.elementFromPoint(r.left + 3 + (r.width - 6) * i / 4, r.top + 3 + (r.height - 6) * j / 4));
		const walk = document.createTreeWalker(list.querySelector('.toast'), NodeFilter.SHOW_TEXT, (node) => (node.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP));
		const range = document.createRange(), text = walk.nextNode();
		range.setStart(text, 0);
		range.setEnd(text, 1);
		return { hits, shown: list.clientHeight, line: range.getClientRects()[0].height };
	})()`);
	expect(seen.hits).toBe(25);
	expect(seen.shown).toBeGreaterThanOrEqual(seen.line);
	await tapOn(CLOSE);
	await tab.until(`!${CLOSE}`, 'the notice closed');
}, TEST_MS);

// How far the row's top is above the dock's bottom grows with both text settings; the notices' end does not
// follow the smallest text. 100 % with 24px was 16px short with a first number of 104px, and 130 % with
// 24px is the nearest with this one, among the sizes the settings offer.
for (const [size, scale, floor] of [['100 %, smallest 24px', 100, 24], ['130 %, smallest 24px', 130, 24], ['usual', 100, 0], ['80 %', 80, 0], ['130 %', 130, 0], ['largest', 150, 24]] as const) {
	test(`${size}: a long notice slides and ends at max(140px, 6.5rem) above the dock's bottom, never over the send button, the stop or the switch`, async () => {
		status = 'working';
		setHerdr(REFUSE_KEYS);
		await fixture.refresh(cookie);
		await visit({ width: 360, height: 640, scripts: [`localStorage.setItem('lat-board-scale', '${scale}')`, ...(floor ? [`localStorage.setItem('lat-board-min-font', '${floor}')`] : []), LONG_REASON] });
		await tab.until(`!!document.querySelector('${STOP}')`, 'the stop');
		await failNotice();
		for (const up of [0, 320]) {
			await keyboard(up);
			await drawn();
			const seen = await tab.eval<{ room: number; cap: number; end: number; slides: boolean; covered: string[]; close: boolean[] }>(`(async () => {
				const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
				const list = document.querySelector('.toasts'), bottom = document.querySelector('.dock').getBoundingClientRect().bottom;
				const parts = [...document.querySelectorAll('.cmd .send, .cmd .direct-switch, .cmd .controls button, .cmd .hide')].filter((part) => part.getClientRects().length && getComputedStyle(part).visibility !== 'hidden');
				const row = Math.min(...parts.filter((part) => part.matches('.send, .direct-switch')).map((part) => part.getBoundingClientRect().top));
				const end = list.getBoundingClientRect().bottom;
				const close = [];
				for (const place of [0, 0.5, 1]) {
					list.scrollTop = place * (list.scrollHeight - list.clientHeight);
					await frame();
					const button = ${CLOSE}, r = button.getBoundingClientRect();
					close.push(r.top >= list.getBoundingClientRect().top - 0.5 && r.bottom <= end + 0.5 && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)));
				}
				const over = list.getBoundingClientRect();
				const covered = parts.filter((part) => part.getBoundingClientRect().top < over.bottom - 0.5).map((part) => part.className);
				return { room: bottom - row, cap: Math.max(140, 6.5 * parseFloat(getComputedStyle(document.documentElement).fontSize)), end: bottom - end, slides: list.scrollHeight > list.clientHeight + 1, covered, close };
			})()`);
			expect({ up, slides: seen.slides, covered: seen.covered, close: seen.close }).toEqual({ up, slides: true, covered: [], close: [true, true, true] });
			expect(Math.abs(seen.end - seen.cap)).toBeLessThanOrEqual(1);
			// The row itself, not only what the notice reaches: a taller one must not go unseen.
			expect(seen.room).toBeLessThanOrEqual(seen.cap);
		}
	}, TEST_MS);
}

for (const [size, scripts] of SIZES) {
	test(`${size} text, the keyboard up: neither the area nor a notice changes a long draft's box, and a notice does not move the area`, async () => {
		await visit({ width: 390, height: 844, scripts: [...scripts, FAIL_FIRST, keptOf(['s-plain', 's-other'])] });
		await areaWith('text of s-plain');
		await failNotice();
		await keyboard(280);
		await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
		await insert('這是草稿。'.repeat(40));
		await tab.eval(`(document.querySelector('.dock .message-box textarea').setSelectionRange(100, 100), true)`);
		await insert('字');
		await settled();
		const look = () =>
			tab.eval<{ box: unknown; area: unknown }>(`(() => {
				const at = (part) => { const r = part.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10); };
				const box = document.querySelector('.dock .message-box textarea'), kept = document.querySelector('.kept');
				return { box: [at(box), box.scrollTop, box.selectionStart, document.activeElement === box], area: kept && [at(kept), kept.scrollTop] };
			})()`);
		const both = await look();
		expect(both.area).not.toBeNull();
		await tapOn(CLOSE);
		await tab.until(`!${CLOSE}`, 'the notice closed');
		await drawn();
		expect((await look()).area).toEqual(both.area);
		await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
		expect((await look()).box).toEqual(both.box);
		// Without the area too: nothing of it was taken from the box.
		await sleep(800);
		await pressArea('discard');
		await open('s-other');
		await openScreen();
		await areaWith('text of s-other');
		await settled();
		await pressArea('discard');
		await tab.until(`!document.querySelector('.kept')`, 'nothing unsent');
		await open('s-plain');
		await openScreen();
		await keyboard(280);
		await drawn();
		expect(((await look()).box as [number[]])[0]).toEqual((both.box as [number[]])[0]);
	}, TEST_MS);
}

for (const mode of ['on', 'paused'] as const) {
	test(`直打 ${mode}: just after a finger closed a notice, no key of the panel acts, nor Shift; then they do, and a script's or the keyboard's click always does`, async () => {
		await visit({ scripts: [FAIL_FIRST] });
		await failNotice();
		await turnOn();
		if (mode === 'paused') {
			await tab.eval(`window.holding = true`);
			await insert('甲');
			await paused();
			await tab.eval(`window.release()`);
		}
		await showKeys();
		await tab.until(KEYS_IN, 'the key panel');
		await sleep(300);
		const before = herdrCalls().length;
		await timeClicks();
		await tapOn(CLOSE);
		await tapOn(keyOf('Esc'));
		expect(await apart()).toBeLessThan(700);
		await tapOn(`document.querySelector('.keys-pane .shift')`);
		await tab.until(`window.clicks.length >= 3`, 'the third click');
		expect(await apart()).toBeLessThan(700);
		expect(await tab.eval(`document.querySelector('.keys-pane .shift').getAttribute('aria-pressed')`)).toBe('false');
		// As the keyboard's: its `detail` is 0.
		await panelKey('Tab');
		await sleep(900);
		expect(herdrCalls().slice(before)).toEqual([pressed('tab')]);
		await tapOn(keyOf('Esc'));
		await sleep(300);
		expect(herdrCalls().slice(before)).toEqual([pressed('tab'), pressed('esc')]);
	}, TEST_MS);
}

test('a word in the box stays when a key is held back just after a notice closed, or by a swipe; it goes before the key that then acts (#792)', async () => {
	await visit({ scripts: [FAIL_FIRST] });
	await failNotice();
	await turnOn();
	await insert('y');
	await showKeys();
	await tab.until(KEYS_IN, 'the key panel');
	await sleep(300);
	const before = herdrCalls().length;
	await timeClicks();
	await tapOn(CLOSE);
	await tapOn(keyOf('Esc'));
	expect(await apart()).toBeLessThan(700);
	await sleep(900);
	expect(herdrCalls().slice(before)).toEqual([]);
	expect(await value()).toBe('y');
	// A swipe from a key back to the box is no press either.
	await tab.swipeOn('.dock .keys-pane button.up', 200, { ms: 100 });
	await tab.until(`document.querySelector('.dock .keys-pane').getBoundingClientRect().left > 100`, 'the box again');
	await sleep(300);
	expect(herdrCalls().slice(before)).toEqual([]);
	expect(await value()).toBe('y');
	await showKeys();
	await tab.until(KEYS_IN, 'the key panel');
	await sleep(300);
	await tapOn(keyOf('Esc'));
	await sleep(300);
	expect(herdrCalls().slice(before)).toEqual([text('y'), pressed('esc')]);
}, TEST_MS);

test('nothing is held back by a notice closed with the keyboard, nor with 直打 off; a swipe from a key works at once', async () => {
	await visit({ scripts: [FAIL_FIRST] });
	await failNotice();
	await turnOn();
	await showKeys();
	await tab.until(KEYS_IN, 'the key panel');
	// A tap at once after the swipe only stops the swipe's motion, and the browser makes no click of it.
	await sleep(300);
	let before = herdrCalls().length;
	// A key keeps the focus by stopping the browser's own press, so its click has the `detail` of the page's
	// last ordinary press: 0 if there was none, as for the keyboard. A tap on the notice's words is one.
	await tapOn(`document.querySelector('.toasts .toast p')`);
	await tab.eval(`${CLOSE}.click()`);
	await timeClicks();
	await tapOn(keyOf('Esc'));
	await tab.until(`window.clicks.length >= 1`, 'the click');
	expect(await tab.eval(`window.clicks[0].detail`)).toBeGreaterThan(0);
	await sleep(400);
	expect(herdrCalls().slice(before)).toEqual([pressed('esc')]);
	await browser!.close();

	await visit({ scripts: [FAIL_FIRST] });
	await failNotice();
	await tab.swipeOn('.dock .message-box textarea', -200);
	await tab.until(KEYS_IN, 'the key panel');
	await sleep(300);
	before = herdrCalls().length;
	await timeClicks();
	await tapOn(CLOSE);
	await tapOn(keyOf('Esc'));
	expect(await apart()).toBeLessThan(700);
	await sleep(400);
	expect(herdrCalls().slice(before)).toEqual([pressed('esc')]);
	await browser!.close();

	await visit({ scripts: [FAIL_FIRST] });
	await failNotice();
	await turnOn();
	await showKeys();
	await tab.until(KEYS_IN, 'the key panel');
	await sleep(300);
	before = herdrCalls().length;
	await tapOn(CLOSE);
	await tab.swipeOn('.dock .keys-pane button.up', 200, { ms: 100 });
	await tab.until(LINE_IN, 'the command line');
	expect(herdrCalls().slice(before)).toEqual([]);
}, TEST_MS);

test('a notice that closes by itself holds nothing back, one closed by its round button does', async () => {
	status = 'working';
	setHerdr();
	await fixture.refresh(cookie);
	for (const way of ['by itself', 'its round button'] as const) {
		await visit();
		await tab.until(`!!document.querySelector('${STOP}')`, 'the stop');
		await turnOn();
		await showKeys();
		await tab.until(KEYS_IN, 'the key panel');
		await sleep(300);
		await tab.eval(`document.querySelector('${STOP}').click()`);
		await tab.until(`!!document.querySelector('.toasts .toast.counting button')`, 'its notice');
		const before = herdrCalls().length;
		await timeClicks();
		if (way === 'by itself') {
			await tab.until(`!document.querySelector('.toasts .toast')`, 'it gone by itself', 8_000);
			await tapOn(keyOf('Tab'));
		} else {
			await tapOn(`document.querySelector('.toasts .toast.counting button')`);
			await tapOn(keyOf('Tab'));
			expect(await apart()).toBeLessThan(700);
		}
		await sleep(400);
		expect(herdrCalls().slice(before)).toEqual(way === 'by itself' ? [pressed('tab')] : []);
		await browser!.close();
		browser = undefined;
	}
}, TEST_MS);

for (const [name, find, acts] of [
	['加到輸入框', '.kept button.add', `document.querySelector('.dock .message-box textarea').value === 'text of s-plain'`],
	['丟掉', '.kept button.discard', `!document.querySelector('.kept section')`],
	["the link to another agent's page", '.kept a.elsewhere', `location.search.includes('s-other')`],
	['the line of one that has no page', '.kept button.elsewhere', `document.querySelectorAll('.kept section').length === 2`]
] as const) {
	test(`just after a finger closed a notice, ${name} does nothing; then it does`, async () => {
		await visit({ scripts: [FAIL_FIRST, keptOf(['s-plain', 's-other', 's-gone-1'])] });
		await areaWith('text of s-plain');
		await failNotice();
		await settled();
		await timeClicks();
		await tapOn(CLOSE);
		await tapOn(`document.querySelector('${find}')`);
		expect(await apart()).toBeLessThan(700);
		await sleep(150);
		expect(await tab.eval(acts)).toBe(false);
		await sleep(800);
		await tapOn(`document.querySelector('${find}')`);
		await tab.until(acts, 'what it does');
	}, TEST_MS);
}

test('just after a finger closed a notice, its link opens nothing with Ctrl held either, and the area can still be scrolled; then the click is as usual', async () => {
	// Three agents' text and the keyboard at its highest: the area must slide for the scroll to prove anything.
	await visit({ width: 360, height: 640, scripts: [FAIL_FIRST, keptOf(['s-plain', 's-other', 's-gone-1'])] });
	await areaWith('text of s-plain');
	await failNotice();
	await keyboard(320);
	await settled();
	// Where the browser would go on from: stopped there, so that no tab opens here.
	await tab.eval(`(window.went = 0, addEventListener('click', (event) => { if (event.ctrlKey) { window.went++; event.preventDefault(); } }), true)`);
	const ctrlClick = async () => {
		const { x, y } = await tab.eval<{ x: number; y: number }>(`(() => { const link = document.querySelector('.kept a.elsewhere'); link.scrollIntoView({ block: 'nearest' }); const r = link.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
		for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, modifiers: 2 });
	};
	await tab.eval(`(window.stopped = [], addEventListener('click', (event) => { if (event.ctrlKey) setTimeout(() => window.stopped.push(event.defaultPrevented)); }, true))`);
	await tapOn(CLOSE);
	await ctrlClick();
	await tab.until(`window.stopped.length === 1`, 'the click');
	expect(await tab.eval(`[window.went, window.stopped[0], location.search.includes('s-plain')]`)).toEqual([0, true, true]);
	expect(await tab.eval(`document.querySelector('.kept').scrollHeight > document.querySelector('.kept').clientHeight + 10`)).toBe(true);
	const at = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('.kept').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
	await tab.eval(`(document.querySelector('.kept').scrollTop = 0, true)`);
	await tab.swipe(at.x, at.y, 0, { dy: -40, ms: 100 });
	await tab.until(`document.querySelector('.kept').scrollTop > 5`, 'it scrolled');
	await sleep(800);
	await ctrlClick();
	await tab.until(`window.went === 1`, 'the click as usual');
	expect(await tab.eval(`location.search.includes('s-plain')`)).toBe(true);
}, TEST_MS);

/** With the keyboard up: with a notice, how much of it shows and whether it can be closed; without one,
 *  whether what does not fit in the area can be reached and is seen to be there. */
const crowded = () =>
	tab.eval<{ found: string[]; sizes: Record<string, number> }>(`(async () => {
		const found = [];
		const at = (part) => part.getBoundingClientRect();
		const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
		const hit = (part) => { const r = at(part); return part.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); };
		const list = document.querySelector('.toasts'), notice = list.querySelector('.toast'), kept = document.querySelector('.kept');
		const sizes = { kept: Math.round(at(kept).height), keptAll: kept.scrollHeight, dock: Math.round(at(document.querySelector('.dock')).height), box: Math.round(at(document.querySelector('.dock .message-box textarea')).height) };
		if (notice) {
			list.scrollTop = 0;
			await frame();
			const p = notice.querySelector('p'), close = notice.querySelector('button');
			const line = parseFloat(getComputedStyle(p).lineHeight) || at(p).height / Math.round(at(p).height / (parseFloat(getComputedStyle(p).fontSize) * 1.5));
			const clip = getComputedStyle(list).overflowY === 'visible' ? Infinity : at(list).top + list.clientHeight;
			const seen = Math.max(0, Math.min(at(p).bottom, clip) - at(p).top);
			sizes.notice = Math.round(seen);
			sizes.line = Math.round(line);
			if (seen < Math.min(at(p).height, 2 * line) - 1) found.push('only ' + Math.round(seen) + 'px of a notice of ' + Math.round(at(p).height) + ' with lines of ' + Math.round(line));
			if (!hit(close)) found.push('the button that closes the notice cannot be pressed');
			return { found, sizes };
		}
		if (kept.scrollHeight > kept.clientHeight + 1) {
			// Something must show that there is more: above, and once it is at the top, below.
			const sign = (side) => { const part = document.querySelector('.kept-frame .more.' + side); return part && at(part).height >= 14 && at(part).width > 100 && at(part).top >= at(kept).top - 3 && at(part).bottom <= at(kept).bottom + 3 ? '1' : ''; };
			kept.scrollTop = kept.scrollHeight;
			await frame();
			if (sign('above') !== '1') found.push('no sign of more above');
			if (sign('below')) found.push('a sign of more below at the end');
			kept.scrollTop = 0;
			await frame();
			if (kept.scrollTop !== 0) found.push('it does not scroll to its top');
			if (sign('below') !== '1') found.push('no sign of more below');
			if (sign('above')) found.push('a sign of more above at the top');
		}
		for (const part of kept.querySelectorAll('.title, .text, .keys, button, .elsewhere')) {
			part.scrollIntoView({ block: 'center' });
			await frame();
			if (part.matches('button, .elsewhere') && !hit(part) && !part.disabled) found.push((part.className || part.tagName) + ' cannot be reached');
			const r = at(part), k = at(kept);
			const end = part.closest('section')?.querySelector('.end');
			const under = end && !end.contains(part) ? Math.min(k.bottom, at(end).top) : k.bottom;
			if (Math.min(r.bottom, under) - Math.max(r.top, k.top) < Math.min(r.height, 24)) found.push((part.className || part.tagName) + ' cannot be seen');
		}
		return { found, sizes };
	})()`);

for (const [width, height] of [[360, 780], [390, 844]] as const) {
	test(`${width} wide: with the area, a long draft and the keyboard up, a notice can be read and closed, and then all of the area reached, at every text size`, async () => {
		const problems: string[] = [];
		const measured: Record<string, unknown> = {};
		for (const [size, scripts] of SIZES) {
			await visit({ width, height, scripts: [...scripts, answering(`new Response('', { status: 502 })`)] });
			await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
			await insert('這是草稿。'.repeat(40));
			await turnOn();
			await insert('甲');
			await insert('這是一段還沒送出的字 unsent-text-0123456789 '.repeat(6));
			await enter();
			await backspace();
			await tab.until(`!!window.answer`, 'the request');
			await tab.eval(`window.answer()`);
			await paused();
			await toggle();
			await tab.until(`!!document.querySelector('.kept section .text')`, 'the area');
			await tab.until(`!!document.querySelector('.toasts .toast')`, 'the notice');
			for (const [notice, up] of [true, false].flatMap((notice) => [0, 280, 320].map((up) => [notice, up] as const))) {
				if (!notice) await tab.eval(`document.querySelector('.toasts .toast button')?.click()`);
				await keyboard(up);
				await drawn();
				await sleep(200);
				await shot(`crowded-${width}-${size}-${up}-${notice ? 'notice' : 'closed'}`);
				const { found, sizes } = await crowded();
				// By a finger too, from what it says first to its buttons.
				if (!notice && sizes.keptAll > sizes.kept + 1) {
					await tab.eval(`document.querySelector('.kept').scrollTop = 0`);
					await drawn();
					// Each drag starts in its middle, on whatever is there: the text, which scrolls too, for most of them.
					const under: string[] = [];
					for (let drag = 0; drag < 30; drag++) {
						const at = await tab.eval<{ x: number; y: number; on: string; left: number }>(`(() => { const kept = document.querySelector('.kept'), r = kept.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2; return { x, y, on: document.elementFromPoint(x, y).className.split(' ')[0], left: kept.scrollHeight - kept.clientHeight - kept.scrollTop }; })()`);
						if (at.left <= 1) break;
						under.push(at.on);
						await tab.swipe(at.x, at.y, 0, { dy: -45, ms: 120 });
						await sleep(150);
					}
					if (size === 'largest' && !under.includes('text')) found.push('no drag started on the text: ' + under);
					const end = await tab.eval<{ left: number; hit: boolean; below: boolean; above: boolean }>(`(() => {
						const kept = document.querySelector('.kept'), add = kept.querySelector('button.add'), r = add.getBoundingClientRect();
						return { left: kept.scrollHeight - kept.clientHeight - kept.scrollTop, hit: add.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), below: !!document.querySelector('.more.below'), above: !!document.querySelector('.more.above') };
					})()`);
					if (end.left > 1 || !end.hit || end.below || !end.above) found.push('a finger does not scroll it to its buttons: ' + JSON.stringify(end));
				}
				measured[`${size}-${up}-${notice}`] = sizes;
				problems.push(...found.map((what) => `${width}-${size}-${up}, ${notice ? 'with the notice' : 'once it is closed'}: ${what}`));
			}
			await browser!.close();
			browser = undefined;
		}
		if (process.env.DIRECT_TYPING_SHOTS) console.log('MEASURED', width, JSON.stringify(measured));
		expect(problems).toEqual([]);
	}, TEST_MS * 3);
}

/** How many characters wide the text in the message box can be. */
const characters = () =>
	tab.eval<number>(`(() => {
		const box = document.querySelector('.dock .message-box textarea'), style = getComputedStyle(box);
		return (box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)) / parseFloat(style.fontSize);
	})()`);
const placeOf = (selector: string) => tab.eval<Place>(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
/** Says what the page's agent is doing, and waits until its page shows or drops the stop. */
async function agentIs(now: 'idle' | 'working') {
	status = now;
	setHerdr();
	await fixture.refresh(cookie);
	await tab.until(`!!document.querySelector('${STOP}') === ${now === 'working'}`, now === 'working' ? 'the stop' : 'no stop');
	await drawn();
}
const stopReached = () => tab.eval<boolean>(`(() => { const stop = document.querySelector('${STOP}'), r = stop.getBoundingClientRect(); return stop.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })()`);

for (const [width, height] of [[360, 780], [390, 844]] as const) {
	for (const [size, scripts] of SIZES.slice(0, 2)) {
		test(`${width} wide, ${size} text, the agent at work: the stop button can be pressed off, on and paused, and the box still wraps and grows`, async () => {
			status = 'working';
			setHerdr();
			await fixture.refresh(cookie);
			try {
				await visit({ width, height, scripts });
				await tab.until(`!!document.querySelector('${STOP}')`, 'the stop');
				await drawn();
				expect(await stopReached()).toBe(true);
				await shot(`stop-${width}-${size}-1-off`);
				const box = () => tab.eval<{ height: number; wide: boolean }>(`(() => { const box = document.querySelector('.dock .message-box textarea'); return { height: box.getBoundingClientRect().height, wide: box.scrollWidth > box.clientWidth }; })()`);
				const heights = [(await box()).height];
				await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
				for (const more of [40, 400]) {
					await insert('字'.repeat(more));
					await drawn();
					const now = await box();
					expect(now.wide).toBe(false);
					heights.push(now.height);
				}
				expect(heights[1]).toBeGreaterThan(heights[0]);
				// As tall as it gets, it scrolls instead.
				expect(heights[2]).toBeGreaterThanOrEqual(heights[1]);
				expect(await tab.eval(`(() => { const box = document.querySelector('.dock .message-box textarea'); return box.scrollHeight > box.clientHeight; })()`)).toBe(true);
				await tab.eval(`document.querySelector('.dock .message-box textarea').select()`);
				await tab.eval(`document.execCommand('delete')`);
				// A draft to send, so that a press on the send button would send it.
				await insert('草稿');
				await drawn();
				const stopAt = await placeOf(STOP);
				const sendAt = await placeOf('.dock .send:not(.stop)');
				await turnOn();
				await drawn();
				expect(await placeOf(STOP)).toEqual(stopAt);
				expect(await stopReached()).toBe(true);
				await shot(`stop-${width}-${size}-2-on`);
				// Where the send button was there is only the box: a press gives it the focus, no more.
				expect(
					await tab.eval(`(() => {
						const at = ${JSON.stringify(sendAt)}, found = new Set();
						for (let x = 2; x < at.width; x += 4) for (let y = 2; y < at.height; y += 4) found.add(document.elementFromPoint(at.left + x, at.top + y)?.className.split(' ')[0]);
						return [...found];
					})()`)
				).toEqual(['direct-box']);
				expect(await tab.eval(`(() => { const send = document.querySelector('.dock .send:not(.stop)'); send.focus(); return document.activeElement === send; })()`)).toBe(false);
				await tab.eval(`document.activeElement.blur()`);
				for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x: sendAt.left + sendAt.width / 2, y: sendAt.top + sendAt.height / 2, button: 'left', clickCount: 1 });
				expect(await focused()).toBe(true);
				expect(await isOn()).toBe(true);
				expect(await draft()).toBe('草稿');
				await expectCalls([]);
				setHerdr({ fail: { 'pane send-text': { exit: 1, stderr: 'refused' } } });
				await insert('地');
				await paused();
				await drawn();
				expect(await placeOf(STOP)).toEqual(stopAt);
				expect(await stopReached()).toBe(true);
				await shot(`stop-${width}-${size}-3-paused`);
				await toggle();
				await tab.until(`!document.querySelector('.direct-box')`, 'it off');
				await drawn();
				expect(await placeOf(STOP)).toEqual(stopAt);
			} finally {
				status = 'idle';
				setHerdr();
				await fixture.refresh(cookie);
			}
		}, TEST_MS);
	}
}

test('the stop appears and goes while text is being composed in 直打: the text, the caret and the composition stay, and what is chosen goes once', async () => {
	await visit();
	try {
		await turnOn();
		await tab.eval(`(() => { window.ended = 0; document.querySelector('.direct-box').addEventListener('compositionend', () => window.ended++); })()`);
		await compose('ㄋㄧˇ');
		const now = () => tab.eval(`(() => { const box = document.querySelector('.direct-box'); return [box.value, box.selectionStart, box.selectionEnd, box.classList.contains('composing'), document.activeElement === box, window.ended]; })()`);
		const before = await now();
		expect(before).toEqual(['ㄋㄧˇ', 3, 3, true, true, 0]);
		await agentIs('working');
		expect(await now()).toEqual(before);
		await agentIs('idle');
		expect(await now()).toEqual(before);
		await agentIs('working');
		await insert('你');
		await expectCalls([text('你')]);
		expect(await value()).toBe('');
	} finally {
		status = 'idle';
		setHerdr();
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test('the stop appears and goes in 直打 where it does with it off, and moves nothing else but the width of the box', async () => {
	await visit();
	try {
		await agentIs('working');
		const off = await placeOf(STOP);
		await agentIs('idle');
		await turnOn();
		await drawn();
		const others = async () => [await switchAt(), await row()];
		const idle = await others();
		await agentIs('working');
		expect(await placeOf(STOP)).toEqual(off);
		expect(await others()).toEqual(idle);
		await agentIs('idle');
		expect(await others()).toEqual(idle);
		// No stop, no empty place.
		expect(await tab.eval(`getComputedStyle(document.querySelector('.dock .send:not(.stop)')).display`)).toBe('none');
	} finally {
		status = 'idle';
		setHerdr();
		await fixture.refresh(cookie);
	}
}, TEST_MS);

test('360 wide, the largest text: how many characters the box shows beside each set of buttons, with the switch there', async () => {
	// A controller whose round is over: a line to it is a wake, and the stop stays the open agent's.
	fixture.report('s-ended', { tag: 'DONE', summary: '交付', message: '交付了。', time: new Date().toISOString(), hcom_name: 'ended', workspace: '/home/someone/projects/ended' });
	const found: Record<string, number> = {};
	try {
		for (const at of ['idle', 'working']) {
			status = at;
			setHerdr();
			await fixture.refresh(cookie);
			await visit({ width: 360, height: 780, scripts: SIZES[1][1] });
			await tab.until(`!!document.querySelector('${STOP}') === ${at === 'working'}`, 'the stop or none');
			await drawn();
			found[`${at}, send`] = await characters();
			await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
			await insert('@ended 在嗎');
			await tab.until(`document.querySelector('.dock .send-slot button:not([data-action])').innerText.trim() === '喚醒'`, 'the wake');
			await drawn();
			found[`${at}, wake`] = await characters();
			await shot(`wake-360-largest-${at}`);
			await browser!.close();
			browser = undefined;
		}
	} finally {
		status = 'idle';
		setHerdr();
		await fixture.refresh(cookie);
	}
	console.log('CHARACTERS', JSON.stringify(found));
	// Measured: 7.93, 6.68, 5.51 and 4.26 characters of the text's size, in this order. Each limit is
	// that number cut to one decimal, so a narrower box fails.
	const least: Record<string, number> = { 'idle, send': 7.9, 'idle, wake': 6.6, 'working, send': 5.5, 'working, wake': 4.2 };
	expect(Object.keys(found).filter((name) => found[name] < least[name])).toEqual([]);
}, TEST_MS);
