// The code the LINE agent pass gets with a refused message, wake or launch (line-codes.ts): one word
// for each reason the LINE side acts on, a generic one for the rest, none for a success.
import { expect, test } from 'bun:test';
import { EVENT_WAIT_REASON } from '../../src/lib/board/event-tasks.ts';
import { FOLDER_MISSING_REASON, FOLDER_UNTRUSTED_REASON, NOT_GIT_REASON } from '../../src/lib/board/launch.ts';
import { CLOSED_REASON, ENDED_REASON, UNKNOWN_CONTROLLER_REASON } from '../../src/lib/board/messages.ts';
import { AGENT_GONE_REASON } from '../../src/lib/server/agent-control.ts';
import { LINE_CODES, lineCode } from '../../src/lib/server/line-codes.ts';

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
