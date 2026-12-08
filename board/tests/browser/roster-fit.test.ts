// The roster cards fit their marks and lines (#862), in a real browser on the built board, at 390px
// (the phone's sideways rail) and 1280px: a card with ▲, the question count, 代決 and 無人 wraps its
// marks onto a second row and cuts none of them, and a manual one with 代決 shows no blank row of marks; a controller closed for its event task reads
// 等：<task> on at most two lines ending in …; other cards' phase and duty take up to two lines;
// no line is cut in half and no card leaves a tall blank below its lines. The explanation keeps
// the whole text. Frames go to LAT_BOARD_SHOTS when it is set, in both themes.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { closedForTask, ctrlClosed } from '../event-away-fixture.ts';
import { call, cleanupEventBoard, eventually, setup, T0, type Board } from '../event-task-fixture.ts';
import { question } from '../harness.ts';

let browser: Browser | undefined;
let tab: Tab;
afterEach(async () => {
	expect(tab?.errors ?? []).toEqual([]);
	await browser?.close();
	browser = undefined;
	await cleanupEventBoard();
});

const TASK = '蝦皮主動提醒出問題時叫醒 sisu，並把出錯的批次重跑一次，再把結果整理成報告寄給使用者（第 3 次）';
const PHASE = '研究並實作 LINE 橋接器，先做收訊息再做回覆，最後把設定頁與說明文件一起補齊';
const DUTY = '讓 LINE 訊息轉進 hcom，使用者在手機上也能回覆主控的問題與待決題，並在電腦上看到同一段對話與附件';
const WAIT_CARD = '.people [data-controller="grp-ctrl"]';
const MARKS_CARD = '.people [data-controller="rana"]';

/** The unattended entry `board unattended` prints for rana: a grant in effect, one delegated decision not opened. */
const UNATTENDED = {
	status: 'ok',
	state: 'active',
	settings: Object.fromEntries(Object.entries({ mode: 'unattended', ticket_confirmation: true, assume_defaults: true, prototype_decide: true, max_hours: 12 }).map(([key, value]) => [key, { value, layer: 'controller', source: null }])),
	layer_modes: { controller: 'unattended', project: null, global: null },
	version: null,
	draft: null,
	problems: [],
	files: [],
	review: { state: 'ok', path: '/nonexistent/lat/review.md', count: 1, parked: 0, delegated: [{ id: 'LAT-AS', kind: 'assumed', title: '設定頁按鈕文字用「儲存」' }] }
};

/** nefoka's: manual again (its grant ended), one delegated decision still not opened, so 代決 but no 無人. */
const MANUAL_WITH_DELEGATED = {
	...UNATTENDED,
	session_id: 's-nefoka',
	state: 'none',
	settings: { ...UNATTENDED.settings, mode: { value: 'manual', layer: 'controller', source: null } },
	layer_modes: { controller: 'manual', project: null, global: null }
};

/** ctrl closed for a long-named event task; rana waiting with a question, a delegated decision, 無人,
 *  a long phase and a long duty; vasuno closed with a short report; nefoka waiting, manual, with 代決. */
async function board() {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.1' });
	await closedForTask(s, { name: TASK });
	const ctrl = s.board.bound('shopee-chat-agent', 'grp-ctrl', { session_id: 'session-ctrl' });
	const rana = s.board.bound('line-bridge', 'rana', { session_id: 's-rana', questions: [question({ id: 'Q-1', title: '要用哪個做法' })] });
	const gone = s.board.bound('Morari', 'vasuno', { session_id: 's-vasuno' });
	const manual = s.board.bound('obsidian-stack', 'nefoka', { session_id: 's-nefoka', questions: [question({ id: 'Q-2', title: '筆記要不要分資料夾' })] });
	s.board.report('session-ctrl', { tag: 'DONE', summary: '三天前的回報', hcom_name: 'grp-ctrl', workspace: ctrl.workspace, time: new Date(T0 - 3 * 86_400_000).toISOString() });
	s.board.report('s-rana', { tag: 'DECIDE', summary: PHASE, hcom_name: 'rana', workspace: rana.workspace, time: new Date().toISOString() });
	writeFileSync(join(s.board.reportsDir, 's-rana.duty.json'), JSON.stringify({ text: DUTY, expected: '收得到也回得了', time: new Date().toISOString() }));
	writeFileSync(join(s.board.reportsDir, 'session-ctrl.duty.json'), JSON.stringify({ text: '聊聊查訂單、卡券有貨、自動回覆', expected: '客人問得到答案', time: new Date(T0 - 4 * 86_400_000).toISOString() }));
	s.board.report('s-vasuno', { tag: 'DONE', summary: '外掛維護', hcom_name: 'vasuno', workspace: gone.workspace, time: new Date().toISOString() });
	s.board.report('s-nefoka', { tag: 'DECIDE', summary: 'Daily Stream Analysis 每日整理', hcom_name: 'nefoka', workspace: manual.workspace, time: new Date().toISOString() });
	s.board.setHelper({ output: { controllers: [ctrl, rana, gone, manual] }, unattended: { output: { unattended: [{ ...UNATTENDED, session_id: 's-rana' }, MANUAL_WITH_DELEGATED] } } });
	ctrlClosed(s, { agents: [{ name: 'rana', session_id: 's-rana', status: 'listening' }, { name: 'nefoka', session_id: 's-nefoka', status: 'listening' }] });
	await eventually(async () => {
		const read = await (await call(s.board, 'POST', '/api/refresh', { cookie: s.cookie })).json();
		return read.controllers.length === 4 && read.controllers.some((controller: { id: string; status: string }) => controller.id === 'session-ctrl' && controller.status === 'closed');
	}, 'the four controllers, ctrl closed');
	return s;
}

