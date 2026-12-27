// Who has a call with the voice assistant (#1120) and how it ends, through the built board with a
// fake Codex: taken over, connected again, every end without a process left, and who gets nothing.
import { afterEach, expect, test } from 'bun:test';
import { linePass, morariPass, NODE, sleep, until, type Fixture } from '../harness.ts';
import { alive, allGone, begin, hangUp, listen, OFFER, page, post, sent, setVoice, step, texts, voicePids, voiceBoard } from '../voice-call-fixture.ts';

const fixtures: Fixture[] = [];
afterEach(async () => {
	await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});
/** A page's own key, as the browser makes it. */
const KEY = 'c0ffee00-0000-4000-8000-000000000000';
const board = (env?: Record<string, string>, plan?: object) => voiceBoard(fixtures, env, plan);

test('one call at a time: another page takes over, the first loses control, and only the new one can speak for it', async () => {
	const { fixture, cookie, heard } = await board();
	const first = await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '第一通' });
	await until(() => texts(heard.latest()).length === 1, 3_000, 'a line');
	const phone = await fixture.login('phone');
	// Another device knows the call's ID from the stream, and has no key: it controls nothing.
	expect((await page(fixture, phone, { ...first, key: 'guess' }, { muted: true })).status).toBe(409);
	expect((await page(fixture, phone, first, { muted: true })).status).toBe(409);
	expect((await hangUp(fixture, phone, first)).status).toBe(409);
	expect(JSON.stringify(heard.views)).not.toContain(first.key);
	const [firstPid] = voicePids(fixture);
	const second = await begin(fixture, phone);
	await until(() => heard.latest()?.callId === second.callId, 3_000, 'the new call');
	expect(texts(heard.latest())).toEqual([]);
	await until(() => !alive(firstPid), 5_000, 'the first Codex to end');
	expect((await page(fixture, cookie, first)).status).toBe(409);
	expect((await hangUp(fixture, cookie, first)).status).toBe(409);
	expect((await page(fixture, phone, second, { muted: true })).status).toBe(200);
	await until(() => heard.latest()?.muted, 2_000, 'muted');
	expect(voicePids(fixture).filter(alive)).toHaveLength(1);
});

test('connecting again after a break keeps the conversation and tells the new session of it; only the page that had it may', async () => {
	const { fixture, cookie, heard } = await board();
	const first = await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '有几题' }, { said: 'assistant', text: '有三题。' });
	await until(() => texts(heard.latest()).length === 2, 3_000, 'the conversation');
	step(fixture, { emit: { method: 'thread/realtime/closed', params: { reason: 'transport_closed' } } });
	await until(() => heard.latest()?.end, 3_000, 'the break');
	expect(heard.latest()!.end).toEqual({ kind: 'lost', reason: '語音連線中斷' });
	await allGone(fixture);
	await begin(fixture, cookie, first.key);
	await until(() => heard.latest()?.phase === 'listening', 3_000, 'connected again');
	expect(texts(heard.latest())).toEqual(['user:有幾題', 'assistant:有三題。']);
	expect(sent(fixture, 'thread/realtime/start')[1].initialItems).toEqual([{ role: 'user', text: '有幾題' }, { role: 'assistant', text: '有三題。' }]);
	expect(sent(fixture, 'thread/start')[1].developerInstructions).toContain('使用者：有幾題');
});

test('back before the board noticed the break: the conversation goes on; after another call began, going back is refused and changes nothing', async () => {
	const { fixture, cookie, heard } = await board();
	const first = await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '有幾題' });
	await until(() => texts(heard.latest()).length === 1, 3_000, 'a line');
	const second = await begin(fixture, cookie, first.key);
	await until(() => heard.latest()?.callId === second.callId && heard.latest()?.phase === 'listening', 3_000, 'connected again');
	expect(texts(heard.latest())).toEqual(['user:有幾題']);
	expect(voicePids(fixture).length).toBe(2);

	const phone = await fixture.login('phone');
	const third = await begin(fixture, phone);
	step(fixture, { said: 'user', text: '手機說的' });
	await until(() => texts(heard.latest()).includes('user:手機說的'), 3_000, "the phone's line");
	const back = () => post(fixture, cookie, '/api/voice-call', { offer: OFFER, key: crypto.randomUUID(), resume: second.key });
	expect((await back()).status).toBe(409);
	expect((await page(fixture, phone, third)).status).toBe(200);
	// Once that one is over too, its conversation is still not the first page's to clear by going back.
	await hangUp(fixture, phone, third);
	expect((await back()).status).toBe(409);
	expect(texts(heard.latest())).toEqual(['user:手機說的']);
});

