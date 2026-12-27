// What an agy conversation the board resumed must come back as, kept in the sent log until its client
// was seen to be that (#1096): written before hcom runs, ended by a check that passed, by the user's own
// confirmation, or when that client is known to be gone. The other board of the host reads it there too.
import { randomUUID } from 'node:crypto';
import type { AgyMode } from './agy-resume.ts';
import type { BoardConfig } from './config.ts';
import type { HcomStop } from './hcom.ts';
import { appendSent, readLines, readPeerLines, type Line } from './sent-log.ts';
import { marked } from './peer-records.ts';
import { readPause } from './paused.ts';
import { agyAbsent } from './held-conversation.ts';
import { openSwitch } from './switch-record.ts';
import { wakesOf } from './wake-record.ts';
import { closeResume, openResume } from './resume-record.ts';
import { withLock } from './state-file.ts';
import { stillRuns, type ProcessRun } from './untracked-stop.ts';

/** What of an agy's launch and mode decides what it may do. */
export interface AgyLimits {
	mode: AgyMode;
	skip: boolean;
	/** Whether `--sandbox` was on, and whether `--settings` were given; never what they said. */
	sandbox: boolean;
	settings: boolean;
}

export interface AgyPlanLine extends AgyLimits {
	kind: 'agy-plan';
	id: string;
	time: string;
	sessionId: string;
	wakeId?: string;
	tracksDispatch?: true;
}

/** `failed`: hcom started nothing. `closed`: its client was wrong, and is gone. */
export interface AgyPlanEnd {
	kind: 'agy-plan-end';
	id: string;
	time: string;
	sessionId: string;
	by: 'checked' | 'user' | 'failed' | 'closed';
}

/** A client seen or an explicit abandonment resolves the launch, while its permission gate
 *  can still be needed for a client that showed up without the expected mode. */
export interface AgyLaunchMark {
	kind: 'agy-launch-mark';
	id: string;
	time: string;
	sessionId: string;
	by: 'dispatching' | 'seen' | 'abandoned';
	/** Actual CLI overrides at dispatch, including values inherited from HCOM's stored arguments. */
	pair?: AgyDispatchPair;
}

export interface AgyDispatchPair {
	model: string | null;
	effort: string | null;
}

/** Recovery for a restarted client without a stopped event. An exit requested before the
 *  board stopped can count only when the original client is subsequently confirmed gone. */
interface AgyExitRecord {
	id: string;
	time: string;
	sessionId: string;
	name: string;
	folder: string;
}
export type AgyExit = AgyExitRecord & ({ kind: 'agy-exit'; ending?: never } | { kind: 'agy-exit-request'; ending: ProcessRun });

type Stores = Pick<BoardConfig, 'stateDir' | 'peerStateDir' | 'now'>;

export function recordAgyExit(config: Stores, sessionId: string, name: string, folder: string, ending?: ProcessRun): void {
	const exit = { id: randomUUID(), time: new Date(config.now()).toISOString(), sessionId, name, folder };
	appendSent(config.stateDir, ending ? { ...exit, kind: 'agy-exit-request', ending } : { ...exit, kind: 'agy-exit' });
}

/** For the closed-agent list only. Use the native HCOM stop when it is at least as recent. */
export function agyExits(config: BoardConfig, since: number, stops: readonly HcomStop[]): HcomStop[] {
	try {
		const recent = new Map<string, number>();
		for (const stop of stops) if (stop.sessionId) recent.set(stop.sessionId, Math.max(stop.time, recent.get(stop.sessionId) ?? 0));
		const latest = new Map<string, { line: AgyExit; time: number }>();
		const lines = [...readLines(config.stateDir, config.now()), ...(config.peerStateDir ? readPeerLines(config.peerStateDir) : [])];
		for (const line of lines) {
			if (line.kind !== 'agy-exit' && line.kind !== 'agy-exit-request') continue;
			const time = Date.parse(line.time);
			if (!Number.isFinite(time) || time < since || time <= (recent.get(line.sessionId) ?? 0)) continue;
			const previous = latest.get(line.sessionId);
			if (previous && (previous.time > time || (previous.time === time && !previous.line.ending))) continue;
			latest.set(line.sessionId, { line, time });
		}
		return [...latest.values()].flatMap(({ line, time }): HcomStop[] => {
			if (line.ending && (stillRuns(line.ending) || !agyAbsent(config, line.sessionId))) return [];
			return [{ id: -time, time, sessionId: line.sessionId, name: line.name, folder: line.folder, by: 'board', reason: 'agy-exit', client: 'agy', createdAt: null }];
		});
	} catch {
		return [];
	}
}

/** This conversation's plans in both boards' logs: those not ended, and the latest with its end.
 *  Throws when a log cannot be read. */
export function plansOf(config: Stores, sessionId: string) {
	const lines = [...readLines(config.stateDir, config.now()), ...(config.peerStateDir ? readPeerLines(config.peerStateDir) : [])];
	return sessionPlans(lines, sessionId);
}

