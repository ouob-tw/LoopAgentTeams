// Pause records: one file per agent whose HCOM link the board paused (`hcom stop`) and has not
// resumed yet, `<session_id>.json` in the paused folder. LAT's stall watcher and reaper read the same
// files to leave a paused agent alone, so the format is shared: `session_id`, `hcom_name`, `client`,
// `pane` (its Herdr pane, or null) and `paused_at` (UTC ISO 8601). A record is the only way back to
// the agent's HCOM name, so the board removes one only when it knows the pause is over.
//
// 事件等待 (#764) is a second kind in the same folder and format, with `reason: "event-task"` and the
// event task's `task_id`: a 接回原主控 task's controller the board closed until its event. The
// watcher reads it as any pause. The board does not (#783): its controller is closed for its event
// task (`eventWaitOf` in `model.ts`), not a running one with its link paused. The reads' cleanup here (the session on its link again, its pane
// gone) leaves it alone, and so does closing the agent: only the event task removes it.
import { withLock, writeJson } from './state-file.ts';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { HerdrAgentList } from './agents.ts';
import type { BoardConfig } from './config.ts';
import type { AgentList, HcomAgent } from './hcom.ts';
import { paneExists } from './herdr.ts';
import { agyOperation } from './agy-plan.ts';
import { agyAbsent, agyHoldsSession } from './held-conversation.ts';
import { settleAgyInput, settleExitedAgyInputs } from './agy-input.ts';
import { stillRuns, type ProcessRun } from './untracked-stop.ts';

export interface PauseRecord {
	session_id: string;
	hcom_name: string;
	client: string;
	pane: string | null;
	paused_at: string;
	/** The board checking the stop, then the UTC time when it finished checking. Older records
	 *  have neither and use paused_at. */
	stop_check?: ProcessRun | string;
	/** Set on a 事件等待 record only. */
	reason?: typeof EVENT_TASK_REASON;
	task_id?: string;
	/** Set when the board was ending a client hcom has no PID for (`untracked-stop.ts`): a close of it
	 *  while paused makes the same checks, instead of closing its pane at once. */
	untracked?: true;
	/** The agy run whose communication the board stopped. */
	agy_process?: ProcessRun;
	/** Read watermark on a private agy pause fallback. */
	agy_observed_at?: number;
}

export const EVENT_TASK_REASON = 'event-task';

/** A 事件等待 record: removed by its event task alone. */
export const isEventWait = (record: PauseRecord | undefined): record is PauseRecord & { reason: typeof EVENT_TASK_REASON; task_id: string } =>
	record?.reason === EVENT_TASK_REASON && typeof record.task_id === 'string';

/** The records of links paused from the board: a 事件等待 record pauses none. */
export const ordinaryPauses = (records: Map<string, PauseRecord>): Map<string, PauseRecord> => new Map([...records].filter(([, record]) => !isEventWait(record)));

/** A session ID as a file name: nothing that leaves the folder. */
const safeId = (sessionId: string) => /^[\w-]+$/.test(sessionId);

function isRecord(value: unknown): value is PauseRecord {
	const record = value as Record<string, unknown> | null;
	return (
		typeof record?.session_id === 'string' &&
		typeof record.hcom_name === 'string' &&
		typeof record.client === 'string' &&
		(record.pane === null || typeof record.pane === 'string') &&
		typeof record.paused_at === 'string' &&
		!Number.isNaN(Date.parse(record.paused_at)) &&
		(record.stop_check === undefined ||
			(typeof record.stop_check === 'string' ? Number.isFinite(Date.parse(record.stop_check)) : isProcessRun(record.stop_check))) &&
		(record.reason === undefined || (record.reason === EVENT_TASK_REASON && typeof record.task_id === 'string'))
	);
}

function isProcessRun(value: unknown): value is ProcessRun {
	const run = value as Partial<ProcessRun> | null;
	return typeof run?.pid === 'number' && Number.isSafeInteger(run.pid) && run.pid > 0 &&
		typeof run.ticks === 'number' && Number.isSafeInteger(run.ticks) && run.ticks >= 0;
}

export function readPause(dir: string, sessionId: string): PauseRecord | undefined {
	if (!safeId(sessionId)) return;
	try {
		const record: unknown = JSON.parse(readFileSync(join(dir, `${sessionId}.json`), 'utf8'));
		if (isRecord(record) && record.session_id === sessionId) return record;
	} catch {
		// A missing or unreadable record is left out.
	}
}

