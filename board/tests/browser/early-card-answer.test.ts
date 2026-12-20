// A question opened while its conversation is still being read (#964): the copy of its card that
// covers the page until the card is in place is answered as the card is. What is chosen, typed
// and sent on it stays on the card that takes its place, and an answer is sent once. The page in a
// real browser, the conversation's stream held back until the test lets it go; at 1280 and at a
// 390 phone. With LAT_BOARD_SHOTS set, each state is saved there.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { question, sleep, startFixture, type Fixture } from '../harness.ts';
import { CHROME, fakeMic, holdRequests, micOf, launchChrome, shot, type Browser } from '../browser.ts';
import type { HelperController, HelperQuestion } from '../../src/lib/board/types.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
const tab = () => browser!.tab;

/** The conversation's stream opened only once `releaseStream()` is called; answers sent are counted. */
const HOLD_STREAM = `(() => {
	let go;
	const held = new Promise((resolve) => (go = resolve));
	window.releaseStream = () => go();
	const Real = window.EventSource;
	window.EventSource = function (url, options) {
		if (!String(url).includes('/api/transcript/events')) return new Real(url, options);
		const stand = new EventTarget();
		const listeners = [];
		const add = stand.addEventListener.bind(stand);
		stand.addEventListener = (...args) => (listeners.push(args), add(...args));
		let real;
		stand.close = () => real?.close();
		held.then(() => {
			real = new Real(url, options);
			for (const key of ['onmessage', 'onerror', 'onopen']) if (stand[key]) real[key] = stand[key];
			for (const args of listeners) real.addEventListener(...args);
		});
		return stand;
	};
	window.sentAnswers = 0;
	const fetch = window.fetch;
	window.fetch = (input, init) => {
		if (String(input).endsWith('/api/answers')) window.sentAnswers++;
		return fetch(input, init);
	};
})()`;

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	fixture.setClock(Date.parse('2026-10-20T02:00:00.000Z'));
	cookie = await fixture.login('early-card');
	browser = await launchChrome({ scripts: [HOLD_STREAM] });
	const [name, value] = cookie.split('=');
	await tab().send('Network.setCookie', { name, value, url: fixture.url });
}, 60_000);
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

const ASKED_AT = '2026-10-20T01:00:00.000Z';
const MESSAGE = '請決定。\n\nDECIDE: Q-1 r1 · 匯出檔要用哪一種格式';
const OPTIONS = [
	{ letter: 'A', label: '試算表', impact: '可以直接用 Excel 開啟。', recommended: true },
	{ letter: 'B', label: '純文字', impact: '檔案較小，其他程式也能讀。', recommended: false }
];
const COPY = '.placeholder';
const REAL = '.history';
const option = (at: number) => `li:nth-child(${at}) input[type=radio]`;
const SEND = 'form.answer button.primary';
const NOTE = 'form.answer textarea';