test('a device logged out while its call was being prepared takes nothing over', async () => {
	const { fixture, cookie, heard } = await board();
	const phone = await fixture.login('phone');
	const first = await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '還在說' });
	await until(() => texts(heard.latest()).length === 1, 3_000, 'a line');
	// Its request has passed the login check and its body is still on its way when it logs out.
	let send!: (rest: string) => void;
	const text = JSON.stringify({ offer: OFFER, key: KEY });
	const body = new ReadableStream({
		start(stream) {
			stream.enqueue(new TextEncoder().encode(text.slice(0, 10)));
			send = (rest) => {
				stream.enqueue(new TextEncoder().encode(rest));
				stream.close();
			};
		}
	});
	const starting = fixture.fetch('/api/voice-call', { method: 'POST', headers: { 'content-type': 'application/json' }, body, cookie: phone, duplex: 'half' } as RequestInit & { cookie: string });
	await sleep(500);
	expect((await fixture.fetch('/api/device', { method: 'DELETE', headers: { 'content-type': 'application/json' }, cookie: phone })).status).toBe(200);
	send(text.slice(10));
	expect((await starting).status).toBe(401);
	expect((await page(fixture, cookie, first)).status).toBe(200);
	expect(texts(heard.latest())).toEqual(['user:還在說']);
});

test('結束 that overtakes 開始說話 keeps the call from beginning', async () => {
	const { fixture, cookie } = await board();
	expect((await post(fixture, cookie, '/api/voice-call', { key: KEY }, 'DELETE')).status).toBe(409);
	expect((await post(fixture, cookie, '/api/voice-call', { offer: OFFER, key: KEY })).status).toBe(502);
	expect(voicePids(fixture)).toEqual([]);
});

test('a try to connect again that fails keeps the conversation for the next try', async () => {
	const { fixture, cookie, heard } = await board();
	const first = await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '有幾題' }, { emit: { method: 'thread/realtime/closed', params: { reason: 'transport_closed' } } });
	await until(() => heard.latest()?.end, 3_000, 'the break');
	setVoice(fixture, { refuse: "You've hit your usage limit." });
	for (let tries = 0; tries < 2; tries++) expect((await post(fixture, cookie, '/api/voice-call', { offer: OFFER, key: crypto.randomUUID(), resume: first.key })).status).toBe(502);
	setVoice(fixture, {});
	await begin(fixture, cookie, first.key);
	await until(() => heard.latest()?.phase === 'listening', 3_000, 'connected again');
	expect(texts(heard.latest())).toEqual(['user:有幾題']);
});

test('ending a call that is still connecting stops its Codex at once', async () => {
	const { fixture, cookie } = await board({}, { noAnswer: true });
	const starting = post(fixture, cookie, '/api/voice-call', { offer: OFFER, key: KEY });
	await until(() => sent(fixture, 'thread/realtime/start').length === 1, 5_000, 'the call begun');
	expect((await post(fixture, cookie, '/api/voice-call', { key: KEY }, 'DELETE')).status).toBe(200);
	await allGone(fixture);
	expect((await starting).status).toBe(502);
	expect((await post(fixture, cookie, '/api/voice-call', { offer: OFFER, key: 'short' })).status).toBe(400);
});

test('every end leaves no Codex process: the page silent, nobody speaking, no connection, Codex gone, the board stopped', async () => {
	const { fixture, cookie, heard } = await board({ LAT_BOARD_VOICE_CALL_AWAY_SECONDS: '1' });
	await begin(fixture, cookie);
	await until(() => heard.latest()?.end, 4_000, 'the end without the page');
	expect(heard.latest()!.end).toEqual({ kind: 'lost', reason: '頁面和看板失去連線' });
	await allGone(fixture);

	const idle = await board({ LAT_BOARD_VOICE_CALL_IDLE_SECONDS: '2' });
	await begin(idle.fixture, idle.cookie);
	await sleep(1_200);
	step(idle.fixture, { said: 'user', text: '還在嗎' });
	await sleep(1_300);
	// Speaking put it off.
	expect(idle.heard.latest()!.end).toBeNull();
	await until(() => idle.heard.latest()?.end, 6_000, 'the end of a silent call');
	expect(idle.heard.latest()!.end).toEqual({ kind: 'over', reason: '太久沒有人說話，通話已結束' });
	await allGone(idle.fixture);

	const dead = await board();
	await begin(dead.fixture, dead.cookie);
	step(dead.fixture, { exit: true });
	await until(() => dead.heard.latest()?.end, 3_000, 'the end of a dead Codex');
	expect(dead.heard.latest()!.end).toEqual({ kind: 'lost', reason: '語音連線失敗' });
	await allGone(dead.fixture);

	for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
		const stopped = await board();
		await begin(stopped.fixture, stopped.cookie);
		expect(voicePids(stopped.fixture).filter(alive)).toHaveLength(1);
		await stopped.fixture.stop(signal);
		await allGone(stopped.fixture);
	}
}, 60_000);

