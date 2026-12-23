// A resident agent's conversations and message box (#1034) on the built board: what an answer has to
// be, which records may be read and by whom, and that what is said is taken once.
import { join } from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { ResidentChats } from '../../src/lib/board/resident-chats.ts';
import { morariPass, sleep, until, type Fixture } from '../harness.ts';
import { conversation, prompt, residentBoard } from '../resident-fixture.ts';

let f: Awaited<ReturnType<typeof residentBoard>>;
let board: Fixture;
let cookie: string;

const AT = '2026-12-23T01:00:00Z';
const said = (kind: 'user' | 'assistant', text: string) => ({ kind, time: AT, text: kind === 'user' ? prompt([{ from: '某人', at: AT, text }], '\n\nDrafts waiting (JSON):\n[{"text":"待同意的草稿"}]') : text });
const friend = conversation({ id: 's-friend', name: '暗號朋友', own: false, lastUsedAt: '2026-12-22T01:00:00Z' });
const newer = conversation({ id: 's-newer', name: '較近的人', own: false, lastUsedAt: '2026-12-23T00:30:00Z', waiting: 2 });

beforeAll(async () => {
	f = await residentBoard({ LAT_BOARD_RESIDENTS_SECONDS: '1' });
	board = f.board;
	cookie = await board.login();
	await f.register('line', 'LINE 小號', undefined, [friend, conversation(), newer]);
	await f.register('other', '另一個', undefined, [conversation({ id: 's-other' })]);
	await f.register('plain', '沒有對話');
	for (const id of ['s-own', 's-friend', 's-newer', 's-other', 's-secret']) f.transcript(id, [said('user', `暗號問 ${id}`), said('assistant', `暗號答 ${id}`)]);
});
afterAll(() => f.stop());

const get = (path: string, as: string = cookie, init: RequestInit = {}) => board.fetch(`/api/residents${path && '/'}${path}`, { ...init, cookie: as });
const chats = async (id = 'line'): Promise<ResidentChats> => (await get(`${id}/conversations`)).json();
const stale = () => sleep(1100);
const uuid = () => crypto.randomUUID();
const say = (requestId: unknown, text: unknown, as: string = cookie, id = 'line', seen?: unknown) =>
	board.fetch(`/api/residents/${id}/send`, { method: 'POST', cookie: as, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId, text, seen }) });
const testDevice = async () => {
	const issued = await board.cli('test-login', '--url', board.url, '--label', 'qa');
	const code = issued.stdout.match(/\/login\/test#(\S+)/)![1];
	const redeemed = await board.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
	return redeemed.headers.getSetCookie()[0].split(';')[0];
};

test('the owner comes first, then the latest used; the general list says only that there are conversations', async () => {
	expect((await chats()).conversations!.map((each) => each.id)).toEqual(['s-own', 's-newer', 's-friend']);
	const listed = await (await get('')).text();
	expect(listed).not.toContain('暗號');
	expect(JSON.parse(listed).residents.map((view: { id: string; chats: boolean; sends: boolean }) => [view.id, view.chats, view.sends])).toEqual([['line', true, true], ['other', true, true], ['plain', false, false]]);
	expect((await get('plain/conversations')).status).toBe(404);
	expect((await get('nobody/conversations')).status).toBe(404);
});

test('only a conversation this agent lists now can be read, page, stream and own messages alike', async () => {
	const page = await (await get('line/transcript?session=s-friend')).json();
	expect(page.page.items.map((item: { text: string }) => item.text)).toEqual(['某人：暗號問 s-friend', '暗號答 s-friend']);
	expect((await (await get('line/transcript/mine?session=s-own')).json()).messages.map((one: { line: string }) => one.line)).toEqual(['暗號問 s-own']);
	for (const [id, session] of [['line', 's-secret'], ['line', 's-other'], ['line', '../s-own'], ['plain', 's-own'], ['nobody', 's-own']])
		for (const path of ['transcript', 'transcript/mine', 'transcript/events']) expect([id, session, path, (await get(`${id}/${path}?session=${encodeURIComponent(session)}`)).status]).toEqual([id, session, path, 404]);

	// An open stream ends once the agent no longer lists the conversation.
	const abort = new AbortController();
	const stream = await get('line/transcript/events?session=s-friend', cookie, { signal: abort.signal });
	let heard = '';
	let ended = false;
	void (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of stream.body!) heard += decoder.decode(chunk);
		ended = true;
	})().catch(() => {});
	await until(() => heard.includes('暗號答 s-friend'), 5000, 'the first page');
	f.converse('line', [conversation(), newer]);
	await stale();
	await chats();
	f.transcript('s-friend', [said('user', '後來說的')]);
	await until(() => ended, 8000, 'the stream ends');
	expect(heard).not.toContain('後來說的');
	expect(heard).toContain('某人：暗號問 s-friend');
	expect(heard).not.toMatch(/程式的指示|待同意的草稿|Messages, oldest/);
	abort.abort();
	expect((await get('line/transcript?session=s-friend')).status).toBe(404);
	f.converse('line', [friend, conversation(), newer]);
	await stale();
}, 30_000);

