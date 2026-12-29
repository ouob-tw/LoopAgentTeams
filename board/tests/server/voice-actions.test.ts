// What the voice assistant changes on the board (#1121), through the built board with a fake Codex:
// each action goes through the board's own routes as the calling device, runs once per spoken
// sentence, and its line says what the board really answered.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HelperQuestion } from '../../src/lib/board/types.ts';
import type { VoiceLine } from '../../src/lib/board/voice-call.ts';
import { validateTask } from '../../src/lib/server/automation.ts';
import { createVoiceCalls } from '../../src/lib/server/voice-call.ts';
import { jsonLines, NODE, question, sleep, until, versionedModelProcess, type Fixture } from '../harness.ts';
import { begin, hangUp, listen, page, setVoice, step, voiceBoard, voiceLog } from '../voice-call-fixture.ts';

const fixtures: Fixture[] = [];
const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const AGENTS = { an: 's-an', le: 's-le' };
/** The usual board, with two plain agents in Herdr beside its controllers. */
async function board(env: Record<string, string> = {}) {
	const made = await voiceBoard(fixtures, { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2', ...env });
	const { fixture, cookie } = made;
	const sessions = [...Object.values(AGENTS), 's-shop'];
	const herdr = (session: string) => ({ agent: 'claude', agent_session: { kind: 'id', value: session }, agent_status: 'working', cwd: `/projects/${session}`, pane_id: `wA:p-${session}`, tab_id: `wA:t-${session}`, workspace_id: 'wA' });
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: sessions.map(herdr),
			panes: sessions.map((session) => ({ pane_id: `wA:p-${session}`, workspace_id: 'wA', cwd: `/projects/${session}`, tab_id: `wA:t-${session}` })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: sessions.map((session) => ({ tab_id: `wA:t-${session}`, workspace_id: 'wA', label: 'tab' }))
		})
	);
	const linked = (name: string, session: string) => ({ name, session_id: session, tool: 'claude', status: 'listening', launch_context: { pane_id: `wA:p-${session}` } });
	fixture.setHcom({ agents: [linked('an', 's-an'), linked('le', 's-le'), linked('kilo', 's-shop'), { name: 'lagu-lat-bure', session_id: 's-poster', tool: 'claude', status: 'listening' }] });
	await fixture.refresh(cookie);
	return made;
}

type Tool = { name: string; args?: object };
/** Say something the voice does not hand on, whose turn calls these tools; their results, in order. */
async function speak(fixture: Fixture, text: string, tools: Tool[], ms = 12_000): Promise<any[]> {
	const plan = existsSync(join(fixture.dir, 'voice.json')) ? JSON.parse(readFileSync(join(fixture.dir, 'voice.json'), 'utf8')) : {};
	setVoice(fixture, { ...plan, turns: { [text]: { tools } } });
	const results = () => voiceLog(fixture).filter((entry) => entry.tool);
	const before = results().length;
	step(fixture, { said: 'user', text });
	await until(() => results().length >= before + tools.length, ms, `the tools of ${text}`);
	return results().slice(before).map((entry) => JSON.parse(entry.result.contentItems[0].text));
}
type Heard = Awaited<ReturnType<typeof listen>>;
const actions = (heard: Heard): VoiceLine[] => heard.latest()?.lines.filter((line) => line.kind === 'action') ?? [];
const shown = (heard: Heard) => actions(heard).map(({ state, text, content, reason }) => [state, text, content ?? '', ...(reason ? [reason] : [])]);
const settled = (heard: Heard, count: number) => until(() => actions(heard).length === count && actions(heard).every((line) => line.state !== 'doing'), 5_000, `${count} settled lines`);
const typed = (fixture: Fixture): string[] => jsonLines(join(fixture.dir, 'inject-typed.jsonl')).map((entry) => entry.text);
const sentLog = (fixture: Fixture) => jsonLines(join(fixture.dir, 'board-state/sent-log.jsonl'));
const send = (target: string, text: string): Tool => ({ name: 'send_message', args: { target, text } });
const operate = (operation: string, more: object = {}): Tool => ({ name: 'board_operate', args: { operation, ...more } });
const answerOf = (question_id: string, options: string[], revision = 1, more: object = {}): Tool => ({ name: 'answer_question', args: { controller_id: 's-poster', question_id, revision, options, ...more } });
const READ: Tool = { name: 'board_status' };
const PROPOSAL = '0123456789ab';

test('two things in one sentence are both done, each with its line and marked 看板語音; the same sentence again does them again, a late hand-off of it does not', async () => {
	const { fixture, cookie, heard } = await board();
	const started = await begin(fixture, cookie);
	const both = [send('bure', '先喝水'), send('s-shop', '先吃飯')];
	const text = '跟 bure 說先喝水，跟 kilo 說先吃飯';
	await page(fixture, cookie, started, { links: [{ turn: 'turn_a', text }] });
	const [first] = await speak(fixture, text, both);
	expect(first).toMatchObject({ ok: true, state: 'done', tell_user: '傳話給 bure「先喝水」：完成' });
	await settled(heard, 2);
	expect(shown(heard)).toEqual([['done', '傳話給 bure', '先喝水'], ['done', '傳話給 kilo', '先吃飯']]);
	expect(typed(fixture)).toEqual(['先喝水', '先吃飯']);
	expect(sentLog(fixture).filter((line) => line.kind === 'message').map((line) => [line.text, line.via])).toEqual([['先喝水', 'voice'], ['先吃飯', 'voice']]);

	// The voice hands the same sentence on after all, and the backend names the target otherwise.
	await page(fixture, cookie, started, { links: [{ item: 'item_1', turn: 'turn_a' }] });
	setVoice(fixture, { turns: { 晚到: { tools: [send('s-poster', '先喝水。')] } } });
	step(fixture, { handoff: 'item_1', words: ['晚到的轉交'] });
	await until(() => voiceLog(fixture).filter((entry) => entry.tool).length === 3, 5_000, 'the late tool');
	expect(JSON.parse(voiceLog(fixture).findLast((entry) => entry.tool).result.contentItems[0].text).note).toContain('沒有再做');
	expect(typed(fixture)).toHaveLength(2);
	expect(actions(heard)).toHaveLength(2);

	await sleep(300);
	await speak(fixture, text, both);
	await settled(heard, 4);
	expect(typed(fixture)).toEqual(['先喝水', '先吃飯', '先喝水', '先吃飯']);
}, 40_000);

