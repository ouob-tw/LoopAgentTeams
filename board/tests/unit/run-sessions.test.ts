// The conversations a run recorded (#857): the task agent's, its fix round's and each checker's, by
// the right client and once each; the one a session ID belongs to across tasks; and why a card's run
// has none to open.
import { expect, test } from 'bun:test';
import type { AutomationRun, AutomationTask } from '../../src/lib/board/automation.ts';
import { findRecorded, noConversationReason, runSessions } from '../../src/lib/board/run-sessions.ts';

const review = (sessionId: string, client: 'claude' | 'codex') => ({ status: 'fail' as const, startedAt: 0, client, model: 'm', effort: 'medium' as const, sessionId, agentName: `chk-${sessionId}` });
const run = (fields: Partial<AutomationRun>): AutomationRun => ({ id: 'r1', taskId: 't1', trigger: 'auto', period: '2026-12', startedAt: 5, status: 'failed', ...fields });

test('a run’s task agent, fix round and checkers, each by its own client and once', () => {
	const full = run({
		sessionId: 's-task',
		agentName: 'auto-a',
		fix: { status: 'replied', startedAt: 1, limitMinutes: 30, sessionId: 's-task' },
		firstReview: review('s-chk1', 'claude'),
		review: review('s-chk2', 'claude')
	});
	expect(runSessions(full, 'codex')).toEqual([
		{ sessionId: 's-task', client: 'codex', role: 'task', agentName: 'auto-a' },
		{ sessionId: 's-chk1', client: 'claude', role: 'first-review', agentName: 'chk-s-chk1' },
		{ sessionId: 's-chk2', client: 'claude', role: 'review', agentName: 'chk-s-chk2' }
	]);
	// A fix round resumed under another session is its own.
	expect(runSessions(run({ sessionId: 's-task', fix: { status: 'fixing', startedAt: 1, limitMinutes: 30, sessionId: 's-fix', agentName: 'auto-b' } }), 'claude').map((each) => [each.sessionId, each.role, each.client])).toEqual([
		['s-task', 'task', 'claude'],
		['s-fix', 'fix', 'claude']
	]);
	// No session yet, and a command task's run with no agent: nothing.
	expect(runSessions(run({ agentName: 'auto-a' }), 'codex')).toEqual([]);
	expect(runSessions(run({ sessionId: 's-odd' }), undefined)).toEqual([]);
});

test('a recorded session is found in any task’s runs, old ones too; an unknown one is not', () => {
	const task = (id: string, client?: 'claude' | 'codex') => ({ id, name: `任務 ${id}`, agent: client ? ({ client } as AutomationTask['agent']) : undefined });
	const many = Array.from({ length: 40 }, (_, index) => run({ id: `r${index}`, taskId: 'a', sessionId: `s-${index}`, startedAt: 1000 - index }));
	const tasks = [
		{ task: task('cmd'), runs: [run({ id: 'c1', taskId: 'cmd' })] },
		{ task: task('a', 'codex'), runs: many },
		{ task: task('b', 'claude'), runs: [run({ id: 'b1', taskId: 'b', sessionId: 's-b', review: review('s-b-chk', 'codex') })] }
	];
	expect(findRecorded('s-39', tasks)).toEqual({ sessionId: 's-39', client: 'codex', role: 'task', taskId: 'a', taskName: '任務 a', runId: 'r39', startedAt: 961 });
	expect(findRecorded('s-b-chk', tasks)).toMatchObject({ client: 'codex', role: 'review', taskId: 'b', runId: 'b1' });
	expect(findRecorded('s-nobody', tasks)).toBeNull();
	expect(findRecorded('', tasks)).toBeNull();
});

test('why a card has no conversation to open, one sentence per case', () => {
	const agentTask = { kind: 'agent' as const };
	const reasons = [
		noConversationReason(undefined, agentTask, true),
		noConversationReason(run({}), undefined),
		noConversationReason(run({}), { kind: 'command' }),
		noConversationReason(undefined, agentTask),
		noConversationReason(run({}), agentTask),
		noConversationReason(run({ agentName: 'auto-a' }), agentTask)
	];
	expect(reasons).toEqual([
		'錯過的時段沒有執行，所以沒有對話。',
		'這個任務已刪除，找不到這次的對話。',
		'指令型任務不會開 Agent，所以沒有對話。',
		'找不到這次執行的紀錄，所以沒有對話。',
		'這次沒有開出 Agent，所以沒有對話。',
		'Agent 沒在時限內開好，所以沒有對話。'
	]);
	for (const reason of reasons) expect(reason.split('。').length).toBe(2);
});