test('an answer that does not follow the format opens nothing and keeps the last good one', async () => {
	const good = (await chats()).conversations;
	const wrong: [string, unknown][] = [
		['two owners', [conversation(), conversation({ id: 's-secret' })]],
		['no owner', [friend]],
		['a path as ID', [conversation(), { ...friend, id: '../../s-secret' }]],
		['no ID for another', [conversation(), { ...friend, id: null }]],
		['the same ID twice', [conversation(), { ...friend, id: 's-own' }]],
		['an unknown client', [conversation(), { ...friend, id: 's-secret', client: 'vim' }]],
		['a local time', [conversation(), { ...friend, id: 's-secret', lastUsedAt: '2026-12-23 09:00' }]],
		['a notice from nobody', [conversation({ id: 's-secret', notices: [{ id: 'n', at: '2026-12-23T01:00:00Z', from: 'x', text: 'x' }] })]]
	];
	for (const [name, conversations] of wrong) {
		f.converse('line', conversations as unknown[]);
		await stale();
		expect([name, await chats()]).toEqual([name, { conversations: good, readError: '回報的格式不符', now: expect.stringMatching(/Z$/) }]);
		expect([name, (await get('line/transcript?session=s-secret')).status]).toEqual([name, 404]);
	}
	for (const [plan, reason] of [[{ fail: '暗號' }, '指令執行失敗'], [{ bytes: 1_100_000 }, '回報超過 1 MB']] as const) {
		f.write('line.plan', { conversations: plan });
		await stale();
		expect(await chats()).toMatchObject({ conversations: good, readError: reason });
	}
	f.write('line.plan', {});
	// A name of spaces alone is a name missing, not a wrong answer.
	f.converse('line', [conversation(), { ...friend, name: ' 　 ' }]);
	await stale();
	expect((await chats()).conversations!.map((each) => each.name)).toEqual(['你', '（沒有名稱）']);
	// The owner before the first session, with the newest 50 notices in order.
	const notices = Array.from({ length: 60 }, (_, index) => ({ id: `n${index}`, at: `2026-12-23T01:${String(59 - (index % 60)).padStart(2, '0')}:00Z`, from: 'agent', text: `第 ${index}` }));
	f.converse('line', [conversation({ id: null, notices })]);
	await stale();
	const [own] = (await chats()).conversations!;
	expect([own.id, own.notices.length, own.notices[0].id, own.notices.at(-1)!.id]).toEqual([null, 50, 'n49', 'n0']);
	f.converse('line', [friend, conversation(), newer]);
	await stale();
}, 40_000);

