// The page the user has open during a call (ouob-tw/LoopAgentTeams-work#1139),
// through the built board with a fake Codex: what the backend is given of it, before which sentence,
// how much of it, and that an action keeps to it.
import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsonLines, sleep, until, type Fixture } from '../harness.ts';
import { begin, listen, page, sent, setVoice, step, voiceBoard, voiceLog, type Mine } from '../voice-call-fixture.ts';

const fixtures: Fixture[] = [];
afterEach(async () => {
	await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});
const say = (fixture: Fixture, id: string, items: { kind?: string; text: string }[]) =>
	appendFileSync(join(fixture.dir, 'transcripts', `${id}.jsonl`), items.map(({ kind = 'assistant', text }) => JSON.stringify({ kind, time: '2026-12-30T01:00:00.000Z', text }) + '\n').join(''));
/** What the backend was given of the open page, in order. */
const given = (fixture: Fixture): any[] => sent(fixture, 'thread/inject_items').map(({ items }) => {
	expect(items.map((item: any) => item.type)).toEqual(['function_call', 'function_call_output']);
	expect(items[0]).toMatchObject({ name: 'open_page', call_id: items[1].call_id });
	return JSON.parse(items[1].output);
});
const count = (fixture: Fixture, n: number) => until(() => given(fixture).length >= n, 5_000, `${n} pages given`);
async function call(plan: object = {}) {
	const made = await voiceBoard(fixtures, {}, plan);
	const mine = await begin(made.fixture, made.cookie);
	return { ...made, ...talker(made.fixture, made.cookie, mine, made.heard), mine };
}
let items = 0;
/** A page that has the call, telling of sentences as the browser does. */
function talker(fixture: Fixture, cookie: string, mine: Mine, heard: Awaited<ReturnType<typeof listen>>) {
	const link = (...links: object[]) => page(fixture, cookie, mine, { links });
	/** The user begins a sentence on the page of `id`. */
	const starts = async (id: string | null, text: string, unclear = false) => {
		const sentence = { turn: `voice_turn_${++items}`, item: `page_item_${items}`, text };
		expect((await link({ turn: sentence.turn, page: unclear ? null : { id } })).status).toBe(200);
		step(fixture, { part: 'user', text: text.slice(0, 1) });
		return sentence;
	};
	type Said = Awaited<ReturnType<typeof starts>>;
	const handsOff = async ({ turn, item, text }: Said) => {
		// A fake turn can start and finish as soon as it sees the hand-off.
		expect((await link({ item, turn })).status).toBe(200);
		step(fixture, { handoff: item, words: [text] });
	};
	const finishes = async ({ turn, text }: Said) => {
		step(fixture, { emit: { method: 'thread/realtime/transcript/done', params: { role: 'user', text } } });
		await link({ turn, text });
	};
	/** A sentence as it mostly comes: its hand-off 0.7 s after its first word, then its transcript. */
	const speak = async (id: string | null, text: string, during: () => unknown = () => undefined) => {
		await until(() => heard.latest()?.callId === mine.callId && heard.latest()?.phase === 'listening', 5_000, 'the call listening before the next sentence');
		const previousLine = heard.latest()?.lines.at(-1)?.id ?? 0;
		const hasWords = (words: string) => heard.latest()?.lines.some((line) => line.id > previousLine && line.kind === 'user' && line.text === words);
		const before = turnsOf(fixture).length;
		const sentence = await starts(id, text);
		await until(() => hasWords(text.slice(0, 1)), 5_000, 'the board receives the first word');
		await sleep(700);
		await during();
		await handsOff(sentence);
		await finishes(sentence);
		await until(() => turnsOf(fixture).length > before, 3_000, 'its turn');
		await until(() => hasWords(text), 5_000, 'the board receives the full transcript');
	};
	return { link, starts, handsOff, finishes, speak };
}
const turnsOf = (fixture: Fixture) => voiceLog(fixture).filter((entry) => entry.turn && entry.text);
const results = (fixture: Fixture) => voiceLog(fixture).filter((entry) => entry.tool).map((entry) => JSON.parse(entry.result.contentItems[0].text));
const interrupted = (fixture: Fixture) => jsonLines(join(fixture.dir, 'herdr-calls.jsonl')).filter((call: string[]) => call.includes('send-keys')).length + jsonLines(join(fixture.dir, 'inject-calls.jsonl')).length;