test('an answer goes to the version that was read, once, and its line tells a failed notification from a failed answer', async () => {
	const { fixture, cookie, heard } = await board();
	await begin(fixture, cookie);
	const [unread] = await speak(fixture, '還沒讀就回答', [answerOf('Q-1', ['A'])]);
	expect(unread).toMatchObject({ ok: false });
	expect(fixture.helperArgs('answer')).toEqual([]);

	const [, wrong, done] = await speak(fixture, '第一題選先不要', [READ, answerOf('Q-1', ['C']), answerOf('Q-1', ['B'], 1, { note: '晚點再說' })]);
	expect(wrong.reason).toContain('沒有這個選項');
	expect(done).toMatchObject({ ok: true, state: 'done' });
	await settled(heard, 1);
	expect(shown(heard)).toEqual([['done', '回答 bure：要不要合併到測試版？', '先不要（晚點再說）']]);
	const [args] = fixture.helperArgs('answer');
	expect(args).toContain('--select=2');
	expect(args).toContain('--via=voice');
	expect(args.some((arg) => arg.startsWith('--request-id=voice-'))).toBe(true);
	expect(sentLog(fixture).find((line) => line.kind === 'answer')).toMatchObject({ questionId: 'Q-1', via: 'voice' });

	// Written, but the controller was not told: neither a failure nor sent again.
	fixture.setHelper({ output: { controllers: fixture.listed() }, notifyFails: 'hcom is down' });
	const [, partly, same] = await speak(fixture, '海報用第三張', [READ, answerOf('Q-2', [], 1, { text: '第三張' }), answerOf('Q-2', [], 1, { text: '用第三張' })]);
	expect(partly).toMatchObject({ ok: true, state: 'partly' });
	expect(partly.tell_user).toContain('答案已經記下，但還沒通知到主控');
	expect(same).toMatchObject({ ok: true, state: 'partly', note: expect.stringContaining('沒有再做') });
	expect(fixture.helperArgs('answer')).toHaveLength(2);
	await settled(heard, 2);
	expect(shown(heard)[1].slice(0, 3)).toEqual(['partly', '回答 bure：海報用哪一張？', '第三張']);
}, 40_000);

test('a question changed or answered since it was read is told so, and the new one is not answered in its place', async () => {
	const { fixture, cookie, heard } = await board();
	await begin(fixture, cookie);
	await speak(fixture, '有哪些題', [READ]);
	const change = (id: string, to: object) => fixture.list(fixture.listed().map((controller) => ({ ...controller, questions: controller.questions.map((entry) => (controller.session_id === 's-poster' && entry.id === id ? { ...entry, ...to } : entry)) })));
	change('Q-1', { revision: 2, title: '改成要不要刪除？', section_sha256: 'b'.repeat(64) });
	change('Q-2', { status: 'submitted', answer: '別人答的' });
	const results = await speak(fixture, '第一題選 A，第二題用第一張', [answerOf('Q-1', ['A']), answerOf('Q-2', [], 1, { text: '第一張' }), READ, answerOf('Q-1', ['A'], 2)]);
	expect(results[0].tell_user).toContain('沒做成，這一題剛才改過，沒有送出；請到看板上回答');
	// Read again and tried on the new version within the same sentence: the user may have meant the old one.
	expect(results[3].tell_user ?? results[3].reason).toContain('這一題剛才改過');
	expect(results[1].tell_user ?? results[1].reason).toContain('已經回答過了');
	await settled(heard, 2);
	expect(shown(heard).map(([state]) => state)).toEqual(['failed', 'failed']);
	expect(actions(heard).map((line) => !!line.item)).toEqual([true, false]);
	expect(fixture.listed().find((entry) => entry.session_id === 's-poster')!.questions.map((entry) => entry.answer)).toEqual(['', '別人答的', 'A']);
}, 30_000);

/** Change the poster's question, as its controller does: another version with it. */
async function revise(fixture: Fixture, cookie: string, change: object, id = 'Q-1') {
	const next = (revision: number) => ({ revision: revision + 1, section_sha256: String(revision + 1).repeat(64) });
	fixture.list(fixture.listed().map((controller) => ({ ...controller, questions: controller.questions.map((entry) => (controller.session_id === 's-poster' && entry.id === id ? { ...entry, ...next(entry.revision), ...change } : entry)) })));
	await fixture.refresh(cookie);
}
const CHANGED = { ok: false, reason: expect.stringMatching(/^回答 bure：.*沒做成，這一題剛才改過，沒有送出；請到看板上回答$/) };
const choices = (...labels: string[]) => labels.map((label, n) => ({ letter: 'AB'[n], label, impact: '', recommended: !n }));

