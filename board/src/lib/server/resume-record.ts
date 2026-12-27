import type { Line, SentLog } from './sent-log.ts';
import type { ResumeClose, SentWake, WakeMessage, WakeView } from '../board/wake.ts';
import type { findAgent, HcomAgent } from './hcom.ts';
import type { HerdrAgent } from './herdr.ts';
import { wakesOf } from './wake-record.ts';

export type ResumeLine = ResumeMark | ResumeResult | ResumePane | ResumeTab | ResumeMessage;

/** How an open resume attempt was closed. Written once. */
export interface ResumeMark {
	kind: 'resume-closed';
	wakeId: string;
	result: ResumeClose;
	/** Why it `failed`. */
	reason?: string;
	time: string;
}

/** How the hcom resume of an attempt ended. The attempt is logged before hcom runs, as `pending`,
 *  so a board that stops meanwhile, or this line failing to be written, leaves it open. */
export interface ResumeResult {
	kind: 'resume-result';
	wakeId: string;
	outcome: 'started' | 'pending' | 'failed';
	error: string | null;
	resumedName: string | null;
	pane: string | null;
	time: string;
}

/** The Herdr pane a resume attempt runs in, learned after the attempt was logged. */
interface ResumePane {
	kind: 'resume-pane';
	wakeId: string;
	pane: string;
	time: string;
}

/** What became of the attempt's text (`wake-message.ts`). `delivered` may follow `lost`, and wins. */
interface ResumeMessage {
	kind: 'resume-message';
	wakeId: string;
	result: 'delivered' | 'lost';
	reason?: string;
	time: string;
}

export function appendMessage(append: SentLog['append'], wakeId: string, result: ResumeMessage['result'], now: number, reason?: string): void {
	append({ kind: 'resume-message', wakeId, result, ...(reason && { reason }), time: new Date(now).toISOString() });
}

/** Why the resumed client's tab did not get its old name back; written only on failure. */
interface ResumeTab {
	kind: 'resume-tab';
	wakeId: string;
	error: string;
	time: string;
}

export function appendTabError(append: SentLog['append'], wakeId: string, error: string, now: number): void {
	append({ kind: 'resume-tab', wakeId, error, time: new Date(now).toISOString() });
}

export function appendResult(append: SentLog['append'], fields: Omit<ResumeResult, 'kind'>): void {
	append({ kind: 'resume-result', ...fields });
}

export function appendPane(append: SentLog['append'], wakeId: string, pane: string, now: number): void {
	append({ kind: 'resume-pane', wakeId, pane, time: new Date(now).toISOString() });
}

/** Index the first result and close, and the last pane, once for all wakes in this read. */
export function resumeViewOf(lines: readonly Line[], now: number, waitMs: number) {
	const closes = new Map<string, ResumeMark>();
	const panes = new Map<string, string>();
	const results = new Map<string, ResumeResult>();
	const tabErrors = new Map<string, string>();
	const messages = new Map<string, ResumeMessage>();
	for (const line of lines) {
		if (line.kind === 'resume-closed' && !closes.has(line.wakeId)) closes.set(line.wakeId, line);
		if (line.kind === 'resume-message' && messages.get(line.wakeId)?.result !== 'delivered') messages.set(line.wakeId, line);
		if (line.kind === 'resume-tab') tabErrors.set(line.wakeId, line.error);
		if (line.kind === 'resume-pane') panes.set(line.wakeId, line.pane);
		if (line.kind === 'resume-result' && !results.has(line.wakeId)) results.set(line.wakeId, line);
	}
	return (logged: SentWake): WakeView => {
		const result = results.get(logged.id);
		const wake: SentWake = result
			? { ...logged, outcome: result.outcome, error: result.error, resumedName: result.resumedName, pane: result.pane }
			: logged;
		const close = closes.get(wake.id);
		const open = wake.route === 'resume' && (wake.outcome === 'started' || wake.outcome === 'pending') && !close;
		const told = messages.get(wake.id);
		// Failed as hcom said, given up or ended: not known to have arrived, nor awaited any more.
		const over = wake.outcome === 'failed' || wake.outcome === 'refused' || (close && close.result !== 'succeeded');
		const message: WakeMessage | null = !wake.messageClient
			? null
			: (told?.result ?? (over ? 'lost' : now - Date.parse(wake.time) >= waitMs ? 'unknown' : 'waiting'));
		return {
			...wake,
			message,
			messageReason: message === 'lost' ? (told?.reason ?? wake.error) : null,
			pane: wake.pane ?? panes.get(wake.id) ?? null,
			open,
			closed: close?.result ?? null,
			closedAt: close?.time ?? null,
			closedReason: close?.reason ?? null,
			resultAt: result?.time ?? null,
			tabError: tabErrors.get(wake.id) ?? null,
			overdue: open && now - Date.parse(wake.time) >= waitMs
		};
	};
}

/** The open resume attempts, oldest first. */
export function openResumes(lines: readonly Line[], now: number, waitMs: number): WakeView[] {
	return wakesOf(lines, now, waitMs).filter((wake) => wake.open);
}

/** Whether `settleResumes` would close an open resume as succeeded by these lists. */
export function resumeRuns(lines: readonly Line[], agents: HcomAgent[], herdr: HerdrAgent[] | null, now: number, waitMs: number, actions: ResumeActions): boolean {
	return openResumes(lines, now, waitMs).some((wake) => {
		const client = wake.resumeClient || wake.messageClient || wake.client || actions.clientFor?.(wake.controllerId);
		if (!client) return false;
		const listed = actions.findAgent(agents, client, wake.controllerId, [wake.hcomName, wake.resumedName]);
		return wake.switchId
			? actions.switchResumeVerdict(wake, client, listed ? [listed] : [], herdr, now, waitMs) === 'succeeded'
			: listed !== undefined;
	});
}

