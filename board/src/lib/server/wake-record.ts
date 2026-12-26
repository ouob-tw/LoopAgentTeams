import type { Line, SentLog } from './sent-log.ts';
import type { SentWake, WakeView } from '../board/wake.ts';
import { resumeViewOf, settleResumes, type ResumeActions } from './resume-record.ts';
import type { BoardConfig } from './config.ts';
import { inactiveAgy, type AgentList } from './hcom.ts';
import type { HerdrAgentList } from './agents.ts';

export const WAKE = 'wake';
export type WakeLine = SentWake;

export function appendWake(append: SentLog['append'], entry: Omit<SentWake, 'kind'>): void {
	append({ ...entry, kind: WAKE });
}

/** Every wake as it stands at `now`, in log order. A resume stays open until a line closes it. */
export function wakesOf(lines: readonly Line[], now: number, waitMs: number): WakeView[] {
	const view = resumeViewOf(lines, now, waitMs);
	return lines.filter((line) => line.kind === WAKE).map(view);
}

/** Close the resumes whose session hcom's list of this read holds; a list that could not be read
 *  leaves them open until a later read. */
export async function settleWakes(config: BoardConfig, log: SentLog, list: AgentList, herdr: HerdrAgentList, listsAskedAt: number, onPane: (pane: string) => void, actions: ResumeActions): Promise<string | null> {
	return list.ok ? settleResumes(log, list.agents.filter((agent) => !inactiveAgy(agent)), herdr.ok ? herdr.agents : null, config.now(), config.launchWaitMs, listsAskedAt, actions, onPane) : null;
}
