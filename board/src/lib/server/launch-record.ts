import type { Line, SentLog } from './sent-log.ts';
import type { LaunchFollow, LaunchState, LaunchView, SentLaunch } from '../board/launch.ts';
import type { SwitchView } from '../board/models.ts';
import type { HelperController } from '../board/types.ts';
import type { Board } from './board.ts';
import type { ReportFile } from './reports.ts';
import type { UnattendedMode } from '../board/unattended.ts';
import type { queued } from './send.ts';
import type { step } from './switch.ts';
import type { HerdrAgent } from './herdr.ts';
import { switchView } from './switch-record.ts';

export const LAUNCH = 'launch';
export type LaunchLine = SentLaunch | LaunchMark | LaunchMode | LaunchFollowed;

export function appendLaunch(append: SentLog['append'], entry: Omit<SentLaunch, 'kind'>): void {
	append({ ...entry, kind: LAUNCH });
}

/** The controller a launch became: a binding with the launch's HCOM name appeared. Written once. */
interface LaunchMark {
	kind: 'launch-bound';
	launchId: string;
	controllerId: string;
	time: string;
}

/** The mode the new-controller form chose for a controller (#656), written as soon as hcom names
 *  it, before the controller can activate: activate writes it into the controller layer. */
export interface LaunchMode {
	kind: 'launch-mode';
	id: string;
	launchId: string;
	hcomName: string;
	mode: UnattendedMode;
	time: string;
}

/** How a plain agent's launch was followed through: written once, when it appeared in Herdr and
 *  its tab was renamed and moved, or when the wait ran out. */
export interface LaunchFollowed extends LaunchFollow {
	kind: 'launch-followed';
	launchId: string;
	time: string;
}

export function appendMode(append: SentLog['append'], fields: Omit<LaunchMode, 'kind'>): void {
	append({ kind: 'launch-mode', ...fields });
}

export function appendFollow(append: SentLog['append'], fields: Omit<LaunchFollowed, 'kind'>): void {
	append({ kind: 'launch-followed', ...fields });
}

export const launchLinesOf = (lines: readonly Line[]) =>
	lines.filter((line) => line.kind === LAUNCH || line.kind === 'launch-bound' || line.kind === 'launch-followed');

export const withLaunch = (lines: Line[], entry: SentLaunch) =>
	lines.some((line) => line.kind === LAUNCH && line.id === entry.id) ? lines : [...lines, entry];

const boundOf = (lines: readonly Line[]) =>
	new Map(lines.filter((line) => line.kind === 'launch-bound').map((mark) => [mark.launchId, mark.controllerId]));

export function launchesFor(lines: readonly Line[], controllerId: string) {
	const bound = boundOf(lines);
	return (line: SentLaunch): LaunchView | null =>
		bound.get(line.id) === controllerId ? { ...line, state: 'active', controllerId } : null;
}

/** A controller stands by its binding; a plain agent, which never binds, by its follow-through. */
function launchState(launch: SentLaunch, controllerId: string | undefined, follow: LaunchFollow | undefined, now: number, waitMs: number): LaunchState {
	if (launch.outcome === 'failed') return 'failed';
	if (controllerId) return 'active';
	const agent = launch.role === 'agent';
	if (agent && follow?.appearedAt) return 'appeared';
	if (!launch.hcomName) return 'uncertain';
	if (agent && follow) return 'overdue';
	return now - Date.parse(launch.time) >= waitMs ? 'overdue' : 'starting';
}

/** Every launch, newest first, each with where it stands at `now`. */
export function readLaunches(lines: readonly Line[], now: number, waitMs: number): LaunchView[] {
	const bound = boundOf(lines);
	const follows = new Map<string, LaunchFollow>();
	for (const line of lines) {
		if (line.kind === 'launch-followed' && !follows.has(line.launchId)) {
			const { appearedAt, error, renameError, moveError } = line;
			follows.set(line.launchId, { appearedAt, error, renameError, moveError });
		}
	}
	const launches: LaunchView[] = [];
	for (const line of lines) {
		if (line.kind !== LAUNCH) continue;
		const controllerId = bound.get(line.id);
		const follow = follows.get(line.id);
		launches.push({
			...line,
			state: launchState(line, controllerId, follow, now, waitMs),
			controllerId: controllerId ?? null,
			follow: follow ?? null
		});
	}
	return launches.reverse();
}

