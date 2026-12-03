// A paging press where the focus is on one of the conversation's own controls: what changed above
// what is read, and has not been put back yet when the key arrives, is put back before the press is
// measured, as it is with nothing focused (#794). Real key presses in headless Chrome over its
// DevTools protocol on the built board with fake data, with the browser's scroll anchoring off, as
// in a browser that has none: with it on, the browser itself keeps what is read in place and hides
// the difference.
// How far a press may go is worked out here from the page, by the ticket's rule, not by the
// product's code: no further than what is in sight (V) or than the first unread line or whole (N),
// and no less than the rule's distance.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { question, sleep, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, type Browser, type Tab } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let page = '';
let asking = '';
/** A controller whose question has choices, with as much of the conversation after it as before. */
let choosing = '';

const KEYS = {
	PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
	PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
	Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
	'Shift+Space': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ', modifiers: 8 },
	'Shift+PageDown': { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34, modifiers: 8 },
	a: { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, text: 'a' }
};
type Key = keyof typeof KEYS;
const evaluate = <T>(expression: string) => tab.eval<T>(expression);

/** The conversation's own controls: a message's copy button, a link in a message, and the title
 *  that folds the operations. */
const CONTROLS = { button: '.history li.said button.copy', link: '.history li.said .md a', 'fold title': '.history li.tools button.fold' };
type Control = keyof typeof CONTROLS;

/** Runs before any listener of the board, in every page: what a test sets as `window.first` is
 *  done as a key or a pointer goes down, ahead of the board hearing of it. */
const FIRST = `for (const type of ['keydown', 'pointerdown']) addEventListener(type, (event) => window.first?.(event), true);`;

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	fixture.setClock(Date.parse('2026-10-20T02:00:00.000Z'));
	cookie = await fixture.login('page-keys-focus');
	const time = (n: number) => new Date(Date.parse('2026-10-20T01:00:00Z') + n * 1000).toISOString();
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const written = (session: string, lines: object[]) => writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), lines.map((line) => JSON.stringify(line) + '\n').join(''));
	const said = (n: number) => [
		{ kind: 'assistant', time: time(n * 2), text: `${Array.from({ length: 4 }, (_, i) => `第 ${n}-${i} 行內容。`).join('\n\n')}\n\n[第 ${n} 段的連結](https://example.invalid/${n})` },
		{ kind: 'tool', time: time(n * 2 + 1), name: 'Bash', label: '執行指令', detail: `echo ${n}`, error: false }
	];
	const controller = fixture.bound('paging', 'rana');
	written(controller.session_id, Array.from({ length: 30 }, (_, n) => said(n)).flat());
	fixture.report(controller.session_id, { tag: 'DONE', summary: '回報', message: '回報。', hcom_name: 'rana', workspace: controller.workspace });
	// A second controller whose last message asks a question: its card has a box to type in.
	const asker = fixture.bound('asking', 'nilo', { questions: [question({ id: 'Q-1', title: '要用哪個做法', kind: 'text', asked_at: time(100) })] });
	const asks = { kind: 'assistant', time: time(100), text: '請決定。\n\nDECIDE: Q-1 r1 · 要用哪個做法' };
	written(asker.session_id, [...Array.from({ length: 30 }, (_, n) => said(n)).flat(), asks]);
	fixture.report(asker.session_id, { tag: 'DECIDE', summary: '等你決定', message: asks.text, hcom_name: 'nilo', workspace: asker.workspace, time: time(100) });
	// A third one, whose question has choices and more of the conversation after it.
	const options = [{ letter: 'A', label: '甲', impact: '', recommended: true }, { letter: 'B', label: '乙', impact: '', recommended: false }];
	const chooser = fixture.bound('choosing', 'sora', { questions: [question({ id: 'Q-1', title: '要選哪一個', kind: 'single', options, asked_at: time(100) })] });
	const choose = { kind: 'assistant', time: time(100), text: '請決定。\n\nDECIDE: Q-1 r1 · 要選哪一個' };
	written(chooser.session_id, [...Array.from({ length: 15 }, (_, n) => said(n)).flat(), choose, ...Array.from({ length: 15 }, (_, n) => said(101 + n)).flat()]);
	fixture.report(chooser.session_id, { tag: 'DECIDE', summary: '等你決定', message: choose.text, hcom_name: 'sora', workspace: chooser.workspace, time: time(100) });
	fixture.list([controller, asker, chooser]);
	fixture.setHelper({ output: { controllers: [controller, asker, chooser] } });
	await fixture.refresh(cookie);
	page = `?controller=${controller.session_id}`;
	asking = `?controller=${asker.session_id}`;
	choosing = `?controller=${chooser.session_id}`;
	browser = await launchChrome({ scripts: [FIRST] });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