test('each sentence finds the page it was begun on already given, with what came to it since; nothing is given while nobody speaks', async () => {
	const { fixture, speak, starts, handsOff, finishes } = await call();
	await sleep(600);
	expect(given(fixture)).toEqual([]);
	await speak('s-shop', '他做到哪了');
	expect(given(fixture)).toEqual([{ about: '使用者接下來說的話', page: { id: 's-shop', name: 'kilo', kind: '主控', status: expect.any(String) }, messages: [{ from: 'agent', time: '2026-12-27T01:00:00.000Z', text: '匯出功能的測試跑完了，共 42 項通過。' }] }]);
	const order = voiceLog(fixture).flatMap((entry) => (entry.method === 'thread/inject_items' ? ['page'] : entry.turn && entry.text ? ['turn'] : []));
	expect(order).toEqual(['page', 'turn']);

	say(fixture, 's-poster', [{ text: '海報排版好了' }]);
	await speak('s-poster', '剛剛那段是什麼意思');
	expect(given(fixture)[1]).toMatchObject({ page: { id: 's-poster', name: 'bure' }, messages: [{ text: '海報排版好了' }] });
	// Still there: only what is new.
	say(fixture, 's-poster', [{ kind: 'user', text: '好' }, { text: '開始印' }]);
	await speak('s-poster', '然後呢');
	expect(given(fixture)[2]).toMatchObject({ page: { id: 's-poster' }, new_messages: [{ from: 'user', text: '好' }, { from: 'agent', text: '開始印' }] });
	await speak('s-poster', '還有嗎');
	expect(given(fixture)).toHaveLength(3);

	// The list, after an agent's page.
	await speak(null, '叫他停');
	expect(given(fixture)).toHaveLength(4);
	expect(given(fixture)[3]).toMatchObject({ page: null, note: expect.stringContaining('反問') });
	// Where the browser cannot tell.
	const doubtful = await starts('s-shop', '叫他等', true);
	await handsOff(doubtful);
	await finishes(doubtful);
	await count(fixture, 5);
	expect(given(fixture)[4]).toMatchObject({ page: null, unclear: true, note: expect.stringContaining('什麼都不做') });
	// What the pages say is in no log.
	expect(fixture.serverOutput()).not.toMatch(/海報排版|開始印|42 項/);
}, 40_000);

test('a hand-off that comes after the next sentence was begun gets its own page, and each action is held to the page of its sentence', async () => {
	const act = (name: string, target: string, more: object = {}) => ({ name, args: { target, named: false, ...more } });
	const { fixture, starts, handsOff, finishes } = await call({ turns: { 叫他停: { tools: [act('interrupt', 's-poster'), act('interrupt', 's-shop')], delayMs: 1_200, reply: '好了。' }, 叫他等: { tools: [act('interrupt', 's-poster')], reply: '好了。' } } });
	say(fixture, 's-poster', [{ text: '海報排版好了' }]);
	const first = await starts('s-shop', '叫他停');
	await sleep(400);
	await finishes(first);
	const second = await starts('s-poster', '這個呢');
	await sleep(600);
	// What is to come first is the sentence on the page before.
	expect(given(fixture).map(({ page }) => page.id)).toEqual(['s-shop']);
	await handsOff(first);
	await until(() => results(fixture).length === 2, 5_000, 'both tried');
	expect(results(fixture)[0]).toMatchObject({ ok: false, reason: expect.stringContaining('s-shop') });
	expect(results(fixture)[1].reason ?? '').not.toContain('什麼都沒做：這句話');
	// The second joins the turn: its page comes with its words.
	await handsOff(second);
	await finishes(second);
	await count(fixture, 2);
	expect(given(fixture)[1]).toMatchObject({ about: '使用者說的「這個呢」', page: { id: 's-poster' }, messages: [{ text: '海報排版好了' }] });
}, 40_000);

