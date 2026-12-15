import type { Line, SentLog } from './sent-log.ts';
import type { SentWake, WakeView } from '../board/wake.ts';
import type { ResumeMark, ResumeResult } from './resume-record.ts';
import type { BoardConfig } from './config.ts';
import type { AgentList } from './hcom.ts';
import type { HerdrAgentList } from './agents.ts';
import type { settleResumes } from './wake.ts';

export const WAKE = 'wake';
export type WakeLine = SentWake;

export function appendWake(append: SentLog['append'], entry: Omit<SentWake, 'kind'>): void {
	append({ ...entry, kind: WAKE });
}

/** Every wake as it stands at `now`, in log order. A resume stays open until a line closes it. */
export function wakesOf(lines: readonly Line[], now: number, waitMs: number): WakeView[] {
	const closes = new Map<string, ResumeMark>();
	const panes = new Map<string, string>();
	const results = new Map<string, ResumeResult>();
	for (const line of lines) {
		if (line.kind === 'resume-closed' && !closes.has(line.wakeId)) closes.set(line.wakeId, line);
		if (line.kind === 'resume-pane') panes.set(line.wakeId, line.pane);
		if (line.kind === 'resume-result' && !results.has(line.wakeId)) results.set(line.wakeId, line);
	}
	return lines
		.filter((line) => line.kind === WAKE)
		.map((logged) => {
			const result = results.get(logged.id);
			const wake: SentWake = result
				? { ...logged, outcome: result.outcome, error: result.error, resumedName: result.resumedName, pane: result.pane }
				: logged;
			const close = closes.get(wake.id);
			const open = wake.route === 'resume' && (wake.outcome === 'started' || wake.outcome === 'pending') && !close;
			return {
				...wake,
				pane: wake.pane ?? panes.get(wake.id) ?? null,
				open,
				closed: close?.result ?? null,
				closedAt: close?.time ?? null,
				closedReason: close?.reason ?? null,
				resultAt: result?.time ?? null,
				overdue: open && now - Date.parse(wake.time) >= waitMs
			};
		});
}

/** Close the resumes whose session hcom's list of this read holds; a list that could not be read
 *  leaves them open until a later read. */
export async function settleWakes(config: BoardConfig, log: SentLog, list: AgentList, herdr: HerdrAgentList, listsAskedAt: number, onPane: (pane: string) => void, settle: typeof settleResumes): Promise<string | null> {
	return list.ok ? settle(log, list.agents, herdr.ok ? herdr.agents : null, config.now(), config.launchWaitMs, listsAskedAt, onPane) : null;
}