/** Every readable record by session ID. One that cannot be read or lacks a field is left out, as the
 *  watcher does; a folder that does not exist holds none. */
export function readPauses(dir: string): Map<string, PauseRecord> {
	const records = new Map<string, PauseRecord>();
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return records;
	}
	for (const name of names) {
		if (!name.endsWith('.json')) continue;
		const record = readPause(dir, name.slice(0, -5));
		if (record) records.set(record.session_id, record);
	}
	return records;
}

/** Write the record whole: a temporary file renamed into place, so no reader sees half of it. */
export function writePause(dir: string, record: PauseRecord): void {
	if (!safeId(record.session_id)) throw new Error(`session ID ${record.session_id} 不能當檔名`);
	const file = join(dir, `${record.session_id}.json`);
	writeJson(file, record);
}

export function clearPause(dir: string, sessionId: string): void {
	if (safeId(sessionId)) rmSync(join(dir, `${sessionId}.json`), { force: true });
}

/** After an asynchronous check, do not change a pause that another request has replaced or ended. */
function samePause(current: PauseRecord | undefined, record: PauseRecord): boolean {
	return current?.paused_at === record.paused_at && current.reason === record.reason &&
		JSON.stringify(current.stop_check) === JSON.stringify(record.stop_check);
}

export function finishPauseCheck(dir: string, record: PauseRecord): void {
	if (samePause(readPause(dir, record.session_id), record)) {
		writePause(dir, { ...record, stop_check: new Date().toISOString() });
	}
}

/** Remove an ordinary pause record; a 事件等待 one stays. */
export function clearOrdinaryPause(dir: string, sessionId: string, expected?: PauseRecord): void {
	const current = readPause(dir, sessionId);
	if (!isEventWait(current) && (!expected || samePause(current, expected))) clearPause(dir, sessionId);
}

const agyFallbacks = (dir: string) => join(dir, 'agy-pause');

/** The watcher reads only the ordinary pause directory. Keep a potentially late stop's name and
 * native process in a separate file, including after a successful same-name reconnect. */
export function rememberAgyPause(dir: string, record: PauseRecord): void {
	const current = readPause(dir, record.session_id);
	if (isEventWait(current)) throw new Error('這段對話正在等待事件');
	writePause(agyFallbacks(dir), { ...record, stop_check: undefined, agy_observed_at: Date.now() });
}

function sameAgyRun(a: PauseRecord | undefined, b: PauseRecord): boolean {
	return !!a?.agy_process && a.agy_process.pid === b.agy_process?.pid && a.agy_process.ticks === b.agy_process?.ticks;
}

export function clearReconnectedAgyPause(dir: string, record: PauseRecord): void {
	withLock(dir, () => {
		if (!samePause(readPause(dir, record.session_id), record)) return;
		const fallback = readPause(agyFallbacks(dir), record.session_id);
		if (fallback && sameAgyRun(fallback, record))
			writePause(agyFallbacks(dir), { ...fallback, agy_observed_at: Date.now() });
		clearOrdinaryPause(dir, record.session_id, record);
	});
}