test('two sentences of two pages in one turn: an action must say which it is for', async () => {
	const stop = (more: object) => ({ name: 'interrupt', args: { target: 's-poster', named: false, ...more } });
	const { fixture, starts, handsOff } = await call({ turns: { 他做到哪了: { delayMs: 0, tools: [{ name: 'read_progress', args: { target: 's-shop' } }, stop({}), stop({ sentence: `voice_turn_${items + 1}` })], reply: '好了。' } } });
	// The first tool is slow, so that the second sentence is there when the turn acts.
	fixture.setHelper({ output: { controllers: fixture.listed() }, transcriptChildMs: 1_500 });
	const first = await starts('s-shop', '他做到哪了');
	await handsOff(first);
	const second = await starts('s-poster', '叫他停');
	await handsOff(second);
	await until(() => results(fixture).length === 3, 10_000, 'the tools');
	expect(results(fixture)[1]).toMatchObject({ ok: false, reason: expect.stringContaining('不同的頁面') });
	expect(results(fixture)[2]).toMatchObject({ ok: false, reason: expect.stringContaining('s-shop') });
	expect(interrupted(fixture)).toBe(0);
}, 40_000);

test('an action whose sentence has no known page waits for the browser, and is not done when that is unclear, late or the list', async () => {
	const { fixture, link, starts, handsOff } = await call({ turns: { 叫他: { tools: [{ name: 'interrupt', args: { target: 's-shop', named: false } }], reply: '好了。' } } });
	const n = () => results(fixture).length;
	// The word on the page is 1 s behind the hand-off.
	step(fixture, { part: 'user', text: '叫' }, { handoff: 'late', words: ['叫他停一'] });
	await link({ item: 'late', turn: 'late-turn' });
	await sleep(1_000);
	expect(n()).toBe(0);
	await link({ turn: 'late-turn', page: { id: 's-poster' } });
	await until(() => n() === 1, 3_000, 'the first');
	expect(results(fixture)[0]).toMatchObject({ ok: false, reason: expect.stringContaining('s-poster') });
	await sleep(300);
	// It never comes.
	step(fixture, { part: 'user', text: '叫' }, { handoff: 'never', words: ['叫他停二'] });
	await until(() => n() === 2, 5_000, 'the second');
	await sleep(300);
	await handsOff(await starts(null, '叫他停三'));
	await until(() => n() === 3, 3_000, 'the third');
	await sleep(300);
	await handsOff(await starts('s-shop', '叫他停四', true));
	await until(() => n() === 4, 3_000, 'the fourth');
	for (const result of results(fixture).slice(1)) expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('請反問') });
	expect(interrupted(fixture)).toBe(0);
}, 40_000);

test('a message that lands while a short sentence is said is given with it, and what a slow page gave before is marked', async () => {
	const { fixture, speak, starts, handsOff } = await call({ turns: { 到哪: { delayMs: 1_000, reply: '好了。' }, 現在: { delayMs: 4_000, reply: '好了。' } } });
	await speak('s-shop', '到哪了', () => say(fixture, 's-shop', [{ text: '剛剛又跑完一輪' }]));
	await until(() => JSON.stringify(given(fixture)).includes('剛剛又跑完一輪'), 900, 'the message, amid the turn');
	await sleep(1_300);

	fixture.setHelper({ output: { controllers: fixture.listed() }, transcriptChildMs: 2_500 });
	const before = given(fixture).length;
	await handsOff(await starts('s-shop', '現在呢'));
	await count(fixture, before + 1);
	expect(given(fixture)[before]).toMatchObject({ page: { id: 's-shop' }, may_be_behind: expect.any(String) });
	await until(() => given(fixture).length > before + 1, 5_000, 'what was read');
	expect(given(fixture).at(-1).may_be_behind).toBeUndefined();
}, 40_000);

