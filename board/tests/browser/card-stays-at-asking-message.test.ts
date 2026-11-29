// A question's card in its controller's conversation stays at the first message that asked it:
// before the answer, once it is sent, once it is recorded, after a reload, and when later messages
// name the question again, as a controller's tag line does while it still waits. The pages in a
// real browser, on the built board with fake data.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { question, startFixture, type Fixture } from '../harness.ts';
import { asAgent, commandTask, listed, parsed, submit, withAgents } from '../task-proposal-fixture.ts';
import { CHROME, launchChrome, WHEEL_WINDOW, type Browser } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
const until = (expression: string, what?: string) => browser!.tab.until(expression, what);
const evaluate = <T>(expression: string) => browser!.tab.eval<T>(expression);

beforeAll(async () => {
	fixture = await startFixture();
	fixture.setClock(Date.parse('2026-10-20T02:00:00.000Z'));
	cookie = await fixture.login('card-stays');
	if (!CHROME) return;
	browser = await launchChrome();
	const [name, value] = cookie.split('=');
	await browser.tab.send('Network.setCookie', { name, value, url: fixture.url });
	await browser.tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

const ASKED_AT = '2026-10-20T01:00:00.000Z';
const minute = (n: number) => new Date(Date.parse(ASKED_AT) + n * 60_000).toISOString();
const options = [
	{ letter: 'A', label: '甲', impact: '', recommended: true },
	{ letter: 'B', label: '乙', impact: '', recommended: false }
];
const asks = (...ids: string[]) => ({ kind: 'assistant', time: minute(1), text: `請決定。\n\nDECIDE: ${ids.map((id) => `${id} r1`).join('、')} · 標題` });
const said = (text: string, at: number) => ({ kind: 'assistant', time: minute(at), text });
const named = (id: string, at: number) => said(`收到，還在等。\n\nDECIDE: ${id} r1 · 再提一次`, at);

/** A controller whose conversation holds `lines` (their `seq` is their index), with the questions
 *  asked at `ASKED_AT`. `records`: the answer is recorded the moment it is written. `reported`:
 *  the message its turn was reported with. */
async function controllerWith(project: string, ids: string[], lines: object[], records = false, reported = asks(...ids).text) {
	const controller = fixture.bound(project, 'rana', {
		questions: ids.map((id, index) => question({ id, title: `題目 ${id}`, kind: 'single', options, asked_at: ASKED_AT, section_sha256: String(index).repeat(64) }))
	});
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const file = join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`);
	writeFileSync(file, lines.map((line) => JSON.stringify(line) + '\n').join(''));
	fixture.report(controller.session_id, { tag: 'DECIDE', summary: '等你決定', message: reported, hcom_name: 'rana', workspace: controller.workspace, time: minute(1) });
	fixture.setHelper({ output: { controllers: [controller] }, recordOnAnswer: records });
	await fixture.refresh(cookie);
	return {
		controller,
		key: (id: string) => `q:${controller.session_id}:${id}`,
		/** A later message reaches the conversation. */
		async add(line: object) {
			appendFileSync(file, JSON.stringify(line) + '\n');
			await fixture.refresh(cookie);
		}
	};
}

const cardOf = (key: string) => `document.querySelector('.history [data-content="${key}"]')`;
/** The `seq` of the message the card is shown at. */
const seqOf = (key: string) => evaluate<string | undefined>(`${cardOf(key)}?.closest('li').dataset.seq`);
const shown = (text: string) => `[...document.querySelectorAll('.history li.said')].some((row) => row.innerText.includes(${JSON.stringify(text)}))`;
const open = async (path: string) => {
	await browser!.tab.send('Page.navigate', { url: fixture.url + path });
};
async function answer(key: string) {
	await until(`!!${cardOf(key)}?.querySelector('form.answer')`, 'the card to be answerable');
	await evaluate(`${cardOf(key)}.querySelector('input[type=radio]').click()`);
	await evaluate(`[...${cardOf(key)}.querySelectorAll('button')].find((button) => button.innerText.includes('送出答覆')).click()`);
	await until(`!${cardOf(key)}?.querySelector('form.answer')`, 'the answer to be sent');
}

test.skipIf(!CHROME)('the card stays at its asking message when answered, recorded, named again and reloaded', async () => {
	const lines = [said('之前的話。', 0), asks('Q-1'), said('之後的話。', 2)];
	const { controller, key, add } = await controllerWith('one', ['Q-1'], lines);
	await open(`/?item=${encodeURIComponent(key('Q-1'))}`);
	await until(`!!${cardOf(key('Q-1'))}`, 'the card');
	expect(await seqOf(key('Q-1'))).toBe('1');

	await answer(key('Q-1'));
	expect(await seqOf(key('Q-1'))).toBe('1');

	// Named again after the answer was sent, then recorded.
	await add(named('Q-1', 30));
	await until(shown('再提一次'), 'the later message, as text');
	expect(await seqOf(key('Q-1'))).toBe('1');
	const recorded = question({ id: 'Q-1', title: '題目 Q-1', kind: 'single', options, asked_at: ASKED_AT, status: 'recorded', answer: 'A. 甲', recorded_at: minute(31), section_sha256: 'e'.repeat(64) });
	fixture.setHelper({ output: { controllers: [{ ...controller, questions: [recorded] }] } });
	await fixture.refresh(cookie);
	await until(`!!${cardOf(key('Q-1'))}?.closest('.asking, .placed')`, 'the recorded card');
	expect(await seqOf(key('Q-1'))).toBe('1');

	await add(named('Q-1', 40));
	await open(`/?controller=${encodeURIComponent(controller.session_id)}`);
	await until(`!!${cardOf(key('Q-1'))}`, 'the card after the reload');
	expect(await seqOf(key('Q-1'))).toBe('1');
	expect(await evaluate<boolean>(shown('再提一次'))).toBe(true);
}, 30_000);

test.skipIf(!CHROME)('of two questions in one message, answered apart with the other named again, both stay at it', async () => {
	const { key, add, controller } = await controllerWith('two', ['Q-1', 'Q-2'], [said('之前的話。', 0), asks('Q-1', 'Q-2')], true);
	await open(`/?controller=${encodeURIComponent(controller.session_id)}`);
	await until(`!!${cardOf(key('Q-2'))}`, 'the cards');

	await answer(key('Q-1'));
	await add(named('Q-2', 10));
	await until(shown('再提一次'), 'the later message, as text');
	expect([await seqOf(key('Q-1')), await seqOf(key('Q-2'))]).toEqual(['1', '1']);

	await answer(key('Q-2'));
	await add(named('Q-1', 20));
	await until(`[...document.querySelectorAll('.history li.said')].filter((row) => row.innerText.includes('再提一次')).length === 2`, 'the second later message');
	expect([await seqOf(key('Q-1')), await seqOf(key('Q-2'))]).toEqual(['1', '1']);
}, 30_000);

test.skipIf(!CHROME)('with its asking message in an earlier page, the card is not shown at a later one naming it, and goes to the asking one', async () => {
	// More than a page of texts between them: only the later message is loaded at first.
	const between = Array.from({ length: 60 }, (_, index) => said(`中間的話 ${index}。`, 2));
	const lines = [said('之前的話。', 0), asks('Q-1'), ...between, named('Q-1', 30)];
	const { key, controller } = await controllerWith('pages', ['Q-1'], lines);
	await open(`/?controller=${encodeURIComponent(controller.session_id)}`);
	await until(shown('再提一次'), 'the later message, as text');
	expect(await evaluate<boolean>(`!!${cardOf(key('Q-1'))}`)).toBe(false);

	// Opened at the question, the page reads back to the asking message.
	await open(`/?item=${encodeURIComponent(key('Q-1'))}`);
	await until(`!!${cardOf(key('Q-1'))}`, 'the card');
	expect(await seqOf(key('Q-1'))).toBe('1');
}, 30_000);

/** A controller that left the tag line out, so no message or report names its questions. */
const untagged = (project: string, ids: string[], lines: object[]) => controllerWith(project, ids, lines, false, '漏寫題號。');
/** What the conversation shows, newest first: each message's first line, each card's question ID. */
const ORDER = `[...document.querySelectorAll('.history ol > li')].flatMap((row) => {
	const cards = [...row.querySelectorAll('[data-content]')].map((card) => card.dataset.content.split(':').at(-1));
	if (cards.length) return cards;
	return row.matches('.said') ? [row.querySelector('.text').innerText.trim().split('\\n')[0]] : [];
})`;
const order = () => evaluate<string[]>(ORDER);
const untilOrder = (expected: string[], what: string) => until(`JSON.stringify(${ORDER}) === ${JSON.stringify(JSON.stringify(expected))}`, what);
const NOT_FOUND = '找不到提出這題的原訊息';
const detail = () => evaluate<string>(`document.querySelector('.detail').innerText`);
const size = (width: number) =>
	browser!.tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });

for (const width of [390, 1280]) {
	test.skipIf(!CHROME)(`${width}px: questions whose tag line was left out are where they were asked by their time, and stay there`, async () => {
		await size(width);
		const { controller, key, add } = await untagged(`untagged-${width}`, ['Q-1', 'Q-2'], [said('之前的話。', -1), said('漏寫題號。', 1), said('之後的話。', 3)]);
		const expected = ['之後的話。', '漏寫題號。', 'Q-2', 'Q-1', '之前的話。'];
		await open(`/?item=${encodeURIComponent(key('Q-1'))}`);
		await until(`!!${cardOf(key('Q-1'))} && !document.querySelector('.placeholder')`, 'the card in the conversation');
		expect(await order()).toEqual(expected);
		expect(await detail()).not.toContain(NOT_FOUND);
		await until(`(() => { const top = ${cardOf(key('Q-1'))}.getBoundingClientRect().top; return top >= 0 && top < 200; })()`, 'the card scrolled to');

		await answer(key('Q-1'));
		expect(await order()).toEqual(expected);
		const recorded = question({ id: 'Q-1', title: '題目 Q-1', kind: 'single', options, asked_at: ASKED_AT, status: 'recorded', answer: 'A. 甲', recorded_at: minute(5), section_sha256: 'e'.repeat(64) });
		fixture.setHelper({ output: { controllers: [{ ...controller, questions: [recorded, controller.questions[1]] }] } });
		await add(said('新的話。', 6));
		await untilOrder(['新的話。', ...expected], 'the new message, with the cards where they were');
		await open(`/?controller=${encodeURIComponent(controller.session_id)}`);
		await untilOrder(['新的話。', ...expected], "the same on the controller's page after a reload");
		await size(1280);
	}, 30_000);
}

test.skipIf(!CHROME)('asked in a part not loaded yet, a question is placed by its time once that part is read', async () => {
	const between = Array.from({ length: 60 }, (_, index) => said(`中間的話 ${index}。`, 2));
	const { key, controller } = await untagged('untagged-pages', ['Q-1'], [said('之前的話。', -1), ...between]);
	await open(`/?controller=${encodeURIComponent(controller.session_id)}`);
	await until(shown('中間的話 59。'), 'the newest messages');
	expect(await evaluate<boolean>(`!!${cardOf(key('Q-1'))}`)).toBe(false);
	await open(`/?item=${encodeURIComponent(key('Q-1'))}`);
	await until(`!!${cardOf(key('Q-1'))}?.closest('.history ol')`, 'the card in the conversation');
	expect((await order()).slice(-3)).toEqual(['中間的話 0。', 'Q-1', '之前的話。']);
}, 30_000);

test.skipIf(!CHROME)('asked before the whole conversation or after it, a question is at that end', async () => {
	const before = await untagged('untagged-first', ['Q-1'], [said('第一句。', 1), said('第二句。', 2)]);
	await open(`/?item=${encodeURIComponent(before.key('Q-1'))}`);
	await untilOrder(['第二句。', '第一句。', 'Q-1'], 'the card at the start');
	const after = await untagged('untagged-last', ['Q-1'], [said('第一句。', -2), said('第二句。', -1)]);
	await open(`/?item=${encodeURIComponent(after.key('Q-1'))}`);
	await untilOrder(['Q-1', '第二句。', '第一句。'], 'the card at the end');
	await after.add(said('後來的話。', 5));
	await untilOrder(['後來的話。', 'Q-1', '第二句。', '第一句。'], 'the card under the later message');
}, 30_000);

test.skipIf(!CHROME)('a revised question is placed by the time of its new revision', async () => {
	const { controller, key } = await untagged('untagged-revised', ['Q-1'], [said('之前的話。', -1), said('漏寫題號。', 1), said('改版的話。', 10)]);
	await open(`/?item=${encodeURIComponent(key('Q-1'))}`);
	await untilOrder(['改版的話。', '漏寫題號。', 'Q-1', '之前的話。'], 'the card by its first time');
	fixture.report(controller.session_id, { tag: 'NO REPLY', summary: '改版', message: '改版的話。', hcom_name: 'rana', workspace: controller.workspace, time: minute(10) });
	fixture.setHelper({ output: { controllers: [{ ...controller, questions: [{ ...controller.questions[0], revision: 2, asked_at: minute(5), section_sha256: 'f'.repeat(64) }] }] } });
	await fixture.refresh(cookie);
	await untilOrder(['改版的話。', 'Q-1', '漏寫題號。', '之前的話。'], 'the card by its new time');
}, 30_000);

test.skipIf(!CHROME)('a question opened during its turn, its tag line left out, stays still on screen when the turn ends and it goes to its time', async () => {
	const long = Array.from({ length: 30 }, () => '很長的一段話。').join('\n\n');
	const { controller, key, add } = await untagged('untagged-turn', ['Q-1'], [said('之前的話。', -1), said('更早的回報。', -1)]);
	const asked = { ...controller.questions[0], revision: 2, asked_at: minute(4) };
	fixture.setHelper({ output: { controllers: [{ ...controller, questions: [asked] }] } });
	await fixture.refresh(cookie);
	await open(`/?item=${encodeURIComponent(key('Q-1'))}`);
	await untilOrder(['Q-1', '更早的回報。', '之前的話。'], 'the card where its message will come');
	await add(said(`漏寫題號。\n\n${long}`, 5));
	await untilOrder(['Q-1', '漏寫題號。', '更早的回報。', '之前的話。'], 'the card still above the new message');
	// Past the moment it is kept in place after opening.
	await new Promise((resolve) => setTimeout(resolve, 3000));
	const top = () => evaluate<number>(`${cardOf(key('Q-1'))}.getBoundingClientRect().top`);
	const was = await top();
	// The user is typing in it when it goes there.
	await evaluate(`${cardOf(key('Q-1'))}.querySelector('textarea').focus({ preventScroll: true })`);
	await evaluate(`window.typedIn = document.activeElement`);
	fixture.report(controller.session_id, { tag: 'NO REPLY', summary: '漏寫題號', message: '漏寫題號。', hcom_name: 'rana', workspace: controller.workspace, time: minute(6) });
	await fixture.refresh(cookie);
	await untilOrder(['漏寫題號。', 'Q-1', '更早的回報。', '之前的話。'], 'the card by its time');
	expect(Math.abs((await top()) - was)).toBeLessThanOrEqual(1);
	expect(await evaluate<boolean>(`window.typedIn.matches('textarea') && document.activeElement === window.typedIn`)).toBe(true);
	expect(await detail()).not.toContain(NOT_FOUND);
}, 30_000);

test.skipIf(!CHROME)('in a long conversation, a question placed by its time goes to its asking message once that comes', async () => {
	const between = Array.from({ length: 60 }, (_, index) => said(`中間的話 ${index}。`, 2));
	const { key, add } = await untagged('late', ['Q-1'], [said('之前的話。', -5), ...between]);
	await open(`/?item=${encodeURIComponent(key('Q-1'))}`);
	await until(`!!${cardOf(key('Q-1'))}?.closest('.history ol')`, 'the card by its time');
	expect((await order()).slice(-2)).toEqual(['Q-1', '之前的話。']);
	await add({ ...asks('Q-1'), time: minute(30) });
	await until(`!!${cardOf(key('Q-1'))}?.closest('[data-seq]')`, 'the card at the message');
	expect(await seqOf(key('Q-1'))).toBe('61');
	expect((await order()).filter((shown) => shown === 'Q-1')).toHaveLength(1);
}, 30_000);

test.skipIf(!CHROME)('a question with neither a time nor an asking message is shown alone, saying so, and can be answered', async () => {
	const { controller, key } = await untagged('untimed', ['Q-1'], [said('之前的話。', 0)]);
	fixture.setHelper({ output: { controllers: [{ ...controller, questions: [{ ...controller.questions[0], asked_at: null }] }] } });
	await fixture.refresh(cookie);
	await open(`/?item=${encodeURIComponent(key('Q-1'))}`);
	await until(`document.querySelector('.detail').innerText.includes('${NOT_FOUND}')`, 'the not-found note');
	expect(await evaluate<boolean>(`!!document.querySelector('.detail form.answer')`)).toBe(true);
}, 30_000);

test.skipIf(!CHROME)('a question shown alone as its conversation has no record goes into it once the record is there', async () => {
	const { controller, key } = await untagged('unrecorded', ['Q-1'], []);
	const file = join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`);
	rmSync(file);
	await open(`/?item=${encodeURIComponent(key('Q-1'))}`);
	await until(`document.querySelector('.detail').innerText.includes('${NOT_FOUND}')`, 'the not-found note');
	writeFileSync(file, [said('之前的話。', -1), said('漏寫題號。', 1)].map((line) => JSON.stringify(line) + '\n').join(''));
	await untilOrder(['漏寫題號。', 'Q-1', '之前的話。'], 'the card by its time');
	expect(await detail()).not.toContain(NOT_FOUND);
}, 30_000);

