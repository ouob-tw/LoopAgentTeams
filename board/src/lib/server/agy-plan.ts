// What an agy conversation the board resumed must come back as, kept in the sent log until its client
// was seen to be that (#1096): written before hcom runs, ended by a check that passed, by the user's own
// confirmation, or when that client is known to be gone. The other board of the host reads it there too.
import { randomUUID } from 'node:crypto';
import type { AgyMode } from './agy-resume.ts';
import type { BoardConfig } from './config.ts';
import { appendSent, readLines, readPeerLines } from './sent-log.ts';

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
}

/** `failed`: hcom started nothing. `closed`: its client was wrong, and is gone. */
export interface AgyPlanEnd {
	kind: 'agy-plan-end';
	id: string;
	time: string;
	sessionId: string;
	by: 'checked' | 'user' | 'failed' | 'closed';
}

type Stores = Pick<BoardConfig, 'stateDir' | 'peerStateDir' | 'now'>;

/** This conversation's plans in both boards' logs: those not ended, and the latest with its end.
 *  Throws when a log cannot be read. */
export function plansOf(config: Stores, sessionId: string): { open: AgyPlanLine[]; last: AgyPlanLine | null; end: AgyPlanEnd | null } {
	const lines = [...readLines(config.stateDir, config.now()), ...(config.peerStateDir ? readPeerLines(config.peerStateDir) : [])];
	const plans: AgyPlanLine[] = [];
	const ends = new Map<string, AgyPlanEnd>();
	for (const line of lines) {
		if (line.kind === 'agy-plan' && line.sessionId === sessionId) plans.push(line);
		if (line.kind === 'agy-plan-end' && line.sessionId === sessionId) ends.set(line.id, line);
	}
	plans.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
	// One that started nothing says nothing of what runs, or ran.
	const last = plans.findLast((plan) => ends.get(plan.id)?.by !== 'failed') ?? null;
	return { open: plans.filter((plan) => !ends.has(plan.id)), last, end: (last && ends.get(last.id)) ?? null };
}

export function openPlan(config: Stores, sessionId: string, { mode, skip, sandbox, settings }: AgyLimits): string {
	const id = randomUUID();
	appendSent(config.stateDir, { kind: 'agy-plan', id, time: new Date().toISOString(), sessionId, mode, skip, sandbox, settings });
	return id;
}

/** End every open plan of the conversation, the other board's too, or the `only` one. */
export function endPlans(config: Stores, sessionId: string, by: AgyPlanEnd['by'], only?: string): void {
	for (const { id } of plansOf(config, sessionId).open) if (!only || id === only) appendSent(config.stateDir, { kind: 'agy-plan-end', id, time: new Date().toISOString(), sessionId, by });
}