test('the page is the newest messages within the limits, the oldest left out and a long one cut and marked', async () => {
	const { fixture, speak } = await call();
	say(fixture, 's-poster', [...Array.from({ length: 30 }, (_, i) => ({ text: `第${i}則` })), { text: '長'.repeat(9_000) }, { text: '最後一則' }]);
	await speak('s-poster', '他說什麼');
	const [{ messages, earlier }] = given(fixture);
	expect(messages).toHaveLength(12);
	expect(messages[0].text).toBe('第20則');
	expect(messages.at(-1).text).toBe('最後一則');
	expect(messages.at(-2).text).toHaveLength(1_500);
	expect(messages.at(-2).text).toEndWith('…（這則太長，後面省略）');
	expect(earlier).toBe('更早的訊息沒有附上');
	say(fixture, 's-shop', Array.from({ length: 12 }, () => ({ text: '滿'.repeat(1_400) })));
	await speak('s-shop', '這個呢');
	expect(given(fixture)[1].messages).toHaveLength(4);
}, 30_000);

test('a page that cannot be read is told as such, in time for the sentence, and given once it can', async () => {
	const { fixture, speak } = await call();
	writeFileSync(join(fixture.dir, 'transcripts', 's-poster.fail'), 'unreadable');
	await speak('s-poster', '他說什麼');
	expect(given(fixture)[0]).toMatchObject({ page: { id: 's-poster' }, messages_unread: expect.any(String) });
	expect(given(fixture)[0].messages).toBeUndefined();
	fixture.setHelper({ output: { controllers: fixture.listed() }, transcriptChildMs: 3_000 });
	await speak('s-shop', '這個呢');
	expect(given(fixture)[1]).toMatchObject({ page: { id: 's-shop' }, messages_unread: expect.stringContaining('還在讀') });
	fixture.setHelper({ output: { controllers: fixture.listed() } });
	await sleep(3_000);
	await speak('s-shop', '現在呢');
	expect(given(fixture).at(-1)).toMatchObject({ page: { id: 's-shop', name: 'kilo' }, messages: [{ text: expect.stringContaining('42 項') }] });
}, 40_000);

test('a sentence the board hands on has its page first, and is not handed on when that cannot be given', async () => {
	const { fixture, starts, finishes, heard } = await call();
	await finishes(await starts('s-poster', '海報好了沒'));
	await until(() => sent(fixture, 'turn/start').length === 1, 5_000, 'the hand-on');
	const log = voiceLog(fixture);
	expect(log.findIndex((entry) => entry.method === 'thread/inject_items')).toBeLessThan(log.findIndex((entry) => entry.method === 'turn/start'));
	expect(given(fixture)[0].page.id).toBe('s-poster');
	await sleep(500);
	setVoice(fixture, { refuseItems: true });
	await finishes(await starts('s-shop', '那匯出呢'));
	await until(() => heard.latest()!.lines.some((line) => line.kind === 'note'), 6_000, 'told of it');
	expect(sent(fixture, 'turn/start')).toHaveLength(1);
}, 30_000);

test('however long the call, the backend\'s conversation stays within a limit: emptied while nobody talks, or by Codex amid a turn, it is told the talk and the page anew', async () => {
	const { fixture, heard, speak, starts, handsOff } = await call();
	expect(sent(fixture, 'thread/start')[0].config).toMatchObject({ model_auto_compact_token_limit: 90_000, 'features.token_budget': { enabled: true } });
	setVoice(fixture, { turns: { 他做到: { reply: '好了。' }, 然後: { delayMs: 1_500, reply: '沒有了。' } } });
	const used = (totalTokens: number) => step(fixture, { emit: { method: 'thread/tokenUsage/updated', params: { turnId: 'x', tokenUsage: { last: { totalTokens } } } } });
	const emptied = () => sent(fixture, 'thread/compact/start').length;
	const all = () => sent(fixture, 'thread/inject_items').map(({ items: [made, { output }] }) => [made.name, output]);
	await speak('s-shop', '他做到哪了');
	step(fixture, { said: 'assistant', text: '測試跑完了' });
	used(39_000);
	await sleep(3_500);
	expect(emptied()).toBe(0);
	used(41_000);
	// Not while someone talks.
	step(fixture, { part: 'assistant', text: '另外' });
	await sleep(1_000);
	expect(emptied()).toBe(0);
	step(fixture, { said: 'assistant', text: '沒別的了' });
	await until(() => emptied() === 1, 5_000, 'emptied');
	await until(() => all().length === 2, 2_000, 'the talk');
	expect(all()[1]).toEqual(['conversation_so_far', expect.stringContaining('使用者：他做到哪了\n助理：測試跑完了')]);
	await sleep(3_000);
	expect(emptied()).toBe(1);
	// Its own turn is nobody's sentence.
	expect(heard.latest()!.phase).toBe('listening');

	await speak('s-shop', '然後呢');
	expect(all()).toHaveLength(3);
	expect(JSON.parse(all()[2][1])).toMatchObject({ page: { id: 's-shop' }, messages: [{ text: expect.stringContaining('42 項') }] });
	step(fixture, { emit: { method: 'item/completed', params: { turnId: 'turn-3', item: { type: 'contextCompaction', id: 'c1' } } } });
	await until(() => all().length === 5, 2_000, 'the talk and the page, amid the turn');
	expect(all().slice(3).map(([name]) => name)).toEqual(['conversation_so_far', 'open_page']);
	expect(JSON.parse(all()[4][1])).toMatchObject({ about: expect.stringContaining('然後呢'), messages: [{}] });

	// Not between a sentence and its hand-off either.
	await sleep(1_800);
	const pending = await starts('s-poster', '海報呢');
	used(41_000);
	await sleep(2_800);
	expect(emptied()).toBe(1);
	await handsOff(pending);
	await until(() => emptied() === 2, 6_000, 'emptied after its turn');
}, 40_000);

