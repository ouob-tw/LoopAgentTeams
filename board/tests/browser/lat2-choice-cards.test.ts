// LAT 2 `ask` cards are choice questions (#942): a help card the tool filled with `A. 已完成` and a
// multiple-choice card, as the real helper reads them from the question file `ask` writes. Both
// can be answered on the board. The page in a real browser: headless Chrome driven over its
// DevTools protocol, on the built board with fake data.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { question, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
const send = (method: string, params: object = {}) => browser!.tab.send(method, params);
const evaluate = <T>(expression: string) => browser!.tab.eval<T>(expression);

beforeAll(async () => {
	fixture = await startFixture();
	fixture.setClock(Date.parse('2026-10-20T02:00:00.000Z'));
	cookie = await fixture.login('lat2-choice');
	if (!CHROME) return;
	browser = await launchChrome();
	const [name, value] = cookie.split('=');
	await send('Network.setCookie', { name, value, url: fixture.url });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

const ASKED_AT = '2026-10-20T01:00:00.000Z';
const MESSAGE = '請決定。\n\nDECIDE: D1 r1 · 請在手機上登入後台；D2 r1 · 卡片要調整哪些地方？';
const option = (letter: string, label: string) => ({ letter, label, impact: '', recommended: false });
// What `board questions` prints for the file `ask` writes from these two cards.
const HELP = question({
	id: 'D1',
	title: '請在手機上登入後台',
	context: '我已試過遠端登入，但需要簡訊驗證碼。',
	kind: 'single',
	options: [option('A', '已完成')],
	asked_at: ASKED_AT
});
const MULTI = question({
	id: 'D2',
	title: '卡片要調整哪些地方？',
	context: '可以勾選多項。',
	kind: 'multi',
	options: [option('A', '一排幾個'), option('B', '圖示大小'), option('C', '標題字級')],
	asked_at: ASKED_AT,
	section_sha256: 'b'.repeat(64)
});

const cardOf = (key: string) => `document.querySelector('[data-content="${key}"]')`;
const sendButton = (key: string) => `[...${cardOf(key)}.querySelectorAll('button')].find((button) => button.innerText.includes('送出答覆'))`;

async function open(project: string, width: number) {
	const controller = fixture.bound(project, 'rana', { questions: [HELP, MULTI] });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(
		join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`),
		JSON.stringify({ kind: 'assistant', time: '2026-10-20T01:00:30.000Z', text: MESSAGE }) + '\n'
	);
	fixture.report(controller.session_id, { tag: 'DECIDE', summary: '等你決定', message: MESSAGE, hcom_name: 'rana', workspace: controller.workspace, time: '2026-10-20T01:00:31.000Z' });
	fixture.setHelper({ output: { controllers: [controller] }, answerSleepMs: 0 });
	await fixture.refresh(cookie);
	await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
	await send('Page.navigate', { url: `${fixture.url}/?controller=${encodeURIComponent(controller.session_id)}` });
	const key = (id: string) => `q:${controller.session_id}:${id}`;
	await browser!.tab.until(`!!${cardOf(key('D1'))}?.querySelector('form.answer') && !!${cardOf(key('D2'))}?.querySelector('form.answer')`);
	return key;
}

for (const width of [390, 1280]) {
	test.skipIf(!CHROME)(`at ${width}px the help card answers 已完成 and the multiple-choice card takes several items`, async () => {
		const key = await open(`choice-${width}`, width);
		const help = key('D1');
		const multi = key('D2');
		// The help card's one option is A. 已完成; the multi card ticks each item. The board adds 其他 to both.
		const labels = (card: string, type: string) => evaluate<string[]>(`[...${cardOf(card)}.querySelectorAll('input[type=${type}]')].map((input) => input.closest('label')?.innerText.replace(/\\s+/g, ' ').trim())`);
		expect(await labels(help, 'radio')).toEqual(['A 已完成', '其他']);
		expect((await labels(multi, 'checkbox')).slice(0, 3)).toEqual([expect.stringContaining('一排幾個'), expect.stringContaining('圖示大小'), expect.stringContaining('標題字級')]);
		await evaluate(`${cardOf(help)}.scrollIntoView({ block: 'start' })`);
		await shot(browser!.tab, `942-${width}-1-asked`);

		await evaluate(`${cardOf(help)}.querySelector('input[type=radio]').click()`);
		await browser!.tab.until(`!${sendButton(help)}?.disabled`);
		await shot(browser!.tab, `942-${width}-2-help-chosen`);
		await evaluate(`${sendButton(help)}.click()`);
		await browser!.tab.until(`!!${cardOf(help)}?.innerText.includes('已送出')`);

		await evaluate(`[...${cardOf(multi)}.querySelectorAll('input[type=checkbox]')].slice(0, 2).forEach((box) => box.click())`);
		await browser!.tab.until(`!${sendButton(multi)}?.disabled`);
		await evaluate(`${cardOf(multi)}.scrollIntoView({ block: 'center' })`);
		await shot(browser!.tab, `942-${width}-3-multi-ticked`);
		await evaluate(`${sendButton(multi)}.click()`);
		await browser!.tab.until(`!!${cardOf(multi)}?.innerText.includes('已送出')`);
		await shot(browser!.tab, `942-${width}-4-sent`);

		const answers = fixture.helperArgs('answer').map((args) => args.filter((arg) => /^--(?:id|select)=/.test(arg) || /^D\d$/.test(arg)).join(' '));
		expect(answers.at(-2)).toContain('D1');
		expect(answers.at(-1)).toContain('D2');
		const selects = fixture.helperArgs('answer').slice(-2).map((args) => args.join(' '));
		expect(selects[0]).toMatch(/--select[= ]1(?!\d)/);
		expect(selects[1]).toMatch(/--select[= ]1.*--select[= ]2/);
	}, 60_000);
}
