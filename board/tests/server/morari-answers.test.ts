// Answers through the Morari pass (#873, ADR 0017): the user's own answer, written by the helper
// with the source Morari 助理 and the assistant's request ID, marked so in the sent log, and found
// again by that ID. The helper is the fake one; the decision record it writes is tested with the
// real helper in skills/local/lat/tests/panel/test_autorecord.py.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AnswerRequest, AnswerResponse, NotifyResponse, RequestLookup, SentAnswer, SentEntry } from '../../src/lib/board/answers.ts';
import type { PassStatus } from '../../src/lib/board/morari-pass.ts';
import type { HelperController, HelperQuestion } from '../../src/lib/board/types.ts';
import { PASS_HEADER } from '../../src/lib/server/morari-pass.ts';
import { question, startFixture, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;
let pass: string;

beforeAll(async () => {
	fixture = await startFixture();
	cookie = await fixture.login();
	const made = await fixture.fetch('/api/morari-pass', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', cookie });
	pass = ((await made.json()) as { pass: string }).pass;
});
afterAll(() => fixture.cleanup());
beforeEach(() => rmSync(join(fixture.dir, 'helper-calls.jsonl'), { force: true }));

const OPTIONS = [
	{ letter: 'A', label: '合併到 dev', impact: '', recommended: true },
	{ letter: 'B', label: '先不合併', impact: '', recommended: false }
];
const asked = (id: string, title: string, overrides: Partial<HelperQuestion> = {}) => question({ id, title, kind: 'single', options: OPTIONS, ...overrides });

/** A request as the assistant sends it: the pass, and no cookie. */
const viaPass = (path: string, init: RequestInit = {}) => fixture.fetch(path, { ...init, headers: { ...(init.headers as Record<string, string>), [PASS_HEADER]: pass } });

async function answer(controller: HelperController, shown: HelperQuestion, given: Partial<AnswerRequest>, as: 'pass' | 'cookie' = 'pass') {
	const body: AnswerRequest = {
		controllerId: controller.session_id,
		questionId: shown.id,
		revision: shown.revision,
		sectionSha256: shown.section_sha256,
		select: [1],
		text: '',
		note: '',
		...given
	};
	const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
	const response = as === 'pass' ? await viaPass('/api/answers', init) : await fixture.fetch('/api/answers', { ...init, cookie });
	return { status: response.status, body: (await response.json()) as AnswerResponse & { error?: string } };
}

async function lookup(id: string): Promise<{ status: number; body: RequestLookup & { error?: string; reason?: string } }> {
	const response = await viaPass(`/api/answers/request?id=${encodeURIComponent(id)}`);
	return { status: response.status, body: await response.json() };
}

async function sentAnswers(controllerId: string): Promise<SentAnswer[]> {
	const response = await fixture.fetch(`/api/messages?controller=${encodeURIComponent(controllerId)}`, { cookie });
	return ((await response.json()).entries as SentEntry[]).filter((entry) => entry.kind === 'answer');
}

const lastUse = async () => ((await (await fixture.fetch('/api/morari-pass', { cookie })).json()) as PassStatus).lastUse;
const passFile = () => readFileSync(join(fixture.dir, 'board-state/morari-pass.json'), 'utf8');

test('through the pass an answer is the user’s own: the helper gets the source and request ID, the sent log marks it, and a device’s answer is not marked', async () => {
	const merge = asked('MERGE-1', '要合併嗎');
	const plain = asked('PLAIN-1', '一般題');
	const luna = fixture.bound('alpha', 'luna', { questions: [merge, plain] });
	fixture.list([luna]);
	await fixture.refresh(cookie);

	const viaAssistant = await answer(luna, merge, { select: [1], note: '照建議', requestId: 'req-873-a' });
	expect(viaAssistant).toMatchObject({ status: 200, body: { status: 'submitted', outcome: 'answered', problems: [], notified: true, logError: null } });
	// A device's answer names no source, whatever request ID it sends.
	const byDevice = await answer(luna, plain, { select: [2], requestId: 'req-873-device' }, 'cookie');
	expect(byDevice.body).toMatchObject({ status: 'submitted', outcome: 'answered' });

	const sha = `--expected-section-sha256=${'a'.repeat(64)}`;
	const path = `--questions=${luna.questions_path}`;
	expect(fixture.helperArgs('answer')).toEqual([
		['board', 'answer', path, '--id=MERGE-1', '--revision=1', sha, '--select=1', '--note=照建議', '--via=morari', '--request-id=req-873-a'],
		['board', 'answer', path, '--id=PLAIN-1', '--revision=1', sha, '--select=2']
	]);
	const [own, assistants] = await sentAnswers(luna.session_id);
	expect(assistants).toMatchObject({ questionId: 'MERGE-1', via: 'morari', requestId: 'req-873-a', notified: true, answer: 'A. 合併到 dev' });
	expect(own.questionId).toBe('PLAIN-1');
	expect(own.via).toBeUndefined();
	expect(own.requestId).toBeUndefined();
	expect(viaAssistant.body.entry).toEqual(assistants);

	// Its use is written down: when, what and how it ended, and nothing of the question.
	expect(await lastUse()).toMatchObject({ action: '回答待答題', result: 'ok', status: 200 });
	expect(passFile()).not.toContain('要合併嗎');
	expect(passFile()).not.toContain('照建議');
});

test('through the pass an answer without a usable request ID is refused before the helper is asked', async () => {
	const shown = asked('NOID-1', '沒有編號的題');
	const luna = fixture.bound('alpha', 'luna', { questions: [shown] });
	fixture.list([luna]);
	for (const requestId of [undefined, '', 'has space', 'line\nbreak', '-dash', 'x'.repeat(129)]) {
		const { status, body } = await answer(luna, shown, { requestId });
		expect([requestId, status, body.error]).toEqual([requestId, 400, 'invalid_request_id']);
	}
	expect(fixture.helperArgs('answer')).toEqual([]);
	expect(await lastUse()).toMatchObject({ action: '回答待答題', result: 'failed', status: 400 });
});

test('a newer version, an answered question and an ended controller are refused with why, and nothing is found by their IDs', async () => {
	const shown = asked('REF-1', '會被拒的題');
	const luna = fixture.bound('alpha', 'luna', { questions: [{ ...shown, revision: 2 }] });
	fixture.list([luna]);
	await fixture.refresh(cookie);

	const changed = await answer(luna, shown, { requestId: 'req-old' });
	expect(changed).toMatchObject({ status: 409, body: { status: 'question_changed', outcome: 'refused', problems: [], reason: 'question is now at revision 2' } });

	const first = await answer(luna, { ...shown, revision: 2 }, { requestId: 'req-first' });
	expect(first.body.outcome).toBe('answered');
	const again = await answer(luna, { ...shown, revision: 2 }, { requestId: 'req-again' });
	expect(again).toMatchObject({ status: 409, body: { status: 'not_pending', outcome: 'refused', reason: 'question is already submitted or recorded' } });

	const ended = fixture.bound('alpha', 'orin', { questions: [asked('END-1', '已結束主控的題')] });
	const gone = await answer(ended, ended.questions[0], { requestId: 'req-ended' });
	expect(gone).toMatchObject({ status: 409, body: { status: 'ended', outcome: 'refused' } });
	expect(gone.body.reason).toBeTruthy();

	for (const id of ['req-old', 'req-again', 'req-ended']) expect((await lookup(id)).body).toEqual({ requestId: id, found: false, complete: true });
	expect((await lookup('req-first')).body).toMatchObject({ found: true, questionId: 'REF-1', revision: 2 });
});

test('written but the controller not told: the answer says so, the lookup says failed, and delivered once resent through the pass', async () => {
	const shown = asked('NOTIFY-1', '通知失敗的題');
	const luna = fixture.bound('alpha', 'luna', { questions: [shown] });
	fixture.setHelper({ output: { controllers: [luna] }, notifyFails: 'controller pane is gone' });
	await fixture.refresh(cookie);

	const sent = await answer(luna, shown, { requestId: 'req-notify' });
	expect(sent).toMatchObject({ status: 200, body: { status: 'submitted', outcome: 'answered_with_problems', problems: ['notify_failed'], notified: false } });
	expect((await lookup('req-notify')).body).toEqual({
		requestId: 'req-notify',
		found: true,
		controllerId: luna.session_id,
		hcomName: 'luna',
		questionId: 'NOTIFY-1',
		revision: 1,
		answer: 'A. 合併到 dev',
		note: '',
		state: 'waiting',
		notification: 'failed'
	});

	// The controller can be reached again; the assistant resends the notification.
	fixture.list(fixture.listed());
	const resent = await viaPass('/api/answers/notify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId: luna.session_id }) });
	expect([resent.status, (await resent.json()) as NotifyResponse]).toEqual([200, { status: 'delivered', reason: null }]);
	expect((await lookup('req-notify')).body).toMatchObject({ found: true, notification: 'delivered' });
	expect(await lastUse()).toMatchObject({ action: '依請求編號查答覆', result: 'ok' });
});

test('another’s answer is not found by any ID; a lookup that could not look everywhere says so; one that failed is not a miss', async () => {
	const shown = asked('OTHER-1', '別人答的題');
	const luna = fixture.bound('alpha', 'luna', { questions: [shown] });
	fixture.list([luna]);
	expect((await answer(luna, shown, { requestId: 'req-device' }, 'cookie')).body.outcome).toBe('answered');
	expect((await lookup('req-device')).body).toEqual({ requestId: 'req-device', found: false, complete: true });

	fixture.setHelper({ output: { controllers: [luna] }, requestsUnreadable: ['orin'] });
	expect((await lookup('req-nowhere')).body).toEqual({ requestId: 'req-nowhere', found: false, complete: false });

	fixture.setHelper({ output: { controllers: [luna] }, 'find-answer': { output: { status: 'error', reason: 'disk gone' }, exit: 1 } });
	const failed = await lookup('req-nowhere');
	expect(failed).toMatchObject({ status: 502, body: { error: 'lookup_failed' } });
	expect(JSON.stringify(failed.body)).not.toContain('disk gone');

	expect((await lookup('bad id')).status).toBe(400);
	expect(fixture.helperArgs('find-answer')).toEqual([
		['board', 'find-answer', '--request-id=req-device', '--via=morari'],
		['board', 'find-answer', '--request-id=req-nowhere', '--via=morari'],
		['board', 'find-answer', '--request-id=req-nowhere', '--via=morari']
	]);
});

const SENT_LOG = () => join(fixture.dir, 'board-state/sent-log.jsonl');
// A read-only file does not stop root.
const unwritable = process.getuid?.() === 0 ? test.skip : test;

unwritable('written but the sent log not: the answer says so, and the lookup finds it in the decision record', async () => {
	const shown = asked('LOG-1', '紀錄寫不進去的題');
	const luna = fixture.bound('alpha', 'luna', { questions: [shown] });
	fixture.list([luna]);
	if (!existsSync(SENT_LOG())) writeFileSync(SENT_LOG(), '');
	chmodSync(SENT_LOG(), 0o444);
	let sent: Awaited<ReturnType<typeof answer>>;
	try {
		sent = await answer(luna, shown, { note: '補充', requestId: 'req-log' });
	} finally {
		chmodSync(SENT_LOG(), 0o600);
	}
	expect(sent).toMatchObject({ status: 200, body: { status: 'submitted', outcome: 'answered_with_problems', problems: ['log_failed'], notified: true } });
	expect(readFileSync(SENT_LOG(), 'utf8')).not.toContain('req-log');

	expect((await lookup('req-log')).body).toEqual({
		requestId: 'req-log',
		found: true,
		controllerId: luna.session_id,
		hcomName: 'luna',
		questionId: 'LOG-1',
		revision: 1,
		answer: 'A. 合併到 dev',
		note: '補充',
		state: null,
		notification: 'delivered'
	});
});
