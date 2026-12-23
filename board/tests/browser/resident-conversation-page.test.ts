// A resident agent's conversation page (#1034) in a real browser, at a phone's width and wide: the
// conversation with its notices, the switch, the box and what becomes of a text. With
// LAT_BOARD_SHOTS set it saves each state, dark and light.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { BOARD_STARTED, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { conversation, prompt, residentBoard, status } from '../resident-fixture.ts';

let f: Awaited<ReturnType<typeof residentBoard>>;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

const iso = (minutesAgo = 0) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
/** What a person said, as the agent's record has it. */
const user = (minutesAgo: number, text: string, from = '你本人') => ({ kind: 'user', time: iso(minutesAgo), text: prompt([{ from, at: iso(minutesAgo), text }]) });
const LONG = '名字很長很長的聯絡人，長到一行一定放不下所以要截斷才不會把畫面撐開';
const conversations = () => [
	conversation({
		lastUsedAt: iso(5),
		notices: [
			{ id: 'draft-2', at: iso(6), from: 'agent', text: '草稿 2（給小美）：\n明天下午三點可以，地點一樣。\n回「好」送出。' },
			{ id: 'word-2', at: iso(5), from: 'you', text: '好' }
		]
	}),
	conversation({ id: 's-old', name: LONG, own: false, lastUsedAt: iso(3000) }),
	conversation({ id: 's-mei', name: '小美', own: false, lastUsedAt: iso(20), waiting: 2 })
];

beforeAll(async () => {
	f = await residentBoard({ LAT_BOARD_RESIDENTS_SECONDS: '1' });
	cookie = await f.board.login();
	await f.register('line', 'LINE 小號', status({ lastDoneAt: iso(5), needsYou: { drafts: [3], gaveUp: 0 }, recent: [{ at: iso(5), result: 'draft_sent', draft: 2, ms: 6000, failure: null }] }), conversations());
	await f.register('plain', '沒有對話的 Agent');
	const talk = Array.from({ length: 70 }, (_, index) => (index % 2 ? { kind: 'assistant', time: iso(200 - index), text: `第 ${index} 句` } : user(200 - index, `第 ${index} 句`)));
	f.transcript('s-own', [
		...talk,
		user(9, '幫我問小美明天幾點方便'),
		{ kind: 'tool', time: iso(8), name: 'Bash', label: '執行指令', detail: 'line-bridge send', error: false },
		{ kind: 'assistant', time: iso(7), text: '好，我先擬一則**草稿**給你看。' }
	]);
	f.transcript('s-mei', [user(21, '明天幾點？', '小美'), { kind: 'assistant', time: iso(20), text: '我幫你問一下，稍後回覆。' }]);
	f.transcript('s-old', [user(3000, '在嗎', LONG)]);
}, 30_000);
afterEach(async () => {
	f.write('line.plan', {});
	f.converse('line', conversations());
	await browser?.close();
	browser = undefined;
});
afterAll(() => f?.stop());