/** Use fresh evidence to project a dormant pause. The same lock protects both boards' writes. */
function projectAgyPause(dir: string, id: string, hcom: Extract<AgentList, { ok: true }>, herdr: Extract<HerdrAgentList, { ok: true }>, listedAt: number): boolean {
	return withLock(dir, () => {
		const pause = readPause(dir, id);
		const fallbackDir = agyFallbacks(dir);
		let fallback = readPause(fallbackDir, id);
		if (isEventWait(pause)) return !!fallback;
		if (pause?.client === 'agy' && typeof pause.stop_check === 'object' && pause.stop_check.pid !== process.pid && stillRuns(pause.stop_check)) return !!fallback;
		// Upgrade a legacy pause once we have a read that could have been used to clear it.
		if (!fallback && pause?.client === 'agy' && pause.agy_process && Date.parse(pause.paused_at) < listedAt) {
			if (!stillRuns(pause.agy_process)) return false;
			fallback = {
				...pause, stop_check: undefined,
				agy_observed_at: Date.parse(typeof pause.stop_check === 'string' ? pause.stop_check : pause.paused_at)
			};
			writePause(fallbackDir, fallback);
		}
		if (!fallback?.agy_process) return false;
		if (!stillRuns(fallback.agy_process)) {
			clearPause(fallbackDir, id);
			return false;
		}
		if (listedAt <= (fallback.agy_observed_at ?? Date.parse(fallback.paused_at))) return true;
		if (!agyHoldsSession(fallback.agy_process, id)) return true;
		const panes = herdr.agents.filter((agent) => agent.sessionId === id && agent.client === 'agy');
		const shown = panes.length === 1 ? panes[0] : undefined;
		const claims = hcom.agents.filter((agent) => agent.sessionId === id && agent.status !== 'inactive');
		const [link] = claims;
		const linked = shown && claims.length === 1 && isConnected(link) && (!link.tool || link.tool === 'antigravity') &&
			(link.pane === null || link.pane === shown.pane || link.pane === shown.agyMovedFrom);
		if (linked) {
			if (pause && sameAgyRun(pause, fallback)) {
				if (!settleAgyInput({ pausedDir: dir }, id, fallback.agy_process, 'pause', pause.hcom_name, listedAt)) return true;
				settleAgyInput({ pausedDir: dir }, id, fallback.agy_process, 'unpause', String(Date.parse(pause.paused_at)));
				clearOrdinaryPause(dir, id, pause);
			}
		} else if (shown && !claims.length && !hcom.agents.some((agent) => agent.name === fallback.hcom_name && agent.sessionId !== id && isConnected(agent))) {
			if (!settleAgyInput({ pausedDir: dir }, id, fallback.agy_process, 'pause', fallback.hcom_name, listedAt)) return true;
			if (!pause || (sameAgyRun(pause, fallback) && typeof pause.stop_check === 'object')) {
				const now = new Date().toISOString();
				writePause(dir, { ...fallback, pane: shown.pane, paused_at: pause?.paused_at ?? now, stop_check: now, agy_observed_at: undefined });
			}
		} else {
			return true;
		}
		writePause(fallbackDir, { ...fallback, agy_observed_at: listedAt });
		return true;
	});
}

/** hcom's statuses of an agent whose link works; `launching` and `inactive` are not one yet, or no
 *  longer (a Codex `!hcom start` registers, then fails to bind). */
const CONNECTED = new Set(['listening', 'active', 'blocked']);

export const isConnected = (agent: HcomAgent) => CONNECTED.has(agent.status ?? '');

/** The entry of hcom's list that has this session on its link again, under any name; a different
 *  session under the name it was paused with is someone else. */
export function linkedAgain(agents: HcomAgent[], sessionId: string): HcomAgent | undefined {
	return agents.find((agent) => agent.sessionId === sessionId && isConnected(agent));
}

/** A checked pause that survived settlement outranks an older list that still shows a link. */
export function pausedSessions(records: Map<string, PauseRecord>, hcom: AgentList): Set<string> {
	return new Set([...records].flatMap(([id, record]) =>
		typeof record.stop_check === 'string' || !(hcom.ok && linkedAgain(hcom.agents, id)) ? [id] : []));
}

/** A stale ordinary pause can be offered for recovery only with native and HCOM absence. */
export function pausedAgyEnded(config: BoardConfig, pause: PauseRecord, hcom: AgentList): boolean {
	if (pause.client !== 'agy' || isEventWait(pause) || !hcom.ok || typeof pause.stop_check === 'object') return false;
	if (pause.agy_process && stillRuns(pause.agy_process)) return false;
	if (hcom.agents.some((agent) => agent.sessionId === pause.session_id && agent.status !== 'inactive')) return false;
	return agyAbsent(config, pause.session_id);
}

export function pausedAgyRecovery(config: BoardConfig, pause: PauseRecord, hcom: AgentList): 'closed' | 'paused' {
	return pausedAgyEnded(config, pause, hcom) && !agyOperation(config, pause.session_id) ? 'closed' : 'paused';
}

/** Sessions with a pause under way: the board's reads leave their records alone meanwhile, since a
 *  record is written before `hcom stop`, while hcom still lists the agent on its link. */
export const pausing = new Set<string>();