/**
 * Note which launches have become a controller: a binding with the launch's HCOM name, or a
 * report record with that name written since the launch (the controller may have bound and ended
 * between two reads). The folder is never compared, so two launches in one folder each find their
 * own. A session already bound under the name when the launch began is not it. A name hcom hands
 * out again later belongs to the newest launch that has it.
 *
 * Returns why the log could not be brought up to date, or null.
 */
export function settleLaunches(log: SentLog, controllers: HelperController[], reportFiles: ReportFile[], now: number): string | null {
	const lines = log.lines;
	const bound = boundOf(lines);
	const seen = new Set<string>();
	for (const line of lines.toReversed()) {
		// A plain agent never becomes a controller; its name is not looked for in the bindings.
		if (line.kind !== LAUNCH || line.role === 'agent' || !line.hcomName || line.outcome === 'failed' || seen.has(line.hcomName)) continue;
		seen.add(line.hcomName);
		if (bound.has(line.id)) continue;
		const since = Date.parse(line.time);
		const earlier = new Set(line.earlierSessions);
		const controllerId =
			controllers.find((controller) => controller.hcom_name === line.hcomName && !earlier.has(controller.session_id))?.session_id ??
			reportFiles.find(
				(file) =>
					!earlier.has(file.sessionId) &&
					file.reports.some((report) => report.hcom_name === line.hcomName && Date.parse(report.time) >= since)
			)?.sessionId;
		if (!controllerId) continue;
		try {
			log.append({ kind: 'launch-bound', launchId: line.id, controllerId, time: new Date(now).toISOString() });
		} catch (error) {
			return (error as Error).message;
		}
	}
	return null;
}

interface RelaunchActions {
	following: ReadonlySet<string>;
	queued: typeof queued;
	relaunchStanding: (board: Board, view: SwitchView) => Promise<{ runs: HerdrAgent } | 'waiting' | 'over' | { failed: string }>;
	finishRelaunch: (board: Board, view: SwitchView, found: HerdrAgent) => Promise<string | null>;
	step: typeof step;
}

/** Settle the relaunches this board process does not wait for (it restarted while one was on its
 *  way): done once the client runs, failed once the launch wait is over. A session relaunch that
 *  failed waiting for its first turn is done too once that turn binds it. Queued per session like
 *  every other step of a switch, against the lines of the read that found them (`log`, still kept
 *  up with). Resolves once each has been looked at. */
export function settleRelaunches(board: Board, log: SentLog, switches: SwitchView[], actions: RelaunchActions): Promise<unknown> {
	const { following, queued, relaunchStanding, finishRelaunch, step } = actions;
	const settling: Promise<unknown>[] = [];
	for (const open of switches) {
		const late = (view: SwitchView) => view.state === 'resume-failed' && !!view.relaunch?.session;
		if (!open.relaunch || (open.state !== 'resuming' && !late(open)) || following.has(open.id)) continue;
		settling.push(
			queued(open.controllerId, async () => {
				// The read's lines, kept up with: what was done to the switch while it waited its turn is in them.
				const view = switchView(log.lines, open.id, board.config.now(), board.config.launchWaitMs);
				if (!view || (view.state !== 'resuming' && !late(view)) || following.has(view.id)) return;
				const standing = await relaunchStanding(board, view);
				if (typeof standing !== 'object') return;
				if ('runs' in standing) await finishRelaunch(board, view, standing.runs);
				else if (view.state === 'resuming') step(board, view.id, { state: 'resume-failed', error: standing.failed });
				else return;
				board.agentActed(view.controllerId);
			})
		);
	}
	return Promise.allSettled(settling);
}