/** A phone on a board of its own, whose folded pd and proposal strips come and go: a controller with
 *  a question asked in a message, one asked in none and a DONE report for each of `reports`.
 *  `short`: the conversation has one line before both questions, which are then asked in none, and
 *  the screen is taller, so that line and a card do not fill it. */
async function stripsBoard(minFont: number | null, reports: string[], short = false) {
	const { board, agents } = await withAgents([{ name: 'zomona', client: 'codex' }], { env: { LAT_BOARD_PD_SECONDS: '1' } });
	let chrome: Browser | undefined;
	const close = async () => {
		await chrome?.close();
		await board.cleanup();
	};
	try {
		const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
		const luna = board.bound('lat', 'luna', {
			questions: [
				question({ id: 'TAG-1', title: '有題號的題目', kind: 'single', options, asked_at: ago(500) }),
				question({ id: 'UN-1', title: '漏寫題號的題目', kind: 'single', options, asked_at: ago(250), section_sha256: 'b'.repeat(64) })
			]
		});
		const filler = (from: number) => Array.from({ length: 8 }, (_, index) => ({ kind: 'assistant', time: ago(from - index), text: '很長的一段話。'.repeat(60) }));
		const asked = { kind: 'assistant', time: ago(490), text: '說明。\n\nDECIDE: TAG-1 r1 · 有題號的題目' };
		// Opened, a report is read and leaves the inbox.
		const done = reports.map((title, index) => ({ kind: 'assistant', time: ago(300 - index), text: `做完了。\n\nDONE: ${title}` }));
		mkdirSync(join(board.dir, 'transcripts'), { recursive: true });
		const record = join(board.dir, 'transcripts', `${luna.session_id}.jsonl`);
		const talk = short ? [{ kind: 'assistant', time: ago(600), text: '開始。' }, ...filler(200)] : [...filler(600), asked, ...filler(400), ...done, ...filler(200)];
		writeFileSync(record, talk.map((line) => JSON.stringify(line) + '\n').join(''));
		const report = (tag: 'DECIDE' | 'DONE', summary: string, { text, time }: { text: string; time: string }) =>
			board.report(luna.session_id, { tag, summary, message: text, time, hcom_name: 'luna', workspace: luna.workspace });
		report('DECIDE', '有題號的題目', short ? { ...asked, text: '漏寫題號。' } : asked);
		done.forEach((said, index) => report('DONE', reports[index]!, said));
		board.list([luna]);
		board.setHcom({ agents: [...agents.map((agent) => listed(agent)), { name: 'luna', session_id: luna.session_id, status: 'listening', launch_context: { pane_id: 'wA:p1' } }] });
		writeFileSync(
			join(board.dir, 'herdr.json'),
			JSON.stringify({
				agents: [{ agent: 'claude', agent_session: { kind: 'id', value: luna.session_id }, agent_status: 'idle', cwd: luna.workspace, pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA' }],
				panes: [{ pane_id: 'wA:p1', workspace_id: 'wA', cwd: luna.workspace }],
				workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
				tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: 'lat' }]
			})
		);
		const login = await board.login('strips');
		await board.refresh(login);

		chrome = await launchChrome({ scripts: minFont ? [`localStorage.setItem('lat-board-min-font', '${minFont}')`] : [], args: WHEEL_WINDOW });
		const { tab } = chrome;
		const [name, value] = login.split('=');
		await tab.send('Network.setCookie', { name, value, url: board.url });
		await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: short ? 1300 : 844, deviceScaleFactor: 1, mobile: true });
		const opened = `(document.querySelector('.history .placed [data-opened]') ?? document.querySelector('.history .placed'))`;
		const strips = `[...document.querySelectorAll('.pd-banner')].filter((strip) => strip.offsetParent)`;
		return {
			tab,
			close,
			opened,
			setPd: (waits: boolean) =>
				writeFileSync(
					join(board.dir, 'pd.json'),
					JSON.stringify({ pending: waits ? [{ id: 3, waiting: 30, remaining: 600, caller: 'luna', item: 'item', item_id: 'item-3', fields: ['password'], argv: ['true'], cwd: '/' }] : [] })
				),
			async propose(): Promise<string> {
				const reply = parsed(await submit(board, agents[0]!, commandTask(agents[0]!.folder)));
				expect(reply).toMatchObject({ ok: true });
				return reply.id;
			},
			withdraw: async (id: string) => expect(parsed(await asAgent(board, agents[0]!, ['--json', 'withdraw', id]))).toMatchObject({ ok: true }),
			/** A new message at the top of the conversation. */
			async say(text: string) {
				appendFileSync(record, JSON.stringify({ kind: 'assistant', time: ago(0), text }) + '\n');
				await board.refresh(login);
				await tab.until(shown(text), text);
				await new Promise((resolve) => setTimeout(resolve, 400));
			},
			/** Fold a sheet, as 稍後 does; `press`: with a real pointer. */
			async fold(sheet: '.pd' | '.tp', press = false) {
				await tab.until(`!!document.querySelector('.inbox ${sheet} button.later')`, `${sheet} open`);
				if (press) await tab.pointerClick(`.inbox ${sheet} button.later`);
				else await tab.eval(`document.querySelector('.inbox ${sheet} button.later').click()`);
				await tab.until(`!document.querySelector('.inbox ${sheet} button.later')`, `${sheet} folded`);
			},
			async start() {
				await tab.navigate(`${board.url}/`);
				await tab.boardStarted();
			},
			async open(title: string, way: 'inbox' | 'herdr' = 'inbox') {
				if (way === 'inbox') {
					// The board keeps the tab last picked.
					await tab.eval(`document.querySelector('[data-middle="inbox"]').click()`);
					const row = `[...document.querySelectorAll('.inbox .row[data-item]')].find((row) => row.innerText.includes('${title}'))`;
					await tab.until(`!!${row}`, `the row of ${title}`);
					await tab.eval(`${row}.querySelector('button').click()`);
				} else {
					const agent = `document.querySelector('.inbox button.agent[data-agent="${luna.session_id}"]')`;
					await tab.eval(`document.querySelector('[data-middle="agents"]').click()`);
					await tab.until(`!!${agent}`, 'the controller on the Herdr tab');
					await tab.eval(`${agent}.click()`);
					const bar = `[...document.querySelectorAll('.detail .questions .question')].find((bar) => bar.innerText.includes('${title}'))`;
					await tab.until(`!!${bar} && !!document.querySelector('.history li.said')`, `the bar of ${title}`);
					await tab.eval(`${bar}.click()`);
				}
				await tab.until(`!document.querySelector('.placeholder') && !!${opened}?.innerText.includes('${title}')`, `${title} placed`);
				// Past the moment it is kept in place.
				await new Promise((resolve) => setTimeout(resolve, 2800));
			},
			/** Wait for this many strips, and for what follows them to be done. */
			async shown(count: number) {
				await tab.until(`${strips}.length === ${count}`, `${count} strips`);
				await new Promise((resolve) => setTimeout(resolve, 400));
			},
			/** Where the opened card starts and the bar with its strips ends. */
			where: () =>
				tab.eval<{ top: number; under: number; strips: number; font: string }>(`({
					top: ${opened}.getBoundingClientRect().top,
					under: Math.max(document.querySelector('.topbar').getBoundingClientRect().bottom, ...${strips}.map((strip) => strip.getBoundingClientRect().bottom)),
					strips: ${strips}.length,
					font: document.documentElement.style.getPropertyValue('--min-font')
				})`)
		};
	} catch (error) {
		await close();
		throw error;
	}
}