/** Q-1 opened from the inbox, its conversation not read yet: the copy alone shows it. */
async function open(project: string, width: number) {
	const asked = question({ id: 'Q-1', title: '匯出檔要用哪一種格式', kind: 'single', options: OPTIONS, asked_at: ASKED_AT });
	const controller = fixture.bound(project, 'rana', { questions: [asked] });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const said = (text: string, time: string) => JSON.stringify({ kind: 'assistant', time, text }) + '\n';
	writeFileSync(join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`), said('先前的進度。', '2026-10-20T00:50:00.000Z') + said(MESSAGE, '2026-10-20T01:00:30.000Z'));
	fixture.report(controller.session_id, { tag: 'DECIDE', summary: '等你決定', message: MESSAGE, hcom_name: 'rana', workspace: controller.workspace, time: '2026-10-20T01:00:31.000Z' });
	fixture.setHelper({ output: { controllers: [controller] } });
	await fixture.refresh(cookie);
	const phone = width === 390;
	await tab().send('Emulation.setDeviceMetricsOverride', { width, height: phone ? 844 : 900, deviceScaleFactor: phone ? 2 : 1, mobile: phone });
	await tab().navigate(fixture.url);
	await tab().boardStarted();
	const row = `.row[data-item="q:${controller.session_id}:Q-1"] .main`;
	await tab().until(`!!document.querySelector('${row}')`, 'the question in the inbox');
	await tab().pointerClick(row);
	await tab().until(`!!document.querySelector('${COPY} form.answer')`, 'the copy of the card');
	expect(await tab().eval(`!!document.querySelector('${REAL} form.answer')`)).toBe(false);
	return { controller, asked };
}
/** The conversation comes: the card is in its place and the copy gone. */
async function place() {
	await tab().eval('releaseStream()');
	await tab().until(`!document.querySelector('${COPY}') && !!document.querySelector('${REAL} [data-content]')`, 'the card in its place');
}
/** The question as its file has it, as the fake helper wrote it. */
const onFile = () => (JSON.parse(readFileSync(join(fixture.dir, 'helper.json'), 'utf8')).output.controllers as HelperController[])[0]!.questions[0] as HelperQuestion | undefined;
const sent = () => tab().eval<number>('sentAnswers');
const toast = (text: string) => tab().until(`document.querySelector('.dock').innerText.includes(${JSON.stringify(text)})`, `the notice: ${text}`);
const has = (where: string, what: string) => tab().eval<boolean>(`!!document.querySelector('${where} ${what}')`);
const picked = (where: string) => tab().eval<string | undefined>(`document.querySelector('${where} li.picked .option')?.innerText`);

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`at ${width}, an answer chosen and sent on the copy is recorded, and the card in its place shows it sent, once`, async () => {
		await open(`sent-${width}`, width);
		await shot(tab(), `${width}-1-open`);
		await tab().pointerClick(`${COPY} ${option(2)}`);
		expect(await tab().eval(`document.querySelector('${COPY} ${option(2)}').checked`)).toBe(true);
		await shot(tab(), `${width}-2-chosen`);
		await tab().pointerClick(`${COPY} ${SEND}`);
		await tab().until(`!!document.querySelector('${COPY} li.picked')`, 'the answer shown as sent on the copy');
		expect(onFile()).toMatchObject({ status: 'submitted', answer: 'B. 純文字' });
		await shot(tab(), `${width}-3-sent`);
		await place();
		expect(await picked(REAL)).toBe('純文字');
		expect(await has(REAL, 'form.answer')).toBe(false);
		await shot(tab(), `${width}-4-real-sent`);
		expect(await sent()).toBe(1);
		expect(tab().errors).toEqual([]);
	}, 60_000);

	test.skipIf(!CHROME)(`at ${width}, what was chosen and typed on the copy goes on in the card that takes its place`, async () => {
		await open(`kept-${width}`, width);
		await tab().pointerClick(`${COPY} ${option(1)}`);
		await tab().pointerClick(`${COPY} ${NOTE}`);
		await tab().send('Input.insertText', { text: '備註前後' });
		await tab().eval(`document.activeElement.setSelectionRange(3, 3)`);
		// The card, and in it the options, stay where they are on screen: one about to be picked is picked.
		const tops = (where: string) => tab().eval<number[]>(`['[data-content]', '${option(1)}', '${NOTE}'].map((part) => document.querySelector('${where}').querySelector(part).getBoundingClientRect().top)`);
		const before = await tops(COPY);
		await place();
		await tab().send('Input.insertText', { text: '中' });
		expect(await tab().eval(`document.querySelector('${REAL} ${NOTE}').value`)).toBe('備註前中後');
		expect(await tab().eval(`document.querySelector('${REAL} ${option(1)}').checked`)).toBe(true);
		for (const [at, top] of (await tops(REAL)).entries()) expect(Math.abs(top - before[at]!)).toBeLessThanOrEqual(2);
		await shot(tab(), `${width}-5-real-kept`);
		await tab().pointerClick(`${REAL} ${SEND}`);
		await tab().until(`!!document.querySelector('${REAL} li.picked')`, 'the answer sent');
		expect(onFile()).toMatchObject({ status: 'submitted', answer: 'A. 試算表', note: '備註前中後' });
		expect(await sent()).toBe(1);
		expect(tab().errors).toEqual([]);
	}, 60_000);
}

test.skipIf(!CHROME)('the card coming while the answer is on its way shows it on its way and cannot send it again', async () => {
	await open('sending', 1280);
	await tab().eval(holdRequests('/api/answers'));
	await tab().pointerClick(`${COPY} ${option(2)}`);
	await tab().pointerClick(`${COPY} ${SEND}`);
	await place();
	expect(await tab().eval(`(({ disabled, innerText }) => ({ disabled, innerText }))(document.querySelector('${REAL} ${SEND}'))`)).toEqual({ disabled: true, innerText: '送出中…' });
	expect(await tab().eval(`document.querySelector('${REAL} ${option(2)}').checked`)).toBe(true);
	await tab().pointerClick(`${REAL} ${SEND}`);
	await tab().eval('release()');
	await tab().until(`!!document.querySelector('${REAL} li.picked')`, 'the answer sent');
	expect(await picked(REAL)).toBe('純文字');
	expect(await sent()).toBe(1);
}, 30_000);

test.skipIf(!CHROME)('a word being composed, and a press under way, are not cut off by the card coming', async () => {
	await open('composing', 390);
	await tab().pointerClick(`${COPY} ${NOTE}`);
	await tab().send('Input.imeSetComposition', { text: 'ㄓㄨ', selectionStart: 2, selectionEnd: 2 });
	await tab().eval('releaseStream()');
	await tab().until(`!!document.querySelector('${REAL} form.answer')`, 'the card under the copy');
	await sleep(500);
	expect(await has(COPY, 'form.answer')).toBe(true);
	await tab().send('Input.insertText', { text: '註' });
	await tab().until(`!document.querySelector('${COPY}')`, 'the copy gone once the word is in');
	await tab().send('Input.insertText', { text: '記' });
	expect(await tab().eval(`document.querySelector('${REAL} ${NOTE}').value`)).toBe('註記');

	await open('pressing', 390);
	const at = await tab().eval<{ x: number; y: number }>(`(() => { const box = document.querySelector('${COPY} ${option(2)}').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
	const mouse = (type: string) => tab().send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
	await tab().eval(`addEventListener('pointerdown', () => releaseStream(), { once: true })`);
	await mouse('mousePressed');
	await tab().until(`!!document.querySelector('${REAL} form.answer')`, 'the card under the copy');
	await mouse('mouseReleased');
	await tab().until(`!document.querySelector('${COPY}')`, 'the copy gone after the press');
	expect(await tab().eval(`document.querySelector('${REAL} ${option(2)}').checked`)).toBe(true);
}, 60_000);

test.skipIf(!CHROME)('a question withdrawn or answered elsewhere meanwhile: the copy says so and nothing is written', async () => {
	const { controller, asked } = await open('withdrawn', 390);
	await tab().pointerClick(`${COPY} ${option(2)}`);
	fixture.setHelper({ output: { controllers: [{ ...controller, questions: [] }] } });
	await tab().pointerClick(`${COPY} ${SEND}`);
	await toast('這一題已被撤回，剛才的答覆沒有送出。');
	await tab().until(`document.querySelector('${COPY}')?.innerText.includes('不能再作答')`, 'the copy closed for answers');
	expect(await has(COPY, 'form.answer')).toBe(false);
	expect(onFile()).toBeUndefined();
	await shot(tab(), '390-6-withdrawn');

	const other = await open('elsewhere', 390);
	await tab().pointerClick(`${COPY} ${option(2)}`);
	fixture.setHelper({ output: { controllers: [{ ...other.controller, questions: [{ ...asked, status: 'submitted', answer: 'A. 試算表' }] }] } });
	await tab().pointerClick(`${COPY} ${SEND}`);
	await toast('這一題已經送出過答覆');
	await tab().until(`!!document.querySelector('${COPY} li.picked')`, 'the answer given elsewhere');
	expect(await picked(COPY)).toBe('試算表');
	expect(onFile()).toMatchObject({ status: 'submitted', answer: 'A. 試算表' });
	await shot(tab(), '390-7-answered-elsewhere');
}, 60_000);

test.skipIf(!CHROME)('a question still to be answered keeps its copy past 8 s while the conversation is not read', async () => {
	await open('slow', 1280);
	await tab().pointerClick(`${COPY} ${option(2)}`);
	await sleep(9_000);
	expect(await tab().eval(`document.querySelector('${COPY} ${option(2)}')?.checked`)).toBe(true);
}, 30_000);

test.skipIf(!CHROME)('the words above the question, unfolded on the copy, stay unfolded on the card', async () => {
	await open('unfolded', 390);
	await tab().pointerClick(`${COPY} .asking-note .fold`);
	const tops = (where: string) => tab().eval<number>(`document.querySelector('${where} ${option(1)}').getBoundingClientRect().top`);
	const before = await tops(COPY);
	await place();
	expect(await tab().eval(`document.querySelector('${REAL} .asking-note .note-body').innerText.trim()`)).toBe('請決定。');
	expect(Math.abs((await tops(REAL)) - before)).toBeLessThanOrEqual(2);
}, 30_000);

test.skipIf(!CHROME)('speech begun on the copy replaces the words selected there, in the card; speech just put in keeps the focus', async () => {
	// Not the address `open` loads: loading the same one again keeps its history state, by which the
	// page would pass for started before it is, and the click on the inbox be lost.
	await tab().navigate(`${fixture.url}/?controller=none`);
	await tab().eval(`localStorage.setItem('lat-board-voice', '1')`);
	try {
		await open('voice', 390);
		await tab().eval(fakeMic('語音'));
		const write = async () => {
			await tab().pointerClick(`${COPY} ${NOTE}`);
			await tab().send('Input.insertText', { text: '前舊字後' });
			await tab().eval(`document.activeElement.setSelectionRange(1, 3)`);
			await tab().eval(`${micOf(`${COPY} ${NOTE}`)}.focus(), ${micOf(`${COPY} ${NOTE}`)}.click()`);
			await tab().until(`${micOf(`${COPY} ${NOTE}`)}.dataset.voice === 'recording'`, 'recording');
		};
		await write();
		await place();
		await tab().eval(`${micOf(`${REAL} ${NOTE}`)}.click()`);
		await tab().until(`document.querySelector('${REAL} ${NOTE}').value === '前語音後'`, 'the speech in place of the selected words');

		await open('voice-done', 390);
		await tab().eval(fakeMic('語音'));
		await write();
		await tab().eval(`${micOf(`${COPY} ${NOTE}`)}.click()`);
		await tab().until(`document.querySelector('${COPY} ${NOTE}').value === '前語音後' && document.activeElement.matches('textarea')`, 'the speech on the copy');
		await place();
		expect(await tab().eval(`document.activeElement === document.querySelector('${REAL} ${NOTE}') && document.activeElement.inputMode`)).toBe('none');
		await tab().send('Input.insertText', { text: '，' });
		expect(await tab().eval(`document.querySelector('${REAL} ${NOTE}').value`)).toBe('前語音，後');
	} finally {
		await tab().eval(`localStorage.removeItem('lat-board-voice')`);
	}
}, 60_000);
