// The page the user has open during a call (#1139), through the built board with a fake Codex: what
// the backend is given of it, before which sentence, and how much of it.
import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep, until, type Fixture } from '../harness.ts';
import { begin, page, sent, setVoice, step, voiceBoard, voiceLog } from '../voice-call-fixture.ts';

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
let n = 0;
async function call() {
	const made = await voiceBoard(fixtures);
	const mine = await begin(made.fixture, made.cookie);
	const open = async (id: string | null, at = ++n) => expect((await page(made.fixture, made.cookie, mine, { open: { id, n: at } })).status).toBe(200);
	return { ...made, mine, open };
}
/** A sentence as it really comes: its words first, its hand-off a while after. */
let items = 0;
async function speak(fixture: Fixture, text: string, during: () => unknown = () => undefined) {
	const before = voiceLog(fixture).filter((entry) => entry.turn && entry.text).length;
	step(fixture, { part: 'user', text: text.slice(0, 1) });
	await sleep(700);
	await during();
	step(fixture, { handoff: `page_item_${++items}`, words: [text] }, { emit: { method: 'thread/realtime/transcript/done', params: { role: 'user', text } } });
	await until(() => voiceLog(fixture).filter((entry) => entry.turn && entry.text).length > before, 3_000, 'its turn');
	await sleep(200);
}

test('each sentence finds the page open when it was begun already given, with what came to it since; nothing is given while nobody speaks', async () => {
	const { fixture, open, mine, cookie } = await call();
	await open('s-shop');
	await sleep(600);
	expect(given(fixture)).toEqual([]);
	// The page changes while the sentence is still said, and after: it is about the one it was begun on.
	await speak(fixture, '他做到哪了', () => open('s-poster'));
	expect(given(fixture)).toEqual([{ about: '使用者接下來說的話', page: { id: 's-shop', name: 'kilo', kind: '主控', status: expect.any(String) }, messages: [{ from: 'agent', time: '2026-12-27T01:00:00.000Z', text: '匯出功能的測試跑完了，共 42 項通過。' }] }]);
	const order = voiceLog(fixture).flatMap((entry) => (entry.method === 'thread/inject_items' ? ['page'] : entry.turn && entry.text ? ['turn'] : []));
	expect(order).toEqual(['page', 'turn']);

	// The next sentence is about the new page, with a message that came after it was opened.
	await sleep(500);
	say(fixture, 's-poster', [{ text: '海報排版好了' }]);
	await speak(fixture, '剛剛那段是什麼意思');
	expect(given(fixture)[1]).toMatchObject({ page: { id: 's-poster', name: 'bure' }, messages: [{ text: '海報排版好了' }] });
	// Still there: only what is new.
	say(fixture, 's-poster', [{ kind: 'user', text: '好' }, { text: '開始印' }]);
	await speak(fixture, '然後呢');
	expect(given(fixture)[2]).toMatchObject({ page: { id: 's-poster' }, new_messages: [{ from: 'user', text: '好' }, { from: 'agent', text: '開始印' }] });
	await speak(fixture, '還有嗎');
	expect(given(fixture)).toHaveLength(3);

	// Word that comes late does not undo a newer one.
	await open(null);
	await page(fixture, cookie, mine, { open: { id: 's-shop', n: n - 1 } });
	await sleep(500);
	await speak(fixture, '叫他停');
	expect(given(fixture)).toHaveLength(4);
	expect(given(fixture)[3]).toMatchObject({ page: null, note: expect.stringContaining('反問') });
	// What the pages say is in no log.
	expect(fixture.serverOutput()).not.toMatch(/海報排版|開始印|42 項/);
}, 40_000);

test('the page is the newest messages within the limits, the oldest left out and a long one cut and marked', async () => {
	const { fixture, open } = await call();
	say(fixture, 's-poster', [...Array.from({ length: 30 }, (_, i) => ({ text: `第${i}則` })), { text: '長'.repeat(9_000) }, { text: '最後一則' }]);
	await open('s-poster');
	await speak(fixture, '他說什麼');
	const [{ messages, earlier }] = given(fixture);
	expect(messages).toHaveLength(12);
	expect(messages[0].text).toBe('第20則');
	expect(messages.at(-1).text).toBe('最後一則');
	expect(messages.at(-2).text).toHaveLength(1_500);
	expect(messages.at(-2).text).toEndWith('…（這則太長，後面省略）');
	expect(earlier).toBe('更早的訊息沒有附上');
	say(fixture, 's-shop', Array.from({ length: 12 }, () => ({ text: '滿'.repeat(1_400) })));
	await open('s-shop');
	await sleep(500);
	await speak(fixture, '這個呢');
	expect(given(fixture)[1].messages).toHaveLength(4);
}, 30_000);