async function settle() {
	let last = '';
	for (let same = 0, tries = 0; same < 6; tries++) {
		if (tries > 150) throw new Error('the page kept scrolling');
		await sleep(50);
		const now = await evaluate<string>(`[scrollY, document.querySelector('.detail')?.scrollTop].join()`);
		same = now === last ? same + 1 : 0;
		last = now;
	}
}
/** The conversation, narrow unless told, the browser keeping nothing in place. */
async function visit(width = 390, search = page) {
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.navigate(`${fixture.url}/${search}`);
	await tab.boardStarted();
	await tab.until(`document.querySelectorAll('.history li.said').length > 20 && !!document.querySelector('.dock textarea')`, 'the conversation and the command line');
	await settle();
	await evaluate(`document.documentElement.style.overflowAnchor = 'none'`);
}

/** A 400 px card at the top of the conversation. */
const ARRIVE = `() => { const card = document.createElement('li'); card.className = 'arrived'; card.style.height = '400px'; card.textContent = '新訊息'; document.querySelector('.history ol').prepend(card); }`;
const LEAVE = `() => document.querySelector('.arrived').remove()`;
type Change = 'added' | 'removed';

/** The conversation at `at` with the focus on a control in sight (or nothing), `mark` the card
 *  read there; with `removal`, one card to be removed is already in. Returns the mark's place. */
async function reading(at: number, control: Control | null, removal = false): Promise<number> {
	await evaluate(`(() => { window.first = undefined; document.querySelectorAll('.arrived').forEach((card) => card.remove()); document.activeElement.blur(); })()`);
	await settle();
	if (removal) await evaluate(`(${ARRIVE})()`);
	await settle();
	await evaluate(`scrollTo(0, ${at})`);
	await settle();
	expect(Math.abs((await evaluate<number>('scrollY')) - at)).toBeLessThanOrEqual(1);
	if (control) {
		const focused = await evaluate<boolean>(`(() => { const found = [...document.querySelectorAll(${JSON.stringify(CONTROLS[control])})].find((element) => { const r = element.getBoundingClientRect(); return r.height > 0 && r.top > 120 && r.bottom < innerHeight - 200; }); found?.focus({ preventScroll: true }); return !!found && document.activeElement === found; })()`);
		expect({ control, focused }).toEqual({ control, focused: true });
		await settle();
		expect(Math.abs((await evaluate<number>('scrollY')) - at)).toBeLessThanOrEqual(1);
	}
	return evaluate<number>(`(() => { window.mark = [...document.querySelectorAll('.history li:not(.arrived)')].find((card) => card.getBoundingClientRect().bottom > 300); return mark.getBoundingClientRect().top; })()`);
}
const markTop = () => evaluate<number>('mark.getBoundingClientRect().top');
/** How far what was read has moved the way of the key since. */
const readOn = async (from: number, key: Key) => (from - (await markTop())) * (key === 'PageUp' || key === 'Shift+Space' ? -1 : 1);

const down = (key: Key, autoRepeat = false) => tab.send('Input.dispatchKeyEvent', { type: 'keyDown', ...KEYS[key], autoRepeat });
const up = (key: Key) => tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[key], text: undefined });
async function press(key: Key) {
	await down(key);
	await up(key);
	await settle();
}
/** Makes the change as the `nth` key goes down from now, before the board hears of that key. */
const atKey = (change: Change, nth = 1) => evaluate(`(() => { let count = 0; window.tops = []; window.first = (event) => { if (event.type !== 'keydown') return; tops.push(mark.getBoundingClientRect().top); if (++count === ${nth}) (${change === 'added' ? ARRIVE : LEAVE})(); }; })()`);

/** V, D and N of the narrow page as it stands, for a press going down or up, and where the page is.
 *  Read from the page alone. Definitions shared with the product, which agreement says nothing
 *  about: which tags are wholes (pictures and form boxes), a control with no visible text, a box set
 *  in a line holding one line, how parts make one line, what a box inside cuts off, that fixed
 *  elements and covers are not read, that a line taller than V limits nothing, that text one pixel
 *  wide is not read, and the status marks (found by their class here, by their marker there). */
