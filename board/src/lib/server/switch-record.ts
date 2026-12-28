import type { AgyPlanLine } from './agy-plan.ts';
import type { Line, SentLog } from './sent-log.ts';
import type { ModelChoice, SentSwitch, SwitchState, SwitchView } from '../board/models.ts';
import { RESUME_CLOSE_TEXT, type WakeView } from '../board/wake.ts';
import { wakesOf } from './wake-record.ts';

export const SWITCH = 'switch';
export type SwitchLine = SentSwitch | SwitchStep;

export function appendSwitch(append: SentLog['append'], entry: Omit<SentSwitch, 'kind'>): void {
	append({ ...entry, kind: SWITCH });
}

/** A later step of a Codex model switch: where its stop got to, that it is over (`done`, when its
 *  session is found running again outside its own resume; `abandoned`, given up by the user), or
 *  new settings the user chose when continuing it. */
export interface SwitchStep {
	kind: 'switch-step';
	switchId: string;
	requestId?: string;
	agyStarted?: SentSwitch['agyStarted'];
	state?: SwitchState;
	error?: string | null;
	to?: ModelChoice;
	nativePair?: import('../board/models.ts').NativeModelPair;
	nativeAt?: string;
	/** The pane of a later stop, which replaces the one the switch was logged with. */
	pane?: string | null;
	/** The effort carried, resolved again with new settings or a later stop. */
	carriedEffort?: string | null;
	/** The HCOM name of the client a relaunch started; empty when a relaunch's hcom run begins. */
	relaunchedName?: string;
	/** The shell left beside the client's pane before the stop, which keeps its tab, and that tab's
	 *  place, for the resumed or relaunched client to run in. Empty: none any more (the one split
	 *  off for a stop that did not run was closed again). */
	holdPane?: string;
	/** hcom has no PID for the client: what the board ends instead, and the arguments it ran with,
	 *  for a resume, or in place of a relaunch's, which hcom had none of. */
	untracked?: true;
	ending?: SentSwitch['ending'];
	keptArgs?: string[];
	relaunchArgs?: string[];
	time: string;
}

export function appendStep(append: SentLog['append'], switchId: string, fields: Omit<SwitchStep, 'kind' | 'switchId' | 'time'>, now: number): void {
	append({ kind: 'switch-step', switchId, ...fields, time: new Date(now).toISOString() });
}

/**
 * Every model switch as it stands, in log order. A Codex switch moves on with its steps; once it
 * is stopped, its latest resume tells the rest: open is `resuming`, its session seen is `done`,
 * anything else is `resume-failed`.
 */
export function switchesOf(lines: readonly Line[], wakes: WakeView[]): SwitchView[] {
	const steps = new Map<string, SwitchStep[]>();
	for (const line of lines) if (line.kind === 'switch-step') steps.set(line.switchId, [...(steps.get(line.switchId) ?? []), line]);
	const resumes = new Map<string, WakeView>();
	const agyPlans = new Map<string, AgyPlanLine>();
	const agyDispatching = new Set<string>();
	const agySeen = new Set<string>();
	for (const line of lines) {
		if (line.kind === 'agy-plan' && line.wakeId) agyPlans.set(line.wakeId, line);
		if (line.kind === 'agy-launch-mark' && line.by === 'dispatching') agyDispatching.add(line.id);
		if (line.kind === 'agy-launch-mark' && line.by === 'seen') agySeen.add(line.id);
	}
	for (const wake of wakes) if (wake.switchId) resumes.set(wake.switchId, wake);
	return lines
		.filter((line) => line.kind === SWITCH)
		.map((logged) => {
			const proven = logged.route === 'inject' || (logged.route === 'in-place' && logged.state === 'done');
			const view: SwitchView = { ...logged, open: false, wakeId: null, appliedAt: proven ? logged.time : null };
			for (const step of steps.get(logged.id) ?? []) {
				if (step.agyStarted) view.agyStarted = step.agyStarted;
				if (step.requestId) view.requestId = step.requestId;
				if (step.state === 'abandoned') view.abandonedAt = step.time;
				if (step.state === 'resuming') view.resumingAt = step.time;
				if (step.state === 'done' && logged.client === 'agy') {
					view.appliedAt = step.time;
					view.agyFinishedAt = step.time;
				}
				if (step.state === 'done' && logged.route === 'in-place') view.appliedAt = step.time;
				if (step.state && logged.route === 'in-place') view.nativeFinishedAt = step.time;
				if (step.nativePair) view.nativePair = step.nativePair;
				if (step.nativeAt) view.nativeAt = step.nativeAt;
				if (step.state) view.state = step.state;
				if (step.error !== undefined) view.error = step.error;
				if (step.to) view.to = step.to;
				if (step.pane !== undefined) view.pane = step.pane;
				if (step.carriedEffort !== undefined) view.carriedEffort = step.carriedEffort;
				// Empty while a relaunch's hcom run is on its way.
				if (step.relaunchedName !== undefined) view.relaunchedName = step.relaunchedName || null;
				if (step.relaunchedName) view.appliedAt = step.time;
				if (step.holdPane !== undefined) view.holdPane = step.holdPane || undefined;
				if (step.untracked) view.untracked = true;
				if (step.ending) view.ending = step.ending;
				if (step.keptArgs) view.keptArgs = step.keptArgs;
				if (step.relaunchArgs && view.relaunch) view.relaunch = { ...view.relaunch, args: step.relaunchArgs };
			}
			const wake = resumes.get(logged.id);
			settleSwitch(view, wake);
			if (view.client === 'agy' && wake && view.open && view.state === 'stopped') {
				const plan = agyPlans.get(wake.id);
				if (plan && agySeen.has(plan.id)) view.state = 'agy-arrived';
				else if (plan && (!plan.tracksDispatch || agyDispatching.has(plan.id))) view.state = 'resuming';
			}
			return view;
		});
}