test('a page that cannot be read is told as such, in time for the sentence, and given once it can', async () => {
	const { fixture, open } = await call();
	writeFileSync(join(fixture.dir, 'transcripts', 's-poster.fail'), 'unreadable');
	await open('s-poster');
	await speak(fixture, '他說什麼');
	expect(given(fixture)[0]).toMatchObject({ page: { id: 's-poster' }, messages_unread: expect.any(String) });
	expect(given(fixture)[0].messages).toBeUndefined();
	fixture.setHelper({ output: { controllers: fixture.listed() }, transcriptChildMs: 3_000 });
	await open('s-shop');
	await sleep(500);
	await speak(fixture, '這個呢');
	expect(given(fixture)[1]).toMatchObject({ page: { id: 's-shop' }, messages_unread: expect.stringContaining('還在讀') });
	fixture.setHelper({ output: { controllers: fixture.listed() } });
	await sleep(3_000);
	await speak(fixture, '現在呢');
	expect(given(fixture).at(-1)).toMatchObject({ page: { id: 's-shop', name: 'kilo' }, messages: [{ text: expect.stringContaining('42 項') }] });
}, 40_000);

test('a sentence the board hands on is about its page too; one said during a turn is told of its page with its hand-off', async () => {
	const { fixture, open } = await call();
	setVoice(fixture, { turns: { 海報: { delayMs: 2_500, reply: '好了。' } } });
	await open('s-poster');
	await sleep(500);
	step(fixture, { said: 'user', text: '海報好了沒' });
	await until(() => sent(fixture, 'turn/start').length === 1, 4_000, 'the hand-on');
	const log = voiceLog(fixture);
	expect(log.findIndex((entry) => entry.method === 'thread/inject_items')).toBeLessThan(log.findIndex((entry) => entry.method === 'turn/start'));
	expect(given(fixture)[0].page.id).toBe('s-poster');

	await open('s-shop');
	await sleep(500);
	step(fixture, { part: 'user', text: '這' });
	await sleep(600);
	// The turn still works on the sentence before.
	expect(given(fixture)).toHaveLength(1);
	step(fixture, { handoff: 'during', words: ['這個呢'] });
	await count(fixture, 2);
	expect(given(fixture)[1]).toMatchObject({ about: expect.stringContaining('最新的一句'), page: { id: 's-shop' } });
}, 30_000);

test('however long the call, the backend\'s conversation stays within a limit: emptied while nobody talks, or by Codex amid a turn, it is told the talk and the page anew', async () => {
	const { fixture, open, heard } = await call();
	expect(sent(fixture, 'thread/start')[0].config).toMatchObject({ model_auto_compact_token_limit: 90_000, 'features.token_budget': { enabled: true } });
	setVoice(fixture, { turns: { 他做到: { reply: '好了。' }, 然後: { delayMs: 1_500, reply: '沒有了。' } } });
	const used = (totalTokens: number) => step(fixture, { emit: { method: 'thread/tokenUsage/updated', params: { turnId: 'x', tokenUsage: { last: { totalTokens } } } } });
	const emptied = () => sent(fixture, 'thread/compact/start').length;
	const all = () => sent(fixture, 'thread/inject_items').map(({ items: [made, { output }] }) => [made.name, output]);
	await open('s-shop');
	await speak(fixture, '他做到哪了');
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

	await speak(fixture, '然後呢');
	expect(all()).toHaveLength(3);
	expect(JSON.parse(all()[2][1])).toMatchObject({ page: { id: 's-shop' }, messages: [{ text: expect.stringContaining('42 項') }] });
	step(fixture, { emit: { method: 'item/completed', params: { turnId: 'turn-3', item: { type: 'contextCompaction', id: 'c1' } } } });
	await until(() => all().length === 5, 2_000, 'the talk and the page, amid the turn');
	expect(all().slice(3).map(([name]) => name)).toEqual(['conversation_so_far', 'open_page']);
	expect(JSON.parse(all()[4][1])).toMatchObject({ about: expect.stringContaining('最新的一句'), messages: [{}] });
}, 40_000);

test('a call taken over, or connected again, goes by the page open on the device that has it now', async () => {
	const { fixture, cookie, open, mine } = await call();
	await open('s-shop');
	await speak(fixture, '他做到哪了');
	const other = await fixture.login();
	const theirs = await begin(fixture, other);
	await page(fixture, other, theirs, { open: { id: 's-poster', n: 0 } });
	expect((await page(fixture, cookie, mine, { open: { id: 's-shop', n: ++n } })).status).toBe(409);
	await speak(fixture, '他呢');
	expect(given(fixture).at(-1).page.id).toBe('s-poster');
	await fixture.fetch('/api/voice-call', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: theirs.key, reason: '語音連線中斷' }), cookie: other });
	const again = await begin(fixture, other, theirs.key);
	await page(fixture, other, again, { open: { id: 's-shop', n: 0 } });
	await speak(fixture, '這個呢');
	expect(given(fixture)).toHaveLength(3);
	expect(given(fixture)[2]).toMatchObject({ page: { id: 's-shop' }, messages: [{}] });
}, 40_000);