const LOOK = `(down) => {
	const scope = document.querySelector('.shell.viewing') ? document.querySelector('.detail') : document.body;
	const shown = (s) => [...document.querySelectorAll(s)].filter((e) => e.getClientRects().length).map((e) => e.getBoundingClientRect());
	const top = Math.max(0, ...shown('.test-band, .detail .topbar, .pd-banner').map((r) => r.bottom));
	const bottom = Math.min(innerHeight, ...shown('.dock form.cmd, .dock button.reopen').map((r) => r.top));
	const at = scrollY, range = document.createRange(), parts = [], wholes = [];
	const ok = (e) => { if (!e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || e.closest('.topbar, .placeholder, .dock, [data-covers]')) return false; for (let p = e; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).position === 'fixed' || p.getBoundingClientRect().width === 1) return false; return true; };
	const cut = (e, r) => { for (let p = e; p && p !== scope && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflowY !== 'visible') { const c = p.getBoundingClientRect(); if (r.top < c.top - 1 || r.bottom > c.bottom + 1) return true; } return false; };
	const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ALL);
	for (let n; (n = walker.nextNode()); ) {
		if (n.nodeType === 3) { const e = n.parentElement; if (!n.data.trim() || e.closest('svg, select, textarea') || !ok(e)) continue; range.selectNodeContents(n); for (const r of range.getClientRects()) if (r.width > 1 && r.height > 1 && !cut(e, r)) parts.push([r.top + at, r.bottom + at, e]); continue; }
		if (n.nodeType !== 1 || n.parentElement.closest('svg') || !ok(n)) continue;
		const mute = n.matches('button, [role="button"]') && ![...n.querySelectorAll('*'), n].some((e) => !e.closest('svg') && ok(e) && [...e.childNodes].some((t) => { if (t.nodeType !== 3 || !t.data.trim()) return false; range.selectNodeContents(t); return [...range.getClientRects()].some((r) => r.width > 1); }));
		if (mute || n.matches('img, svg, canvas, video, input, textarea, select, .mark[data-status]')) { const r = n.getBoundingClientRect(); if (r.width > 1 && r.height > 1 && !cut(n.parentElement, r)) wholes.push([r.top + at, r.bottom + at]); }
	}
	const oneLine = (e) => { const r = document.createRange(); r.selectNodeContents(e); const rects = [...r.getClientRects()]; const mids = rects.filter((c) => c.width > 1).map((c) => (c.top + c.bottom) / 2); return !mids.length || Math.max(...mids) - Math.min(...mids) < Math.min(...rects.filter((c) => c.height > 1).map((c) => c.height)) / 2 + 2; };
	const blockOf = (e) => {
		for (let a = e; a && a !== scope; a = a.parentElement) { const d = getComputedStyle(a).display; if (d.startsWith('inline') && d !== 'inline' && oneLine(a)) e = a.parentElement; }
		while (e !== scope && e.parentElement) { const d = getComputedStyle(e).display; if (d === 'contents' || d === 'inline') e = e.parentElement; else break; }
		return e;
	};
	const groups = new Map();
	for (const part of parts) { const k = blockOf(part[2]); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(part); }
	const lines = [];
	for (const group of groups.values()) {
		group.sort((a, b) => a[0] + a[1] - (b[0] + b[1]));
		let l = null;
		for (const p of group) {
			if (l && Math.abs((p[0] + p[1]) / 2 - l[2]) < Math.min(p[1] - p[0], l[3]) / 2) { l[0] = Math.min(l[0], p[0]); l[1] = Math.max(l[1], p[1]); l[3] = Math.min(l[3], p[1] - p[0]); }
			else { l = [p[0], p[1], (p[0] + p[1]) / 2, p[1] - p[0]]; lines.push(l); }
		}
	}
	const V = bottom - top, A = at + top, B = at + bottom;
	const full = lines.filter((l) => l[0] >= A - 0.5 && l[1] <= B + 0.5);
	const D = !full.length ? null : down ? Math.max(...full.map((l) => l[0])) - A : B - Math.min(...full.map((l) => l[1]));
	const unread = lines.concat(wholes).filter((l) => l[1] - l[0] <= V + 0.5 && (down ? l[1] > B + 0.5 : l[0] < A - 0.5)).map((l) => (down ? l[0] - A : B - l[1]));
	return { V, D, N: unread.length ? Math.min(...unread) : V, room: down ? document.documentElement.scrollHeight - innerHeight - at : at, top, bottom };
}`;
type Look = { V: number; D: number | null; N: number; room: number; top: number; bottom: number; rule: number };
const goesDown = (key: Key) => key === 'PageDown' || key === 'Space';
/** What the page gives a press of `key` from where it stands, with the rule's distance. */
async function look(key: Key): Promise<Look> {
	const seen = await evaluate<Omit<Look, 'rule'>>(`(${LOOK})(${goesDown(key)})`);
	const { V, D, N } = seen;
	expect(V).toBeGreaterThan(0);
	return { ...seen, rule: D !== null && D >= V / 2 ? Math.min(0.875 * V, D, N) : Math.min(V / 2, N) };
}
/** Whether a press that moved `moved` went past what was in sight or unread, or fell short of the
 *  rule, by more than `by` pixels. */