test('a call that cannot begin says why and leaves nothing running', async () => {
	for (const [plan, env, reason] of [
		[{ refuse: 'Realtime startup can inherit workspace context and is unavailable with explicit isolation.' }, {}, '語音連線失敗'],
		[{ refuse: "You've hit your usage limit. Try again at 3:05 PM." }, {}, 'Codex 額度已用完'],
		[{ noAnswer: true }, { LAT_BOARD_VOICE_CALL_CONNECT_SECONDS: '1' }, '語音一直沒有接通'],
		[{}, { LAT_BOARD_VOICE_CALL_COMMAND: JSON.stringify(['/nonexistent/codex']) }, '找不到 Codex，無法開始通話'],
		[{}, { LAT_BOARD_VOICE_CALL_COMMAND: JSON.stringify([NODE, '-e', 'console.log("not json")']) }, '語音連線失敗']
	] as const) {
		const { fixture, cookie, heard } = await board(env, plan);
		const response = await post(fixture, cookie, '/api/voice-call', { offer: OFFER, key: KEY });
		expect([response.status, (await response.json()).reason]).toEqual([502, reason]);
		await until(() => heard.latest()?.end, 2_000, 'the end');
		expect(heard.latest()!.end).toEqual({ kind: 'lost', reason });
		await allGone(fixture);
	}
	const { fixture, cookie } = await board();
	expect((await post(fixture, cookie, '/api/voice-call', { offer: 'x', key: KEY })).status).toBe(400);
	expect(voicePids(fixture)).toEqual([]);
}, 60_000);

test('nobody without a login hears or controls anything: no login, a revoked device, either pass', async () => {
	const { fixture, cookie, heard } = await board({}, { turns: { 有幾題: { tools: [{ name: 'board_status' }], reply: '好' } } });
	const morari = await morariPass(fixture, cookie);
	const line = await linePass(fixture, cookie);
	const started = await begin(fixture, cookie);
	step(fixture, { said: 'user', text: '秘密的句子' });
	await until(() => texts(heard.latest()).length === 1, 3_000, 'a line');

	const { callId, key } = started;
	const asks: [string, string, object][] = [['POST', '/api/voice-call', { offer: OFFER, key: KEY, resume: key }], ['POST', '/api/voice-call/page', { callId, key, muted: true }], ['DELETE', '/api/voice-call', { key }]];
	const seen: string[] = [];
	for (const [method, path, body] of asks) {
		const init = { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
		const guest = await fixture.fetch(path, init);
		expect([path, guest.status]).toEqual([path, 401]);
		const withMorari = await morari.fetch(path, init);
		expect([path, withMorari.status]).toEqual([path, 403]);
		const withLine = await fixture.fetch(path, { ...init, headers: { ...init.headers, 'x-line-agent-pass': line.pass } });
		expect([path, withLine.status >= 401]).toEqual([path, true]);
		seen.push(await guest.text(), await withMorari.text(), await withLine.text());
	}
	for (const response of [await fixture.fetch('/api/events'), await morari.fetch('/api/events'), await line.fetch('/api/events')]) {
		expect([401, 403]).toContain(response.status);
		seen.push(await response.text());
	}
	expect(seen.join()).not.toMatch(/秘密|bure|kilo|poster|codex|fake-|\/tmp|\/home/i);
	expect(heard.latest()).toMatchObject({ callId, muted: false, end: null });

	// The device is revoked: its call and its stream end, and its requests are refused.
	const phone = await fixture.login('phone');
	const other = await listen(fixture, phone);
	expect((await fixture.fetch('/api/device', { method: 'DELETE', headers: { 'content-type': 'application/json' }, cookie })).status).toBe(200);
	await allGone(fixture);
	await until(() => heard.unpaired && heard.ended, 5_000, 'its stream closed');
	expect((await page(fixture, cookie, started)).status).toBe(401);
	expect((await post(fixture, cookie, '/api/voice-call', { offer: OFFER, key: KEY })).status).toBe(401);
	await until(() => other.latest()?.end, 3_000, 'the end told');
	expect(other.latest()!.end!.kind).toBe('over');
}, 40_000);