async function visit(width: number, search = '?resident=line') {
	browser = await launchChrome({ screen: `({ page: document.querySelector(".detail")?.innerText, dock: document.querySelector(".dock")?.innerText })` });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: f.board.url });
	await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.navigate(`${f.board.url}/${search}`);
	await tab.until(BOARD_STARTED);
}
const text = (selector: string) => `(document.querySelector(${JSON.stringify(selector)})?.innerText ?? '')`;
const shows = (selector: string, words: string) => tab.until(`${text(selector)}.includes(${JSON.stringify(words)})`, `${selector} shows ${words}`);
const press = async (selector: string) => {
	await tab.until(`!!document.querySelector(${JSON.stringify(selector)}) && !document.querySelector(${JSON.stringify(selector)}).disabled`, selector);
	await tab.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
};
const TALK = '[data-block="transcript"]';
const LINE = '[data-resident-line="line"]';
const BOX = `${LINE} textarea`;
const SEND = `${LINE} button.send`;
const type = (words: string) => tab.eval(`(() => { const box = document.querySelector(${JSON.stringify(BOX)}); box.value = ${JSON.stringify(words)}; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const typed = () => tab.eval<string>(`document.querySelector(${JSON.stringify(BOX)}).value`);
const pick = (id: string) => tab.eval(`(() => { const list = document.querySelector('[data-conversations]'); list.value = ${JSON.stringify(id)}; list.dispatchEvent(new Event('change', { bubbles: true })); })()`);
async function shots(name: string) {
	for (const scheme of ['dark', 'light']) {
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
		await shot(tab, `${name}-${scheme}`);
	}
	await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
}
/** Nothing sticks out sideways, and nothing inside the content column scrolls but the column (the page, on a phone). */
const scrollers = `[...document.querySelectorAll('.detail *')].filter((one) => /(auto|scroll)/.test(getComputedStyle(one).overflowY) && one.scrollHeight > one.clientHeight + 1 && !one.matches('textarea')).map((one) => one.className)`;

for (const width of [390, 1280]) {
	test(`${width}px: the conversation, its notices and earlier parts, live, with the status folded above`, async () => {
		await visit(width);
		await shows(TALK, '幫我問小美明天幾點方便');
		// The board may still answer with the list the test before left, for as long as it counts as fresh.
		await shows(TALK, '回「好」送出。');
		// Newest first: the user's word, the draft it answers, then the record.
		const order = await tab.eval<string>(text(TALK));
		const places = ['回「好」送出。', '好，我先擬一則草稿給你看。', '幫我問小美明天幾點方便', '第 69 句'].map((words) => order.indexOf(words));
		expect(places.every((at, index) => at >= 0 && (index === 0 || at > places[index - 1]))).toBe(true);
		expect(await tab.eval<string[]>(`[...document.querySelectorAll('[data-notice]')].map((one) => one.dataset.notice + ':' + one.querySelector('.meta').innerText.replace(/\\s+/g, ' ').slice(0, 14))`)).toEqual([expect.stringContaining('word-2:程式通知 你'), expect.stringContaining('draft-2:程式通知 LINE')]);
		await shots(`conversation-${width}`);
		// Opened at the top of the page, the status shows whole and where it was.
		await press('[data-details]');
		await shows('[data-resident-page="line"]', '最近處理');
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await tab.eval<number>(`document.querySelector('[data-resident-page]').getBoundingClientRect().top`)).toBeGreaterThanOrEqual(0);
		await shots(`details-${width}`);
		await press('[data-details]');
		await tab.until(`document.querySelector('[data-action]') === null`, 'folded');

		appendFileSync(join(f.board.dir, 'transcripts', 's-own.jsonl'), `${JSON.stringify({ kind: 'assistant', time: iso(), text: `剛寫好的 ${width}` })}\n`);
		await shows(TALK, `剛寫好的 ${width}`);
		await tab.eval(`document.querySelector('.earlier').scrollIntoView()`);
		await shows(TALK, '第 0 句');
		expect(await tab.eval(`document.documentElement.scrollWidth <= window.innerWidth`)).toBe(true);
		expect(await tab.eval<string[]>(scrollers)).toEqual([]);

		// The status is one line until opened, and still works.
		expect(await tab.eval(`document.querySelector('[data-action]') === null`)).toBe(true);
		expect(await tab.eval<number>(`document.querySelector('[data-resident-page]').getBoundingClientRect().height`)).toBeLessThan(100);
		await press('[data-details]');
		await shows('[data-resident-page="line"]', '最近處理');
		await press('[data-action="pause"]');
		await shows('[data-resident-page="line"] [data-state]', '已暫停');
		await press('[data-action="resume"]');
		await shows('[data-resident-page="line"] [data-state]', '需要你');
	}, TEST_MS);

	test(`${width}px: another person's conversation is read only, and the owner's comes back when it goes`, async () => {
		await visit(width);
		await shows(TALK, '幫我問小美');
		expect(await tab.eval<string[]>(`[...document.querySelectorAll('[data-conversations] option')].map((one) => one.textContent.split('・')[0])`)).toEqual(['你的對話', '小美', LONG]);
		await pick('s-old');
		await shows(TALK, '在嗎');
		expect(await tab.eval(`document.documentElement.scrollWidth <= window.innerWidth`)).toBe(true);
		await shots(`switch-long-${width}`);
		await pick('s-mei');
		await shows(TALK, '明天幾點？');
		// Whose words they are: not the user's.
		expect(await tab.eval<string[]>(`[...document.querySelectorAll('.said .meta > span:first-child')].map((one) => one.innerText)`)).toEqual(['LINE 小號', '小美']);
		await shows(`${LINE} [data-blocked]`, '只能查看');
		expect(await tab.eval(`document.querySelector(${JSON.stringify(BOX)}) === null && document.querySelector('[data-block="my-messages-bar"]') === null`)).toBe(true);
		await shots(`readonly-${width}`);
		f.converse('line', [conversations()[0]]);
		await shows(TALK, '幫我問小美');
		await tab.until(`!!document.querySelector(${JSON.stringify(BOX)}) && !document.querySelector('[data-conversations]')`, 'the box is back');
	}, TEST_MS);

	test(`${width}px: a text is taken once; one that fails stays, also across a reload, with why`, async () => {
		await visit(width);
		await shows(TALK, '幫我問小美');
		f.write('line.plan', { send: { fail: '現在不能收訊息' } });
		const words = `改成四點 ${width}`;
		await type(words);
		await press(SEND);
		await shows(`${LINE} [role="alert"]`, '現在不能收訊息');
		expect(await typed()).toBe(words);
		await shots(`error-${width}`);

		// Taken, but the answer is lost: sent again after a reload, it is the same request.
		f.write('line.plan', { send: { print: 'x' } });
		await press(SEND);
		await shows(`${LINE} [role="alert"]`, '不會重複');
		await tab.navigate(`${f.board.url}/?resident=line`);
		await tab.until(BOARD_STARTED);
		await tab.until(`document.querySelector(${JSON.stringify(BOX)})?.value === ${JSON.stringify(words)}`, 'the text is back');
		f.write('line.plan', { send: { held: 'paused' } });
		await press(SEND);
		await shows(`${LINE} [data-note="held"]`, '已收下，恢復後處理');
		expect(await typed()).toBe('');
		expect(f.sent('line').filter((each) => each.text === words).length).toBe(1);
		// What was on screen when it was sent goes along, for the agent to judge a bare 好 by.
		expect(f.sent('line').at(-1)!.seen).toBe('word-2');
		// It shows as not handled until the record has it, here as one of two messages.
		await shows('[data-notice] .pending', '尚未處理');
		await shots(`held-${width}`);
		// Handled while the page is open, here as a word the program took: the line over the box goes too.
		await type(`先等 ${width}`);
		await press(SEND);
		await shows(`${LINE} [data-note="held"]`, '已收下，恢復後處理');
		const [first, ...rest] = conversations();
		f.converse('line', [{ ...first, notices: [...(first.notices as unknown[]), { id: `held-${width}`, at: iso(), from: 'you', text: `先等 ${width}` }] }, ...rest]);
		await tab.until(`!document.querySelector('${LINE} [data-note]')`, 'the note goes');
		await tab.navigate(`${f.board.url}/?resident=line`);
		await tab.until(BOARD_STARTED);
		await shows('[data-notice] .pending', '尚未處理');
		appendFileSync(join(f.board.dir, 'transcripts', 's-own.jsonl'), `${JSON.stringify({ kind: 'user', time: iso(), text: prompt([{ from: '你本人', at: iso(), text: '另一句' }, { from: '你本人', at: iso(), text: words }]) })}\n`);
		await shows(TALK, '另一句');
		await tab.until(`!document.querySelector('[data-notice] .pending')`, 'handled');

		// A word the program takes itself shows as its notice, and no longer as waiting.
		await type(`好 ${width}`);
		await press(SEND);
		await shows('[data-notice] .pending', '尚未處理');
		const [own, ...others] = conversations();
		f.converse('line', [{ ...own, notices: [{ id: `word-${width}`, at: iso(), from: 'you', text: `好 ${width}` }] }, ...others]);
		await tab.until(`!!document.querySelector('[data-notice="word-${width}"]') && !document.querySelector('[data-notice] .pending')`, 'taken by the program');

		// The same words again are another message; two quick presses are one.
		f.write('line.plan', { send: { sleepMs: 400 } });
		await type(words);
		await tab.eval(`(() => { const form = document.querySelector(${JSON.stringify(LINE)}); form.requestSubmit(); form.requestSubmit(); })()`);
		await tab.until(`document.querySelector(${JSON.stringify(BOX)}).value === ''`, 'taken');
		expect(f.sent('line').filter((each) => each.text === words).length).toBe(2);
		expect(await tab.eval(`document.querySelector('${LINE} [data-note]') === null`)).toBe(true);
	}, TEST_MS);
}

test('after a lost answer, the same words are a new message once the box was emptied or the first came up', async () => {
	await visit(390);
	await shows(TALK, '幫我問小美');
	const requests = () => f.calls().filter((line) => line.startsWith('send line ')).map((line) => line.split(' ')[2]);
	const lose = async () => {
		f.write('line.plan', { send: { print: 'x' } });
		await type('傳');
		await press(SEND);
		await shows(`${LINE} [role="alert"]`, '不會重複');
		f.write('line.plan', {});
	};
	const start = requests().length;
	await lose();
	await type('');
	await type('傳');
	await press(SEND);
	await tab.until(`document.querySelector(${JSON.stringify(BOX)}).value === ''`, 'taken');
	expect(new Set(requests().slice(start)).size).toBe(2);
	// Shown by the program as taken: the box is done with it, though no answer came.
	const said = (id: string) => ({ id, at: iso(), from: 'you', text: '傳' });
	const [own, ...others] = conversations();
	f.converse('line', [{ ...own, notices: [said('word-a')] }, ...others]);
	await tab.until(`!!document.querySelector('[data-notice="word-a"]') && !document.querySelector('[data-notice] .pending')`, 'the second one is handled');
	await new Promise((resolve) => setTimeout(resolve, 2100));
	await lose();
	expect(await typed()).toBe('傳');
	f.converse('line', [{ ...own, notices: [said('word-b')] }, ...others]);
	await tab.until(`document.querySelector(${JSON.stringify(BOX)}).value === '' && !document.querySelector('${LINE} [data-note]')`, 'seen as taken');
	await type('傳');
	await press(SEND);
	await tab.until(`document.querySelector(${JSON.stringify(BOX)}).value === ''`, 'taken');
	expect(new Set(requests().slice(start)).size).toBe(4);
}, TEST_MS);

for (const width of [390, 1280]) {
	test(`${width}px: opened again, switched, its conversation gone or its list unreadable, the page stays (#1054)`, async () => {
		await visit(width);
		const open = async (id: string) => {
			await press('[data-middle="residents"]');
			await press(`[data-resident="${id}"]`);
			await tab.until(`!!document.querySelector('[data-resident-page="${id}"]')`, `${id} opened`);
		};
		const whole = () => shows(TALK, '幫我問小美');
		await whole();
		await shows(TALK, '回「好」送出。');
		// Left for another agent's page, or for the list, and opened again; twice, as the first time is not special.
		for (let time = 0; time < 2; time++) {
			if (width < 761) await press('button[aria-label="返回"]');
			else await open('plain');
			await tab.until(`document.querySelector('[data-resident-page="line"]') === null`, 'left');
			await open('line');
			await whole();
		}
		// Another tab of the board and back.
		if (width < 761) await press('button[aria-label="返回"]');
		await press('[data-middle="inbox"]');
		await tab.until(`document.querySelector('[data-resident]') === null`, 'another tab');
		await open('line');
		await whole();
		// Another conversation and back.
		await pick('s-mei');
		await shows(TALK, '明天幾點？');
		await pick('');
		await whole();
		// The picked one goes, then comes back.
		await pick('s-mei');
		await shows(TALK, '明天幾點？');
		f.converse('line', [conversations()[0]]);
		await whole();
		f.converse('line', conversations());
		await tab.until(`!!document.querySelector('[data-conversations]')`, 'the others are back');
		await pick('');
		await whole();
		// The list cannot be read, then can again.
		f.write('line.plan', { conversations: { fail: 'x' } });
		await shows('[data-chats-error]', '指令執行失敗');
		await whole();
		f.write('line.plan', {});
		await tab.until(`document.querySelector('[data-chats-error]') === null`, 'read again');
		await whole();
		// What was on screen still goes along with a text.
		await type(`還在 ${width}`);
		await press(SEND);
		await tab.until(`document.querySelector(${JSON.stringify(BOX)}).value === ''`, 'taken');
		expect(f.sent('line').at(-1)).toMatchObject({ text: `還在 ${width}`, seen: 'word-2' });
	}, TEST_MS);
}

test('before the first session the notices show and the box works; a list that cannot be read says so', async () => {
	f.converse('line', [conversation({ id: null, lastUsedAt: null, notices: [{ id: 'hello', at: iso(1), from: 'agent', text: '第一次啟動，請先說一句話。' }] })]);
	await visit(390);
	await shows(TALK, '第一次啟動');
	await tab.until(`!!document.querySelector(${JSON.stringify(BOX)})`, 'the box');
	await shots('first-390');
	f.write('line.plan', { conversations: { fail: 'x' } });
	await shows('[data-chats-error]', '指令執行失敗');
	await shows(TALK, '第一次啟動');
	await shots('list-error-390');
}, TEST_MS);

test('an agent without the two commands keeps its page and the command line', async () => {
	await visit(390, '?resident=plain');
	await shows('[data-resident-page="plain"]', '最近處理');
	expect(await tab.eval(`document.querySelector('[data-resident-line]') === null && document.querySelector('${TALK}') === null && !!document.querySelector('.cmd:not(.away)')`)).toBe(true);
}, TEST_MS);