const against = (moved: number, seen: Look, by: number) => ({ past: moved > Math.min(seen.V, seen.N) + by ? moved : 0, short: moved < seen.rule - by ? moved : 0 });
const WITHIN = { past: 0, short: 0 };
const record = (what: object) => console.log(`READING ${JSON.stringify(what)}`);

describe.skipIf(!CHROME)('content changed above just as the key arrives, the focus on a control in the conversation', () => {
	const cases: { control: Control; key: Key }[] = [
		...(['button', 'link', 'fold title'] as const).flatMap((control) => (['PageDown', 'PageUp'] as const).map((key) => ({ control, key }))),
		// Space presses a button and a fold title; only from a link does it page.
		{ control: 'link', key: 'Space' },
		{ control: 'link', key: 'Shift+Space' }
	];
	for (const { control, key } of cases) {
		for (const change of ['added', 'removed'] as const) {
			test(`${key} from a ${control}, 400 px ${change}: the press moves what is read by the rule's distance`, async () => {
				await visit();
				const alone = await reading(2500, control);
				const seenAlone = await look(key);
				await press(key);
				const whole = await readOn(alone, key);
				const from = await reading(2500, control, change === 'removed');
				const seen = await look(key);
				await atKey(change);
				await press(key);
				const moved = await readOn(from, key);
				record({ test: `${key} ${control} ${change}`, alone: { ...seenAlone, moved: whole }, changed: { ...seen, moved } });
				expect(seen.room).toBeGreaterThan(seen.V);
				expect(against(moved, seen, 2)).toEqual(WITHIN);
				expect(against(whole, seenAlone, 2)).toEqual(WITHIN);
				// And as the same page without the change.
				expect(whole).toBeGreaterThan(300);
				expect({ off: Math.abs(moved - whole) <= 2 ? 0 : moved - whole }).toEqual({ off: 0 });
			}, 30_000);
		}
	}
	for (const key of ['PageDown', 'PageUp'] as const) {
		for (const { presses, held } of [{ presses: 7, held: true }, { presses: 3, held: false }]) {
			for (const change of ['added', 'removed'] as const) {
				const happens = change === 'added' ? 'arriving' : 'leaving';
				test(`${presses} ${held ? 'repeats of a held' : 'quick'} ${key} from a button, content ${happens} at the third: none is lost`, async () => {
					await visit();
					const at = key === 'PageDown' ? 1200 : 6000;
					// Room above for the presses and the card that arrives.
					if (key === 'PageUp') expect(at).toBeGreaterThanOrEqual(presses * 589 + 400);
					const run = async () => {
						for (let index = 0; index < presses; index++) {
							await down(key, held && index > 0);
							if (held) await sleep(33);
							else await up(key);
						}
						if (held) await up(key);
						await settle();
					};
					// One by one with nothing changing: what the page gives each press.
					const alone = await reading(at, 'button', change === 'removed');
					const seen: Look[] = [];
					const each: number[] = [];
					for (let index = 0, before = 0; index < presses; index++) {
						seen.push(await look(key));
						await press(key);
						const so = await readOn(alone, key);
						each.push(so - before);
						before = so;
					}
					const whole = await readOn(alone, key);
					const from = await reading(at, 'button', change === 'removed');
					await atKey(change, 3);
					await run();
					const moved = await readOn(from, key);
					// Where the mark was as each key arrived, and at the end: each press's own distance.
					const tops = [...(await evaluate<number[]>('tops')), await markTop()];
					const pressed = tops.slice(1).map((top, index) => (tops[index] - top) * (goesDown(key) ? 1 : -1));
					record({ test: `${presses} ${key} ${change}`, alone: seen.map((one, index) => ({ ...one, moved: each[index] })), changed: { each: pressed, moved } });
					expect(pressed.length).toBe(presses);
					expect(pressed.map((distance, index) => against(distance, seen[index], 3))).toEqual(seen.map(() => WITHIN));
					expect(each.map((distance, index) => against(distance, seen[index], 3))).toEqual(seen.map(() => WITHIN));
					// And as the same presses one by one without the change.
					expect(whole).toBeGreaterThan(presses * 300);
					expect({ off: Math.abs(moved - whole) <= 3 ? 0 : moved - whole }).toEqual({ off: 0 });
				}, 30_000);
			}
		}
	}
});