for (const [what, change] of [
	['title', { title: '要不要刪除備份？' }],
	['choices', { options: choices('現在刪除', '先不要') }],
	['context alone', { context: '同意就會刪掉全部備份。' }],
	['effect of a choice alone', { options: choices('合併', '先不要').map((option) => ({ ...option, impact: '會刪掉全部備份' })) }]
] as const) {
	test(`a question whose ${what} changed during the talk is left to the user on the board, for the rest of the talk`, async () => {
		const { fixture, cookie, heard } = await board();
		const call = await begin(fixture, cookie);
		await speak(fixture, '有哪些題', [READ]);
		await revise(fixture, cookie, change);
		const attempts = await speak(fixture, '第一題選 A', [READ, answerOf('Q-1', ['A'], 2), READ, answerOf('Q-1', ['A'], 2)]);
		expect([attempts[1], attempts[3]]).toEqual([CHANGED, CHANGED]);
		// Other talk, hearing of it, and asking again change nothing.
		await speak(fixture, '幾個主控', [READ]);
		step(fixture, { said: 'assistant', text: '兩個主控' });
		await sleep(300);
		expect(await speak(fixture, '還是選 A', [answerOf('Q-1', ['A'], 2)])).toEqual([CHANGED]);
		// Nor does breaking off and connecting again.
		const again = await begin(fixture, cookie, call.key);
		expect((await speak(fixture, '那就選 A', [READ, answerOf('Q-1', ['A'], 2)]))[1]).toEqual(CHANGED);
		expect(fixture.helperArgs('answer')).toEqual([]);
		await settled(heard, 3);
		for (const line of actions(heard)) expect(line).toMatchObject({ state: 'failed', reason: '這一題剛才改過，沒有送出；請到看板上回答', item: expect.stringContaining('Q-1') });
		// The controller's other question is answered as ever.
		expect((await speak(fixture, '第二題用第一張', [answerOf('Q-2', [], 1, { text: '第一張' })]))[0].state).toBe('done');
		await hangUp(fixture, cookie, again);
	}, 60_000);
}

/** Another version of the shop's question, and what else its controller asks. */
async function shopAsks(fixture: Fixture, cookie: string, change: object, ...more: HelperQuestion[]) {
	fixture.list(fixture.listed().map((entry) => (entry.session_id === 's-shop' ? { ...entry, questions: [{ ...entry.questions[0], ...change }, ...more] } : entry)));
	await fixture.refresh(cookie);
}
const shopAnswer = (id: string, revision: number) => ({ name: 'answer_question', args: { controller_id: 's-shop', question_id: id, revision, options: [], text: 'CSV' } });

test('a question is known from the start of the talk or from the first tool that ran while it waited, whatever that tool reads', async () => {
	const { fixture, cookie } = await board();
	await begin(fixture, cookie);
	// Nothing was read of it: it waited when the talk began, and the user may know it from the page.
	await revise(fixture, cookie, { title: '要不要刪除備份？' });
	await shopAsks(fixture, cookie, {}, question({ id: 'Q-8', title: '要整理備份嗎？' }));
	await speak(fixture, '所有主控最近的回報', [{ name: 'board_read', args: { operation: 'GET /api/reports' } }]);
	await shopAsks(fixture, cookie, {}, question({ id: 'Q-8', title: '要刪除備份嗎？', revision: 2, section_sha256: 'd'.repeat(64) }), question({ id: 'Q-9', title: '新的一題' }));
	const answers = await speak(fixture, '都回答', [READ, answerOf('Q-1', ['A'], 2), shopAnswer('Q-8', 2), shopAnswer('Q-9', 1), shopAnswer('Q-1', 1)], 20_000);
	expect(answers[1]).toEqual(CHANGED);
	expect(answers[2]).toMatchObject({ ok: false, reason: expect.stringContaining('這一題剛才改過') });
	expect([answers[3].state, answers[4].state]).toEqual(['done', 'done']);
	expect(fixture.helperArgs('answer')).toHaveLength(2);
}, 40_000);

for (const between of ['in the call', 'after it broke off'] as const) {
	test(`a question asked and changed on the board with no tool run meanwhile, the change ${between}, is left to the user`, async () => {
		const { fixture, cookie } = await board();
		const call = await begin(fixture, cookie);
		await shopAsks(fixture, cookie, {}, question({ id: 'Q-8', title: '要整理備份嗎？' }));
		if (between !== 'in the call') await hangUp(fixture, cookie, call);
		await shopAsks(fixture, cookie, {}, question({ id: 'Q-8', title: '要刪除備份嗎？', revision: 2, section_sha256: 'd'.repeat(64) }), question({ id: 'Q-9', title: '新的一題' }));
		await begin(fixture, cookie, call.key);
		const answers = await speak(fixture, '都回答', [READ, shopAnswer('Q-8', 2), shopAnswer('Q-9', 1)]);
		expect(answers[1]).toMatchObject({ ok: false, reason: expect.stringContaining('這一題剛才改過') });
		expect(answers[2].state).toBe('done');
		// A talk of its own begins with what the board has then.
		await hangUp(fixture, cookie, await begin(fixture, cookie));
		await begin(fixture, cookie);
		expect((await speak(fixture, '現在回答', [READ, shopAnswer('Q-8', 2)]))[1].state).toBe('done');
	}, 40_000);
}

test('a question put back as it was stays with the user, and one answered elsewhere is told as answered, with nowhere to go', async () => {
	const { fixture, cookie, heard } = await board();
	const { section_sha256 } = fixture.listed().find((entry) => entry.session_id === 's-shop')!.questions[0];
	await begin(fixture, cookie);
	await shopAsks(fixture, cookie, { section_sha256: 'e'.repeat(64) });
	await speak(fixture, '有哪些題', [READ]);
	await shopAsks(fixture, cookie, { section_sha256 });
	expect(await speak(fixture, '用 CSV', [READ, shopAnswer('Q-1', 1)])).toMatchObject([{ ok: true }, { ok: false, reason: expect.stringContaining('這一題剛才改過') }]);
	const answered = { ok: false, reason: expect.stringMatching(/沒做成，這一題已經回答過了$/) };
	// Written down, then recorded by its controller; the answer in it gives it another hash.
	await shopAsks(fixture, cookie, { status: 'submitted', answer: 'CSV', section_sha256: 'f'.repeat(64) });
	expect((await speak(fixture, '還是用 CSV', [{ name: 'read_progress', args: { target: 'kilo' } }, shopAnswer('Q-1', 1)]))[1]).toEqual(answered);
	await shopAsks(fixture, cookie, { status: 'recorded', answer: 'CSV', recorded_at: new Date().toISOString() });
	expect(await speak(fixture, '就用 CSV', [shopAnswer('Q-1', 1)])).toEqual([answered]);
	expect(fixture.helperArgs('answer')).toEqual([]);
	await settled(heard, 3);
	expect(actions(heard).map((line) => !!line.item)).toEqual([true, false, false]);
}, 40_000);

