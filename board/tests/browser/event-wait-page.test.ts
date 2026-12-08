// A controller closed for its event task (#783) in a real browser on the built board, at 1280px and
// 390px: ◇ in the 已關閉 run with its task and its question count, never 暫停通訊, on the roster, the
// folded roster and in the explanation; its page with the task's link, its question still answered
// (it reads the answer once back), its model not switched, and a message refused with its words and
// its way to 立即觸發 left on screen; its 已關閉 page with the link in place of 接回. Every command
// goes to the fakes. Frames go to LAT_BOARD_SHOTS when it is set, in both themes.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { closedForTask, ctrlClosed, pauseRecord, resumes } from '../event-away-fixture.ts';
import { call, cleanupEventBoard, eventually, injected, setup, T0, type Board } from '../event-task-fixture.ts';
import { question } from '../harness.ts';

let browser: Browser | undefined;
let tab: Tab;
afterEach(async () => {
	expect(tab?.errors ?? []).toEqual([]);
	await browser?.close();
	browser = undefined;
	await cleanupEventBoard();
});

const TASK = '蝦皮主動提醒出問題時叫醒主控，並把出錯的批次重跑一次';
const WAITING = `等待事件任務：${TASK}`;
/** The roster card's shorter line (#862); the explanation and the page keep WAITING. */
const SHORT = `等：${TASK}`;
const REASON = '要提早叫回，到該任務按「立即觸發」';
const CARD = '.people [data-controller="grp-ctrl"]';
const MARK = '.rail [data-controller="grp-ctrl"]';
const NOTE = '.cmd [data-note="event-wait"]';
const OPTIONS = [
	{ letter: 'A', label: '照建議改', impact: '', recommended: true },
	{ letter: 'B', label: '先不改', impact: '', recommended: false }
];

/** ctrl closed for its task days after its last report, with a question open; two others bound:
 *  (`records`: its answer is recorded at once, as the real panel helper does);
 *  one that waits for the user, and one closed that reported now (by the page's clock, the real one). */