/** Records what the board does with the next presses: whether it took the key, or asked the reading
 *  place to settle. */
const watch = () => evaluate(`(() => { window.taken = []; window.asked = 0; if (window.watching) return; window.watching = true; addEventListener('keydown', (event) => taken.push(event.defaultPrevented)); addEventListener('board:paging', () => asked++); })()`);
const heard = () => evaluate<{ taken: boolean[]; asked: number }>('({ taken, asked })');

describe.skipIf(!CHROME)('what the reading place and the browser did before stays', () => {
	for (const key of ['a', 'Shift+PageDown'] as const) {
		test(`${key} from a button is the browser's: the board neither takes it nor asks the reading place`, async () => {
			await visit();
			const from = await reading(2500, 'button');
			const at = await evaluate<number>('scrollY');
			await watch();
			await atKey('added');
			await press(key);
			expect(await heard()).toEqual({ taken: [false], asked: 0 });
			// The reading place takes what the key was pressed on where it then is, as before: what
			// arrived in that turn stays pushed down.
			const shift = (await markTop()) - from;
			if (key === 'a') expect(Math.abs(shift - 406)).toBeLessThanOrEqual(10);
			else {
				// With a button focused the browser scrolls nothing for it.
				expect(Math.abs((await evaluate<number>('scrollY')) - at)).toBeLessThanOrEqual(1);
				expect(Math.abs(shift - 406.39)).toBeLessThanOrEqual(1);
			}
		}, 30_000);
	}

	test('a click on a card keeps what it was on, as before', async () => {
		await visit();
		await reading(2500, null);
		const point = await evaluate<{ x: number; y: number }>(`(() => { const p = [...document.querySelectorAll('.history li.said .md p')].find((element) => element.getBoundingClientRect().top > 300); window.clicked = p; const r = p.getBoundingClientRect(); return { x: r.left + 5, y: r.top + r.height / 2 }; })()`);
		const from = await evaluate<number>('clicked.getBoundingClientRect().top');
		await evaluate(`window.first = (event) => { if (event.type === 'pointerdown') { window.first = undefined; (${ARRIVE})(); } }`);
		await watch();
		for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
		await settle();
		expect((await heard()).asked).toBe(0);
		// Taken as it was at the pointer, after the card had arrived: it stays pushed down.
		expect(Math.abs((await evaluate<number>('clicked.getBoundingClientRect().top')) - from - 406)).toBeLessThanOrEqual(10);
	}, 30_000);

	test('a page key in a window over the page is left to it', async () => {
		await visit();
		await reading(2500, null);
		await evaluate(`(() => { const dialog = document.createElement('dialog'); dialog.id = 'window'; dialog.innerHTML = '<button type="button">視窗裡的按鈕</button>'; document.body.append(dialog); dialog.showModal(); dialog.querySelector('button').focus(); })()`);
		await watch();
		await press('PageDown');
		expect(await heard()).toEqual({ taken: [false], asked: 0 });
		await evaluate(`document.getElementById('window').remove()`);
	}, 30_000);

	test('typing and Space in a box inside the conversation are the box’s', async () => {
		await visit(390, asking);
		await tab.until(`!!document.querySelector('.history form.answer textarea, .history textarea')`, 'the question card');
		await settle();
		await evaluate(`(() => { const box = document.querySelector('.history textarea'); box.scrollIntoView({ block: 'center' }); box.focus({ preventScroll: true }); })()`);
		await settle();
		const at = await evaluate<number>('scrollY');
		await watch();
		await press('a');
		await press('Space');
		await press('Shift+Space');
		expect(await evaluate<string>(`document.querySelector('.history textarea').value`)).toBe('a  ');
		expect(await heard()).toEqual({ taken: [false, false, false], asked: 0 });
		expect(Math.abs((await evaluate<number>('scrollY')) - at)).toBeLessThanOrEqual(1);
	}, 30_000);

	test('on a wide screen the browser pages the column, with the focus in the conversation', async () => {
		await visit(1280);
		await evaluate(`(() => { const column = document.querySelector('.detail'); column.scrollTop = 1500; const found = [...document.querySelectorAll('.history li.said button.copy')].find((element) => { const r = element.getBoundingClientRect(); return r.top > 150 && r.bottom < innerHeight - 100; }); found.focus({ preventScroll: true }); })()`);
		await settle();
		const at = await evaluate<number>(`document.querySelector('.detail').scrollTop`);
		await watch();
		await press('PageDown');
		expect(await heard()).toEqual({ taken: [false], asked: 0 });
		expect((await evaluate<number>(`document.querySelector('.detail').scrollTop`)) - at).toBeGreaterThan(300);
	}, 30_000);

	test('a press while a card just opened from the inbox is being placed moves it by the rule', async () => {
		await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
		await tab.navigate(`${fixture.url}/`);
		await tab.boardStarted();
		const row = `[...document.querySelectorAll('.inbox button')].find((button) => button.innerText.includes('回報'))`;
		await tab.until(`!!${row}`, 'the report in the inbox');
		await evaluate(`${row}.click()`);
		const placed = `document.querySelector('.history .placed')`;
		await tab.until(`!!${placed} && !!document.querySelector('.dock form.cmd')`, 'the report’s card');
		await sleep(150);
		const seen = await look('PageUp');
		// Still being placed right before the key: a scroll that is no input of the user’s is undone,
		// which only the placing does. The key itself then ends the placing before the press asks the
		// reading place to settle, so this does not reach the keeper’s paused branch.
		const kept = await evaluate<number>(`${placed}.getBoundingClientRect().top`);
		await evaluate(`scrollBy(0, 40)`);
		await sleep(150);
		expect(Math.abs((await evaluate<number>(`${placed}.getBoundingClientRect().top`)) - kept)).toBeLessThanOrEqual(1);
		const at = await evaluate<number>('scrollY');
		await press('PageUp');
		const moved = at - (await evaluate<number>('scrollY'));
		record({ test: 'placing PageUp', ...seen, scrollY: at, moved });
		// By the rule, or as far as the page's top allows.
		expect(against(moved, { ...seen, rule: Math.min(seen.rule, at) }, 2)).toEqual(WITHIN);
		await evaluate(`localStorage.clear()`);
	}, 30_000);

	for (const first of ['a key the browser has', 'a click'] as const) {
		for (const focus of ['inside', 'outside'] as const) {
			test(`after ${first} in a card and later changes, a page key with the focus ${focus} moves by the rule from what is read now`, async () => {
				await visit();
				const alone = await reading(3200, focus === 'inside' ? 'button' : null);
				await press('PageDown');
				const whole = await readOn(alone, 'PageDown');
				await reading(2500, 'button');
				if (first === 'a click') {
					const point = await evaluate<{ x: number; y: number }>(`(() => { const p = [...document.querySelectorAll('.history li.said .md p')].find((element) => element.getBoundingClientRect().top > 300); const r = p.getBoundingClientRect(); return { x: r.left + 5, y: r.top + r.height / 2 }; })()`);
					for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
				} else await press('a');
				// Content arrives, the reading place puts it back, and the conversation is read on.
				await evaluate(`(${ARRIVE})()`);
				await settle();
				await evaluate(`scrollTo(0, ${3200 + 406})`);
				await settle();
				if (focus === 'inside') await evaluate(`[...document.querySelectorAll('.history li.said button.copy')].find((element) => { const r = element.getBoundingClientRect(); return r.top > 120 && r.bottom < innerHeight - 200; }).focus({ preventScroll: true })`);
				else await evaluate(`document.activeElement.blur()`);
				await settle();
				const from = await evaluate<number>(`(() => { window.mark = [...document.querySelectorAll('.history li:not(.arrived)')].find((card) => card.getBoundingClientRect().bottom > 300); return mark.getBoundingClientRect().top; })()`);
				await press('PageDown');
				const moved = await readOn(from, 'PageDown');
				expect({ off: Math.abs(moved - whole) <= 2 ? 0 : moved - whole }).toEqual({ off: 0 });
				// What is kept from here on is what is read now: more content above moves nothing.
				const kept = await markTop();
				await evaluate(`(${ARRIVE})()`);
				await settle();
				expect(Math.abs((await markTop()) - kept)).toBeLessThanOrEqual(1);
			}, 30_000);
		}
	}

	for (const key of ['PageDown', 'PageUp'] as const) {
		// Nothing is answered here, so this shows nothing about a card the conversation keeps in place
		// after an answer: that is not tested.
		test(`${key} from a question card's choice, nothing answered, moves by the rule's distance (not about a card kept in place)`, async () => {
			const choice = `document.querySelector('.history input[type=radio]')`;
			await visit(390, choosing);
			await tab.until(`!!${choice}`, 'the question card');
			await settle();
			await evaluate(`scrollBy(0, ${choice}.getBoundingClientRect().top - 400)`);
			await settle();
			await evaluate(`${choice}.focus({ preventScroll: true })`);
			await settle();
			const seen = await look(key);
			const from = await evaluate<number>(`${choice}.getBoundingClientRect().top`);
			expect(Math.abs(from - 400)).toBeLessThanOrEqual(1);
			expect(await evaluate<boolean>(`document.activeElement === ${choice}`)).toBe(true);
			expect(seen.room).toBeGreaterThan(seen.V);
			await watch();
			await press(key);
			const moved = (from - (await evaluate<number>(`${choice}.getBoundingClientRect().top`))) * (goesDown(key) ? 1 : -1);
			record({ test: `choice ${key}`, ...seen, moved });
			expect({ off: Math.abs(moved - seen.rule) <= 2 ? 0 : moved - seen.rule }).toEqual({ off: 0 });
			// And no further than what is in sight or unread, as every press with nothing changing.
			expect(against(moved, seen, 2)).toEqual(WITHIN);
			expect((await heard()).taken).toEqual([true]);
		}, 30_000);
	}

	test('a jump made in the key’s own turn, after the board has paged, stays where it goes', async () => {
		await visit();
		for (const key of ['PageDown', 'PageUp'] as const) {
			await reading(2500, null);
			await evaluate(`addEventListener('keydown', () => { const card = document.querySelectorAll('.history li')[40]; card.scrollIntoView({ block: 'start' }); window.placed = card.getBoundingClientRect().top; }, { once: true })`);
			await press(key);
			await sleep(300);
			const off = await evaluate<number>(`document.querySelectorAll('.history li')[40].getBoundingClientRect().top - placed`);
			expect({ key, off: Math.abs(off) <= 1 ? 0 : off }).toEqual({ key, off: 0 });
		}
	}, 30_000);
});

