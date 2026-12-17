// How an agent task's reply is read for a question: its last line alone, `ASK: <question>`.
import { expect, test } from 'bun:test';
import { askOf, firstMessage, CONTINUE_MESSAGE, verdictOf } from '../../src/lib/server/automation-agent.ts';

test('the last line ASK: is a question; anywhere else it is not; DONE and FAILED are no question', () => {
	expect(askOf('整理好了。\nASK: 11 月要開幾張發票？')).toBe('11 月要開幾張發票？');
	expect(askOf('ASK：抬頭用哪個？  \n')).toBe('抬頭用哪個？');
	expect(askOf('ASK:')).toBe('（Agent 沒寫問題內容，請打開 Agent 看對話）');
	expect(askOf('ASK: 要開幾張？\n算了，我自己決定')).toBeNull();
	expect(askOf('DONE')).toBeNull();
	expect(verdictOf('ASK: 要開幾張？')).toBeNull();
});

test('the first and the continue message both carry the three endings', () => {
	for (const message of [firstMessage('/w/brief.md'), CONTINUE_MESSAGE]) {
		for (const ending of ['DONE', 'FAILED: <原因>', 'ASK: <問題>']) expect(message).toContain(ending);
	}
});

test('DONE alone or the new LAT DONE: <result> is success; a word that only starts with DONE is not (#936)', () => {
	for (const reply of ['DONE', '做完了。\nDONE: 合併了 2 張票', 'DONE：已 deactivate', 'DONE:']) expect(verdictOf(reply)).toEqual({ status: 'success' });
	for (const reply of ['DONEX', 'DONE 了', 'DONE: 做完\n還有一件事']) expect(verdictOf(reply)).toBeNull();
	expect(verdictOf('FAILED: 建不起來')).toEqual({ status: 'failed', reason: 'Agent 回覆失敗：建不起來' });
});