function sessionPlans(lines: readonly Line[], sessionId: string) {
	const plans: AgyPlanLine[] = [];
	const ends = new Map<string, AgyPlanEnd>();
	const launched = new Set<string>();
	const dispatching = new Map<string, AgyDispatchPair | undefined>();
	const abandoned = new Set<string>();
	for (const line of lines) {
		if (line.kind === 'agy-plan' && line.sessionId === sessionId) plans.push(line);
		if (line.kind === 'agy-plan-end' && line.sessionId === sessionId) ends.set(line.id, line);
		if (line.kind === 'agy-launch-mark' && line.sessionId === sessionId) {
			if (line.by === 'dispatching') dispatching.set(line.id, line.pair);
			else launched.add(line.id);
			if (line.by === 'abandoned') abandoned.add(line.id);
		}
	}
	plans.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
	// One that started nothing says nothing of what runs, or ran.
	const last = plans.findLast((plan) => ends.get(plan.id)?.by !== 'failed') ?? null;
	const open = plans.filter((plan) => !ends.has(plan.id));
	return { open, pending: open.filter((plan) => !launched.has(plan.id)), dispatching, abandoned, last, end: (last && ends.get(last.id)) ?? null };
}

type OperationStores = Stores & Pick<BoardConfig, 'launchWaitMs' | 'pausedDir'>;
type OwnAttempt = { wakeId?: string; markId?: string; switchId?: string };
type PendingOperation = { pending?: string; wake?: string; switchId?: string };

/** The launch, stop and recovery routes ask the same logs before acting on an agy session. */
export function agyOperation(config: OperationStores, sessionId: string, own: OwnAttempt = {}):
	({ refuse: string; active?: true } & PendingOperation) | null {
	try {
		const now = config.now();
		const lines = [...readLines(config.stateDir, now), ...(config.peerStateDir ? readPeerLines(config.peerStateDir) : [])];
		const mark = marked(lines.filter((line) => !(line.kind === 'restart-mark' && line.id === own.markId)), sessionId, now, config.launchWaitMs);
		if (mark) return { refuse: `這段 agy 對話有正在進行的操作（${mark.op === 'restart' ? '重新啟動' : '接回'}）。請等操作完成，或到 Herdr 查看。`, active: true };
		const switching = openSwitch(lines, sessionId, now, config.launchWaitMs);
		if (switching?.client === 'agy' && switching.id !== own.switchId)
			return { refuse: '這段 agy 對話的模型切換未完成。請先繼續或放棄切換。', switchId: switching.id };
		const pause = readPause(config.pausedDir, sessionId);
		if (pause?.client === 'agy' && typeof pause.stop_check === 'object' && stillRuns(pause.stop_check))
			return { refuse: '這段 agy 對話正在暫停通訊。請等操作完成，或到 Herdr 查看。', active: true };
		const pending = sessionPlans(lines, sessionId).pending.at(-1);
		if (pending) return { refuse: '前一次接回 agy 還在進行，或結果不明。請先到 Herdr 確認這段對話是否已開啟。', pending: pending.id };
		const wake = openResume(lines.filter((line) => !(line.kind === 'wake' && line.id === own.wakeId)), sessionId, now, config.launchWaitMs, 'agy');
		if (wake) return { refuse: '這段 agy 對話正在接回，或結果仍不明。請先到 Herdr 查看。', wake: wake.id };
		return null;
	} catch {
		return { refuse: '讀不到接回紀錄，無法確認前一次接回的結果。請先到 Herdr 查看，等看板能讀取紀錄後再試。' };
	}
}

/** Record the observed launch without clearing the separate permission check. */
export function settleObservedAgyLaunch(config: OperationStores, sessionId: string, observed: PendingOperation, own: OwnAttempt, holder: ProcessRun): void {
	withLock(config.pausedDir, () => {
		const current = agyOperation(config, sessionId, own);
		if (!current || current.active || current.pending !== observed.pending || current.wake !== observed.wake || !stillRuns(holder)) return;
		const now = config.now();
		let wake = current.wake;
		if (current.pending) {
			const plan = plansOf(config, sessionId).pending.find(({ id }) => id === current.pending);
			if (!plan) return;
			appendSent(config.stateDir, { kind: 'agy-launch-mark', id: plan.id, time: new Date(now).toISOString(), sessionId, by: 'seen' });
			wake = plan.wakeId;
		}
		if (wake) closeResume((line) => appendSent(config.stateDir, line), wake, 'succeeded', now);
	});
}