// Text selected in the command line. Chrome pages the window from a box of text only where the end
// of the selection on the key's side (its end going down, its start going up) is at that edge of the
// text and the box cannot scroll that way, whichever way the selection was made; there the board
// pages by the rule instead. Anywhere else the box uses the key itself.
const BOX = `document.querySelector('.dock textarea')`;
const THREE = '第一行\n第二行\n第三行';
const FORTY = Array.from({ length: 40 }, (_, n) => `第${n}行`).join('\n');
type Paged = { PageDown: boolean; PageUp: boolean };
const SELECTIONS: { what: string; text: string; from: number; to: number; scrolled: 'start' | 'end' | null; paged: Paged }[] = [
	{ what: '3 lines, all selected', text: THREE, from: 0, to: THREE.length, scrolled: null, paged: { PageDown: true, PageUp: true } },
	{ what: '3 lines, the middle selected', text: THREE, from: 2, to: 7, scrolled: null, paged: { PageDown: false, PageUp: false } },
	{ what: '40 lines, selected to the end', text: FORTY, from: 100, to: FORTY.length, scrolled: 'end', paged: { PageDown: true, PageUp: false } },
	{ what: '40 lines, selected from the start', text: FORTY, from: 0, to: 50, scrolled: 'start', paged: { PageDown: false, PageUp: true } },
	{ what: '40 lines, the middle selected', text: FORTY, from: 80, to: 120, scrolled: 'start', paged: { PageDown: false, PageUp: false } }
];
type Held = { scrollY: number; box: number; from: number; to: number; direction: string; value: string; focused: boolean };
const held = () => evaluate<Held>(`(() => { const t = ${BOX}; return { scrollY, box: t.scrollTop, from: t.selectionStart, to: t.selectionEnd, direction: t.selectionDirection, value: t.value, focused: document.activeElement === t }; })()`);