async function waitingBoard(records = false) {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.1' });
	mkdirSync(join(s.board.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(s.board.dir, 'transcripts/session-ctrl.jsonl'), JSON.stringify({ kind: 'user', time: null, text: '開始' }) + '\n');
	const task = await closedForTask(s, { name: TASK });
	const ctrl = s.board.bound('shopee-chat-agent', 'grp-ctrl', { session_id: 'session-ctrl', questions: [question({ id: 'RF-24', title: '主動提醒要不要改成每小時一次', kind: 'single', options: OPTIONS, asked_at: new Date(T0).toISOString() })] });
	const asks = s.board.bound('other-project', 'rana', { session_id: 's-rana', questions: [question({ id: 'Q-1', title: '要用哪個做法' })] });
	const gone = s.board.bound('LoopAgentTeams', 'vasuno', { session_id: 's-vasuno' });
	s.board.report('session-ctrl', { tag: 'DONE', summary: '三天前的回報', hcom_name: 'grp-ctrl', workspace: ctrl.workspace, time: new Date(T0 - 3 * 86_400_000).toISOString() });
	s.board.report('s-vasuno', { tag: 'DONE', summary: '已完成', hcom_name: 'vasuno', workspace: gone.workspace, time: new Date().toISOString() });
	s.board.setHelper({ output: { controllers: [ctrl, asks, gone] }, notifyFails: 'hcom 上找不到 grp-ctrl', recordOnAnswer: records });
	ctrlClosed(s, { agents: [{ name: 'rana', session_id: 's-rana', status: 'listening' }] });
	await eventually(async () => {
		const board = await (await call(s.board, 'POST', '/api/refresh', { cookie: s.cookie })).json();
		return board.closed.agents.some((agent: { id: string }) => agent.id === 'session-ctrl') && board.controllers.length === 3;
	}, 'the three controllers and ctrl in 已關閉');
	return { s, task };
}

async function visit(s: Board, width: number, path = '/') {
	browser = await launchChrome();
	tab = browser.tab;
	const [name, value] = s.cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: s.board.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${s.board.url}${path}` });
	await tab.boardStarted();
}
async function frames(name: string) {
	for (const scheme of ['light', 'dark']) {
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
		await shot(tab, `${name}-${scheme}`);
	}
	await tab.send('Emulation.setEmulatedMedia', { features: [] });
}
const text = (selector: string) => tab.eval<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
const noSidewaysScroll = () => tab.eval<boolean>(`document.documentElement.scrollWidth <= window.innerWidth`);
/** The controllers in order on the cards (the rail has them too), each with its mark's status. */
const roster = (within = '.people') => tab.eval<string[]>(`[...document.querySelectorAll('${within} [data-controller]')].map((card) => card.dataset.controller + ' ' + card.querySelector('.mark').dataset.status)`);
/** The note lies whole inside the command line, wraps rather than being cut, and covers none of its controls. */
const NOTE_FITS = `(() => {
	const note = document.querySelector('${NOTE}');
	const box = note.getBoundingClientRect();
	const line = document.querySelector('.cmd').getBoundingClientRect();
	const field = document.querySelector('.cmd textarea').getBoundingClientRect();
	return box.left >= line.left && box.right <= line.right + 0.5 && box.bottom <= field.top + 0.5 && note.scrollWidth <= note.clientWidth + 1 && parseFloat(getComputedStyle(note).fontSize) >= 16;
})()`;

/** The card shows its whole task name as 等：<task>, inside its box, at no less than its own line's height. */
const NAME_WHOLE = `(() => {
	const phase = document.querySelector('${CARD} .phase');
	const card = document.querySelector('${CARD}').getBoundingClientRect();
	const range = document.createRange();
	range.selectNodeContents(phase);
	const box = range.getBoundingClientRect();
	return phase.innerText === '${SHORT}' && phase.scrollWidth <= phase.clientWidth + 1 && phase.scrollHeight <= phase.clientHeight + 1 && box.left >= card.left && box.right <= card.right + 0.5 && box.bottom <= card.bottom + 0.5;
})()`;

/** Type into the command line and press its send button. */
async function say(words: string) {
	await tab.eval(`document.querySelector('.cmd textarea').focus()`);
	await tab.send('Input.insertText', { text: words });
	await tab.until(`!document.querySelector('.cmd button.send').disabled`, 'the send button');
	await tab.pointerClick('.cmd button.send');
}

async function controllerPage(s: Board, width: number) {
	await tab.until(`!!document.querySelector('.profile') && !!document.querySelector('${NOTE}')`, "ctrl's page");
	expect(await text('.profile')).toContain('已關閉');
	expect(await text('.profile .phase')).toBe(WAITING);
	expect(await tab.eval(`document.body.innerText.includes('暫停通訊')`)).toBe(false);
	expect(await text('.questions')).toContain('作答');
	expect(await text('.questions')).not.toContain('不能再作答');
	expect(await text(NOTE)).toContain(REASON);
	expect(await tab.eval(NOTE_FITS)).toBe(true);
	expect(await noSidewaysScroll()).toBe(true);
	// Its model cannot be picked, and the box sends rather than wakes.
	await tab.until(`[...document.querySelectorAll('.cmd .picker .part')].every((part) => part.title.includes('等事件任務') || part.ariaDisabled === 'true' || part.disabled)`, 'the model parts blocked');
	expect(await tab.eval(`document.querySelector('.cmd button.send').innerText.includes('喚醒')`)).toBe(false);
	await frames(`event-wait-${width}-page`);

	// Refused: the words and the file stay, nothing is typed anywhere, the way to 立即觸發 is there.
	const file = join(s.board.dir, 'note.txt');
	writeFileSync(file, 'attached');
	const { root } = await tab.send('DOM.getDocument');
	const { nodeId } = await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.cmd input[type=file]' });
	await tab.send('DOM.setFileInputFiles', { nodeId, files: [file] });
	// Uploaded: a send before that is stopped on the page, for another reason.
	await tab.until(`((tray) => tray.includes('note.txt') && !tray.includes('上傳中'))(document.querySelector('.cmd .tray-slot')?.innerText ?? '')`, 'the file uploaded');
	await say('你好，先別等了');
	await tab.until(`[...document.querySelectorAll('[role="status"], [role="alert"], .toast')].some((node) => node.innerText.includes('文字還在輸入框裡'))`, 'the refusal');
	expect(await tab.eval(`document.querySelector('.cmd textarea').value`)).toBe('你好，先別等了');
	expect(await text('.cmd .tray-slot')).toContain('note.txt');
	expect(injected()).toEqual([]);
	expect(resumes(s.board)).toEqual([]);
	await frames(`event-wait-${width}-refused`);
}

/** Answer the question on its card in the conversation. */
async function answerQuestion(width: number) {
	await tab.pointerClick('.questions .question');
	await tab.until(`!!document.querySelector('.content[data-kind="question"] form.answer')`, 'the question card');
	await tab.eval(`document.querySelector('.content[data-kind="question"] input[type="radio"]').click()`);
	await tab.until(`!document.querySelector('.content[data-kind="question"] form.answer button.primary').disabled`, '送出答覆');
	await tab.eval(`document.querySelector('.content[data-kind="question"] form.answer button.primary').click()`);
	await tab.until(`(document.querySelector('.content[data-kind="question"]')?.innerText ?? '').includes('它回來後才會讀到')`, 'when it is read');
	const card = await text('.content[data-kind="question"]');
	expect(card).not.toContain('主控已記錄');
	expect(card).not.toContain('通知主控失敗');
	expect(card).not.toContain('重新通知');
	expect(await text('.questions')).not.toContain('通知主控失敗');
	await tab.eval(`document.querySelector('.content[data-kind="question"] .state').scrollIntoView({ block: 'center' })`);
	await frames(`event-wait-${width}-answered`);
}

async function toTask(selector: string) {
	await tab.pointerClick(selector);
	await tab.until(`!!document.querySelector('[data-event-task] [data-action="trigger"]')`, 'the event task with 立即觸發');
}

test.skipIf(!CHROME)(
	'1280px: ◇ among the closed ones on the roster, the folded roster and in the explanation; its page, a refused message, the answer, the link to 立即觸發, and its 已關閉 page without 接回',
	async () => {
		const { s, task } = await waitingBoard();
		await visit(s, 1280);
		await tab.until(`document.querySelectorAll('.people [data-controller]').length === 3`, 'the roster');
		expect((await roster())[0]).toBe('rana waiting');
		expect((await roster()).slice(1).sort()).toEqual(['grp-ctrl closed', 'vasuno closed']);
		expect(await text(`${CARD} .phase`)).toBe(SHORT);
		expect(await tab.eval(NAME_WHOLE)).toBe(true);
		expect(await text(`${CARD} .badge`)).toBe('1');
		expect(await text(CARD)).not.toContain('暫停通訊');
		const card = await tab.eval<{ x: number; y: number }>(`(() => { const box = document.querySelector('${CARD}').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...card });
		await tab.until(`(document.querySelector('[id^="roster-tip-"]')?.innerText ?? '').includes('${WAITING}')`, 'the explanation');
		const tip = await text('[id^="roster-tip-"]');
		expect(tip).toContain(`已關閉・${WAITING}`);
		expect(tip).toContain('待決 1 題');
		expect(tip).not.toContain('暫停通訊');
		await frames('event-wait-1280-roster-explained');
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 500 });

		await tab.pointerClick('[aria-label="收起主控名冊"]');
		await tab.until(`document.querySelector('${MARK}')?.checkVisibility()`, 'the folded roster');
		expect(await tab.eval(`document.querySelector('${MARK}').ariaLabel`)).toBe(`shopee-chat-agent @ctrl：已關閉，${WAITING}，待決 1 題`);
		expect(await roster('.rail')).toContain('grp-ctrl closed');
		expect(await text(`${MARK} .count`)).toBe('1');
		await frames('event-wait-1280-rail');
		await tab.pointerClick('[aria-label="展開主控名冊"]');
		await tab.until(`document.querySelector('${CARD}')?.checkVisibility()`, 'the roster again');

		await tab.pointerClick(CARD);
		await controllerPage(s, 1280);
		await answerQuestion(1280);
		expect(pauseRecord(s.board)).toMatchObject({ reason: 'event-task', task_id: task });
		await toTask(`${NOTE} a`);
		await frames('event-wait-1280-task');

		// Its 已關閉 page: the link in place of 接回, and nothing to type into.
		await tab.send('Page.navigate', { url: `${s.board.url}/?agent=session-ctrl` });
		await tab.boardStarted();
		await tab.until(`!!document.querySelector('[data-closed-agent="session-ctrl"]') && !!document.querySelector('.controls [data-note="event-wait"]')`, 'its 已關閉 page');
		expect(await tab.eval(`!!document.querySelector('[data-action="resume"]')`)).toBe(false);
		expect(await tab.eval(`document.querySelector('.cmd textarea').disabled`)).toBe(true);
		expect(await text('.controls [data-note="event-wait"]')).toContain(REASON);
		await frames('event-wait-1280-closed-page');
		await toTask('.controls [data-note="event-wait"] a');

		// Deleted: an ordinary closed controller again, older than a day, kept apart; its questions go.
		expect((await call(s.board, 'DELETE', `/api/automation/${task}`, { cookie: s.cookie })).status).toBe(204);
		await tab.until(`!document.querySelector('${CARD}')`, 'ctrl off the list of closed ones');
	},
	TEST_MS * 2
);