/** A stopped switch settles from its latest resume. This never writes another step. */
function settleSwitch(view: SwitchView, wake: WakeView | undefined): void {
	if (view.client !== 'agy' && wake && wake.outcome !== 'failed' && wake.outcome !== 'refused') view.appliedAt = wake.time;
	if (view.client === 'agy' && wake) view.wakeId = wake.id;
	if (view.client !== 'agy' && view.state === 'stopped' && wake) {
		view.wakeId = wake.id;
		if (wake.open) view.state = 'resuming';
		else if (wake.closed === 'succeeded') view.state = 'done';
		else {
			view.state = 'resume-failed';
			view.error =
				wake.outcome === 'failed'
					? wake.error
					: `接回沒有成功：${wake.closed ? RESUME_CLOSE_TEXT[wake.closed] : '結果不明'}${wake.closedReason ? `（${wake.closedReason}）` : ''}`;
		}
	}
	view.open = view.route === 'restart' && view.state !== 'done' && view.state !== 'refused' && view.state !== 'abandoned';
}

/** The controller's open model switch, or null. There is at most one: a switch continues it first. */
export function openSwitch(lines: readonly Line[], controllerId: string, now: number, waitMs: number): SwitchView | null {
	return switchesOf(lines, wakesOf(lines, now, waitMs)).findLast((view) => view.controllerId === controllerId && view.open) ?? null;
}

/** Every open model switch, one per session at most, oldest first. */
export function openSwitches(lines: readonly Line[], now: number, waitMs: number): SwitchView[] {
	return switchesOf(lines, wakesOf(lines, now, waitMs)).filter((view) => view.open);
}

/** Every model switch of one session, newest first, wherever it was asked for. */
export function readSwitches(lines: readonly Line[], sessionId: string, now: number, waitMs: number): SwitchView[] {
	return switchesOf(lines, wakesOf(lines, now, waitMs))
		.filter((view) => view.controllerId === sessionId)
		.reverse();
}

/** Show native settings from both boards without importing the peer's other conversation actions. */
export function withPeerNativeSwitches(lines: readonly Line[], peer: readonly Line[], sessionId: string): readonly Line[] {
	const ids = new Set([...lines, ...peer].flatMap((line) =>
		line.kind === SWITCH && line.controllerId === sessionId && line.route === 'in-place' ? [line.id] : []));
	const nativePeerLines = peer.filter((line) =>
		(line.kind === SWITCH && line.controllerId === sessionId && line.route === 'in-place') ||
		(line.kind === 'switch-step' && ids.has(line.switchId)));
	if (!nativePeerLines.length) return lines;
	// State transitions use append order. A recorded answer can carry the original question's timestamp.
	const merged: Line[] = [];
	let next = 0;
	for (const line of lines) {
		while (next < nativePeerLines.length && Date.parse(nativePeerLines[next].time) < Date.parse(line.time)) {
			merged.push(nativePeerLines[next++]);
		}
		merged.push(line);
	}
	return merged.concat(nativePeerLines.slice(next));
}

/** The switch with this ID as it stands now. */
export function switchView(lines: readonly Line[], switchId: string, now: number, waitMs: number): SwitchView | null {
	return switchesOf(lines, wakesOf(lines, now, waitMs)).find((view) => view.id === switchId) ?? null;
}