/** The conversation at 2500 with `text` in the command line, which has the focus. */
async function typed(text: string) {
	await visit();
	await evaluate(`(() => { const t = ${BOX}; t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input', { bubbles: true })); t.focus({ preventScroll: true }); })()`);
	await settle();
	await evaluate('scrollTo(0, 2500)');
	await settle();
}

/** Presses `key` on the selection as it stands, and holds it to what Chrome would do with it. */
async function pressedOn(name: string, key: 'PageDown' | 'PageUp', paged: boolean) {
	const before = await held();
	expect(before.focused).toBe(true);
	expect(Math.abs(before.scrollY - 2500)).toBeLessThanOrEqual(1);
	const seen = await look(key);
	await watch();
	await press(key);
	const after = await held();
	const moved = (after.scrollY - before.scrollY) * (key === 'PageDown' ? 1 : -1);
	record({ test: name, ...seen, moved, before: { ...before, value: undefined }, after: { ...after, value: undefined } });
	expect(after.value).toBe(before.value);
	expect(after.focused).toBe(true);
	if (paged) {
		expect({ off: Math.abs(moved - seen.rule) <= 2 ? 0 : moved - seen.rule }).toEqual({ off: 0 });
		expect(against(moved, seen, 2)).toEqual(WITHIN);
		expect((await heard()).taken).toEqual([true]);
		expect([after.box, after.from, after.to, after.direction]).toEqual([before.box, before.from, before.to, before.direction]);
	} else {
		expect((await heard()).taken).toEqual([false]);
		expect(Math.abs(moved)).toBeLessThanOrEqual(1);
		// The box used the key: its caret went.
		expect(after.from).toBe(after.to);
	}
}