test('the voice is told before every sentence whose page it is about, also when nothing on it changed, and when that is not known', async () => {
	const { fixture, speak, starts, handsOff, finishes } = await call();
	const told = () => sent(fixture, 'thread/realtime/appendText').map(({ role, text }) => [role, /「(kilo|bure)」/.exec(text)?.[1] ?? null]);
	await speak('s-shop', '跟 bure 說好');
	await speak('s-shop', '跟他說改用紫色');
	await speak('s-poster', '叫他停');
	const unclear = await starts('s-shop', '叫他等', true);
	await handsOff(unclear);
	await finishes(unclear);
	await speak(null, '叫他走');
	expect(told()).toEqual([['developer', 'kilo'], ['developer', 'kilo'], ['developer', 'bure'], ['developer', null], ['developer', null]]);
	// Before the hand-off that has the voice answer.
	const log = voiceLog(fixture);
	expect(log.findIndex((entry) => entry.method === 'thread/realtime/appendText')).toBeLessThan(log.findIndex((entry) => entry.turn));
}, 30_000);

test('a call taken over, or connected again, goes by the page open on the device that has it now', async () => {
	const { fixture, speak, link } = await call();
	// Exercise the slow read deliberately. Wait for both the page identity and the transcript
	// before handing off; whether a fast helper beats the patience timer depends on host load.
	const slowTranscriptPlan = { output: { controllers: fixture.listed() }, transcriptDelayMs: 1_000 };
	fixture.setHelper(slowTranscriptPlan);
	say(fixture, 's-poster', [{ text: '海報排版好了' }]);
	await speak('s-shop', '他做到哪了', () => count(fixture, 2));
	const other = await fixture.login();
	const heard = await listen(fixture, other);
	const theirs = await begin(fixture, other);
	expect((await link({ turn: 'old', page: { id: 's-shop' } })).status).toBe(409);
	await talker(fixture, other, theirs, heard).speak('s-poster', '他呢', () => count(fixture, 4));
	expect(given(fixture).at(-1).page.id).toBe('s-poster');
	await fixture.fetch('/api/voice-call', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: theirs.key, reason: '語音連線中斷' }), cookie: other });
	const again = await begin(fixture, other, theirs.key);
	await talker(fixture, other, again, heard).speak('s-shop', '這個呢', () => count(fixture, 6));
	const shop = { id: 's-shop', name: 'kilo', text: '匯出功能的測試跑完了，共 42 項通過。' };
	const poster = { id: 's-poster', name: 'bure', text: '海報排版好了' };
	expect(given(fixture)).toMatchObject([shop, poster, shop].flatMap(({ id, name, text }) => [
		{ page: { id }, messages_unread: expect.stringContaining('還在讀') },
		{ page: { id, name }, messages: [{ text }] }
	]));
}, 40_000);