/**
 * Settle the records against this read's lists, then return a view that can pick up later writes
 * without bringing back a record dismissed locally by preview. A session hcom lists on its
 * link again (resumed, from the board or by hand; not by `hcom start` in a process with no hooks,
 * `hookless` panes, which only listens by hand) is over, and so is one whose Herdr pane is gone
 * (asked of Herdr's pane list only when its agent list no longer has it). A list that cannot be read
 * ends nothing, nor does one asked for before the stop was checked (`listedAt`, real clock
 * milliseconds). A record that cannot be removed stays, to be tried
 * again at the next read. A 事件等待 record is never ended here: its controller is closed on purpose,
 * and is resumed by its event task, which removes it.
 */
export async function settlePauses(config: BoardConfig, hcom: AgentList, herdr: HerdrAgentList, listedAt: number, askHerdr = true, hookless: Set<string> = new Set()): Promise<() => Map<string, PauseRecord>> {
	if (!config.preview && askHerdr) settleExitedAgyInputs(config);
	const backups = readPauses(agyFallbacks(config.pausedDir));
	const dismissed = new Map<string, PauseRecord>();
	for (const record of readPauses(config.pausedDir).values()) {
		const id = record.session_id;
		if (isEventWait(record) || pausing.has(id)) continue;
		if (record.client === 'agy' && record.agy_process && hcom.ok && herdr.ok) {
			backups.delete(id);
			try {
				if (projectAgyPause(config.pausedDir, id, hcom, herdr, listedAt)) continue;
			} catch {
				continue;
			}
		}
		const check = record.stop_check;
		if (check && typeof check !== 'string') {
			// If the writer died (or the local write failed), start over with a fresh list. The list
			// in hand could have seen the agent before the interrupted stop took effect.
			if (!config.preview && (check.pid === process.pid || !stillRuns(check))) {
				try {
					finishPauseCheck(config.pausedDir, record);
				} catch {
					// Leave the pending check for the next read.
				}
			}
			continue;
		}
		if (!(Date.parse(check ?? record.paused_at) < listedAt)) continue;
		let over = hcom.ok && linkedAgain(hcom.agents, id) !== undefined && !(record.pane && hookless.has(record.pane));
		if (record.client === 'agy' && over && hcom.ok) {
			const links = hcom.agents.filter((agent) => agent.sessionId === id && isConnected(agent));
			const [link] = links;
			over = links.length === 1 && (!link.tool || link.tool === 'antigravity') && herdr.ok &&
				herdr.agents.some((agent) => agent.client === 'agy' && agent.sessionId === id && (link.pane === null || agent.pane === link.pane || agent.agyMovedFrom === link.pane));
		}
		if (!config.preview && record.client === 'agy' && record.agy_process && hcom.ok && herdr.ok) {
			const disconnected = !hcom.agents.some((agent) => agent.sessionId === id && agent.status !== 'inactive');
			if ((over || disconnected) && !settleAgyInput(config, id, record.agy_process, 'pause', record.hcom_name, listedAt)) over = false;
			if (over) settleAgyInput(config, id, record.agy_process, 'unpause', String(Date.parse(record.paused_at)));
		}
		if (!over && askHerdr && herdr.ok && record.pane && !herdr.agents.some((agent) => agent.sessionId === id || agent.pane === record.pane)) {
			const pane = await paneExists(config, record.pane);
			over = 'exists' in pane && !pane.exists && (record.client !== 'agy' || agyAbsent(config, id));
		}
		if (!over) continue;
		// The preview board (#1041) only stops showing it: the live board removes the record.
		if (config.preview) {
			dismissed.set(id, record);
			continue;
		}
		try {
			if (samePause(readPause(config.pausedDir, id), record)) clearPause(config.pausedDir, id);
		} catch {
			// Still paused as far as anyone reading the folder knows; the next read tries again.
		}
	}
	if (hcom.ok && herdr.ok) {
		for (const id of backups.keys()) {
			if (pausing.has(id)) continue;
			try {
				projectAgyPause(config.pausedDir, id, hcom, herdr, listedAt);
			} catch {
				// Keep the fallback for the next read.
			}
		}
	}
	return () => {
		const current = readPauses(config.pausedDir);
		for (const [id, record] of dismissed) {
			if (samePause(current.get(id), record)) current.delete(id);
		}
		return current;
	};
}