for (const minFont of [null, 24]) {
	test.skipIf(!CHROME)(`390px, smallest font ${minFont ?? 'not set'}: what is opened from the inbox or the Herdr tab is clear of the folded pd and proposal strips`, async () => {
		const phone = await stripsBoard(minFont, ['交付 0', '交付 1', '交付 2']);
		try {
			const problems: string[] = [];
			for (const count of [0, 1, 2]) {
				if (count === 1) phone.setPd(true);
				if (count === 2) await phone.propose();
				// The Herdr tab shows no copy before the card: placed by its scroll margin alone.
				const ways = [['有題號的題目', 'inbox'], ['漏寫題號的題目', 'inbox'], [`交付 ${count}`, 'inbox'], ['漏寫題號的題目', 'herdr']] as const;
				for (const [title, way] of ways) {
					await phone.start();
					for (const sheet of (['.pd', '.tp'] as const).slice(0, count)) await phone.fold(sheet);
					await phone.open(title, way);
					const { top, under, strips, font } = await phone.where();
					expect([strips, font]).toEqual([count, minFont ? `${minFont}px` : '']);
					// Clear of them but for a part of a pixel, and not far below.
					if (top < under - 1 || top > under + 40) problems.push(`${count} strips, ${title} (${way}): top ${top}, strips end at ${under}`);
				}
			}
			expect(problems).toEqual([]);
		} finally {
			await phone.close();
		}
	}, 120_000);

	test.skipIf(!CHROME)(`390px, smallest font ${minFont ?? 'not set'}: an opened card stays as far below the strips as they come and go, its draft and focus kept`, async () => {
		const phone = await stripsBoard(minFont, ['交付']);
		const { tab, opened } = phone;
		try {
			const problems: string[] = [];
			for (const [title, way] of [['漏寫題號的題目', 'inbox'], ['有題號的題目', 'inbox'], ['交付', 'inbox'], ['漏寫題號的題目', 'herdr']] as const) {
				await phone.start();
				await phone.open(title, way);
				await phone.shown(0);
				const start = await phone.where();
				const gap = start.top - start.under;
				// Every scroll the page makes itself: one for each change, none of them taken back.
				await tab.eval(`(() => {
					window.moves = [];
					const scrollBy = window.scrollBy.bind(window);
					window.scrollBy = (x, y) => { if (Math.abs(y) >= 0.5) window.moves.push(y); scrollBy(x, y); };
				})()`);
				const check = async (step: string, moves = 1) => {
					const { top, under } = await phone.where();
					const made = await tab.eval<number[]>(`window.moves.splice(0)`);
					if (made.length > moves) problems.push(`${title} (${way}), ${step}: scrolled by ${made.join(', ')}`);
					// The first strip covers the bar's border: a pixel less.
					if (Math.abs(top - under - gap) > 1.5) problems.push(`${title} (${way}), ${step}: ${top - under} below the strips, not ${gap}`);
				};
				const note = `${opened}.querySelector('textarea')`;
				const asks = title !== '交付';
				const draft = `草稿 ${title} ${way}`;
				if (asks) {
					await tab.eval(`${note}.focus({ preventScroll: true })`);
					await tab.send('Input.insertText', { text: draft });
				}
				await phone.shown(0);
				await check('before any strip');
				phone.setPd(true);
				await phone.fold('.pd');
				await phone.shown(1);
				await check('pd folded');
				const proposal = await phone.propose();
				await phone.fold('.tp');
				await phone.shown(2);
				await check('both folded');
				// Scrolling a little and back, as a finger does, tells what keeps the reading place.
				await tab.eval(`scrollBy(0, 3)`);
				await phone.shown(2);
				await tab.eval(`scrollBy(0, -3)`);
				await phone.shown(2);
				await check('both folded, scrolled a little and back', 2);
				// Decided elsewhere, they go without a click here.
				if (asks) await tab.eval(`${note}.focus({ preventScroll: true }); window.typedIn = document.activeElement`);
				phone.setPd(false);
				await phone.shown(1);
				await check('pd gone');
				await phone.withdraw(proposal);
				await phone.shown(0);
				await check('both gone');
				if (asks) {
					const kept = await tab.eval(`[document.activeElement === window.typedIn, window.typedIn === ${note}, ${note}.value.includes('${draft}')]`);
					if (JSON.stringify(kept) !== '[true,true,true]') problems.push(`${title} (${way}): focus, box and draft kept: ${JSON.stringify(kept)}`);
				}
			}
			expect(problems).toEqual([]);
		} finally {
			await phone.close();
		}
	}, 120_000);
}

