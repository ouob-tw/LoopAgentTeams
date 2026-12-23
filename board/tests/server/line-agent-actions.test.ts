// What the LINE agent pass changes (ouob-tw/LoopAgentTeams-work#1015, ADR 0018): every action comes
// with a request ID the board runs once and answers again from its record, also after a restart;
// each is marked LINE agent where it is written down; and a question that needs the owner's consent,
// or cannot be classed, is not answered without the owner's consent mark.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnswerRequest, SentAnswer, SentEntry } from '../../src/lib/board/answers.ts';
import type { SentMessage } from '../../src/lib/board/messages.ts';
import type { HelperController, HelperQuestion } from '../../src/lib/board/types.ts';
import { requestHash } from '../../src/lib/server/line-requests.ts';
import { jsonLines, linePass, morariPass, NODE, question, startFixture, type Fixture } from '../harness.ts';

/** Wait until `read` gives something. */
async function until<T>(read: () => Promise<T>, timeoutMs: number, what: string): Promise<T> {
	for (const end = Date.now() + timeoutMs; ; ) {
		const value = await read();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

const injectDir = mkdtempSync(join(tmpdir(), 'lat-board-line-inject-'));
const typedLog = join(injectDir, 'inject-typed.jsonl');

let fixture: Fixture;
let cookie: string;
let line: Awaited<ReturnType<typeof linePass>>;

beforeAll(async () => {
	fixture = await startFixture({
		env: { LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-inject.mjs'), injectDir]), LAT_BOARD_INJECT_TIMEOUT_SECONDS: '15' }
	});
	cookie = await fixture.login();
	line = await linePass(fixture, cookie);
});
afterAll(async () => {
	await fixture.cleanup();
	rmSync(injectDir, { recursive: true, force: true });
});
beforeEach(() => {
	rmSync(typedLog, { force: true });
	rmSync(join(fixture.dir, 'helper-calls.jsonl'), { force: true });
	writeFileSync(join(injectDir, 'inject.json'), '{}');
	fixture.setHcom({});
});

/** How many times the input command submitted a text to a client. */
const submits = () => (existsSync(typedLog) ? jsonLines(typedLog).filter((entry) => entry.enter).length : 0);
const requestsFile = () => join(fixture.dir, 'board-state/line-agent-requests.jsonl');
const sentLog = () => jsonLines(join(fixture.dir, 'board-state/sent-log.jsonl'));

async function sent(controllerId: string): Promise<SentEntry[]> {
	return (await (await fixture.fetch(`/api/messages?controller=${encodeURIComponent(controllerId)}`, { cookie })).json()).entries;
}

let controllers = 0;
/** A bound controller whose client takes messages, with these questions. */
async function running(questions: HelperQuestion[] = []): Promise<HelperController> {
	const name = `line${++controllers}`;
	const bound = { ...fixture.bound(`proj${controllers}`, name), questions };
	fixture.list([bound]);
	fixture.setHcom({ agents: [{ name, session_id: bound.session_id, tool: 'claude', status: 'listening', directory: bound.workspace }] });
	await fixture.refresh(cookie);
	return bound;
}

const OPTIONS = [
	{ letter: 'A', label: '做', impact: '', recommended: true },
	{ letter: 'B', label: '不做', impact: '', recommended: false }
];
const asked = (id: string, consent_class?: HelperQuestion['consent_class']) => question({ id, title: `題目 ${id}`, kind: 'single', options: OPTIONS, ...(consent_class && { consent_class }) });

function answerBody(controller: HelperController, shown: HelperQuestion, more: Partial<AnswerRequest>): AnswerRequest {
	return { controllerId: controller.session_id, questionId: shown.id, revision: shown.revision, sectionSha256: shown.section_sha256, select: [1], text: '', note: '', ...more };
}

test('a message with a request ID is typed once: the same ID again answers from the record and types nothing', async () => {
	const luna = await running();
	const body = { controllerId: luna.session_id, text: '請回報進度', requestId: 'line-msg-1' };

	const first = await line.post('/api/messages', body);
	expect(first).toMatchObject({ status: 200, replayed: false, body: { ok: true, entry: { kind: 'message', text: '請回報進度' } } });
	expect(submits()).toBe(1);

	// Again, with the keys in another order: the same request.
	const again = await line.post('/api/messages', { requestId: 'line-msg-1', text: '請回報進度', controllerId: luna.session_id });
	expect(again).toEqual({ ...first, replayed: true });
	expect(submits()).toBe(1);
	expect((await sent(luna.session_id)).filter((entry) => entry.kind === 'message')).toHaveLength(1);

	// The log marks it LINE agent; a device's message and the Morari pass's are not.
	await fixture.fetch('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId: luna.session_id, text: '我自己說的' }), cookie });
	await (await morariPass(fixture, cookie)).post('/api/messages', { controllerId: luna.session_id, text: '助理說的' });
	const messages = (await sent(luna.session_id)).filter((entry): entry is SentMessage => entry.kind === 'message');
	expect(messages.map((entry) => [entry.text, entry.via ?? 'device'])).toEqual([
		['助理說的', 'morari'],
		['我自己說的', 'device'],
		['請回報進度', 'line']
	]);

	// The lookup: what it was answered, found by the ID alone.
	expect(await line.lookup('line-msg-1')).toMatchObject({
		status: 200,
		body: { requestId: 'line-msg-1', found: true, state: 'done', action: 'POST /api/messages', ownerConsent: false, status: 200, body: first.body }
	});
	expect(await line.lookup('line-msg-never')).toEqual({ status: 200, body: { requestId: 'line-msg-never', found: false } });
	expect((await line.lookup('bad id')).status).toBe(400);
	expect(await line.lastUse()).toMatchObject({ action: '依請求編號查 LINE agent 的請求', result: 'failed', status: 400 });
	// The record is the board user's alone.
	expect(statSync(requestsFile()).mode & 0o777).toBe(0o600);
});

test('an action without a usable request ID is refused before anything runs, and so is the ID of another request', async () => {
	const luna = await running();
	for (const requestId of [undefined, '', 'has space', '-dash', 'x'.repeat(129), 7]) {
		for (const [path, body] of [
			['/api/messages', { controllerId: luna.session_id, text: '嗨' }],
			['/api/agents/send', { session: luna.session_id, text: '嗨' }],
			['/api/wake', { controllerId: luna.session_id, text: '嗨' }],
			['/api/launches', { client: 'claude', folder: luna.workspace, text: '嗨', gitInit: false }],
			['/api/answers', answerBody(luna, asked('NOID-1', 'ordinary'), { consentClass: 'ordinary' })]
		] as const) {
			const { status, body: answer } = await line.post(path, { ...body, requestId });
			// The four coded routes say the word as `code` too; an answer has its own `status` words.
			expect([path, requestId, status, answer.error, answer.code]).toEqual([path, requestId, 400, 'invalid_request_id', path === '/api/answers' ? undefined : 'invalid_request_id']);
		}
	}
	const notObject = await fixture.fetch('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-agent-pass': line.pass }, body: '[1]' });
	expect([notObject.status, await notObject.json()]).toMatchObject([400, { error: 'invalid_request', code: 'invalid_request' }]);
	expect(submits()).toBe(0);
	// With a usable ID, a field that is not right uses the ID up like any other refusal: sent again
	// with the field put right, it is another request under a used ID.
	const badMark = await line.post('/api/messages', { controllerId: luna.session_id, text: '嗨', requestId: 'line-mark-1', ownerConsent: 'yes' });
	expect([badMark.status, badMark.body.error, badMark.body.code]).toEqual([400, 'invalid_owner_consent', 'invalid_owner_consent']);
	expect((await line.lookup('line-mark-1')).body).toMatchObject({ found: true, state: 'done', status: 400, ownerConsent: false, body: { error: 'invalid_owner_consent' } });
	expect(await line.post('/api/messages', { controllerId: luna.session_id, text: '嗨', requestId: 'line-mark-1', ownerConsent: 'yes' })).toEqual({ ...badMark, replayed: true });
	const corrected = await line.post('/api/messages', { controllerId: luna.session_id, text: '嗨', requestId: 'line-mark-1', ownerConsent: true });
	expect([corrected.status, corrected.body.error]).toEqual([409, 'request_id_reused']);
	expect(submits()).toBe(0);

	// An ID that was used says so when another request comes with it, whatever the other is.
	expect((await line.post('/api/messages', { controllerId: luna.session_id, text: '第一句', requestId: 'line-reuse-1' })).status).toBe(200);
	for (const [path, body] of [
		['/api/messages', { controllerId: luna.session_id, text: '另一句' }],
		['/api/wake', { controllerId: luna.session_id, text: '第一句' }]
	] as const) {
		const reused = await line.post(path, { ...body, requestId: 'line-reuse-1' });
		expect([path, reused.status, reused.body.error, reused.body.code, reused.replayed]).toEqual([path, 409, 'request_id_reused', 'request_id_reused', false]);
	}
	expect(submits()).toBe(1);
	expect((await line.lookup('line-reuse-1')).body).toMatchObject({ state: 'done', status: 200, body: { entry: { text: '第一句' } } });
});

test('a refused or failed action uses its ID up too: asked again, it gets the same answer and still does nothing', async () => {
	const luna = await running();
	writeFileSync(join(injectDir, 'inject.json'), JSON.stringify({ [luna.hcom_name]: { exit: 1, stderr: 'pane is gone' } }));
	const failed = await line.post('/api/messages', { controllerId: luna.session_id, text: '會失敗', requestId: 'line-fail-1' });
	// Tried and logged: the generic code of a failure. The Morari pass gets no code for the same.
	expect(failed.body).toMatchObject({ ok: false, code: 'failed', entry: { ok: false } });
	const morari = await (await morariPass(fixture, cookie)).post('/api/messages', { controllerId: luna.session_id, text: '會失敗' });
	expect([morari.body.ok, 'code' in morari.body]).toEqual([false, false]);
	// Nothing tried: each refusal has a word the LINE side can go by.
	const nobody = await line.post('/api/messages', { controllerId: 'no-such-controller', text: '嗨', requestId: 'line-code-1' });
	expect(nobody.body).toMatchObject({ ok: false, code: 'controller_unknown' });
	const noAgent = await line.post('/api/agents/send', { session: 'no-such-session', text: '有人嗎', requestId: 'line-code-2' });
	expect(noAgent.body).toMatchObject({ ok: false, code: 'agent_gone' });
	const noWake = await line.post('/api/wake', { controllerId: 'no-such-controller', text: '嗨', requestId: 'line-code-3' });
	expect(noWake.body).toMatchObject({ ok: false, code: 'controller_unknown' });
	const limited = await line.post('/api/wake', { controllerId: luna.session_id, text: '嗨', model: 'opus', requestId: 'line-code-4' });
	expect(limited.body).toMatchObject({ error: 'line_pass_limit', code: 'line_pass_limit' });
	expect((await line.lookup('line-code-1')).body).toMatchObject({ state: 'done', body: { code: 'controller_unknown' } });
	// The client can be reached again; the same ID still is the failed request.
	writeFileSync(join(injectDir, 'inject.json'), '{}');
	rmSync(typedLog, { force: true });
	const again = await line.post('/api/messages', { controllerId: luna.session_id, text: '會失敗', requestId: 'line-fail-1' });
	expect(again).toEqual({ ...failed, replayed: true });
	expect(submits()).toBe(0);
	// A new ID is a new request.
	expect((await line.post('/api/messages', { controllerId: luna.session_id, text: '會失敗', requestId: 'line-fail-2' })).body.ok).toBe(true);
	expect(submits()).toBe(1);

	// A body the route refuses is that ID's answer as well.
	const bad = await line.post('/api/messages', { controllerId: luna.session_id, text: '   ', requestId: 'line-bad-1' });
	expect([bad.status, bad.body]).toEqual([400, { error: 'invalid_message', code: 'invalid_message' }]);
	expect(await line.post('/api/messages', { controllerId: luna.session_id, text: '   ', requestId: 'line-bad-1' })).toEqual({ ...bad, replayed: true });
	expect((await line.lookup('line-bad-1')).body).toMatchObject({ state: 'done', status: 400, body: { error: 'invalid_message', code: 'invalid_message' } });
});

test('a text of up to 100,000 UTF-8 bytes is sent; a longer one is refused before anything runs, in every action', async () => {
	const plain = asked('LONG-1', 'ordinary');
	const luna = await running([plain]);
	// Bytes count, not characters: 33,333 of these are 99,999 bytes.
	const fits = await line.post('/api/messages', { controllerId: luna.session_id, text: '字'.repeat(33_333), requestId: 'line-long-1' });
	expect(fits.body.ok).toBe(true);
	expect(submits()).toBe(1);
	const long = '字'.repeat(33_334);
	let longs = 0;
	for (const [path, body] of [
		['/api/messages', { controllerId: luna.session_id, text: long }],
		['/api/messages', { controllerId: luna.session_id, text: 'a'.repeat(100_001) }],
		['/api/agents/send', { session: luna.session_id, text: long }],
		['/api/wake', { controllerId: luna.session_id, text: long }],
		['/api/launches', { client: 'claude', folder: luna.workspace, text: long, gitInit: false }],
		['/api/answers', answerBody(luna, plain, { consentClass: 'ordinary', select: [], text: long })],
		['/api/answers', answerBody(luna, plain, { consentClass: 'ordinary', note: long })]
	] as const) {
		const refused = await line.post(path, { ...body, requestId: `line-long-n${++longs}` });
		expect([path, refused.status, refused.body.error]).toEqual([path, 413, 'text_too_long']);
	}
	expect(submits()).toBe(1);
	expect(fixture.helperArgs('answer')).toEqual([]);
});

// A read-only file does not stop root.
(process.getuid?.() === 0 ? test.skip : test)('when the request record cannot be written nothing runs, and the answer says so with its code', async () => {
	const luna = await running();
	expect((await line.post('/api/messages', { controllerId: luna.session_id, text: '先寫一筆', requestId: 'line-ro-0' })).body.ok).toBe(true);
	rmSync(typedLog, { force: true });
	chmodSync(requestsFile(), 0o444);
	let refused: Awaited<ReturnType<typeof line.post>>;
	try {
		refused = await line.post('/api/messages', { controllerId: luna.session_id, text: '寫不進紀錄', requestId: 'line-ro-1' });
	} finally {
		chmodSync(requestsFile(), 0o600);
	}
	expect([refused.status, refused.body.error, refused.body.code]).toEqual([500, 'request_log_failed', 'request_log_failed']);
	expect(submits()).toBe(0);
	// Not written down, so the same ID is still free and runs once the record can be written.
	expect((await line.post('/api/messages', { controllerId: luna.session_id, text: '寫不進紀錄', requestId: 'line-ro-1' })).body.ok).toBe(true);
	expect(submits()).toBe(1);
});

test('the same ID sent again while its request still runs is told so, and runs nothing', async () => {
	const luna = await running();
	writeFileSync(join(injectDir, 'inject.json'), JSON.stringify({ [luna.hcom_name]: { sleepMs: 1500 } }));
	const body = { controllerId: luna.session_id, text: '慢慢送', requestId: 'line-slow-1' };
	const first = line.post('/api/messages', body);
	// Taken as soon as the board has the request, however busy the host is.
	await until(async () => (await line.lookup('line-slow-1')).body.found, 10_000, 'the request to be taken');
	expect((await line.lookup('line-slow-1')).body).toMatchObject({ found: true, state: 'running', status: null, body: null });
	const second = await line.post('/api/messages', body);
	expect([second.status, second.body.error, second.body.code, second.replayed]).toEqual([409, 'request_running', 'request_running', false]);
	expect((await first).body.ok).toBe(true);
	expect(submits()).toBe(1);
	expect(await line.post('/api/messages', body)).toEqual({ ...(await first), replayed: true });
});

test('a message to an agent goes through its route once, as a device’s does', async () => {
	const body = { session: 'no-such-session', text: '嗨', requestId: 'line-agent-1' };
	const own = await fixture.fetch('/api/agents/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie });
	const theirs = await line.post('/api/agents/send', body);
	const { id: _, time: __, ...entry } = (await own.json()).entry;
	expect(theirs).toMatchObject({ status: own.status, body: { ok: false, entry } });
	expect(await line.post('/api/agents/send', body)).toEqual({ ...theirs, replayed: true });
	expect(sentLog().filter((line) => line.kind === 'agent-action' && line.text === '嗨').map((line) => line.via ?? 'device')).toEqual(['device', 'line']);
	expect(await line.lastUse()).toMatchObject({ action: '傳話給 Agent' });
});

test('an ordinary question is answered once, as the owner’s own answer sent through the LINE agent', async () => {
	const plain = asked('PLAIN-1', 'ordinary');
	const luna = await running([plain]);
	const body = answerBody(luna, plain, { requestId: 'line-ans-1', consentClass: 'ordinary', note: '照建議' });

	const first = await line.post('/api/answers', body);
	expect(first).toMatchObject({ status: 200, replayed: false, body: { status: 'submitted', outcome: 'answered', entry: { via: 'line', requestId: 'line-ans-1', answer: 'A. 做' } } });
	expect(first.body.entry.ownerConsent).toBeUndefined();
	expect(await line.post('/api/answers', body)).toEqual({ ...first, replayed: true });
	expect(fixture.helperArgs('answer')).toEqual([
		['board', 'answer', `--questions=${luna.questions_path}`, '--id=PLAIN-1', '--revision=1', `--expected-section-sha256=${'a'.repeat(64)}`, '--select=1', '--note=照建議', '--via=line', '--request-id=line-ans-1', '--expected-class=ordinary']
	]);
	const [answer] = (await sent(luna.session_id)).filter((entry): entry is SentAnswer => entry.kind === 'answer');
	expect(answer).toMatchObject({ questionId: 'PLAIN-1', via: 'line', requestId: 'line-ans-1' });
	expect(await line.lastUse()).toMatchObject({ action: '回答待答題', result: 'ok', status: 200 });
	expect((await line.lookup('line-ans-1')).body).toMatchObject({ found: true, state: 'done', action: 'POST /api/answers', ownerConsent: false, status: 200, body: { status: 'submitted' } });
});

test('a question that needs consent, or cannot be classed, is refused without the owner’s consent mark and answered with it', async () => {
	const spend = asked('SPEND-1', 'consent');
	const old = asked('OLD-1');
	const luna = await running([spend, old]);
	for (const [shown, consentClass] of [[spend, 'consent'], [old, 'unclassified']] as const) {
		const without = await line.post('/api/answers', answerBody(luna, shown, { requestId: `line-no-${shown.id}`, consentClass }));
		expect([shown.id, without.status, without.body]).toMatchObject([shown.id, 403, { status: 'consent_required', outcome: 'refused', consentClass, entry: null }]);
		// Saying it is ordinary does not open it: the class is read again with the answer.
		const mislabelled = await line.post('/api/answers', answerBody(luna, shown, { requestId: `line-lie-${shown.id}`, consentClass: 'ordinary' }));
		expect([shown.id, mislabelled.status, mislabelled.body]).toMatchObject([shown.id, 409, { status: 'question_changed', outcome: 'refused', consentClass }]);
	}
	expect((await sent(luna.session_id)).filter((entry) => entry.kind === 'answer')).toEqual([]);
	// Without the class it was shown, the helper is not asked at all.
	const unsaid = await line.post('/api/answers', answerBody(luna, spend, { requestId: 'line-unsaid-1', ownerConsent: true }));
	expect([unsaid.status, unsaid.body.error]).toEqual([400, 'invalid_consent_class']);
	expect(fixture.helperArgs('answer').every((args) => args.some((arg) => arg.startsWith('--expected-class=')))).toBe(true);

	const agreed = await line.post('/api/answers', answerBody(luna, spend, { requestId: 'line-yes-1', consentClass: 'consent', ownerConsent: true }));
	expect(agreed).toMatchObject({ status: 200, body: { status: 'submitted', outcome: 'answered', entry: { via: 'line', requestId: 'line-yes-1', ownerConsent: true } } });
	expect(fixture.helperArgs('answer').at(-1)!.slice(-4)).toEqual(['--via=line', '--request-id=line-yes-1', '--expected-class=consent', '--owner-consent']);
	// The consent mark and what was asked are in the request record and the sent log.
	expect((await line.lookup('line-yes-1')).body).toMatchObject({ state: 'done', ownerConsent: true, status: 200 });
	const record = jsonLines(requestsFile()).find((entry) => entry.kind === 'start' && entry.id === 'line-yes-1');
	expect(record).toMatchObject({ action: 'POST /api/answers', ownerConsent: true, request: { questionId: 'SPEND-1', select: [1], consentClass: 'consent', ownerConsent: true } });
	expect(sentLog().find((entry) => entry.kind === 'answer' && entry.requestId === 'line-yes-1')).toMatchObject({ via: 'line', ownerConsent: true });
	expect(sentLog().some((entry) => entry.requestId === 'line-no-SPEND-1')).toBe(false);
	// The refusals stay refusals for their IDs, consent or not.
	const late = await line.post('/api/answers', answerBody(luna, old, { requestId: 'line-no-OLD-1', consentClass: 'unclassified', ownerConsent: true }));
	expect([late.status, late.body.error]).toEqual([409, 'request_id_reused']);
});

test('a class that changed since the question was shown refuses the answer, with or without consent', async () => {
	const shown = asked('TURN-1', 'ordinary');
	const luna = await running([shown]);
	// The controller's record now names a subject: the question needs consent.
	fixture.list([{ ...luna, questions: [{ ...shown, consent_class: 'consent' }] }]);
	for (const ownerConsent of [false, true]) {
		const answer = await line.post('/api/answers', answerBody(luna, shown, { requestId: `line-turn-${ownerConsent}`, consentClass: 'ordinary', ownerConsent }));
		expect([ownerConsent, answer.status, answer.body]).toMatchObject([ownerConsent, 409, { status: 'question_changed', consentClass: 'consent', entry: null }]);
	}
	// A newer version of the question: refused as for anyone, with the class of that version.
	fixture.list([{ ...luna, questions: [{ ...shown, revision: 2, consent_class: 'consent' }] }]);
	const stale = await line.post('/api/answers', answerBody(luna, shown, { requestId: 'line-turn-r2', consentClass: 'ordinary' }));
	expect([stale.status, stale.body.status, stale.body.reason, stale.body.consentClass]).toEqual([409, 'question_changed', 'question is now at revision 2', 'consent']);
	// Its text changed within the version.
	fixture.list([{ ...luna, questions: [{ ...shown, section_sha256: 'b'.repeat(64), consent_class: 'unclassified' }] }]);
	const edited = await line.post('/api/answers', answerBody(luna, shown, { requestId: 'line-turn-text', consentClass: 'ordinary' }));
	expect([edited.status, edited.body.status, edited.body.consentClass]).toEqual([409, 'question_changed', 'unclassified']);
	// Taken out of the file: no question, so no class.
	fixture.list([{ ...luna, questions: [] }]);
	const gone = await line.post('/api/answers', answerBody(luna, shown, { requestId: 'line-turn-gone', consentClass: 'ordinary' }));
	expect([gone.status, gone.body.status, gone.body.consentClass]).toEqual([409, 'question_changed', null]);
	// A device's refusal carries no class.
	const own = await fixture.fetch('/api/answers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(answerBody(luna, shown, {})), cookie });
	expect('consentClass' in (await own.json())).toBe(false);
});

test('a device and the Morari pass answer a question that needs consent as before, and are asked for no class', async () => {
	const first = asked('OWN-1', 'consent');
	const second = asked('OWN-2', 'consent');
	const luna = await running([first, second]);
	const own = await fixture.fetch('/api/answers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(answerBody(luna, first, {})), cookie });
	expect((await own.json()).status).toBe('submitted');
	const assistant = await morariPass(fixture, cookie);
	expect((await assistant.post('/api/answers', answerBody(luna, second, { requestId: 'morari-1' }))).body.status).toBe('submitted');
	expect(fixture.helperArgs('answer').map((args) => args.slice(7))).toEqual([[], ['--via=morari', '--request-id=morari-1']]);
	// The Morari pass's ID is not in the LINE agent's record, and the other way round.
	expect((await line.lookup('morari-1')).body).toEqual({ requestId: 'morari-1', found: false });
});

test('the two passes may give the same request ID: each lookup finds only its own answer', async () => {
	const first = asked('SAME-1', 'ordinary');
	const second = asked('SAME-2', 'ordinary');
	const luna = await running([first, second]);
	const assistant = await morariPass(fixture, cookie);
	const morariLookup = async (id: string) => (await (await assistant.fetch(`/api/answers/request?id=${id}`)).json()) as { found: boolean; questionId?: string };
	// Only the LINE agent has used it: the Morari lookup finds nothing, in the log or the records.
	expect((await line.post('/api/answers', answerBody(luna, first, { requestId: 'same-1', consentClass: 'ordinary' }))).body.status).toBe('submitted');
	expect(await morariLookup('same-1')).toMatchObject({ found: false });
	expect(fixture.helperArgs('find-answer').at(-1)).toEqual(['board', 'find-answer', '--request-id=same-1', '--via=morari']);
	// Both have: each finds its own.
	expect((await assistant.post('/api/answers', answerBody(luna, second, { requestId: 'same-1' }))).body.status).toBe('submitted');
	expect(await morariLookup('same-1')).toMatchObject({ found: true, questionId: 'SAME-2' });
	expect((await line.lookup('same-1')).body).toMatchObject({ found: true, body: { entry: { questionId: 'SAME-1' } } });
});

// Last: it restarts the board.
test('after a restart a used ID still answers from the record, and one cut short is unknown and not run again', async () => {
	const luna = await running();
	const body = { controllerId: luna.session_id, text: '重啟前說的', requestId: 'line-restart-1' };
	const first = await line.post('/api/messages', body);
	expect(first.body.ok).toBe(true);
	// One the board took and never ended: it stopped while the request ran.
	const cut = { controllerId: luna.session_id, text: '做到一半', requestId: 'line-cut-1' };
	const taken = jsonLines(requestsFile()).find((entry) => entry.kind === 'start' && entry.id === 'line-restart-1');
	// One used long ago, of which only the ID's line is kept.
	const old = { controllerId: luna.session_id, text: '很久以前', requestId: 'line-old-1' };
	const used = { kind: 'used', id: 'line-old-1', action: 'POST /api/messages', time: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z', hash: requestHash('POST /api/messages', old), ownerConsent: false, status: 200 };
	writeFileSync(requestsFile(), readFileSync(requestsFile(), 'utf8') + JSON.stringify(used) + '\n' + JSON.stringify({ ...taken, id: 'line-cut-1', request: cut, hash: requestHash('POST /api/messages', cut) }) + '\n{"kind":"start","id":"line-torn');

	await fixture.stop();
	await fixture.start();
	rmSync(typedLog, { force: true });

	expect(await line.post('/api/messages', body)).toEqual({ ...first, replayed: true });
	expect((await line.lookup('line-restart-1')).body).toMatchObject({ found: true, state: 'done', status: 200, body: first.body });
	expect((await line.lookup('line-cut-1')).body).toMatchObject({ found: true, state: 'unknown', status: null, body: null, endedAt: null });
	const unknown = await line.post('/api/messages', cut);
	expect([unknown.status, unknown.body.error, unknown.body.code, unknown.replayed]).toEqual([409, 'request_unknown', 'request_unknown', false]);
	const expired = await line.post('/api/messages', old);
	expect([expired.status, expired.body.error, expired.body.code]).toEqual([409, 'request_expired', 'request_expired']);
	expect((await line.lookup('line-old-1')).body).toEqual({ requestId: 'line-old-1', found: true, state: 'expired', action: 'POST /api/messages', ownerConsent: false, time: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z', status: 200, body: null });
	expect(submits()).toBe(0);

	// The file ends with a line cut short: a request taken now is still found after the next start.
	const after = await line.post('/api/messages', { controllerId: luna.session_id, text: '斷行之後', requestId: 'line-after-torn' });
	expect(after.body.ok).toBe(true);
	await fixture.stop();
	await fixture.start();
	expect((await line.lookup('line-after-torn')).body).toMatchObject({ found: true, state: 'done', status: 200, body: after.body });
	expect((await line.lookup('line-restart-1')).body).toMatchObject({ found: true, state: 'done' });
});