test.skipIf(!CHROME)(
	'390px: ◇ on the phone roster; its page, a refused message, the answer and the link to 立即觸發, nothing cut off or scrolled sideways',
	async () => {
		const { s, task } = await waitingBoard(true);
		await visit(s, 390);
		await tab.until(`document.querySelectorAll('.people [data-controller]').length === 3`, 'the roster');
		expect((await roster()).slice(1).sort()).toEqual(['grp-ctrl closed', 'vasuno closed']);
		await tab.eval(`document.querySelector('${CARD}').scrollIntoView({ block: 'nearest', inline: 'center' })`);
		expect(await tab.eval(NAME_WHOLE)).toBe(true);
		expect(await text(CARD)).not.toContain('暫停通訊');
		expect(await text(`${CARD} .badge`)).toBe('1');
		expect(await noSidewaysScroll()).toBe(true);
		await frames('event-wait-390-roster');
		await tab.eval(`document.querySelector('${CARD}').click()`);
		await controllerPage(s, 390);
		// The link is a finger's size.
		expect(await tab.eval<number>(`document.querySelector('${NOTE} a').getBoundingClientRect().height`)).toBeGreaterThanOrEqual(44);
		await answerQuestion(390);
		await toTask(`${NOTE} a`);
		await frames('event-wait-390-task');

		// Read again from the board, the recorded answer still says so, until its controller is back.
		const CARD_TEXT = `(document.querySelector('.content[data-content="q:session-ctrl:RF-24"]')?.innerText ?? '')`;
		await tab.send('Page.navigate', { url: `${s.board.url}/?item=${encodeURIComponent('q:session-ctrl:RF-24')}` });
		await tab.boardStarted();
		await tab.until(`${CARD_TEXT}.includes('已回答') && ${CARD_TEXT}.includes('它回來後才會讀到')`, 'the recorded answer, read on return');
		await tab.eval(`document.querySelector('.content[data-content="q:session-ctrl:RF-24"] .state').scrollIntoView({ block: 'center' })`);
		await frames('event-wait-390-recorded');
		expect((await call(s.board, 'POST', `/api/automation/${task}/trigger`, { cookie: s.cookie })).status).toBe(202);
		await tab.until(`${CARD_TEXT}.includes('已回答') && !${CARD_TEXT}.includes('它回來後才會讀到')`, 'the line gone once it is back');
	},
	TEST_MS * 2
);
