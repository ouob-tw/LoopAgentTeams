// A question's card in its controller's conversation stays at the first message that asked it:
// before the answer, once it is sent, once it is recorded, after a reload, and when later messages
// name the question again, as a controller's tag line does while it still waits. The pages in a
// real browser, on the built board with fake data.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { question, startFixture, type Fixture } from '../harness.ts';
import { commandTask, listed, parsed, submit, withAgents } from '../task-proposal-fixture.ts';
import { CHROME, launchChrome, type Browser } from '../browser.ts';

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

for (const minFont of [null, 24]) {
	test.skipIf(!CHROME)(`390px, smallest font ${minFont ?? 'not set'}: what is opened from the inbox or the Herdr tab is clear of the folded pd and proposal strips`, async () => {
		const { board, agents } = await withAgents([{ name: 'zomona', client: 'codex' }], { env: { LAT_BOARD_PD_SECONDS: '1' } });
		let chrome: Browser | undefined;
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
			// One report for each count of strips: opened, it is read and leaves the inbox.
			const done = [0, 1, 2].map((count) => ({ kind: 'assistant', time: ago(300 - count), text: `做完第 ${count} 件。\n\nDONE: 交付 ${count}` }));
			mkdirSync(join(board.dir, 'transcripts'), { recursive: true });
			writeFileSync(
				join(board.dir, 'transcripts', `${luna.session_id}.jsonl`),
				[...filler(600), asked, ...filler(400), ...done, ...filler(200)].map((line) => JSON.stringify(line) + '\n').join('')
			);
			const report = (tag: 'DECIDE' | 'DONE', summary: string, { text, time }: { text: string; time: string }) =>
				board.report(luna.session_id, { tag, summary, message: text, time, hcom_name: 'luna', workspace: luna.workspace });
			report('DECIDE', '有題號的題目', asked);
			done.forEach((said, count) => report('DONE', `交付 ${count}`, said));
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

			chrome = await launchChrome({ scripts: minFont ? [`localStorage.setItem('lat-board-min-font', '${minFont}')`] : [] });
			const { tab } = chrome;
			const [name, value] = login.split('=');
			await tab.send('Network.setCookie', { name, value, url: board.url });
			await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
			const problems: string[] = [];
			for (const count of [0, 1, 2]) {
				if (count === 1) writeFileSync(join(board.dir, 'pd.json'), JSON.stringify({ pending: [{ id: 3, waiting: 30, remaining: 600, caller: 'luna', item: 'item', item_id: 'item-3', fields: ['password'], argv: ['true'], cwd: '/' }] }));
				if (count === 2) expect(parsed(await submit(board, agents[0], commandTask(agents[0].folder)))).toMatchObject({ ok: true });
				// The Herdr tab shows no copy before the card: placed by its scroll margin alone.
				const ways = [['有題號的題目', 'inbox'], ['漏寫題號的題目', 'inbox'], [`交付 ${count}`, 'inbox'], ['漏寫題號的題目', 'herdr']] as const;
				for (const [title, way] of ways) {
					await tab.navigate(`${board.url}/`);
					await tab.boardStarted();
					for (const sheet of ['.inbox .pd', '.inbox .tp'].slice(0, count)) {
						await tab.until(`!!document.querySelector('${sheet} button.later')`, `${sheet} open`);
						await tab.eval(`document.querySelector('${sheet} button.later').click()`);
						await tab.until(`!document.querySelector('${sheet} button.later')`, `${sheet} folded`);
					}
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
					const opened = `(document.querySelector('.history .placed [data-opened]') ?? document.querySelector('.history .placed'))`;
					await tab.until(`!document.querySelector('.placeholder') && !!${opened}?.innerText.includes('${title}')`, `${title} placed`);
					// Past the moment it is kept in place.
					await new Promise((resolve) => setTimeout(resolve, 2800));
					const { top, under, strips, font } = await tab.eval<{ top: number; under: number; strips: number; font: string }>(`(() => {
						const strips = [...document.querySelectorAll('.pd-banner')].filter((strip) => strip.offsetParent);
						return {
							top: ${opened}.getBoundingClientRect().top,
							under: Math.max(document.querySelector('.topbar').getBoundingClientRect().bottom, ...strips.map((strip) => strip.getBoundingClientRect().bottom)),
							strips: strips.length,
							font: document.documentElement.style.getPropertyValue('--min-font')
						};
					})()`);
					expect([strips, font]).toEqual([count, minFont ? `${minFont}px` : '']);
					// Clear of them but for a part of a pixel, and not far below.
					if (top < under - 1 || top > under + 40) problems.push(`${count} strips, ${title} (${way}): top ${top}, strips end at ${under}`);
				}
			}
			expect(problems).toEqual([]);
		} finally {
			await chrome?.close();
			await board.cleanup();
		}
	}, 120_000);
}
