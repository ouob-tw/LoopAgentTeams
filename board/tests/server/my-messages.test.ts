// 「我說過的話」: the user's own messages of a whole controller conversation, read through the fake
// helper that pages <dir>/transcripts/<session>.jsonl fifty texts at a time.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MyMessagesUpdate } from '../../src/lib/board/my-messages.ts';
import { sleep, startFixture, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;

beforeAll(async () => {
	fixture = await startFixture();
	cookie = await fixture.login();
});
afterAll(() => fixture.cleanup());

const line = (kind: string, text: string, time = '2026-11-13T09:00:00.000Z') => JSON.stringify({ kind, time, text }) + '\n';
const recordPath = (session: string) => join(fixture.dir, 'transcripts', `${session}.jsonl`);
function record(session: string, lines: string[]): void {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(recordPath(session), lines.join(''));
}
async function bind(project: string, name: string) {
	const controller = fixture.bound(project, name, { client: 'codex' });
	fixture.list([...fixture.listed(), controller]);
	await fixture.refresh(cookie);
	return controller;
}
async function once(session: string): Promise<MyMessagesUpdate> {
	const response = await fixture.fetch(`/api/transcript/mine?controller=${encodeURIComponent(session)}`, { cookie });
	expect(response.status).toBe(200);
	return response.json();
}
/** Asked again, as the page does, until the whole conversation is read. */
async function mine(session: string): Promise<MyMessagesUpdate> {
	for (;;) {
		const update = await once(session);
		if (!update.ok || update.complete) return update;
		await sleep(50);
	}
}
function messagesOf(update: MyMessagesUpdate) {
	if (!update.ok) throw new Error(update.reason);
	return update.messages;
}
const alternating = (count: number) => Array.from({ length: count }, (_, index) => line(index % 2 ? 'assistant' : 'user', `第 ${index} 段`));

test('only the user’s own texts are listed, newest first, each as time and first line', async () => {
	const luna = await bind('alpha', 'luna');
	record(luna.session_id, [
		line('user', '修好匯出\n第二行不列', '2026-11-13T01:00:00.000Z'),
		line('assistant', '改好了。'),
		JSON.stringify({ kind: 'tool', time: null, name: 'hcom', label: '收到 HCOM', detail: '通知', error: false }) + '\n',
		line('user', '\n\n  前面有空行  \n後面', '2026-11-13T02:00:00.000Z'),
		line('user', `附件：\n/home/someone/a.png`, '2026-11-13T03:00:00.000Z')
	]);

	const messages = messagesOf(await mine(luna.session_id));

	expect(messages.map((message) => message.line)).toEqual(['（附件）', '前面有空行', '修好匯出']);
	expect(messages.map((message) => message.seq)).toEqual([4, 3, 0]);
	expect(messages[2].time).toBe('2026-11-13T01:00:00.000Z');
});

test('a long first line is cut', async () => {
	const luna = await bind('alpha', 'luna-long');
	record(luna.session_id, [line('user', '長'.repeat(500))]);
	const [message] = messagesOf(await mine(luna.session_id));
	expect(Array.from(message.line)).toHaveLength(200);
});

test('the whole conversation is listed, not only the latest 50 texts', async () => {
	const luna = await bind('alpha', 'luna-whole');
	record(luna.session_id, alternating(240));

	const messages = messagesOf(await mine(luna.session_id));

	expect(messages).toHaveLength(120);
	expect(messages[0].line).toBe('第 238 段');
	expect(messages.at(-1)!.line).toBe('第 0 段');
});

test('a message said later shows at the top of the next read, and only the new end is read again', async () => {
	const luna = await bind('alpha', 'luna-live');
	record(luna.session_id, alternating(240));
	await mine(luna.session_id);
	const before = fixture.helperArgs('transcript').length;

	appendFileSync(recordPath(luna.session_id), line('user', '新說的一句'));
	const messages = messagesOf(await mine(luna.session_id));

	expect(messages[0].line).toBe('新說的一句');
	expect(messages).toHaveLength(121);
	expect(fixture.helperArgs('transcript').length - before).toBe(1);
});

test('in a conversation of a thousand and more texts the newest are listed within a second, the rest follow', async () => {
	const luna = await bind('alpha', 'luna-big');
	record(luna.session_id, Array.from({ length: 2400 }, (_, index) => (index % 3 ? line('assistant', `回覆 ${index}`) : line('user', `提問 ${index}`))));

	const started = performance.now();
	const first = await once(luna.session_id);
	const shownAfter = performance.now() - started;
	if (!first.ok) throw new Error(first.reason);

	expect(shownAfter).toBeLessThan(1_000);
	expect(first.complete).toBe(false);
	expect(first.messages[0].line).toBe('提問 2397');
	const messages = messagesOf(await mine(luna.session_id));
	expect(messages).toHaveLength(800);
	expect(messages.at(-1)!.line).toBe('提問 0');
});

test('a record that cannot be read answers with its reason', async () => {
	const luna = await bind('alpha', 'luna-fail');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${luna.session_id}.fail`), '紀錄壞了');
	const update = await mine(luna.session_id);
	rmSync(join(fixture.dir, 'transcripts', `${luna.session_id}.fail`));
	expect(update).toEqual({ ok: false, reason: '紀錄壞了' });
});

test('a controller the board does not know and a missing ID are refused', async () => {
	expect((await fixture.fetch('/api/transcript/mine?controller=nobody', { cookie })).status).toBe(404);
	expect((await fixture.fetch('/api/transcript/mine', { cookie })).status).toBe(400);
	expect((await fixture.fetch('/api/agents/transcript/mine?session=nobody', { cookie })).status).toBe(404);
	expect((await fixture.fetch('/api/transcript/mine?controller=nobody')).status).toBe(401);
});

test('asked for the newest part only, it answers the newest texts as not complete and reads no older page than it takes', async () => {
	const luna = await bind('alpha', 'newest-only');
	record(luna.session_id, alternating(400));
	const calls = fixture.helperArgs('transcript').length;
	const response = await fixture.fetch(`/api/transcript/mine?controller=${encodeURIComponent(luna.session_id)}&newest=12`, { cookie });
	const update: MyMessagesUpdate = await response.json();
	if (!update.ok) throw new Error(update.reason);
	expect(update.complete).toBe(false);
	expect(update.messages.length).toBe(25);
	await sleep(300);
	const reads = fixture.helperArgs('transcript').slice(calls).filter((args) => args.some((arg) => arg.includes(luna.session_id)));
	expect(reads.length).toBe(1);
	expect(reads[0].some((arg) => arg.startsWith('--before'))).toBe(false);
	// Asked for all of it afterwards, the whole conversation is listed.
	expect(messagesOf(await mine(luna.session_id)).length).toBe(200);
});

test('asked for the newest part only, it reads on past pages without the user’s texts until it holds as many as asked', async () => {
	const luna = await bind('alpha', 'newest-sparse');
	record(luna.session_id, [...Array.from({ length: 100 }, (_, index) => line('user', `早先 ${index}`)), ...Array.from({ length: 120 }, (_, index) => line('assistant', `回覆 ${index}`))]);
	const response = await fixture.fetch(`/api/transcript/mine?controller=${encodeURIComponent(luna.session_id)}&newest=12`, { cookie });
	const update: MyMessagesUpdate = await response.json();
	if (!update.ok) throw new Error(update.reason);
	expect(update.complete).toBe(false);
	expect(update.messages.length).toBeGreaterThanOrEqual(12);
});

// What a finished read holds is kept in <state>/my-messages, one file per conversation, so a
// restarted board answers from it and reads only what is new.
const cacheDir = () => join(fixture.dir, 'board-state', 'my-messages');
const cacheFiles = () => (existsSync(cacheDir()) ? readdirSync(cacheDir()) : []);
const transcriptReads = (session: string, from: number) => fixture.helperArgs('transcript').slice(from).filter((args) => args.some((arg) => arg.includes(session))).length;
/** The file is written just after the answer: what `read` gives once it holds, within two seconds. */
async function eventually<T>(read: () => T, holds: (value: T) => boolean): Promise<T> {
	for (let tries = 0; ; tries++) {
		let value: T | undefined;
		try {
			value = read();
		} catch {}
		if (value !== undefined && holds(value)) return value;
		if (tries >= 40) throw new Error('the cache file did not get there');
		await sleep(50);
	}
}
/** The one file a new conversation's first finished read adds. */
async function readAndKeep(session: string): Promise<string> {
	const files = new Set(cacheFiles());
	await mine(session);
	const added = await eventually(() => cacheFiles().filter((file) => !files.has(file) && file.endsWith('.json')), (found) => found.length > 0);
	expect(added).toHaveLength(1);
	return join(cacheDir(), added[0]);
}
const keptMessages = (file: string, count: number) => eventually(() => kept(file).messages.length, (length) => length === count);
async function restart(between?: () => void) {
	await fixture.stop();
	between?.();
	await fixture.start();
	await fixture.refresh(cookie);
}
const kept = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

test('after a restart a conversation read before is answered from its file, and only what is new is read', async () => {
	const luna = await bind('alpha', 'kept-restart');
	record(luna.session_id, alternating(240));
	const file = await readAndKeep(luna.session_id);
	expect(file.endsWith('.json')).toBe(true);
	expect(cacheFiles().some((name) => name.endsWith('.tmp'))).toBe(false);
	await restart();

	let calls = fixture.helperArgs('transcript').length;
	const first = await once(luna.session_id);
	expect(first.ok && first.complete).toBe(true);
	expect(messagesOf(first)).toHaveLength(120);
	expect(transcriptReads(luna.session_id, calls)).toBe(1);

	appendFileSync(recordPath(luna.session_id), line('user', '重啟後新說的'));
	calls = fixture.helperArgs('transcript').length;
	const later = await once(luna.session_id);
	expect(later.ok && later.complete).toBe(true);
	expect(messagesOf(later)[0].line).toBe('重啟後新說的');
	expect(messagesOf(later)).toHaveLength(121);
	expect(transcriptReads(luna.session_id, calls)).toBe(1);
	expect(await keptMessages(file, 121)).toBe(121);
});

test('after a restart the newest part only is answered complete from the file without paging back', async () => {
	const luna = await bind('alpha', 'kept-newest');
	record(luna.session_id, alternating(400));
	await readAndKeep(luna.session_id);
	await restart();
	const calls = fixture.helperArgs('transcript').length;
	const update: MyMessagesUpdate = await (await fixture.fetch(`/api/transcript/mine?controller=${encodeURIComponent(luna.session_id)}&newest=12`, { cookie })).json();
	expect(update.ok && update.complete).toBe(true);
	expect(messagesOf(update)).toHaveLength(200);
	expect(transcriptReads(luna.session_id, calls)).toBe(1);
});

test('a broken, unreadable or deleted file is read through again and written anew', async () => {
	const luna = await bind('alpha', 'kept-broken');
	record(luna.session_id, alternating(240));
	const file = await readAndKeep(luna.session_id);
	const spoils = [
		() => writeFileSync(file, '{"version":3,"last":'),
		() => writeFileSync(file, JSON.stringify({ version: 3, last: 10, messages: [{ seq: 99, time: null, line: 'x', key: 'x' }] })),
		() => rmSync(file)
	];
	for (const spoil of spoils) {
		await restart(spoil);
		const calls = fixture.helperArgs('transcript').length;
		const messages = messagesOf(await mine(luna.session_id));
		expect(messages).toHaveLength(120);
		expect(messages.at(-1)!.line).toBe('第 0 段');
		expect(transcriptReads(luna.session_id, calls)).toBeGreaterThan(1);
		expect(await keptMessages(file, 120)).toBe(120);
	}
});

test('a record that no longer matches its file (shorter, or other words) is read through again', async () => {
	const luna = await bind('alpha', 'kept-changed');
	record(luna.session_id, alternating(240));
	const file = await readAndKeep(luna.session_id);
	await restart(() => record(luna.session_id, alternating(100)));
	expect(messagesOf(await mine(luna.session_id))).toHaveLength(50);
	expect(await eventually(() => kept(file).last, (last) => last === 99)).toBe(99);

	await restart(() => record(luna.session_id, [...alternating(98), line('user', '換了一句'), line('assistant', '好')]));
	const messages = messagesOf(await mine(luna.session_id));
	expect(messages[0].line).toBe('換了一句');
	expect(messages).toHaveLength(50);
});

test('a write cut short leaves no broken file: a half-written file beside it is ignored', async () => {
	const luna = await bind('alpha', 'kept-cut');
	record(luna.session_id, alternating(240));
	const file = await readAndKeep(luna.session_id);
	const whole = readFileSync(file, 'utf8');
	// What a board killed while writing leaves: the whole old file, and a part of the new one beside it.
	await restart(() => writeFileSync(`${file}.12345.tmp`, whole.slice(0, 40)));
	const calls = fixture.helperArgs('transcript').length;
	expect(messagesOf(await mine(luna.session_id))).toHaveLength(120);
	expect(transcriptReads(luna.session_id, calls)).toBe(1);
	expect(readFileSync(file, 'utf8')).toBe(whole);
});

// A version 1 file was written before Claude's progress notes and recaps became items (#1018): its
// positions below the newest page are stale, and that page may hold no user message to show it.
test('a version 1 file whose positions shifted is not used', async () => {
	const luna = await bind('alpha', 'kept-old-version');
	record(luna.session_id, [...Array.from({ length: 60 }, (_, index) => line('user', `我說 ${index}`)), ...Array.from({ length: 60 }, (_, index) => line('assistant', `回覆 ${index}`))]);
	const file = await readAndKeep(luna.session_id);
	const stored = kept(file);
	await restart(() => writeFileSync(file, JSON.stringify({ ...stored, version: 1, last: stored.last - 1, messages: stored.messages.map((message: { seq: number }) => ({ ...message, seq: Math.max(0, message.seq - 1) })) })));

	const messages = messagesOf(await mine(luna.session_id));

	expect(messages.map((message) => message.seq)).toEqual(Array.from({ length: 60 }, (_, index) => 59 - index));
	expect(await eventually(() => kept(file).version, (version) => version === 3)).toBe(3);
});
