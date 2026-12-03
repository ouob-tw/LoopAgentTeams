// Page Up, Page Down, Space and Shift+Space where the command line or a sticky bar covers what
// scrolls: one press never skips a line (#794). Real key presses in headless Chrome over its
// DevTools protocol on the built board with fake data.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sleep, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let page = '';

const KEYS = {
	PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
	PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
	Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
	'Shift+Space': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ', modifiers: 8 }
};
type Key = keyof typeof KEYS;
const ALL = Object.keys(KEYS) as Key[];

const LINE = '.dock textarea';
/** The long report's row in the inbox. */
const ROW = `[...document.querySelectorAll('.inbox button')].find((button) => button.innerText.includes('長回報'))`;
const evaluate = <T>(expression: string) => tab.eval<T>(expression);

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture({ env: { LAT_BOARD_PD_SECONDS: '1' } });
	fixture.setClock(Date.parse('2026-10-20T02:00:00.000Z'));
	cookie = await fixture.login('page-keys');
	const controller = fixture.bound('paging', 'rana');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const said = (n: number) => JSON.stringify({ kind: 'assistant', time: new Date(Date.parse('2026-10-20T01:00:00Z') + n * 1000).toISOString(), text: Array.from({ length: 6 }, (_, i) => `第 ${n}-${i} 行內容。`).join('\n\n') });
	writeFileSync(join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`), Array.from({ length: 30 }, (_, n) => said(n)).join('\n') + '\n');
	fixture.report(controller.session_id, { tag: 'DONE', summary: '長回報', message: Array.from({ length: 80 }, (_, i) => `回報第 ${i} 行。`).join('\n\n'), hcom_name: 'rana', workspace: controller.workspace });
	fixture.list([controller]);
	await fixture.refresh(cookie);
	page = `?controller=${controller.session_id}`;
	browser = await launchChrome();
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

async function visit(width: number, height: number, search = page) {
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.navigate(`${fixture.url}/${search}`);
	await tab.boardStarted();
	await tab.until(`document.querySelectorAll('.history li p').length > 20 && !!document.querySelector('${LINE}')`, 'the conversation and the command line');
}

/** Waits until nothing that scrolls here has moved for a while: paging is animated. */
async function settle() {
	let last = '';
	for (let same = 0, tries = 0; same < 6; tries++) {
		if (tries > 150) throw new Error('the page kept scrolling');
		await sleep(50);
		const now = await evaluate<string>(`[scrollY, ...[...document.querySelectorAll('.roster, .detail')].map((box) => box.scrollTop)].join()`);
		same = now === last ? same + 1 : 0;
		last = now;
	}
}
async function press(key: Key) {
	await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', ...KEYS[key] });
	await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[key], text: undefined });
	await settle();
}

type Look = { at: number; seen: number; full: number[]; down: number[]; up: number[] };
/** The conversation's text lines wholly in sight, as places in what scrolls: below every bar at
 *  the top and above the command line on a narrow screen, inside the column on a wide one. */
const CONVERSATION = `(() => {
	const narrow = innerWidth <= 760;
	const detail = document.querySelector('.detail');
	const at = narrow ? scrollY : detail.scrollTop;
	const shown = (selector) => [...document.querySelectorAll(selector)].filter((element) => element.getClientRects().length).map((element) => element.getBoundingClientRect());
	const column = detail.getBoundingClientRect();
	const top = narrow ? Math.max(0, ...shown('.test-band, .detail .topbar, .pd-banner').map((r) => r.bottom)) : column.top;
	// The command line's own controls: its box, or the round button it is folded into.
	const bottom = narrow ? Math.min(innerHeight, ...shown('.dock form.cmd, .dock button.reopen').map((r) => r.top)) : column.bottom;
	const full = [...detail.querySelectorAll('.history li p')].flatMap((p) => {
		const range = document.createRange();
		range.selectNodeContents(p);
		return [...range.getClientRects()].filter((r) => r.top >= top - 0.5 && r.bottom <= bottom + 0.5).map((r) => Math.round(r.top + at));
	}).sort((a, b) => a - b);
	return { at, seen: bottom - top, full };
})()`;

/** One press of `key` from the middle of the conversation: the line at the edge it pages away from
 *  stays wholly in sight, and the press still moves by most of what is in sight. */
async function pages(key: Key) {
	// A wide screen's keys scroll the column the focus is in; a narrow one's, the page.
	await evaluate(`(() => { const column = document.querySelector('.detail'); document.activeElement.blur(); if (innerWidth <= 760) return scrollTo(0, 1500); column.focus({ preventScroll: true }); column.scrollTop = 1500; })()`);
	await settle();
	const before = await evaluate<Look>(CONVERSATION);
	expect(before.full.length).toBeGreaterThan(3);
	await press(key);
	const after = await evaluate<Look>(CONVERSATION);
	const down = key === 'PageDown' || key === 'Space';
	const edge = down ? before.full.at(-1)! : before.full[0];
	expect({ key, edge, kept: after.full.includes(edge) }).toEqual({ key, edge, kept: true });
	expect((after.at - before.at) * (down ? 1 : -1)).toBeGreaterThan(before.seen * 0.7);
}

async function type(text: string) {
	await evaluate(`(() => { const box = document.querySelector('${LINE}'); box.focus(); box.select(); })()`);
	await tab.send('Input.insertText', { text });
}
const dockHeight = () => evaluate<number>(`document.querySelector('.dock').getBoundingClientRect().height`);

for (const [width, height] of [[390, 844], [760, 700]]) {
	test.skipIf(!CHROME)(`${width}px: no line is skipped under the command line, as it grows after the page loaded and as it is folded`, async () => {
		await visit(width, height);
		await type('');
		for (const key of ALL) await pages(key);
		await shot(tab, `page-keys-${width}`);

		const short = await dockHeight();
		await type(Array.from({ length: 6 }, (_, line) => `第 ${line} 行`).join('\n'));
		const file = join(fixture.dir, 'note.txt');
		writeFileSync(file, '附件');
		const { root } = await tab.send('DOM.getDocument');
		const { nodeId } = await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.dock input[type=file]' });
		await tab.send('DOM.setFileInputFiles', { nodeId, files: [file] });
		await tab.until(`document.querySelector('.dock').innerText.includes('note.txt')`, 'the attachment');
		expect(await dockHeight()).toBeGreaterThan(short + 100);
		for (const key of ALL) await pages(key);

		await evaluate(`document.querySelector('.dock .hide').click()`);
		await tab.until(`!!document.querySelector('.dock button.reopen')?.getClientRects().length`, 'the command line folded');
		for (const key of ALL) await pages(key);
		await evaluate(`localStorage.clear()`);
	});
}

test.skipIf(!CHROME)('a window the command line covers altogether still pages', async () => {
	await visit(390, 300);
	await type(Array.from({ length: 12 }, () => '行').join('\n'));
	expect(await dockHeight()).toBeGreaterThan(250);
	for (const key of ALL) {
		await evaluate(`document.activeElement.blur(); scrollTo(0, 1500)`);
		await settle();
		await press(key);
		const moved = (await evaluate<number>('scrollY')) - 1500;
		expect(moved * (key === 'PageDown' || key === 'Space' ? 1 : -1)).toBeGreaterThan(150);
	}
	await evaluate(`localStorage.clear()`);
});

test.skipIf(!CHROME)('with little in sight and the line read last high up, a press moves by half of it', async () => {
	await visit(390, 844);
	await type(Array.from({ length: 6 }, () => '行').join('\n'));
	const covered = await evaluate<number>(`document.querySelector('.detail .topbar').getBoundingClientRect().bottom + document.querySelector('.dock').getBoundingClientRect().height`);
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: Math.ceil(covered) + 44, deviceScaleFactor: 1, mobile: true });
	// A line just in sight at the top: keeping it would hardly move the page.
	await evaluate(`(() => {
		document.activeElement.blur();
		const top = document.querySelector('.detail .topbar').getBoundingClientRect().bottom;
		scrollTo(0, 1500);
		const line = [...document.querySelectorAll('.history li p')].find((p) => p.textContent.endsWith('-2 行內容。') && p.getBoundingClientRect().top > top);
		scrollBy(0, line.getBoundingClientRect().top - top - 2);
	})()`);
	await settle();
	const before = await evaluate<Look>(CONVERSATION);
	// That line alone is wholly in sight, at the very top.
	expect(before.full.length).toBe(1);
	await press('PageDown');
	expect(Math.abs((await evaluate<number>('scrollY')) - before.at - before.seen / 2)).toBeLessThanOrEqual(1);
	await evaluate(`localStorage.clear()`);
});

test.skipIf(!CHROME)('lines of table cells side by side are separate lines, though they overlap', async () => {
	await visit(390, 844);
	// So little in sight that a line near the bottom edge shortens the move.
	const covered = await evaluate<number>(`document.querySelector('.detail .topbar').getBoundingClientRect().bottom + document.querySelector('.dock').getBoundingClientRect().height`);
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: Math.ceil(covered) + 200, deviceScaleFactor: 1, mobile: true });
	// A label in the middle of two lines beside it, the second of which is cut by the command line.
	await evaluate(`(() => {
		document.activeElement.blur();
		const table = document.createElement('table');
		table.style.cssText = 'border-collapse:collapse;line-height:24px';
		table.innerHTML = '<tr><td id="label" style="vertical-align:middle;padding:0 1rem 0 0">二</td><td style="padding:0"><div>甲甲甲</div><div id="cut">乙乙乙</div></td></tr>';
		document.querySelectorAll('.history li')[12].append(table);
		scrollTo(0, 1500);
		const bottom = document.querySelector('.dock form.cmd').getBoundingClientRect().top;
		scrollBy(0, document.getElementById('cut').getBoundingClientRect().bottom - bottom - 4);
	})()`);
	await settle();
	const { at, label, seen } = await evaluate<{ at: number; label: number; seen: number }>(`(() => {
		const range = document.createRange();
		range.selectNodeContents(document.getElementById('label'));
		const top = document.querySelector('.detail .topbar').getBoundingClientRect().bottom;
		return { at: scrollY, label: range.getClientRects()[0].top - top, seen: document.querySelector('.dock form.cmd').getBoundingClientRect().top - top };
	})()`);
	expect(label).toBeGreaterThan(seen / 2);
	expect(label).toBeLessThan(seen * 0.875);
	await press('PageDown');
	// The label's line is the last one wholly in sight: it goes to the top and no further.
	expect(Math.abs((await evaluate<number>('scrollY')) - at - label)).toBeLessThanOrEqual(1);
	await evaluate(`localStorage.clear()`);
});

test.skipIf(!CHROME)('a badge set in a line is part of that line, kept whole with it', async () => {
	await visit(390, 844);
	const covered = await evaluate<number>(`document.querySelector('.detail .topbar').getBoundingClientRect().bottom + document.querySelector('.dock').getBoundingClientRect().height`);
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: Math.ceil(covered) + 200, deviceScaleFactor: 1, mobile: true });
	// A small badge leading a larger title, the title's line the last one wholly in sight.
	await evaluate(`(() => {
		document.activeElement.blur();
		const block = document.createElement('div');
		block.innerHTML = '<div id="titled" style="font-size:24px;line-height:36px"><span style="display:inline-block;font-size:10px;line-height:12px">標</span> 標題</div><div style="height:30px;line-height:30px">下一行</div>';
		document.querySelectorAll('.history li')[12].append(block);
		scrollTo(0, 1500);
		const bottom = document.querySelector('.dock form.cmd').getBoundingClientRect().top;
		scrollBy(0, block.getBoundingClientRect().bottom - bottom - 8);
	})()`);
	await settle();
	const { at, title, seen } = await evaluate<{ at: number; title: number; seen: number }>(`(() => {
		const top = document.querySelector('.detail .topbar').getBoundingClientRect().bottom;
		const range = document.createRange();
		range.selectNodeContents(document.getElementById('titled'));
		return { at: scrollY, title: Math.min(...[...range.getClientRects()].map((r) => r.top)) - top, seen: document.querySelector('.dock form.cmd').getBoundingClientRect().top - top };
	})()`);
	expect(title).toBeGreaterThan(seen / 2);
	expect(title).toBeLessThan(seen * 0.875);
	await press('PageDown');
	expect(Math.abs((await evaluate<number>('scrollY')) - at - title)).toBeLessThanOrEqual(1);
	await evaluate(`localStorage.clear()`);
});

test.skipIf(!CHROME)('content arriving above during a press, which the reading place makes up for, leaves the press its whole length', async () => {
	await visit(390, 844);
	// The conversation's cards come and go above what is read while the press scrolls.
	for (const key of ['PageDown', 'PageUp'] as const) {
		const start = async () => {
			await evaluate(`(() => { document.querySelectorAll('.arrived').forEach((card) => card.remove()); document.activeElement.blur(); scrollTo(0, 2500); })()`);
			await settle();
			return evaluate<number>(`(() => { window.mark = [...document.querySelectorAll('.history li')].find((card) => card.getBoundingClientRect().bottom > 300); return mark.getBoundingClientRect().top; })()`);
		};
		const over = async (from: number) => (from - (await evaluate<number>('mark.getBoundingClientRect().top'))) * (key === 'PageDown' ? 1 : -1);
		const undisturbed = await start();
		await press(key);
		const whole = await over(undisturbed);
		expect(whole).toBeGreaterThan(300);
		for (const after of [20, 70]) {
			const from = await start();
			await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', ...KEYS[key] });
			await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[key] });
			await sleep(after);
			await evaluate(`(() => { const card = document.createElement('li'); card.className = 'arrived'; card.style.height = '400px'; card.textContent = '新訊息'; document.querySelector('.history ol').prepend(card); })()`);
			await settle();
			expect({ key, after, off: Math.abs((await over(from)) - whole) <= 2 ? 0 : (await over(from)) - whole }).toEqual({ key, after, off: 0 });
		}
	}
});

test.skipIf(!CHROME)('a card that is one button is read line by line; a control with no text is a whole', async () => {
	await visit(390, 844);
	const covered = await evaluate<number>(`document.querySelector('.detail .topbar').getBoundingClientRect().bottom + document.querySelector('.dock').getBoundingClientRect().height`);
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: Math.ceil(covered) + 300, deviceScaleFactor: 1, mobile: true });
	const distances: number[] = [];
	for (const withText of [true, false]) {
		// A tall button reaching under the command line from just below the middle of what is in sight.
		await evaluate(`(() => {
			document.getElementById('card')?.remove();
			document.activeElement.blur();
			const card = document.createElement('button');
			card.id = 'card';
			card.style.cssText = 'display:block;width:100%;height:150px;padding:0;border:0;line-height:30px;text-align:left;vertical-align:top';
			card.innerHTML = ${withText} ? '<div>一</div><div>二</div><div>三</div><div>四</div><div>五</div>' : '';
			document.querySelectorAll('.history li')[12].append(card);
			scrollTo(0, 1500);
			const top = document.querySelector('.detail .topbar').getBoundingClientRect().bottom;
			scrollBy(0, card.getBoundingClientRect().top - top - 200);
		})()`);
		await settle();
		const at = await evaluate<number>('scrollY');
		await press('PageDown');
		const moved = (await evaluate<number>('scrollY')) - at;
		distances.push(moved);
	}
	// With text, the lines wholly in sight reach 290 px down and the last of them is kept; without, the
	// press goes no further than where the button starts, 200 px down.
	expect(distances[0]).toBeGreaterThan(230);
	expect(distances[1]).toBeLessThanOrEqual(201);
	await evaluate(`localStorage.clear()`);
});

test.skipIf(!CHROME)('an empty table cell, a separator or another box with nothing to read does not hold a press back', async () => {
	await visit(390, 844);
	const covered = await evaluate<number>(`document.querySelector('.detail .topbar').getBoundingClientRect().bottom + document.querySelector('.dock').getBoundingClientRect().height`);
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: Math.ceil(covered) + 300, deviceScaleFactor: 1, mobile: true });
	const lines = Array.from({ length: 8 }, (_, index) => `<div>第 ${index} 行</div>`).join('');
	// Each starts (paging down; ends, paging up) 110 px from the edge the press leaves behind, under half
	// of the 300 in sight, and reaches past the other edge or near it, a line of text on both sides.
	const boxes = {
		'a row with an empty cell beside a tall one': `<table style="border-collapse:collapse"><tr><td style="padding:0">${lines}</td><td style="border:1px solid;width:5em"></td></tr></table>`,
		'a row of empty cells': '<table style="border-collapse:collapse;width:100%"><tr><td style="border:1px solid;height:250px"></td></tr></table>',
		'a separator': '<hr style="height:250px;margin:0;border:1px solid">',
		'a painted bar': '<div style="height:250px;background:gray"></div>'
	};
	for (const [what, html] of Object.entries(boxes)) {
		for (const key of ['PageDown', 'PageUp'] as const) {
			await evaluate(`(() => {
				document.getElementById('empty')?.remove();
				document.activeElement.blur();
				const block = document.createElement('div');
				block.id = 'empty';
				block.style.lineHeight = '31px';
				block.innerHTML = ${JSON.stringify(`<div>之前一行</div>${html}<div>之後一行</div>`)};
				document.querySelectorAll('.history li')[12].append(block);
				scrollTo(0, 1500);
				const box = block.children[1].getBoundingClientRect();
				const top = document.querySelector('.detail .topbar').getBoundingClientRect().bottom;
				scrollBy(0, ${key === 'PageDown'} ? box.top - top - 110 : box.bottom - (document.querySelector('.dock form.cmd').getBoundingClientRect().top - 110));
			})()`);
			await settle();
			const at = await evaluate<number>('scrollY');
			await press(key);
			const moved = Math.abs((await evaluate<number>('scrollY')) - at);
			// Half of what is in sight at least; with lines to read beside the empty cell, up to the last of them.
			expect({ what, key, moved: moved >= (what.includes('tall') ? 230 : 149) ? 'enough' : moved }).toEqual({ what, key, moved: 'enough' });
		}
	}
	await evaluate(`localStorage.clear()`);
});

/** A 400 px card at the top of the conversation: the reading place makes up for it a moment later. */
const ARRIVE = `() => { const card = document.createElement('li'); card.className = 'arrived'; card.style.height = '400px'; card.textContent = '新訊息'; document.querySelector('.history ol').prepend(card); }`;
/** The conversation at `at`, without the cards added before, `mark` the card read there; its place on screen. */
async function reading(at: number): Promise<number> {
	await evaluate(`(() => { document.querySelectorAll('.arrived').forEach((card) => card.remove()); document.activeElement.blur(); })()`);
	await settle();
	await evaluate(`scrollTo(0, ${at})`);
	await settle();
	expect(Math.abs((await evaluate<number>('scrollY')) - at)).toBeLessThanOrEqual(1);
	return evaluate<number>(`(() => { window.mark = [...document.querySelectorAll('.history li')].find((card) => card.getBoundingClientRect().bottom > 300); return mark.getBoundingClientRect().top; })()`);
}
/** How far what was read has moved that way since. */
const readOn = async (from: number, key: 'PageDown' | 'PageUp') => (from - (await evaluate<number>('mark.getBoundingClientRect().top'))) * (key === 'PageDown' ? 1 : -1);

test.skipIf(!CHROME)('content changed above in the same turn as the key, before the reading place has put it back, leaves the press its whole length', async () => {
	await visit(390, 844);
	for (const key of ['PageDown', 'PageUp'] as const) {
		const undisturbed = await reading(2500);
		await press(key);
		const whole = await readOn(undisturbed, key);
		expect(whole).toBeGreaterThan(300);
		for (const change of ['added', 'removed'] as const) {
			// Before the board takes the key, and after it has scrolled.
			for (const capture of [true, false]) {
				await reading(2500);
				if (change === 'removed') await evaluate(`(${ARRIVE})()`);
				await settle();
				const from = await evaluate<number>(`(() => { window.mark = [...document.querySelectorAll('.history li:not(.arrived)')].find((card) => card.getBoundingClientRect().bottom > 300); return mark.getBoundingClientRect().top; })()`);
				const act = change === 'added' ? ARRIVE : `() => document.querySelector('.arrived').remove()`;
				await evaluate(`addEventListener('keydown', ${act}, { once: true, capture: ${capture} })`);
				await press(key);
				const moved = await readOn(from, key);
				expect({ key, change, capture, off: Math.abs(moved - whole) <= 2 ? 0 : moved - whole }).toEqual({ key, change, capture, off: 0 });
			}
		}
	}
});

test.skipIf(!CHROME)('where the browser keeps nothing in place, what the reading place still has to put back is put back before the press is measured', async () => {
	await visit(390, 844);
	// As in a browser without scroll anchoring: content arriving above stays pushed down until the
	// reading place moves it back, which at the key's own turn it has not done yet.
	await evaluate(`document.documentElement.style.overflowAnchor = 'none'`);
	for (const key of ['PageDown', 'PageUp'] as const) {
		const undisturbed = await reading(2500);
		await press(key);
		const whole = await readOn(undisturbed, key);
		expect(whole).toBeGreaterThan(300);
		const from = await reading(2500);
		await evaluate(`addEventListener('keydown', ${ARRIVE}, { once: true, capture: true })`);
		await press(key);
		const moved = await readOn(from, key);
		expect({ key, off: Math.abs(moved - whole) <= 2 ? 0 : moved - whole }).toEqual({ key, off: 0 });
	}
});

test.skipIf(!CHROME)('content arriving during a held key or quick presses loses none of them', async () => {
	await visit(390, 844);
	const height = await evaluate<number>('document.documentElement.scrollHeight - innerHeight');
	for (const key of ['PageDown', 'PageUp'] as const) {
		for (const { presses, held } of [{ presses: 7, held: true }, { presses: 3, held: false }]) {
			const at = key === 'PageDown' ? 1200 : 6500;
			expect(height).toBeGreaterThan(6500);
			// The same presses, each let end.
			const alone = await reading(at);
			for (let index = 0; index < presses; index++) await press(key);
			const whole = await readOn(alone, key);
			expect(whole).toBeGreaterThan(presses * 300);
			const from = await reading(at);
			// The card arrives as the third key goes down, before anything else hears of it.
			await evaluate(`(() => { let count = 0; const third = () => { if (++count === 3) { (${ARRIVE})(); removeEventListener('keydown', third, true); } }; addEventListener('keydown', third, true); })()`);
			for (let index = 0; index < presses; index++) {
				await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', ...KEYS[key], autoRepeat: held && index > 0 });
				if (!held) await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[key] });
				else await sleep(33);
			}
			if (held) await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[key] });
			await settle();
			const moved = await readOn(from, key);
			expect({ key, presses, off: Math.abs(moved - whole) <= 3 ? 0 : moved - whole }).toEqual({ key, presses, off: 0 });
		}
	}
});

test.skipIf(!CHROME)('a jump during a press takes the page where it goes, and the press gives way', async () => {
	await visit(390, 844);
	for (const [key, after] of [['PageDown', 20], ['PageUp', 70]] as const) {
		await evaluate(`(() => { document.activeElement.blur(); scrollTo(0, 2500); })()`);
		await settle();
		await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', ...KEYS[key] });
		await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[key] });
		await sleep(after);
		const placed = await evaluate<number>(`(() => { const card = document.querySelectorAll('.history li')[20]; card.scrollIntoView({ block: 'start' }); return card.getBoundingClientRect().top; })()`);
		await settle();
		expect(Math.abs((await evaluate<number>(`document.querySelectorAll('.history li')[20].getBoundingClientRect().top`)) - placed)).toBeLessThanOrEqual(1);
	}
});

test.skipIf(!CHROME)('a press back before the page has moved goes back from where the first was going', async () => {
	await visit(390, 844);
	await evaluate(`document.activeElement.blur(); scrollTo(0, 0)`);
	await settle();
	for (const key of ['PageDown', 'PageDown', 'PageUp'] as const) {
		await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', ...KEYS[key] });
		await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[key] });
	}
	await settle();
	// Down twice and up once from the top: one press' worth is left.
	const left = await evaluate<number>('scrollY');
	expect(left).toBeGreaterThan(300);
	expect(left).toBeLessThan(900);
});

test.skipIf(!CHROME)('narrow: no line is skipped under the strip that hangs from the top bar', async () => {
	writeFileSync(join(fixture.dir, 'pd.json'), JSON.stringify({ pending: [{ id: 1, item: 'npm token', fields: ['password'], status: 'pending', created: 0, caller: 'codex', cwd: '/tmp', argv: ['true'], remaining: 600 }] }));
	await visit(390, 844);
	await tab.until(`!!document.querySelector('.pd button.later')`, 'the pd sheet');
	await evaluate(`document.querySelector('.pd button.later').click()`);
	await tab.until(`!!document.querySelector('.pd-banner')?.getClientRects().length`, 'the strip');
	for (const key of ALL) await pages(key);
	writeFileSync(join(fixture.dir, 'pd.json'), JSON.stringify({ pending: [] }));
	// Gone from the board too, or its sheet comes up over the next test's page.
	await tab.until(`!document.querySelector('.pd-banner')`, 'the request gone');
});

test.skipIf(!CHROME)('narrow: the copy shown while a report is found, which scrolls under the command line and the bar, skips no line', async () => {
	// The conversation never comes, so the copy stays.
	const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.EventSource = class extends EventSource { constructor(url) { super(String(url).includes('transcript') ? 'data:text/event-stream,' : url); } }` });
	try {
		await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
		await tab.navigate(`${fixture.url}/`);
		await tab.boardStarted();
		await tab.until(`!!${ROW}`, 'the report in the inbox');
		await evaluate(`${ROW}.click()`);
		await tab.until(`!!document.querySelector('.placeholder p')`, 'the copy');
		await type(Array.from({ length: 6 }, () => '行').join('\n'));
		const copy = `(() => {
			const box = document.querySelector('.placeholder');
			const top = document.querySelector('.detail .topbar').getBoundingClientRect().bottom;
			const bottom = document.querySelector('.dock form.cmd').getBoundingClientRect().top;
			return { at: box.scrollTop, seen: bottom - top, full: [...box.querySelectorAll('p')].map((p) => p.getBoundingClientRect()).filter((r) => r.top >= top - 0.5 && r.bottom <= bottom + 0.5).map((r) => Math.round(r.top + box.scrollTop)) };
		})()`;
		await evaluate(`document.activeElement.blur()`);
		await tab.pointerClick('.placeholder');
		for (const key of ['PageDown', 'PageUp'] as const) {
			await evaluate(`document.querySelector('.placeholder').scrollTop = 600`);
			await settle();
			const before = await evaluate<Look>(copy);
			await press(key);
			const after = await evaluate<Look>(copy);
			const edge = key === 'PageDown' ? before.full.at(-1)! : before.full[0];
			expect({ key, edge, kept: after.full.includes(edge) }).toEqual({ key, edge, kept: true });
			expect(Math.abs(after.at - before.at)).toBeGreaterThan(before.seen * 0.7);
		}
	} finally {
		await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
		await evaluate(`localStorage.clear()`);
	}
}, 30_000);