test.skipIf(!CHROME)('390px: scrolled away from the opened card, or at the top of the page, the view is not moved as the strips come and go', async () => {
	const phone = await stripsBoard(null, []);
	const { tab } = phone;
	const bothComeAndGo = async (check: (step: string) => Promise<void>) => {
		phone.setPd(true);
		await phone.fold('.pd');
		await phone.shown(1);
		await check('one strip');
		const proposal = await phone.propose();
		await phone.fold('.tp');
		await phone.shown(2);
		await check('two strips');
		phone.setPd(false);
		await phone.shown(1);
		await check('one strip again');
		await phone.withdraw(proposal);
		await phone.shown(0);
		await check('no strip again');
	};
	try {
		const problems: string[] = [];
		await phone.start();
		await phone.open('漏寫題號的題目');
		await tab.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 500, deltaX: 0, deltaY: 150 });
		await phone.shown(0);
		await tab.eval(`window.reading = [...document.querySelectorAll('.history li.said')].find((li) => li.getBoundingClientRect().bottom > 500)`);
		const reading = () => tab.eval<number>(`window.reading.getBoundingClientRect().top`);
		const was = await reading();
		expect((await phone.where()).top).toBeLessThan(0);
		await bothComeAndGo(async (step) => {
			const top = await reading();
			if (Math.abs(top - was) > 1) problems.push(`scrolled away, ${step}: at ${top}, not ${was}`);
		});

		// At the top, the room the bar keeps moves what follows it, once.
		await tab.eval(`scrollTo(0, 0)`);
		await phone.shown(0);
		const below = () => tab.eval<number>(`document.querySelector('.topbar').nextElementSibling.getBoundingClientRect().top - Math.max(document.querySelector('.topbar').getBoundingClientRect().bottom, ...[...document.querySelectorAll('.pd-banner')].map((strip) => strip.getBoundingClientRect().bottom))`);
		const gap = await below();
		await bothComeAndGo(async (step) => {
			const [now, scrolled] = [await below(), await tab.eval<number>('scrollY')];
			if (Math.abs(now - gap) > 1.5 || scrolled !== 0) problems.push(`at the top, ${step}: ${now} below the strips, not ${gap}; scrolled ${scrolled}`);
		});
		expect(problems).toEqual([]);
	} finally {
		await phone.close();
	}
}, 90_000);

