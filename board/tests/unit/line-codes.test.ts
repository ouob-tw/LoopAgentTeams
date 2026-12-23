// The code the LINE agent pass gets with a refused message, wake or launch (line-codes.ts): one word
// for each reason the LINE side acts on, a generic one for the rest, none for a success.
import { expect, test } from 'bun:test';
import { EVENT_WAIT_REASON } from '../../src/lib/board/event-tasks.ts';
import { FOLDER_MISSING_REASON, FOLDER_UNTRUSTED_REASON, NOT_GIT_REASON } from '../../src/lib/board/launch.ts';
import { CLOSED_REASON, ENDED_REASON, UNKNOWN_CONTROLLER_REASON } from '../../src/lib/board/messages.ts';
import { AGENT_GONE_REASON } from '../../src/lib/server/agent-control.ts';
import { coded, LINE_CODES, lineCode } from '../../src/lib/server/line-codes.ts';

test('each known reason has its code, whether or not the attempt was logged', () => {
	const cases: [string, string][] = [
		[ENDED_REASON, 'controller_ended'],
		[CLOSED_REASON, 'controller_closed'],
		[UNKNOWN_CONTROLLER_REASON, 'controller_unknown'],
		[EVENT_WAIT_REASON, 'event_wait'],
		[AGENT_GONE_REASON, 'agent_gone'],
		[FOLDER_MISSING_REASON, 'folder_missing'],
		[FOLDER_UNTRUSTED_REASON, 'folder_untrusted'],
		[NOT_GIT_REASON, 'not_git']
	];
	for (const [reason, code] of cases) {
		expect([reason, lineCode({ ok: false, reason, entry: null }, 409)]).toEqual([reason, code]);
		expect([reason, lineCode({ ok: false, reason, entry: { id: 'x' } }, 502)]).toEqual([reason, code]);
		expect(LINE_CODES).toContain(code);
	}
});

test('any other refusal is `refused` below 500, logged or not, and `failed` from 500; an error word is its own code', () => {
	expect(lineCode({ ok: false, reason: '無法確認主控是否仍啟用，沒有送出', entry: { id: 'x' } }, 409)).toBe('refused');
	expect(lineCode({ ok: false, reason: null, entry: null }, 409)).toBe('refused');
	expect(lineCode({ ok: false, reason: 'Herdr 沒有回應', entry: { id: 'x' } }, 502)).toBe('failed');
	expect(lineCode({ error: 'invalid_message' }, 400)).toBe('invalid_message');
	for (const body of [{ ok: true, reason: null, entry: { id: 'x' } }, null, 'text', { status: 'submitted' }]) expect(lineCode(body, 200)).toBeNull();
});

/** Every `error` word the usage doc lists for an admitted pass on the four coded routes. */
const ERRORS = ['invalid_request', 'invalid_request_id', 'invalid_owner_consent', 'text_too_long', 'line_pass_limit', 'consent_required', 'request_id_reused', 'request_running', 'request_unknown', 'request_expired', 'request_log_failed', 'request_failed', 'invalid_message', 'invalid_wake', 'invalid_launch'];
const ROUTES = ['POST /api/messages', 'POST /api/agents/send', 'POST /api/wake', 'POST /api/launches'];

test('every refusal that leaves through `coded` on the four routes carries its code, whoever made it; an answer route and a success are left alone', async () => {
	const answer = (body: object, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-lat-replayed': '1' } });
	for (const route of ROUTES) {
		for (const error of ERRORS) {
			const out = await coded(route, answer({ error, reason: '說明' }, 409));
			expect([route, error, out.status, await out.json()]).toEqual([route, error, 409, { error, reason: '說明', code: error }]);
		}
		for (const code of LINE_CODES) {
			const out = await coded(route, answer({ ok: false, reason: '其他原因', entry: null }, code === 'failed' ? 502 : 409));
			if (code === 'failed' || code === 'refused') expect([route, (await out.json()).code]).toEqual([route, code]);
		}
		const replayed = await coded(route, answer({ ok: false, reason: ENDED_REASON, entry: null }, 409));
		expect([replayed.headers.get('x-lat-replayed'), (await replayed.json()).code]).toEqual(['1', 'controller_ended']);
		// Already coded, as an answer kept in the record is: unchanged.
		expect(await (await coded(route, answer({ ok: false, reason: 'x', code: 'event_wait' }, 409))).json()).toEqual({ ok: false, reason: 'x', code: 'event_wait' });
		expect(await (await coded(route, answer({ ok: true, reason: null }, 200))).json()).toEqual({ ok: true, reason: null });
	}
	expect(await (await coded('POST /api/answers', answer({ error: 'request_running' }, 409))).json()).toEqual({ error: 'request_running' });
});