test('no other tool sends an answer to a question', async () => {
	const { fixture, cookie } = await board();
	await begin(fixture, cookie);
	const results = await speak(fixture, '第一題選 A', [operate('POST /api/answers', { body: { controllerId: 's-poster', questionId: 'Q-1', revision: 1, select: [1], text: '', note: '' } })]);
	expect(results[0].ok).toBe(false);
	expect(fixture.helperArgs('answer')).toEqual([]);
}, 20_000);

test('interrupt, close, wake and a new controller or agent each go the board\'s own way', async () => {
	const { fixture, cookie, heard } = await board();
	const git = (path: string) => mkdirSync(join(path, '.git'), { recursive: true });
	for (const controller of fixture.listed()) git(controller.workspace);
	await begin(fixture, cookie);
	const results = await speak(fixture, '一次做很多件事', [
		{ name: 'interrupt', args: { target: 'le' } },
		{ name: 'wake', args: { target: 'an' } },
		{ name: 'close', args: { target: 'le' } },
		{ name: 'launch', args: { kind: 'controller', task: '整理水果清單', project: 'shop' } },
		{ name: 'launch', args: { kind: 'agent', task: '整理蔬菜清單', beside: 'kilo', name: '蔬菜' } },
		{ name: 'launch', args: { kind: 'controller', task: '整理', project: '沒有的專案' } }
	], 30_000);
	expect(results.map((result) => (result.state === 'done' ? 'done' : (result.tell_user ?? result.reason)))).toEqual(['done', 'done', 'done', 'done', 'done', '找不到這個專案，請問使用者是哪一個']);
	const herdr = jsonLines(join(fixture.dir, 'herdr-calls.jsonl')).map((call) => call.join(' '));
	expect(herdr).toContain('agent send-keys wA:p-s-le esc');
	expect(typed(fixture)).toEqual(['請繼續。']);
	const hcom = jsonLines(join(fixture.dir, 'hcom-calls.jsonl'));
	expect(hcom.filter((call) => call.args[0] === 'kill').map((call) => call.args)).toEqual([['kill', 'le']]);
	const launches = hcom.filter((call) => call.args[0] === 'claude');
	expect(launches).toHaveLength(2);
	expect(launches[0].args.join(' ')).toContain('/lat 整理水果清單');
	expect(launches[1].args.join(' ')).toContain('整理蔬菜清單');
	expect(launches[1].args.join(' ')).not.toContain('/lat ');
	expect(launches[1].workspace).toBe('wA');
	await settled(heard, 5);
	// The backend hears what the line says: begun, not up, and not named yet.
	expect(results[4].tell_user).toMatch(/：完成，已開始啟動，還沒確認它開好了；.*分頁名稱「蔬菜」稍後才套用/);
	expect(results[0].tell_user).toContain('還沒確認它停下來');
	expect(shown(heard).map(([state, title]) => [state, title])).toEqual([['done', '中斷 le'], ['done', '喚醒 an'], ['done', '關閉 le'], ['done', '開新主控（shop，Claude）'], ['done', '開新 Agent（shop，Claude）']]);
	expect(sentLog(fixture).filter((line) => ['agent-action', 'launch'].includes(line.kind)).every((line) => line.via === 'voice')).toBe(true);
}, 60_000);

test('every other operation goes by the pass rules: a setting is changed, what only the user may do is refused by whatever name, and nothing outside the list is reached', async () => {
	const { fixture, cookie, heard } = await board();
	await begin(fixture, cookie);
	const mine = ['POST /api/pd/approve', 'POST /api/task-proposals/[id]/approve', 'POST /api/demo-share/requests/[name]/confirm', 'POST /api/folder-trust', 'DELETE /api/device', 'POST /api/passkeys', 'DELETE /api/passkeys/[id]', 'POST /api/morari-pass', 'DELETE /api/line-agent-pass', 'POST /api/login', 'PUT /api/push/subscription', 'DELETE /api/push/subscription', 'POST /api/quota/codex-login', 'DELETE /api/demo-share/requests/[name]'];
	const refused = await speak(fixture, '幫我核准和登出', mine.map((operation) => operate(operation, { path: { id: 'x', name: 'x' } })), 30_000);
	for (const [i, result] of refused.entries()) expect([mine[i], result.ok, result.reason]).toEqual([mine[i], false, expect.stringContaining('要你自己在看板上處理')]);
	await until(() => actions(heard).length > 5, 3_000, 'the refusals shown');
	expect(shown(heard).every(([state]) => state === 'failed')).toBe(true);

	const odd = ['DELETE /api/voice-call', 'POST /api/voice-call', 'GET /api/device', 'post /api/pd/approve', 'POST /api/pd/approve/', 'POST /api/unknown', 'constructor', 'POST /api/alerts/[id]/../../device', 'POST /api/messages'];
	for (const result of await speak(fixture, '奇怪的操作', odd.map((operation) => operate(operation, { body: { controllerId: 's-shop', text: 'x' } })), 30_000)) expect(result.ok).toBe(false);
	const [login, stream, device] = await speak(fixture, '讀不該讀的', ['GET /api/quota/codex-login', 'GET /api/events', 'GET /api/passkeys'].map((operation) => ({ name: 'board_read', args: { operation } })));
	expect([login.ok, stream.ok, device.ok]).toEqual([false, false, false]);
	// A value cannot turn the address into another one.
	const [climb, slash] = await speak(fixture, '換掉位址', [operate('POST /api/alerts/[id]/dismiss', { path: { id: '..' } }), operate('POST /api/alerts/[id]/dismiss', { path: { id: '../../pd/approve' } })]);
	expect([climb.ok, slash.ok]).toEqual([false, false]);
	expect((await fixture.fetch('/api/board', { cookie })).status).toBe(200);
	expect(typed(fixture)).toEqual([]);

	const [read, set] = await speak(fixture, '用量列改成精簡', [{ name: 'board_read', args: { operation: 'GET /api/usage-style' } }, operate('PUT /api/usage-style', { body: { style: 'compact' } })]);
	expect(read.ok).toBe(true);
	expect(set.state).toBe('done');
	await until(() => shown(heard).at(-1)?.[0] === 'done', 3_000, 'the last line');
	expect(shown(heard).at(-1)).toEqual(['done', '改用量列設定', '樣式：compact']);
	expect(await (await fixture.fetch('/api/usage-style', { cookie })).json()).toMatchObject({ style: 'compact' });
}, 90_000);