for (const anchoring of [true, false]) {
	for (const minFont of [null, 24]) {
		const how = `smallest font ${minFont ?? 'not set'}, ${anchoring ? 'with' : 'without'} the browser keeping what is read in place`;
		test.skipIf(!CHROME)(`390px, ${how}: near the conversation's start, an opened card follows the strips by their height, and a new message does not move it`, async () => {
			const phone = await stripsBoard(minFont, [], true);
			const { tab, opened } = phone;
			try {
				const problems: string[] = [];
				// Opened with no strip, then with both.
				for (const first of [0, 2]) {
					await phone.start();
					if (!anchoring) await tab.eval(`document.head.append(Object.assign(document.createElement('style'), { textContent: '* { overflow-anchor: none !important; }' }))`);
					let proposal = '';
					const come = async () => {
						phone.setPd(true);
						await phone.fold('.pd', true);
						proposal = await phone.propose();
						await phone.fold('.tp', true);
					};
					if (first) await come();
					await phone.open('有題號的題目');
					await phone.shown(first);
					// The space after the conversation is what lets the card up there.
					expect(await tab.eval<number>(`document.querySelector('.history > .tail').offsetHeight`)).toBeGreaterThan(140);
					const start = await phone.where();
					const gap = start.top - start.under;
					const check = async (step: string) => {
						const { top, under } = await phone.where();
						if (Math.abs(top - under - gap) > 1.5) problems.push(`opened with ${first}, ${step}: ${top - under} below the strips, not ${gap}`);
					};
					if (!first) {
						await come();
						await phone.shown(2);
						await check('both come');
						await phone.say(`新的話 ${first}-1。`);
						await check('both come, then a message');
					}
					phone.setPd(false);
					await phone.shown(1);
					await check('one gone');
					await phone.withdraw(proposal);
					await phone.shown(0);
					await check('both gone');
					await phone.say(`新的話 ${first}-2。`);
					await check('both gone, then a message');
					expect(await tab.eval(`!!${opened}`)).toBe(true);
				}
				expect(problems).toEqual([]);
			} finally {
				await phone.close();
			}
		}, 90_000);
	}
}
