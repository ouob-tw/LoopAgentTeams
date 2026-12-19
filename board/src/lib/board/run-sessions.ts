// The conversations an automation run recorded (#857): its task agent's, its fix round's and its
// checkers'. Each one opens read-only on the board even after its agent left Herdr and the 已關閉
// section; any other session ID stays unknown. An alert's 打開這次的 Agent 看對話 goes to the task
// agent's, and says why when the run has none. Pure, shared by the server and the page.
import type { AgentClient, AutomationRun, AutomationTask } from './automation.ts';

/** Whose conversation it is: the task's agent, the same agent sent back to fix (#690), or a checker. */
export type SessionRole = 'task' | 'fix' | 'first-review' | 'review';

export const SESSION_ROLE_TEXT: Record<SessionRole, string> = {
	task: '任務 Agent',
	fix: '交回修正的任務 Agent',
	'first-review': '第一次檢查的檢查官',
	review: '檢查官'
};

export interface RunSession {
	sessionId: string;
	client: AgentClient;
	role: SessionRole;
	agentName?: string;
}

/** A recorded conversation, with the run and task it belongs to. */
export interface RecordedSession extends RunSession {
	taskId: string;
	taskName: string;
	runId: string;
	startedAt: number;
	/** The folder the task's agent works in. */
	folder?: string;
}

/**
 * The run's conversations, each once: the task agent's and its fix round's by the task's client,
 * each checker's by its own. A task with no agent (a command task) has no task conversation.
 */
export function runSessions(run: Pick<AutomationRun, 'sessionId' | 'agentName' | 'fix' | 'firstReview' | 'review'>, taskClient: AgentClient | undefined): RunSession[] {
	const found: RunSession[] = [];
	const add = (sessionId: string | undefined, client: AgentClient | undefined, role: SessionRole, agentName: string | undefined) => {
		if (!sessionId || !client || found.some((each) => each.sessionId === sessionId)) return;
		found.push({ sessionId, client, role, ...(agentName ? { agentName } : {}) });
	};
	add(run.sessionId, taskClient, 'task', run.agentName);
	add(run.fix?.sessionId, taskClient, 'fix', run.fix?.agentName ?? run.agentName);
	add(run.firstReview?.sessionId, run.firstReview?.client, 'first-review', run.firstReview?.agentName);
	add(run.review?.sessionId, run.review?.client, 'review', run.review?.agentName);
	return found;
}

type TaskOf = Pick<AutomationTask, 'id' | 'name' | 'agent'>;

/** The run's conversations, each with its task and run. */
export const recordedOf = (task: TaskOf, run: AutomationRun): RecordedSession[] =>
	runSessions(run, task.agent?.client).map((session) => ({ ...session, taskId: task.id, taskName: task.name, runId: run.id, startedAt: run.startedAt, ...(task.agent?.folder ? { folder: task.agent.folder } : {}) }));

/** The recorded conversation with this session ID among the tasks' runs; null when none recorded it. */
export function findRecorded(sessionId: string, tasks: Iterable<{ task: TaskOf; runs: Iterable<AutomationRun> }>): RecordedSession | null {
	for (const { task, runs } of tasks) {
		for (const run of runs) {
			const session = recordedOf(task, run).find((each) => each.sessionId === sessionId);
			if (session) return session;
		}
	}
	return null;
}

/** Why a card's run has no task-agent conversation to open, in one sentence. `run` is undefined when
 *  the card names none (missed periods) or it could not be found. */
export function noConversationReason(
	run: Pick<AutomationRun, 'agentName'> | undefined,
	task: Pick<AutomationTask, 'kind'> | undefined,
	missed = false
): string {
	if (missed) return '錯過的時段沒有執行，所以沒有對話。';
	if (!task) return '這個任務已刪除，找不到這次的對話。';
	if (task.kind === 'command') return '指令型任務不會開 Agent，所以沒有對話。';
	if (!run) return '找不到這次執行的紀錄，所以沒有對話。';
	if (!run.agentName) return '這次沒有開出 Agent，所以沒有對話。';
	return 'Agent 沒在時限內開好，所以沒有對話。';
}

/** The board could not be asked for a card's older run. */
export const RUN_UNREADABLE = '讀不到這次執行的紀錄，重新整理再試一次。';