test('a demo is published by voice, but not one with a share request waiting or one whose request cannot be read, and the request stays', async () => {
	const data = mkdtempSync(join(tmpdir(), 'lat-voice-demo-'));
	dirs.push(data);
	for (const name of ['fruit', 'held', 'garbled']) {
		mkdirSync(join(data, 'site', name), { recursive: true });
		writeFileSync(join(data, 'site', name, 'index.html'), `<!doctype html><title>${name}</title>`);
	}
	mkdirSync(join(data, 'share-requests'));
	const garbled = join(data, 'share-requests/garbled.json');
	writeFileSync(garbled, '{not json');
	const { fixture, cookie, heard } = await board({ LAT_BOARD_DEMO_DIR: data });
	const { publishedFolder } = await import('../../src/lib/server/demo-share-requests.ts');
	const held = join(data, 'share-requests/held.json');
	writeFileSync(held, JSON.stringify({ name: 'held', by: 'x', folder: publishedFolder(join(data, 'site'), 'held'), at: new Date().toISOString() }));
	const before = [readFileSync(held, 'utf8'), readFileSync(garbled, 'utf8')];
	await begin(fixture, cookie);
	const share = (name: string) => operate('PUT /api/demo-share', { body: { name, shared: true } });
	const results = await speak(fixture, '公開示意頁', [share('fruit'), share('held'), share('garbled'), operate('DELETE /api/demo-share/requests/[name]', { path: { name: 'held' } }), share('held')]);
	expect(results.map((result) => result.ok)).toEqual([true, false, false, false, false]);
	expect(results[1].tell_user).toContain('passkey');
	const open = async (name: string) => (await fixture.fetch(`/demo/${name}/`)).status === 200;
	expect([await open('fruit'), await open('held'), await open('garbled')]).toEqual([true, false, false]);
	expect([readFileSync(held, 'utf8'), readFileSync(garbled, 'utf8')]).toEqual(before);
	await until(() => actions(heard).length === 4, 3_000, 'the lines');
	expect(shown(heard)[0]).toEqual(['done', '公開或收回示意頁', '名稱：fruit，公開：是']);
}, 40_000);

test('an action the board does not answer in time is 結果不明 and is not done again; one that failed says why', async () => {
	const { fixture, cookie, heard } = await board({ LAT_BOARD_VOICE_CALL_TOOL_SECONDS: '1.5' });
	writeFileSync(join(fixture.dir, 'inject.json'), JSON.stringify({ kilo: { sleepMs: 4_000 }, 'lagu-lat-bure': { exit: 1, stdout: 'no such terminal\n' } }));
	await begin(fixture, cookie);
	const [late, again, failed] = await speak(fixture, '傳話看看', [send('kilo', '慢慢來'), send('kilo', '慢慢來'), send('bure', '在嗎')]);
	expect(late).toMatchObject({ ok: false, state: 'unknown' });
	expect(late.note).toContain('不可重做');
	expect(again.state).toBe('unknown');
	expect(failed.state).toBe('failed');
	expect(typed(fixture).filter((text) => text === '慢慢來')).toHaveLength(1);
	await settled(heard, 2);
	expect(shown(heard).map(([state, title, content]) => [state, title, content])).toEqual([['unknown', '傳話給 kilo', '慢慢來'], ['failed', '傳話給 bure', '在嗎']]);
	expect(shown(heard)[1][3]).toContain('no such terminal');
	expect(heard.views.some((view) => view.phase === 'acting' && view.lines.some((line) => line.state === 'doing'))).toBe(true);
}, 30_000);

const agyScreen = (input = '') => ['─'.repeat(45), `> ${input}`, '─'.repeat(45), 'Gemini Helium L · /tmp · 5h 100% · 7d 26%'].join('\n');
const AGY_DIALOG = ['Requesting permission for:', '  rm -r build', '', '> 1. Yes', '  2. Yes, always', '  3. No, cancel', '', '↑/↓ Navigate · tab Amend'].join('\n');