test('a text is handed over on standard input and taken once, however often the request comes', async () => {
	const id = uuid();
	expect(await (await say(id, '第一句\n「$HOME」')).json()).toEqual({ ok: true, status: 'accepted', held: null });
	expect(await (await say(id, '第一句\n「$HOME」')).json()).toMatchObject({ ok: true, status: 'duplicate', held: null });
	expect(f.sent('line')).toEqual([{ version: 1, requestId: id, text: '第一句\n「$HOME」', seen: null }]);
	// The newest notice the page showed goes along.
	expect((await say(uuid(), '好', cookie, 'line', 'sent-7')).status).toBe(200);
	expect(f.sent('line').at(-1)).toMatchObject({ text: '好', seen: 'sent-7' });
	for (const seen of ['', 7, 'x'.repeat(201)]) expect((await say(uuid(), '好', cookie, 'line', seen)).status).toBe(400);

	for (const held of ['paused', 'stopped', 'quota', 'login', 'service_down', 'a newer word']) {
		f.write('line.plan', { send: { held } });
		expect(await (await say(uuid(), '等一下')).json()).toMatchObject({ ok: true, status: 'accepted', held: held === 'a newer word' ? 'other' : held });
	}
	// Nothing was taken, and the agent says why; a path in its words stays on the host.
	f.write('line.plan', { send: { fail: 'Traceback\n現在不能收訊息' } });
	expect(await (await say(uuid(), '暗號')).json()).toEqual({ ok: false, unknown: false, reason: '現在不能收訊息' });
	f.write('line.plan', { send: { fail: '寫不進 /home/x/暗號.db' } });
	expect((await (await say(uuid(), '暗號')).json()).reason).toBe('Agent 沒有收下，也沒有說明原因。');

	// Taken but not told so: not known, and the same request again is told as the one taken.
	const late = uuid();
	const taken = f.sent('line').length;
	f.write('line.plan', { send: { print: 'not json' } });
	expect(await (await say(late, '晚回')).json()).toMatchObject({ ok: false, unknown: true });
	f.write('line.plan', { send: { sleepMs: 12_000 } });
	expect(await (await say(late, '晚回')).json()).toMatchObject({ ok: false, unknown: true });
	f.write('line.plan', {});
	expect(await (await say(late, '晚回')).json()).toMatchObject({ ok: true, status: 'duplicate' });
	expect(f.sent('line').length).toBe(taken + 1);

	const calls = f.calls().length;
	for (const [requestId, text] of [['not-a-uuid', 'x'], [uuid(), '  '], [uuid(), 5], [uuid(), '字'.repeat(4001)]]) expect((await say(requestId, text)).status).toBe(400);
	expect((await say(uuid(), 'x', cookie, 'plain')).status).toBe(404);
	expect(f.calls().length).toBe(calls);
	// Counted in characters, as the agent does.
	expect((await say(uuid(), '😀'.repeat(4000))).status).toBe(200);
}, 40_000);

test('a guest gets nothing, a test login reads but does not send, and neither pass does either', async () => {
	const paths = ['line/conversations', 'line/transcript?session=s-own', 'line/transcript/mine?session=s-own', 'line/transcript/events?session=s-own'];
	const taken = f.sent('line').length;
	for (const path of paths) expect([path, (await get(path, '')).status]).toEqual([path, 401]);
	expect((await say(uuid(), 'x', '')).status).toBe(401);

	const testing = await testDevice();
	for (const path of paths) {
		const answer = await get(path, testing);
		expect([path, answer.status]).toEqual([path, 200]);
		await answer.body?.cancel();
	}
	expect((await say(uuid(), 'x', testing)).status).toBe(403);

	const line = (await (await board.fetch('/api/line-agent-pass', { method: 'POST', cookie, headers: { 'content-type': 'application/json' }, body: '{}' })).json()).pass;
	const passes: Record<string, string>[] = [{ 'x-morari-pass': (await morariPass(board, cookie)).pass }, { 'x-line-agent-pass': line }];
	for (const headers of passes) {
		for (const path of paths) expect([path, (await board.fetch(`/api/residents/${path}`, { headers })).status]).toEqual([path, 403]);
		const sent = await board.fetch('/api/residents/line/send', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ requestId: uuid(), text: 'x' }) });
		expect([sent.status, (await sent.json()).error]).toEqual([403, 'pass_refused']);
	}
	expect(f.sent('line').length).toBe(taken);
});

test('the board keeps no copy of a conversation on disk: neither the own messages nor a translation', async () => {
	expect(existsSync(f.stateFile('my-messages'))).toBe(false);
	for (const name of readdirSync(join(board.dir, 'board-state'), { recursive: true, encoding: 'utf8' })) {
		const file = f.stateFile(name);
		try {
			expect([name, /暗號|第一句/.test(readFileSync(file, 'utf8'))]).toEqual([name, false]);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EISDIR') throw error;
		}
	}
});

test('no text and no name reaches the log or the record of actions', () => {
	const records = readFileSync(join(board.dir, 'board-state', 'resident-actions.jsonl'), 'utf8');
	expect(records).toContain('傳話');
	for (const word of ['暗號', '第一句', '較近的人', '現在不能收訊息']) expect([word, records.includes(word), board.serverOutput().includes(word)]).toEqual([word, false, false]);
});