export function abandonAgyLaunch(config: OperationStores, sessionId: string, id: string, switchId?: string): boolean {
	return withLock(config.pausedDir, () => {
		if (!hasAgyAbandonEvidence(config, sessionId, id)) return false;
		const operation = agyOperation(config, sessionId, { switchId });
		if (!operation || operation.active) return false;
		const plan = plansOf(config, sessionId).pending.find((plan) => plan.id === operation.pending && (plan.id === id || plan.wakeId === id));
		if (!plan && operation.wake !== id) return false;
		const now = config.now();
		if (plan) appendSent(config.stateDir, { kind: 'agy-launch-mark', id: plan.id, time: new Date(now).toISOString(), sessionId, by: 'abandoned' });
		const wake = plan ? plan.wakeId : id;
		if (wake) closeResume((line) => appendSent(config.stateDir, line), wake, 'abandoned', now);
		return true;
	});
}

/** A peer wake can be abandoned only when the record or its agy plan identifies this attempt. */
export function hasAgyAbandonEvidence(config: Stores, sessionId: string, id: string): boolean {
	const lines = [...readLines(config.stateDir, config.now()), ...(config.peerStateDir ? readPeerLines(config.peerStateDir) : [])];
	return lines.some((line) =>
		(line.kind === 'agy-plan' && line.sessionId === sessionId && (line.id === id || line.wakeId === id)) ||
		(line.kind === 'wake' && line.controllerId === sessionId && line.id === id && (line.client === 'agy' || line.messageClient === 'agy')));
}

/** Read both logs and reserve before dispatch, under the boards' shared state directory lock. */
export function openPlan(config: OperationStores, sessionId: string, { mode, skip, sandbox, settings }: AgyLimits, own: OwnAttempt = {}): { id: string } | { refuse: string; pending?: string } {
	return withLock(config.pausedDir, () => {
		const blocked = agyOperation(config, sessionId, own);
		if (blocked) return blocked;
		const { wakeId } = own;
		const id = randomUUID();
		appendSent(config.stateDir, { kind: 'agy-plan', id, time: new Date(config.now()).toISOString(), sessionId, mode, skip, sandbox, settings, ...(wakeId && { wakeId }), ...(own.switchId && { tracksDispatch: true }) });
		return { id };
	});
}

export function markAgyLaunch(config: Stores & Pick<BoardConfig, 'pausedDir'>, sessionId: string, id: string, by: AgyLaunchMark['by'], pair?: AgyDispatchPair): boolean {
	return withLock(config.pausedDir, () => {
		if (!plansOf(config, sessionId).pending.some((plan) => plan.id === id)) return false;
		const time = new Date(config.now()).toISOString();
		appendSent(config.stateDir, { kind: 'agy-launch-mark', id, time, sessionId, by, ...(pair && { pair }) });
		return true;
	});
}

/** A killed owner can leave a wake or reservation before the dispatch marker. Only those attempts
 *  can be rolled back automatically. The marker itself never proves whether hcom actually ran. */
export function retireUndispatchedSwitchResume(config: OperationStores, sessionId: string, switchId: string, wakeId: string): boolean {
	return withLock(config.pausedDir, () => {
		const now = config.now();
		const lines = readLines(config.stateDir, now);
		// The ordinary resume watcher can already have closed this wake after a timeout.
		const wake = wakesOf(lines, now, config.launchWaitMs).find((entry) => entry.controllerId === sessionId && entry.id === wakeId);
		if (!wake || wake.switchId !== switchId || wake.client !== 'agy') return false;
		const operation = agyOperation(config, sessionId, { switchId });
		if (operation?.active) return false;
		const plan = lines.findLast((line): line is AgyPlanLine => line.kind === 'agy-plan' && line.sessionId === sessionId && line.wakeId === wakeId);
		if (plan) {
			const { dispatching, pending } = plansOf(config, sessionId);
			if (!plan.tracksDispatch || dispatching.has(plan.id)) return false;
			if (pending.some(({ id }) => id === plan.id)) endPlans(config, sessionId, 'failed', plan.id);
			else if (!lines.some((line) => line.kind === 'agy-plan-end' && line.id === plan.id && line.by === 'failed')) return false;
		}
		if (wake.open) closeResume((line) => appendSent(config.stateDir, line), wakeId, 'failed', now, '接回尚未送出。');
		return true;
	});
}

/** Check the same holder and permission plan before ending it from a later request. */
export function finishAgyPermissions(config: OperationStores, sessionId: string, id: string, holder: ProcessRun, by: 'checked' | 'user'): boolean {
	return withLock(config.pausedDir, () => {
		if (agyOperation(config, sessionId)?.active || !stillRuns(holder) || plansOf(config, sessionId).open.at(-1)?.id !== id) return false;
		endPlans(config, sessionId, by);
		return true;
	});
}

/** End every open plan of the conversation, the other board's too, or the `only` one. */
export function endPlans(config: Stores, sessionId: string, by: AgyPlanEnd['by'], only?: string): void {
	for (const { id } of plansOf(config, sessionId).open) if (!only || id === only) appendSent(config.stateDir, { kind: 'agy-plan-end', id, time: new Date().toISOString(), sessionId, by });
}