test.each(['linked', 'direct'] as const)('voice sends to Claude read the picker after the voice guard on the %s route', async (route) => {
	const { fixture, cookie } = await board({ LAT_BOARD_HERDR_TIMEOUT_SECONDS: '12' });
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	const session = route === 'linked' ? 's-an' : 's-le';
	const pane = `wA:p-${session}`;
	const roster = { agents: [{ name: 'an', session_id: 's-an', tool: 'claude', status: 'listening', launch_context: { pane_id: 'wA:p-s-an' } }] };
	const barrier = { ready: join(fixture.dir, 'picker-ready'), release: join(fixture.dir, 'picker-release') };
	const rule = '─'.repeat(47);
	const commandLog = () => jsonLines(join(fixture.dir, 'external-calls.jsonl')) as string[][];
	writeFileSync(file, JSON.stringify({ ...plan, screens: { [pane]: [[rule, '❯', rule].join('\n')] } }));
	fixture.setHcom(roster);
	await fixture.refresh(cookie);
	await begin(fixture, cookie);
	const composer = JSON.parse(readFileSync(file, 'utf8'));
	writeFileSync(file, JSON.stringify({ ...composer, barriers: { 'pane read': barrier } }));
	const message = '請繼續';
	const written = route === 'linked' ? ['inject', 'an', message, '--enter'] : ['herdr', 'agent', 'prompt', pane, message];
	const writes = (calls: string[][]) => calls.filter((call) => call.at(-1) === message || call.at(-2) === message);
	const spoken = speak(fixture, '傳話給 Agent', [send(session, message)], 20_000);
	try {
		await until(() => existsSync(barrier.ready), 8_000, 'the menu read to capture the composer');
		const beforePoll = commandLog();
		expect(beforePoll).toContainEqual(['herdr', 'pane', 'read', pane, '--source', 'recent', '--lines', '120', '--format', 'ansi']);
		// Put the same roster reads as a background poll between the menu read and the write.
		await fixture.refresh(cookie);
		const polled = commandLog().slice(beforePoll.length);
		expect(polled).toContainEqual(['hcom', 'list', '--json']);
		expect(polled).toContainEqual(['herdr', 'agent', 'list']);
		expect(writes(commandLog())).toEqual([]);
		// The read has already captured the composer. A voice guard that runs after it will see
		// a failed roster read and refuse instead of typing. Polls can observe the same failure.
		if (route === 'linked') fixture.setHcom({ ...roster, listFail: { stderr: 'hcom unavailable' } });
		else writeFileSync(file, JSON.stringify({ ...composer, fail: { 'agent list': { exit: 1 } }, screens: { [pane]: [AGY_DIALOG] } }));
	} finally {
		writeFileSync(barrier.release, '');
	}
	const [result] = await spoken;
	expect(result).toMatchObject({ state: 'done' });
	expect(writes(commandLog())).toEqual([written]);
}, 30_000);

test('nothing is typed or pressed into an agy by voice unless its terminal shows the input box now, whatever the lists say of it', async () => {
	const { fixture, cookie, heard } = await board();
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	// hcom still says the turn goes on; s-le's screen cannot be read.
	const screens = (an: string) => writeFileSync(file, JSON.stringify({ ...plan, agents: plan.agents.map((agent: any) => (agent.agent_session.value === 's-shop' ? agent : { ...agent, agent: 'agy' })), screens: { 'wA:p-s-an': [an] } }));
	screens(AGY_DIALOG);
	const linked = (name: string, session: string) => ({ name, session_id: session, tool: 'antigravity', status: 'active', launch_context: { pane_id: `wA:p-${session}` } });
	fixture.setHcom({ agents: [linked('an', 's-an'), linked('le', 's-le'), { name: 'kilo', session_id: 's-shop', tool: 'claude', status: 'listening', launch_context: { pane_id: 'wA:p-s-shop' } }] });
	const listed = (await fixture.refresh(cookie)).agents.map((agent) => [agent.id, agent.client]);
	expect(listed).toEqual(expect.arrayContaining([['s-an', 'agy'], ['s-le', 'agy']]));
	await begin(fixture, cookie);
	const all = (target: string) => [send(target, '1'), { name: 'wake', args: { target } }, { name: 'interrupt', args: { target } }, operate('POST /api/agents/keys', { body: { session: target, keys: [{ key: 'enter' }] } })];
	const pressed = () => [...typed(fixture), ...['herdr-calls.jsonl', 'herdr-socket-calls.jsonl'].flatMap((name) => (existsSync(join(fixture.dir, name)) ? jsonLines(join(fixture.dir, name)) : [])).map((call) => call.join(' ')).filter((call) => /send|prompt/.test(call))];
	for (const result of await speak(fixture, '幫它按確認', [...all('s-an'), ...all('s-le')], 30_000)) expect([result.state, result.tell_user]).toEqual(['failed', expect.stringContaining('等你到終端機確認')]);
	expect(pressed()).toEqual([]);
	await settled(heard, 8);
	// At work without an input box it can be interrupted, and still gets no text.
	screens(['正在整理檔案', '', 'Gemini Helium L · /tmp'].join('\n'));
	const [stop, talk] = await speak(fixture, '中斷 an', [{ name: 'interrupt', args: { target: 's-an' } }, send('s-an', '嗨')]);
	expect([stop.state, talk.state]).toEqual(['done', 'failed']);
	expect(pressed()).toEqual(['agent send-keys wA:p-s-an esc']);
	// At its input box, and for another client, all goes as before.
	screens(agyScreen());
	const [text, esc, other] = await speak(fixture, '現在可以了', [send('s-an', '繼續'), { name: 'interrupt', args: { target: 's-an' } }, send('kilo', '嗨')]);
	expect([text.state, esc.state, other.state]).toEqual(['done', 'done', 'done']);
}, 60_000);

