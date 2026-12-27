// The voice assistant's general tool against the pass rules (#1121), and what a route's answer
// counts as.
import { expect, test } from 'bun:test';
import { answerResult, OPERATION_FIELDS, operationKind, resultOf } from '../../src/lib/server/voice-actions.ts';
import { PASS_RULES } from '../../src/lib/server/pass-rules.ts';

test('what the pass rules keep for the user is the user\'s by voice too, and every change that is open says what it takes', () => {
	for (const [operation, [rule]] of Object.entries(PASS_RULES)) {
		if (rule === 'passkey' || rule === 'login') expect([operation, operationKind(operation)]).toEqual([operation, 'users']);
		if (operation.includes('/voice-call') || operation.endsWith('/events')) expect([operation, operationKind(operation)]).toEqual([operation, null]);
	}
	const own = ['POST /api/answers', 'POST /api/messages', 'POST /api/agents/send', 'POST /api/wake', 'POST /api/agents/closed/resume', 'POST /api/agents/interrupt', 'POST /api/agents/close', 'POST /api/launches'];
	const silent = Object.keys(PASS_RULES).filter((operation) => !operation.startsWith('GET ') && operationKind(operation) === 'open' && !own.includes(operation) && !Object.hasOwn(OPERATION_FIELDS, operation));
	expect(silent).toEqual([]);
	expect(Object.keys(OPERATION_FIELDS).filter((operation) => !Object.hasOwn(PASS_RULES, operation))).toEqual([]);
});

test('an action is done, partly done, not done or not known only as the route says', () => {
	expect(resultOf(200, { ok: true, reason: null, logError: null })).toEqual({ state: 'done' });
	expect(resultOf(200, { ok: true, reason: null, logError: 'disk full' }).state).toBe('partly');
	expect(resultOf(409, { ok: false, reason: '讀取逾時，沒有送出' })).toEqual({ state: 'failed', reason: '讀取逾時，沒有送出' });
	expect(resultOf(502, { ok: false, reason: '輸入逾時，文字可能已經打進輸入框' }).state).toBe('unknown');
	expect(resultOf(502, { ok: false, reason: '沒有這個分頁' }).state).toBe('failed');
	expect(resultOf(500, { message: 'Internal Error' }).state).toBe('unknown');
	expect(resultOf(401, { error: 'unpaired' })).toEqual({ state: 'failed', reason: '這台裝置已登出' });

	expect(answerResult(200, { status: 'submitted', notified: true, logError: null })).toEqual({ state: 'done' });
	expect(answerResult(200, { status: 'submitted', notified: true, logError: 'disk full' })).toMatchObject({ state: 'partly', reason: expect.stringContaining('送出紀錄沒寫成') });
	expect(answerResult(200, { status: 'submitted', notified: false, readOnReturn: true, logError: null })).toMatchObject({ state: 'partly', reason: expect.stringContaining('等它回來') });
	expect(answerResult(502, { status: 'error', reason: 'x' }).state).toBe('unknown');
	expect(answerResult(409, { status: 'error', reason: '無法確認主控是否仍啟用，沒有送出' }).state).toBe('failed');
});
