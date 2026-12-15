// What the sent log's lines come to: every wake, model switch, launch and entry as it stands, worked
// out from lines read once (`readLines`), the board's clock and the launch wait. Nothing here reads
// a file or runs a program, so the views can be checked against lines written by hand.
import type { AgentAction } from '../board/agent-actions.ts';
import { addCounts, type KeyCounts } from '../board/screen.ts';
import type { SentEntry } from '../board/answers.ts';
import type { Line } from './sent-log.ts';
import { launchesFor, LAUNCH } from './launch-record.ts';
import { SWITCH, switchesOf } from './switch-record.ts';
import { WAKE, wakesOf } from './wake-record.ts';

export { readLaunches } from './launch-record.ts';
export { openResume, openResumes, unplacedResumes } from './resume-record.ts';
export { openSwitch, openSwitches, readSwitches, switchView } from './switch-record.ts';
export { wakesOf } from './wake-record.ts';

export const marksOf = (lines: readonly Line[]) =>
	new Map(lines.filter((line) => line.kind === 'answer-state').map((mark) => [mark.answerId, mark]));

/** What was sent to one controller, newest first: a launch counts once it became this controller;
 *  of what was done to its session as an agent, only interrupts. */
export function readSent(lines: readonly Line[], controllerId: string, now: number, waitMs: number): SentEntry[] {
	const marks = marksOf(lines);
	const launchForController = launchesFor(lines, controllerId);
	const wakeViews = wakesOf(lines, now, waitMs);
	const wakes = new Map(wakeViews.map((wake) => [wake.id, wake]));
	const switches = new Map(switchesOf(lines, wakeViews).map((view) => [view.id, view]));
	const entries: SentEntry[] = [];
	for (const line of lines) {
		if (line.kind === LAUNCH) {
			const launch = launchForController(line);
			if (launch) entries.push(launch);
			continue;
		}
		if (line.kind === 'agent-action') {
			if (line.action === 'interrupt' && line.agentId === controllerId) entries.push(line);
			continue;
		}
		if (!('controllerId' in line)) continue;
		if (line.controllerId !== controllerId) continue;
		if (line.kind === WAKE) entries.push(wakes.get(line.id)!);
		else if (line.kind === SWITCH) entries.push(switches.get(line.id)!);
		else if (line.kind === 'message') entries.push(line);
		else if (line.kind === 'answer') {
			const { questionsPath: _, ...answer } = line;
			const mark = marks.get(line.id);
			const state = mark?.state ?? 'waiting';
			entries.push({ ...answer, state, settledAt: state === 'waiting' ? null : mark!.time });
		}
	}
	return entries.reverse();
}

/** How far apart key presses from the 終端分頁 may be and still show as one entry. */
export const KEYS_MERGE_MS = 5_000;

/** What was done to one agent of the Herdr 分頁, newest first. Key presses from the 終端分頁 that
 *  were all typed in, each within `KEYS_MERGE_MS` of the one before with nothing else done to the
 *  agent between, show as one entry at the time of the last, with the kinds and counts added up. */
export function readAgentActions(lines: readonly Line[], agentId: string): AgentAction[] {
	const actions: AgentAction[] = [];
	const merges = (entry: AgentAction | undefined): entry is AgentAction & { keys: KeyCounts } => entry?.action === 'keys' && entry.ok && !!entry.keys;
	for (const line of lines) {
		if (line.kind !== 'agent-action' || line.agentId !== agentId) continue;
		const last = actions.at(-1);
		if (merges(last) && merges(line) && Date.parse(line.time) - Date.parse(last.time) <= KEYS_MERGE_MS) {
			actions[actions.length - 1] = { ...line, id: last.id, keys: addCounts(last.keys, line.keys) };
		} else actions.push(line);
	}
	return actions.reverse();
}
