// A paging press where the focus is on one of the conversation's own controls: what changed above
// what is read, and has not been put back yet when the key arrives, is put back before the press is
// measured, as it is with nothing focused (#794). Real key presses in headless Chrome over its
// DevTools protocol on the built board with fake data, with the browser's scroll anchoring off, as
// in a browser that has none: with it on, the browser itself keeps what is read in place and hides
// the difference.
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
	fixture.list([controller, asker]);
	fixture.setHelper({ output: { controllers: [controller, asker] } });
	await fixture.refresh(cookie);
	page = `?controller=${controller.session_id}`;
	asking = `?controller=${asker.session_id}`;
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
const atKey = (change: Change, nth = 1) => evaluate(`(() => { let count = 0; window.first = (event) => { if (event.type === 'keydown' && ++count === ${nth}) (${change === 'added' ? ARRIVE : LEAVE})(); }; })()`);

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
				await press(key);
				// What the rule gives from here with nothing changing: never past what is in sight.
				const whole = await readOn(alone, key);
				expect(whole).toBeGreaterThan(300);
				const from = await reading(2500, control, change === 'removed');
				await atKey(change);
				await press(key);
				const moved = await readOn(from, key);
				expect({ off: Math.abs(moved - whole) <= 2 ? 0 : moved - whole }).toEqual({ off: 0 });
			}, 30_000);
		}
	}
	for (const key of ['PageDown', 'PageUp'] as const) {
		for (const { presses, held } of [{ presses: 7, held: true }, { presses: 3, held: false }]) {
			test(`${presses} ${held ? 'repeats of a held' : 'quick'} ${key} from a button, content arriving at the third: none is lost`, async () => {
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
				const alone = await reading(at, 'button');
				for (let index = 0; index < presses; index++) await press(key);
				const whole = await readOn(alone, key);
				expect(whole).toBeGreaterThan(presses * 300);
				const from = await reading(at, 'button');
				await atKey('added', 3);
				await run();
				const moved = await readOn(from, key);
				expect({ off: Math.abs(moved - whole) <= 3 ? 0 : moved - whole }).toEqual({ off: 0 });
			}, 30_000);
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
		// Still being placed: a scroll that is no input of the user’s is undone, which only the
		// placing does.
		const kept = await evaluate<number>(`${placed}.getBoundingClientRect().top`);
		await evaluate(`scrollBy(0, 40)`);
		await sleep(150);
		expect(Math.abs((await evaluate<number>(`${placed}.getBoundingClientRect().top`)) - kept)).toBeLessThanOrEqual(1);
		const at = await evaluate<number>('scrollY');
		await press('PageUp');
		const moved = at - (await evaluate<number>('scrollY'));
		const top = await evaluate<number>(`document.querySelector('.detail .topbar').getBoundingClientRect().bottom`);
		const seen = (await evaluate<number>(`document.querySelector('.dock form.cmd').getBoundingClientRect().top`)) - top;
		expect(moved).toBeGreaterThan(Math.min(seen / 2, at) - 1);
		expect(moved).toBeLessThanOrEqual(seen + 0.5);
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