describe.skipIf(!CHROME)('a page key with text selected in the command line', () => {
	for (const { what, text, from, to, scrolled, paged } of SELECTIONS) {
		for (const direction of ['forward', 'backward'] as const) {
			for (const key of ['PageDown', 'PageUp'] as const) {
				const name = `${key} with ${what}, ${direction}: ${paged[key] ? 'the board pages by the rule' : 'the box uses the key'}`;
				test(name, async () => {
					await typed(text);
					await evaluate(`(() => { const t = ${BOX}; t.setSelectionRange(${from}, ${to}, '${direction}');${scrolled ? ` t.scrollTop = ${scrolled === 'start' ? 0 : 99999};` : ''} })()`);
					await settle();
					const set = await held();
					expect([set.from, set.to, set.direction]).toEqual([from, to, direction]);
					await pressedOn(name, key, paged[key]);
				}, 30_000);
			}
		}
	}

	// A selection made backward by real keys: from the end of the text, Shift+ArrowUp.
	for (const { lines, key, paged } of [
		{ lines: 3, key: 'PageDown', paged: true },
		{ lines: 3, key: 'PageUp', paged: true },
		{ lines: 1, key: 'PageDown', paged: true },
		{ lines: 1, key: 'PageUp', paged: false }
	] as const) {
		const name = `${key} after ${lines} Shift+ArrowUp from the end: ${paged ? 'the board pages by the rule' : 'the box uses the key'}`;
		test(name, async () => {
			await typed(THREE);
			await evaluate(`${BOX}.setSelectionRange(${THREE.length}, ${THREE.length})`);
			const arrow = { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, modifiers: 8 };
			for (let n = 0; n < lines; n++) {
				await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', ...arrow });
				await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...arrow });
			}
			await settle();
			const made = await held();
			expect(made.to).toBe(THREE.length);
			expect(made.direction).toBe('backward');
			// Three lines up from the end reaches the start of the text; one stops inside it.
			expect(made.from === 0).toBe(lines === 3);
			expect(made.from).toBeLessThan(made.to);
			await pressedOn(name, key, paged);
		}, 30_000);
	}
});