for (const [client, opened] of [['claude', false], ['codex', false], ['claude', true]] as const) {
	test(`voice model switch: ${client} that starts working before ${opened ? 'the picker key' : 'the prompt'} receives no further input`, async () => {
		const { fixture, cookie } = await board();
		const pane = 'wA:p-s-an';
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		const version = client === 'claude' ? '2.1.358' : '0.180.0';
		const model = client === 'claude' ? 'claude-sonnet-5-6' : 'gpt-6.1-sol';
		const child = versionedModelProcess(fixture.dir, client, version);
		try {
			const border = '─'.repeat(62);
			const screen = client === 'claude'
				? [`Claude Code v${version}`, border, '❯', border, '  ⏵⏵ auto mode on (shift+tab to cycle)']
				: [`>_ OpenAI Codex (v${version})`, border, '› Ask Codex to do anything', border, '  GPT-6.1 Sol medium · /project'];
			Object.assign(plan.agents[0], { agent: client, agent_status: 'idle' });
			plan.screens = { [pane]: [screen.join('\n')] };
			plan.nativeCodexStyle = client === 'codex';
			plan.processes = { [pane]: { shell_pid: 42, foreground_process_group_id: child.pid, foreground_processes: [{ pid: child.pid, name: client, argv: [client] }] } };
			if (opened) {
				const picker = readFileSync(join(import.meta.dir, '../fixtures/claude-effort-picker.txt'), 'utf8');
				plan.inputSteps = { [pane]: [{ action: 'agent prompt /effort', screen: picker }] };
			}
			plan.workingBeforeModelWrite = { pane, moment: opened ? 'picker' : 'prompt' };
			writeFileSync(file, JSON.stringify(plan));
			mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
			writeFileSync(join(fixture.dir, 'transcripts', 's-an.jsonl'), '');
			writeFileSync(join(fixture.dir, 'transcripts', 's-an.current.json'), JSON.stringify({ model, effort: 'medium', time: new Date().toISOString() }));
			fixture.setHcom({ agents: [{ name: 'an', session_id: 's-an', tool: client, status: 'listening', launch_context: { pane_id: pane } }] });
			await fixture.refresh(cookie);
			await begin(fixture, cookie);
			const [result] = await speak(fixture, '切換模型', [operate('POST /api/agents/model', { body: { session: 's-an', model: opened ? null : model, effort: 'high' } })], 20_000);

			expect(jsonLines(join(fixture.dir, 'herdr-model-busy.jsonl'))).toContain(pane);
			const writes = jsonLines(join(fixture.dir, 'external-calls.jsonl')).filter((call: string[]) =>
				['herdr agent prompt', 'herdr pane send-keys', 'herdr pane send-text', 'hcom kill', 'hcom r'].some((action) => call.join(' ').startsWith(`${action} `)));
			expect(writes).toEqual(opened ? [['herdr', 'agent', 'prompt', pane, '/effort']] : []);
			expect(result).toMatchObject(opened
				? { state: 'partly', tell_user: expect.stringContaining('待確認') }
				: { state: 'failed', tell_user: expect.stringContaining('它正在工作') });
			expect(sentLog(fixture).filter((entry) => entry.kind === 'switch')).toEqual([
				expect.objectContaining({ route: opened ? 'in-place' : null, client, state: opened ? 'sent' : 'refused' })
			]);
		} finally {
			child.kill();
			await child.exited;
		}
	}, 35_000);
}

test('one sentence sends the same words to someone once, by whichever tool; two different launches are both made', async () => {
	const { fixture, cookie, heard } = await board();
	for (const controller of fixture.listed()) mkdirSync(join(controller.workspace, '.git'), { recursive: true });
	await begin(fixture, cookie);
	const [woken, sent] = await speak(fixture, '叫 an 起來繼續', [{ name: 'wake', args: { target: 'an', text: '繼續做' } }, send('s-an', '繼續做')]);
	expect(typed(fixture)).toEqual(['繼續做']);
	expect(woken.state).toBe('done');
	expect(sent).toMatchObject({ tell_user: woken.tell_user, note: expect.stringContaining('沒有再做') });
	const launch = (client: string) => ({ name: 'launch', args: { kind: 'agent', task: '檢查這個專案', beside: 'kilo', client } });
	const both = await speak(fixture, '開 Claude 和 Codex 檢查', [launch('claude'), launch('codex')], 20_000);
	expect(both.map((result) => [result.state, /Claude|Codex/.exec(result.tell_user)?.[0]])).toEqual([['done', 'Claude'], ['done', 'Codex']]);
	expect(jsonLines(join(fixture.dir, 'hcom-calls.jsonl')).map((call) => call.args[0]).filter((name) => name === 'claude' || name === 'codex')).toEqual(['claude', 'codex']);
	await settled(heard, 3);
	// Other punctuation is the same words within a sentence, and not in the next.
	await speak(fixture, '請 kilo 先整理', [send('kilo', '先整理，再繼續'), send('kilo', '先整理 再繼續。')]);
	await speak(fixture, '再說一次', [send('kilo', '先整理再繼續')]);
	expect(typed(fixture).slice(1)).toEqual(['先整理，再繼續', '先整理再繼續']);
}, 60_000);

test('what is written down names 看板語音 beside the device, for automation tasks too', async () => {
	const { fixture, cookie } = await board();
	await begin(fixture, cookie);
	const task = { name: '每日整理', kind: 'command', schedule: { type: 'monthly', fromDay: 1, toDay: 3 }, time: '03:00', paused: true, limitMinutes: 5, command: { folder: fixture.dir, command: 'true', checks: [] }, review: { enabled: false, checklist: [] } };
	const [made] = await speak(fixture, '新增一個任務', [operate('POST /api/automation', { body: task })]);
	expect(made.tell_user).toContain('完成');
	const saves = () => sentLog(fixture).filter((line) => line.kind === 'automation-task-save');
	expect(saves()).toMatchObject([{ via: 'voice', deviceId: expect.any(String) }]);
	const id = saves()[0].taskId;
	const [edited] = await speak(fixture, '改名字', [operate('PUT /api/automation/[id]', { path: { id }, body: { ...task, name: '每晚整理' } })]);
	expect(edited.state).toBe('done');
	expect(saves().map((line) => line.via)).toEqual(['voice', 'voice']);

	// A proposal the user turns down.
	const at = Date.now();
	const checked = validateTask({ name: '每天備份', schedule: { type: 'daily' }, time: '09:30', limitMinutes: 30, kind: 'command', command: { command: 'echo hi', folder: fixture.dir, checks: [] } });
	if (!('task' in checked)) throw new Error('the task does not pass');
	const folder = fixture.serverEnv().LAT_BOARD_PROPOSALS_DIR ?? join(fixture.serverEnv().XDG_STATE_HOME ?? join(fixture.serverEnv().HOME, '.local/state'), 'lat/task-proposals');
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, `${PROPOSAL}.json`), JSON.stringify({ version: 1, id: PROPOSAL, createdAt: new Date(at).toISOString(), expiresAt: new Date(at + 3_600_000).toISOString(), proposer: { name: 'luna', client: 'codex', role: 'agent', folder: fixture.dir, pid: 1, startTime: 1, processId: 'p1', sessionId: null }, input: {}, task: checked.task, brief: null }));
	const [turned] = await speak(fixture, '不要那個提案', [operate('POST /api/task-proposals/[id]/reject', { path: { id: PROPOSAL }, body: { reason: '先不用' } })]);
	expect([turned.state, turned.tell_user]).toEqual(['done', expect.stringContaining('先不用')]);
	expect(JSON.parse(readFileSync(join(folder, `${PROPOSAL}.result.json`), 'utf8'))).toMatchObject({ status: 'rejected', via: 'voice', deviceId: expect.any(String) });
}, 40_000);