test.skipIf(!CHROME)('narrow: from the command line the page pages where its box has nothing to do with the key, the cursor staying', async () => {
	await visit(390, 844);
	const state = () => evaluate<[number, number]>(`[scrollY, document.querySelector('${LINE}').selectionStart]`);
	for (const text of ['', Array.from({ length: 40 }, () => '行').join('\n')]) {
		await type(text);
		// The cursor and the box at the end, then both at the start.
		for (const [key, at] of [['PageDown', text.length], ['PageUp', 0]] as const) {
			await evaluate(`(() => { const box = document.querySelector('${LINE}'); box.setSelectionRange(${at}, ${at}); box.scrollTop = ${at ? 'box.scrollHeight' : 0}; scrollTo(0, 1500); })()`);
			await settle();
			await press(key);
			const [moved, cursor] = await state();
			expect(Math.abs(moved - 1500)).toBeGreaterThan(200);
			expect(cursor).toBe(at);
		}
	}
	await evaluate(`localStorage.clear()`);
});

test.skipIf(!CHROME)('narrow: typing is as it was, and Page keys in a long text move its cursor, not the page', async () => {
	await visit(390, 844);
	await evaluate(`scrollTo(0, 1500)`);
	await type('');
	await settle();
	await press('Space');
	await press('Shift+Space');
	expect(await evaluate(`[document.querySelector('${LINE}').value, scrollY]`)).toEqual(['  ', 1500]);
	await type(Array.from({ length: 40 }, () => '行').join('\n'));
	const cursor = () => evaluate<number>(`document.querySelector('${LINE}').selectionStart`);
	const end = await cursor();
	await settle();
	await press('PageUp');
	expect(await cursor()).toBeLessThan(end);
	await press('PageDown');
	expect(await evaluate('scrollY')).toBe(1500);
	await evaluate(`localStorage.clear()`);
});