async function visit(s: Board, width: number) {
	browser = await launchChrome();
	tab = browser.tab;
	const [name, value] = s.cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: s.board.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${s.board.url}/` });
	await tab.boardStarted();
	await tab.until(`document.querySelectorAll('.people [data-controller]').length === 4 && !!document.querySelector('.people [data-controller="nefoka"] .delegated') && !!document.querySelector('${MARKS_CARD} .unattended') && !!document.querySelector('${MARKS_CARD} .delegated')`, 'the roster with every mark');
}

async function frames(name: string) {
	for (const scheme of ['light', 'dark']) {
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
		await shot(tab, `${name}-${scheme}`);
	}
	await tab.send('Emulation.setEmulatedMedia', { features: [] });
}

const text = (selector: string) => tab.eval<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);

interface Fit {
	/** Marks whose box reaches past the card's content box, or whose own text is cut. */
	clippedMarks: string[];
	/** Rows the marks take. */
	markRows: number;
	/** Rows of the name and marks that show nothing (only an empty box). */
	blankMarkRows: number;
	/** Each phase and duty: lines shown, whether text is hidden past them, and whether a 2-line clamp ends it in …. */
	lines: { part: string; lines: number; cut: boolean; clamp: string; overflow: string }[];
	/** A text line whose bottom is past the card's content box (cut in half). */
	halfCut: string[];
	/** From the top of its first line to the bottom of its last, in CSS px. */
	content: number;
	/** Its phase text's line height, in CSS px. */
	lineHeight: number;
}

/** How one card fits, measured in the page. */
const fit = (selector: string) =>
	tab.eval<Fit>(`(() => {
	const card = document.querySelector(${JSON.stringify(selector)});
	const box = card.getBoundingClientRect();
	const style = getComputedStyle(card);
	const inner = { left: box.left + parseFloat(style.paddingLeft) - 0.5, right: box.right - parseFloat(style.paddingRight) + 0.5, bottom: box.bottom - parseFloat(style.paddingBottom) + 0.5 };
	const marks = [...card.querySelectorAll('.who > *')].filter((node) => node.getBoundingClientRect().width > 0 && !node.classList.contains('handle'));
	const named = (node) => [...node.classList].filter((name) => !name.startsWith('svelte-')).join(' ') || node.tagName;
	const clippedMarks = marks.filter((node) => {
		const r = node.getBoundingClientRect();
		return r.left < inner.left || r.right > inner.right || node.scrollWidth > node.clientWidth + 1;
	}).map(named);
	// Marks on one row share their middle.
	const markRows = new Set(marks.map((node) => { const r = node.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2 / 4); })).size;
	const row = (node) => { const r = node.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2 / 4); };
	const boxes = [...card.querySelectorAll('.who > *')].filter((node) => node.getBoundingClientRect().width > 0);
	const showing = (node) => node.innerText.trim() !== '' || node.matches('.mark, :has(.mark)');
	const blankMarkRows = [...new Set(boxes.map(row))].filter((at) => !boxes.some((node) => row(node) === at && showing(node))).length;
	const lines = [...card.querySelectorAll('.phase, .duty')].map((node) => {
		const s = getComputedStyle(node);
		const lineHeight = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.2;
		return { part: named(node), lines: Math.round(node.clientHeight / lineHeight), cut: node.scrollHeight > node.clientHeight + 1, clamp: s.webkitLineClamp, overflow: s.overflow };
	});
	const halfCut = [...card.querySelectorAll('.project, .who, .phase, .duty')].filter((node) => node.getBoundingClientRect().bottom > inner.bottom).map(named);
	const shown = [...card.children].filter((node) => node.getBoundingClientRect().height > 0);
	const phase = card.querySelector('.phase');
	const lineHeight = parseFloat(getComputedStyle(phase).lineHeight) || parseFloat(getComputedStyle(phase).fontSize) * 1.2;
	return { clippedMarks, markRows, blankMarkRows, lines, halfCut, content: shown.at(-1).getBoundingClientRect().bottom - shown[0].getBoundingClientRect().top, lineHeight };
})()`);

/** Every card: no mark cut, no line cut in half, phase and duty within two lines, and a cut one ends in … by the clamp. */
async function everyCardFits(width: number) {
	const ids = await tab.eval<string[]>(`[...document.querySelectorAll('.people [data-controller]')].map((card) => card.dataset.controller)`);
	for (const id of ids) {
		const card = await fit(`.people [data-controller="${id}"]`);
		expect({ id, width, clippedMarks: card.clippedMarks, halfCut: card.halfCut, blankMarkRows: card.blankMarkRows }).toEqual({ id, width, clippedMarks: [], halfCut: [], blankMarkRows: 0 });
		for (const line of card.lines) {
			expect(line.lines).toBeLessThanOrEqual(2);
			if (line.cut) expect({ id, ...line }).toEqual({ id, ...line, clamp: '2', overflow: 'hidden' });
		}
	}
}

/** The card's tip on hover, with the whole text. */
async function explained(selector: string, frame?: string) {
	const at = await tab.eval<{ x: number; y: number }>(`(() => { const box = document.querySelector('${selector}').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + 12 }; })()`);
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
	await tab.until(`!!document.querySelector('[id^="roster-tip-"]')`, 'the explanation');
	const tip = await text('[id^="roster-tip-"]');
	if (frame) await frames(frame);
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 899 });
	await tab.until(`!document.querySelector('[id^="roster-tip-"]')`, 'the explanation gone');
	return tip;
}

for (const width of [390, 1280]) {
	test.skipIf(!CHROME)(
		`${width}px: every mark whole, 等：<task> on two lines with …, phase and duty up to two lines, no half-cut line or tall blank; the explanation whole`,
		async () => {
			const s = await board();
			await visit(s, width);

			// 等：<task>, two lines, cut by the clamp.
			expect(await text(`${WAIT_CARD} .phase`)).toBe(`等：${TASK}`);
			const wait = await fit(WAIT_CARD);
			expect(wait.lines[0]).toMatchObject({ part: 'phase event-wait', lines: 2, cut: true, clamp: '2' });

			// ▲, 1, 代決 1 and 無人 all whole; at 390 they take a second row.
			const marks = await fit(MARKS_CARD);
			expect(marks.clippedMarks).toEqual([]);
			expect(await text(`${MARKS_CARD} .badge`)).toBe('1');
			expect(await text(`${MARKS_CARD} .delegated`)).toBe('代決 1');
			expect(await text(`${MARKS_CARD} .unattended`)).toBe('無人');
			if (width === 390) expect(marks.markRows).toBe(2);
			// The long phase and duty use two lines each, then end in ….
			expect(marks.lines.map(({ part, lines, cut }) => ({ part, lines, cut }))).toEqual([
				{ part: 'phase', lines: 2, cut: true },
				{ part: 'duty', lines: 2, cut: true }
			]);

			await everyCardFits(width);
			await frames(`roster-fit-${width}`);
			if (width === 390) {
				// The row is as tall as its tallest card: the event-wait card, with 等：<task> on its two
				// lines, is no taller than an ordinary card with both rows of marks and two lines of
				// phase and duty, so it adds no blank below the others (before #862 it was 3 lines taller).
				const [waiting, full] = [await fit(WAIT_CARD), await fit(MARKS_CARD)];
				expect(waiting.content).toBeLessThanOrEqual(full.content + 0.5 * full.lineHeight);
				expect(await tab.eval(`document.documentElement.scrollWidth <= window.innerWidth`)).toBe(true);
				await tab.eval(`document.querySelector('${WAIT_CARD}').scrollIntoView({ block: 'nearest', inline: 'end' })`);
				await frames('roster-fit-390-waiting');
			}

			if (width === 1280) {
				expect(await explained(WAIT_CARD, 'roster-fit-1280-explained')).toContain(`等待事件任務：${TASK}`);
				const tip = await explained(MARKS_CARD);
				expect(tip).toContain(PHASE);
				expect(tip).toContain(DUTY);
			}
		},
		TEST_MS * 2
	);
}