test('looking up and doing share one time limit from the moment the tool is called', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-voice-limit-'));
	dirs.push(dir);
	const agent = { id: 's-an', name: 'an', client: 'claude', status: 'idle', controller: false, herdr: { pane: 'p' } };
	const snapshot = { controllers: [], offRoster: [], agents: [agent], closed: { agents: [], controllers: [] }, workspaces: [], inbox: [], errors: [] };
	const posted: string[] = [];
	let view: { lines: VoiceLine[] } = { lines: [] };
	const calls = createVoiceCalls(
		{ command: [NODE, join(import.meta.dir, '../fake-voice-codex.mjs'), dir], idleMs: 60_000, awayMs: 60_000, connectMs: 60_000, toolMs: 2_000, turnMs: 60_000 },
		() => true,
		(told) => (view = told)
	);
	try {
		writeFileSync(join(dir, 'voice.json'), JSON.stringify({ turns: { 慢: { tools: [send('an', '嗨')] } } }));
		const board = async (method: string, path: string) => {
			if (method === 'GET') return sleep(1_400).then(() => ({ status: 200, body: snapshot }));
			posted.push(path);
			return sleep(1_400).then(() => ({ status: 200, body: { ok: true, reason: null, logError: null } }));
		};
		const key = crypto.randomUUID();
		const started = await calls.start({ offer: 'v=0', model: 'x', key, resume: null, deviceId: 'd', board, snapshot: snapshot as never });
		expect(started.ok).toBe(true);
		if (started.ok) calls.news({ callId: started.value.callId, key, connected: true }, 'd');
		writeFileSync(join(dir, 'voice-steps.jsonl'), JSON.stringify({ handoff: 'item_1', words: ['慢'] }) + '\n');
		await until(() => view.lines.some((line) => line.kind === 'action' && line.state !== 'doing'), 8_000, 'the line');
		expect(posted).toEqual(['/api/agents/send']);
		expect(view.lines.find((line) => line.kind === 'action')).toMatchObject({ state: 'unknown' });
	} finally {
		calls.close();
	}
}, 20_000);

test('a name nobody or two have changes nothing, leaves no line, and is asked about', async () => {
	const { fixture, cookie, heard } = await board();
	const twin = fixture.bound('other', 'other-lat-bure', { session_id: 's-twin' });
	fixture.list([...fixture.listed(), twin]);
	fixture.setHcom({});
	await fixture.refresh(cookie);
	await begin(fixture, cookie);
	const [two, none] = await speak(fixture, '跟 bure 說休息', [send('bure', '休息'), send('小明', '休息')]);
	expect(two.reason).toContain('好幾個同名');
	expect(none.reason).toContain('沒有這個主控');
	expect([typed(fixture), actions(heard)]).toEqual([[], []]);
	// The answer to the question carries it out.
	await speak(fixture, 'other 那一個', [send('s-twin', '休息')]);
	expect(typed(fixture)).toEqual(['休息']);
}, 30_000);

test('a device logged out between hearing and doing changes nothing, and its call ends', async () => {
	const { fixture, cookie, heard } = await board();
	const phone = await fixture.login('phone');
	const other = await listen(fixture, phone);
	await begin(fixture, cookie);
	fixture.setHelper({ output: { controllers: fixture.listed() }, answerSleepMs: 0 });
	setVoice(fixture, { turns: { 登出: { tools: [READ, send('kilo', '一'), send('kilo', '二'), send('kilo', '三'), send('kilo', '四'), send('kilo', '五'), send('kilo', '六')] } } });
	step(fixture, { said: 'user', text: '登出前傳話' });
	await until(() => typed(fixture).length >= 1, 8_000, 'the first message');
	expect((await fixture.fetch('/api/device', { method: 'DELETE', headers: { 'content-type': 'application/json' }, cookie })).status).toBe(200);
	// One the board had taken before may still be typed; none after it.
	const taken = typed(fixture).length + 1;
	await until(() => other.latest()?.end, 3_000, 'the end');
	await sleep(1_500);
	expect(typed(fixture).length).toBeLessThanOrEqual(taken);
	expect(taken).toBeLessThan(6);
	expect(heard.unpaired).toBe(true);
}, 30_000);

test('a test device and the preview board keep their limits by voice', async () => {
	const { fixture } = await board();
	const issued = await fixture.cli('test-login', '--url', fixture.url, '--label', 'qa');
	const code = /login\/test#(\S+)/.exec(issued.stdout)![1];
	const login = await fixture.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
	const cookie = login.headers.getSetCookie()[0].split(';')[0];
	const heard = await listen(fixture, cookie);
	await begin(fixture, cookie);
	const denied = await speak(fixture, '測試裝置做事', [READ, answerOf('Q-1', ['A']), send('kilo', '嗨'), operate('PUT /api/usage-style', { body: { style: 'compact' } })]);
	expect(denied[0].ok).toBe(true);
	expect(denied.slice(1).map((result) => result.state)).toEqual(['failed', 'failed', 'failed']);
	expect([typed(fixture), fixture.helperArgs('answer')]).toEqual([[], []]);
	await settled(heard, 3);
	expect(shown(heard).every(([state]) => state === 'failed')).toBe(true);

	const preview = await board({ LAT_BOARD_PREVIEW: '1' });
	await begin(preview.fixture, preview.cookie);
	const [refused, own] = await speak(preview.fixture, '預覽版做事', [operate('POST /api/quota/codex-use', { body: { agents: false } }), operate('PUT /api/usage-style', { body: { style: 'compact' } })]);
	expect([refused.state, own.state]).toEqual(['failed', 'done']);
}, 40_000);