test.skipIf(!CHROME)('wide: the conversation pages as before, and the folded rail loses no mark under its buttons', async () => {
	await visit(1280, 800);
	for (const key of ALL) await pages(key);

	const many = Array.from({ length: 40 }, (_, index) => fixture.bound(`proj${index}`, `name${index}`));
	fixture.list([fixture.bound('paging', 'rana'), ...many]);
	await fixture.refresh(cookie);
	await evaluate(`localStorage.setItem('lat-board-roster-folded', '1')`);
	await visit(1280, 600);
	const rail = `(() => {
		const column = document.querySelector('.roster');
		const bottom = column.querySelector('.folded .tools').getBoundingClientRect().top;
		const top = column.getBoundingClientRect().top;
		const marks = [...column.querySelectorAll('.folded .entry')].map((mark) => mark.getBoundingClientRect());
		return { at: column.scrollTop, seen: bottom - top, down: marks.filter((r) => r.bottom > bottom + 0.5).map((r) => r.top - top), up: marks.filter((r) => r.top < top - 0.5).map((r) => bottom - r.bottom), full: [...column.querySelectorAll('.folded .entry')].map((mark) => mark.getBoundingClientRect()).filter((r) => r.top >= top - 0.5 && r.bottom <= bottom + 0.5).map((r) => Math.round(r.top + column.scrollTop)) };
	})()`;
	await tab.until(`document.querySelectorAll('.roster .folded .entry').length > 30`, 'the marks');
	for (const key of ALL) {
		await evaluate(`(() => { const column = document.querySelector('.roster'); column.querySelector('.folded .entry').focus({ preventScroll: true }); column.scrollTop = 500; })()`);
		// Space on a mark would press it: pressed beside the rail's buttons, so nothing has the focus and
		// the column keeps taking the keys.
		if (key.endsWith('Space')) {
			await evaluate(`document.activeElement.blur()`);
			const point = await evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('.roster .folded .tools').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 2 }; })()`);
			for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
			expect(await evaluate(`document.activeElement === document.body`)).toBe(true);
		}
		await settle();
		const before = await evaluate<Look>(rail);
		await press(key);
		const after = await evaluate<Look>(rail);
		const down = key === 'PageDown' || key === 'Space';
		const edge = down ? before.full.at(-1)! : before.full[0];
		expect({ key, edge, kept: after.full.includes(edge) }).toEqual({ key, edge, kept: true });
		// Marks with no text are no lines: half of what is in sight, or less up to where the first mark
		// not wholly in sight starts.
		expect(Math.abs((after.at - before.at) * (down ? 1 : -1) - Math.min(before.seen / 2, ...(down ? before.down : before.up)))).toBeLessThanOrEqual(1);
	}
	await evaluate(`localStorage.clear()`);
	expect(tab.errors).toEqual([]);
});