/** Resumes that succeeded within the wait with no pane known: their tab still has to go first. */
export function unplacedResumes(lines: readonly Line[], now: number, waitMs: number): WakeView[] {
	return wakesOf(lines, now, waitMs).filter((wake) => wake.closed === 'succeeded' && !wake.pane && now - Date.parse(wake.time) < waitMs);
}

/** The controller's open resume attempt, or null. There is at most one: a wake checks it first. */
export function openResume(lines: readonly Line[], controllerId: string, now: number, waitMs: number, client?: string): WakeView | null {
	return openResumes(lines, now, waitMs).findLast((wake) => {
		const recorded = wake.resumeClient || wake.messageClient || wake.client;
		return wake.controllerId === controllerId && (!client || !recorded || recorded === client);
	}) ?? null;
}

/** The Herdr agent that runs the resumed session: not one in a pane that ran it before. */
export const resumedIn = (wake: Pick<SentWake, 'controllerId' | 'earlierPanes'>, herdr: HerdrAgent[]) =>
	herdr.find((agent) => agent.sessionId === wake.controllerId && !wake.earlierPanes?.includes(agent.pane));

const resumeClosed = (wakeId: string, result: ResumeClose, now: number, reason?: string): ResumeMark => ({
	kind: 'resume-closed',
	wakeId,
	result,
	...(reason && { reason }),
	time: new Date(now).toISOString()
});

export function closeResume(append: SentLog['append'], wakeId: string, result: ResumeClose, now: number, reason?: string): void {
	append(resumeClosed(wakeId, result, now, reason));
}

export interface ResumeActions {
	fronting: ReadonlySet<string>;
	findAgent: typeof findAgent;
	hcomPane: (wake: SentWake, agents: HcomAgent[], client: string) => string | null;
	clientFor?: (sessionId: string) => string | undefined;
	switchResumeVerdict: (wake: WakeView, client: string, agents: HcomAgent[], herdr: HerdrAgent[] | null, now: number, waitMs: number) => 'succeeded' | 'wait' | { failed: string };
}

/**
 * Close every open resume whose session is in hcom's agent list now, and note the Herdr pane of
 * those Herdr runs the session of, or else hcom shows under their session or HCOM name (not for
 * a model switch), its tab then moved to the front (`onPane`) unless this board process waits to
 * move it itself (`toFront`); likewise for one that succeeded before its pane was known. Called
 * with every fresh read, so a wake shows as succeeded without the user waking it again.
 *
 * A model switch's resume needs Herdr to run the client too (`herdr`, null when Herdr's list was
 * not read): hcom lists a resumed client for a while that has already exited. One that has not
 * run by the end of the wait failed; the switch is then open to continue or give up.
 *
 * `listsAskedAt`: when the lists were asked for, by the board's clock (`now`'s, which the log's times are in).
 *
 * Returns why the log could not be brought up to date, or null.
 */
export function settleResumes(
	log: SentLog,
	agents: HcomAgent[],
	herdr: HerdrAgent[] | null,
	now: number,
	waitMs: number,
	listsAskedAt: number,
	actions: ResumeActions,
	onPane: (pane: string) => void = () => {}
): string | null {
	const { fronting, findAgent, hcomPane, switchResumeVerdict } = actions;
	// Lists asked for before a resume was logged show the session as it was before it: its old
	// pane, or still running. Such a resume waits for a later read.
	const loggedBefore = (wake: { time: string }) => Date.parse(wake.time) <= listsAskedAt;
	const clientOf = (wake: SentWake) => wake.resumeClient || wake.messageClient || wake.client || actions.clientFor?.(wake.controllerId);
	for (const wake of openResumes(log.lines, now, waitMs).filter(loggedBefore)) {
		const client = clientOf(wake);
		if (!client) continue;
		const names = [wake.hcomName, wake.resumedName];
		const listed = findAgent(agents, client, wake.controllerId, names);
		const places = herdr && herdr.filter((agent) => agent.client === client);
		const verdict = wake.switchId ? switchResumeVerdict(wake, client, listed ? [listed] : [], places, now, waitMs) : null;
		const running = verdict ? verdict === 'succeeded' : listed;
		// The pane Herdr runs the resumed session in, else hcom's; never hcom's for a model switch:
		// it may still list the session, or its name, in the pane the stop closed.
		const pane =
			(places && resumedIn(wake, places)?.pane) ||
			(wake.switchId ? null : hcomPane(wake, agents, client));
		try {
			if (!wake.pane && pane) {
				appendPane(log.append, wake.id, pane, now);
				if (!fronting.has(wake.id) && pane !== wake.holdPane) onPane(pane);
			}
			if (running) log.append(resumeClosed(wake.id, 'succeeded', now));
			else if (verdict && typeof verdict === 'object') log.append(resumeClosed(wake.id, 'failed', now, verdict.failed));
		} catch (error) {
			return (error as Error).message;
		}
	}
	// One closed before Herdr ran its session (by a board restarted meanwhile, say): its pane and
	// tab once Herdr does, within the wait.
	for (const wake of unplacedResumes(log.lines, now, waitMs).filter(loggedBefore)) {
		const client = clientOf(wake);
		const pane = client && herdr && resumedIn(wake, herdr.filter((agent) => agent.client === client))?.pane;
		if (!pane) continue;
		try {
			appendPane(log.append, wake.id, pane, now);
		} catch (error) {
			return (error as Error).message;
		}
		if (!fronting.has(wake.id) && pane !== wake.holdPane) onPane(pane);
	}
	return null;
}
