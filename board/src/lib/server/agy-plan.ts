// What an agy conversation the board resumed must come back as, kept in the sent log until its client
// was seen to be that (#1096): written before hcom runs, ended by a check that passed, by the user's own
// confirmation, or when that client is known to be gone. The other board of the host reads it there too.
import { randomUUID } from 'node:crypto';
import type { AgyMode } from './agy-resume.ts';
import type { BoardConfig } from './config.ts';
import type { HcomStop } from './hcom.ts';
import { appendSent, readLines, readPeerLines } from './sent-log.ts';
import { withLock } from './state-file.ts';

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
	by: 'seen' | 'abandoned';
}

/** A board restart verified the old client gone. A client without HCOM has no stopped event. */
export interface AgyExit {
	kind: 'agy-exit';
	id: string;
	time: string;
	sessionId: string;
	name: string;
	folder: string;
}

type Stores = Pick<BoardConfig, 'stateDir' | 'peerStateDir' | 'now'>;

export function recordAgyExit(config: Stores, sessionId: string, name: string, folder: string): void {
	appendSent(config.stateDir, { kind: 'agy-exit', id: randomUUID(), time: new Date(config.now()).toISOString(), sessionId, name, folder });
}

/** For the closed-agent list only. Use the native HCOM stop when it is at least as recent. */
export function agyExits(config: Stores, since: number, stops: readonly HcomStop[]): HcomStop[] {
	try {
		const recent = new Map<string, number>();
		for (const stop of stops) if (stop.sessionId) recent.set(stop.sessionId, Math.max(stop.time, recent.get(stop.sessionId) ?? 0));
		const exited = new Map<string, HcomStop>();
		const lines = [...readLines(config.stateDir, config.now()), ...(config.peerStateDir ? readPeerLines(config.peerStateDir) : [])];
		for (const line of lines) {
			if (line.kind !== 'agy-exit') continue;
			const time = Date.parse(line.time);
			if (!Number.isFinite(time) || time < since || time <= (recent.get(line.sessionId) ?? 0)) continue;
			if (time <= (exited.get(line.sessionId)?.time ?? 0)) continue;
			exited.set(line.sessionId, { id: -time, time, sessionId: line.sessionId, name: line.name, folder: line.folder, by: 'board', reason: 'agy-exit', client: 'agy', createdAt: null });
		}
		return [...exited.values()];
	} catch {
		return [];
	}
}

/** This conversation's plans in both boards' logs: those not ended, and the latest with its end.
 *  Throws when a log cannot be read. */
export function plansOf(config: Stores, sessionId: string) {
	const lines = [...readLines(config.stateDir, config.now()), ...(config.peerStateDir ? readPeerLines(config.peerStateDir) : [])];
	const plans: AgyPlanLine[] = [];
	const ends = new Map<string, AgyPlanEnd>();
	const launched = new Set<string>();
	const abandoned = new Set<string>();
	for (const line of lines) {
		if (line.kind === 'agy-plan' && line.sessionId === sessionId) plans.push(line);
		if (line.kind === 'agy-plan-end' && line.sessionId === sessionId) ends.set(line.id, line);
		if (line.kind === 'agy-launch-mark' && line.sessionId === sessionId) {
			launched.add(line.id);
			if (line.by === 'abandoned') abandoned.add(line.id);
		}
	}
	plans.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
	// One that started nothing says nothing of what runs, or ran.
	const last = plans.findLast((plan) => ends.get(plan.id)?.by !== 'failed') ?? null;
	const open = plans.filter((plan) => !ends.has(plan.id));
	return { open, pending: open.filter((plan) => !launched.has(plan.id)), abandoned, last, end: (last && ends.get(last.id)) ?? null };
}

type SharedStores = Stores & Pick<BoardConfig, 'pausedDir'>;

/** Read both logs and reserve before dispatch, under the boards' shared state directory lock. */
export function openPlan(config: SharedStores, sessionId: string, { mode, skip, sandbox, settings }: AgyLimits, wakeId?: string): { id: string } | { pending: string } {
	return withLock(config.pausedDir, () => {
		const pending = plansOf(config, sessionId).pending.at(-1);
		if (pending) return { pending: pending.id };
		const id = randomUUID();
		appendSent(config.stateDir, { kind: 'agy-plan', id, time: new Date(config.now()).toISOString(), sessionId, mode, skip, sandbox, settings, ...(wakeId && { wakeId }) });
		return { id };
	});
}

export function markAgyLaunch(config: SharedStores, sessionId: string, id: string, by: AgyLaunchMark['by']): boolean {
	return withLock(config.pausedDir, () => {
		if (!plansOf(config, sessionId).pending.some((plan) => plan.id === id)) return false;
		const time = new Date(config.now()).toISOString();
		appendSent(config.stateDir, { kind: 'agy-launch-mark', id, time, sessionId, by });
		return true;
	});
}

/** End every open plan of the conversation, the other board's too, or the `only` one. */
export function endPlans(config: Stores, sessionId: string, by: AgyPlanEnd['by'], only?: string): void {
	for (const { id } of plansOf(config, sessionId).open) if (!only || id === only) appendSent(config.stateDir, { kind: 'agy-plan-end', id, time: new Date().toISOString(), sessionId, by });
}
