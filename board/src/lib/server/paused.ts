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
import { listAgents, type AgentList, type HcomAgent } from './hcom.ts';
import { listHerdrAgents, paneExists } from './herdr.ts';
import { agyOperation } from './agy-plan.ts';
import { agyAbsent, agyHoldsSession, noClientHolds, pausedClientRun } from './held-conversation.ts';
import { agyPauseObserved, settleAgyInput, settleExitedAgyInputs } from './agy-input.ts';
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
	/** A native Claude or Codex process verified to hold this session at pause time. */
	client_process?: ProcessRun & { boot_id: string };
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

export type PauseLists = { hcom: AgentList; herdr: HerdrAgentList; listedAt: number };
type AgyPauseProjection = {
	pause?: PauseRecord;
	fallback?: PauseRecord;
	handled: boolean;
	stop?: { run: ProcessRun; name: string; listedAt: number; unpauseCycle?: string };
};

/** Decide which pause belongs in the roster from one paired read of the lists. */
function projectAgyPause(dir: string, id: string, pause: PauseRecord | undefined, fallback: PauseRecord | undefined,
	{ hcom, herdr, listedAt }: PauseLists): AgyPauseProjection {
	if (!hcom.ok || !herdr.ok || isEventWait(pause) || pausing.has(id) ||
		(pause?.client === 'agy' && typeof pause.stop_check === 'object' && pause.stop_check.pid !== process.pid && stillRuns(pause.stop_check)))
		return { pause, fallback, handled: !!fallback };
	// A legacy pause supplies the dormant record until the main board (or an action) writes it.
	if (!fallback && pause?.client === 'agy' && pause.agy_process && Date.parse(pause.paused_at) < listedAt && stillRuns(pause.agy_process)) {
		fallback = {
			...pause, stop_check: undefined,
			agy_observed_at: Date.parse(typeof pause.stop_check === 'string' ? pause.stop_check : pause.paused_at)
		};
	}
	const run = fallback?.agy_process;
	if (!fallback || !run) return { pause, fallback, handled: false };
	if (!stillRuns(run)) return { pause, handled: false };
	const unchanged = { pause, fallback, handled: true };
	if (listedAt <= (fallback.agy_observed_at ?? Date.parse(fallback.paused_at)) || !agyHoldsSession(run, id)) return unchanged;
	const panes = herdr.agents.filter((agent) => agent.sessionId === id && agent.client === 'agy');
	const shown = panes.length === 1 ? panes[0] : undefined;
	const claims = hcom.agents.filter((agent) => agent.client === 'agy' && agent.sessionId === id && agent.status !== 'inactive');
	const [link] = claims;
	const observed = { ...fallback, agy_observed_at: listedAt };
	if (shown && claims.length === 1 && isConnected(link) &&
		(link.pane === null || link.pane === shown.pane || link.pane === shown.agyMovedFrom)) {
		if (!pause || !sameAgyRun(pause, fallback)) return { ...unchanged, fallback: observed };
		const name = pause.hcom_name;
		if (!agyPauseObserved({ pausedDir: dir }, id, run, name, listedAt)) return unchanged;
		return { fallback: observed, handled: true, stop: { run, name, listedAt, unpauseCycle: String(Date.parse(pause.paused_at)) } };
	}
	const name = fallback.hcom_name;
	if (!shown || claims.length || hcom.agents.some((agent) => agent.name === name && agent.sessionId !== id && isConnected(agent)) ||
		!agyPauseObserved({ pausedDir: dir }, id, run, name, listedAt)) return unchanged;
	if (!pause || (sameAgyRun(pause, fallback) && typeof pause.stop_check === 'object')) {
		const now = new Date().toISOString();
		pause = { ...fallback, pane: shown.pane, paused_at: pause?.paused_at ?? now, stop_check: now, agy_observed_at: undefined };
	}
	return { pause, fallback: observed, handled: true, stop: { run, name, listedAt } };
}

/** Both boards use the same lock for a disk update. Recheck the stop claim before changing files. */
function applyAgyPause(dir: string, id: string, lists: PauseLists, expectedRun?: ProcessRun): AgyPauseProjection {
	return withLock(dir, () => {
		const pause = readPause(dir, id);
		const fallbackDir = agyFallbacks(dir);
		const fallback = readPause(fallbackDir, id);
		const savedRun = (pause ?? fallback)?.agy_process;
		if (expectedRun && savedRun && (savedRun.pid !== expectedRun.pid || savedRun.ticks !== expectedRun.ticks))
			return { handled: true };
		const next = projectAgyPause(dir, id, pause, fallback, lists);
		const stop = next.stop;
		if (stop && !settleAgyInput({ pausedDir: dir }, id, stop.run, 'pause', stop.name, stop.listedAt))
			return { pause, fallback, handled: true };
		if (stop?.unpauseCycle !== undefined)
			settleAgyInput({ pausedDir: dir }, id, stop.run, 'unpause', stop.unpauseCycle);
		// Preserve the recovery data before removing an ordinary pause after a reconnect.
		if (next.fallback !== fallback && next.fallback) writePause(fallbackDir, next.fallback);
		if (next.pause !== pause) {
			if (next.pause) writePause(dir, next.pause);
			else clearOrdinaryPause(dir, id, pause);
		}
		if (fallback && !next.fallback) clearPause(fallbackDir, id);
		return next;
	});
}

/** Resume and Restart from preview can need a durable pause even when the roster has a virtual one. */
export async function agyPauseForInput(config: BoardConfig, id: string, run: ProcessRun): Promise<PauseRecord | undefined> {
	if (!config.preview) return readPause(config.pausedDir, id);
	const listedAt = Date.now();
	const linked = listAgents(config);
	const [hcom, herdr] = await Promise.all([linked, listHerdrAgents(config, { began: listedAt, list: linked })]);
	if (!hcom.ok || !herdr.ok) return;
	try {
		const { pause, stop } = applyAgyPause(config.pausedDir, id, { hcom, herdr, listedAt }, run);
		if (pause && !isEventWait(pause) && (!pause.agy_process || stop)) return pause;
	} catch {
		// An action that needs recovery data can retry when the shared directory is writable.
	}
}

/** hcom's statuses of an agent whose link works; `launching` and `inactive` are not one yet, or no
 *  longer (a Codex `!hcom start` registers, then fails to bind). */
const CONNECTED = new Set(['listening', 'active', 'blocked']);

export const isConnected = (agent: HcomAgent) => CONNECTED.has(agent.status ?? '');

/** The entry of hcom's list that has this session on its link again, under any name; a different
 *  session under the name it was paused with is someone else. */
export function linkedAgain(agents: HcomAgent[], sessionId: string, agy = false): HcomAgent | undefined {
	return agents.find((agent) => (!agy || agent.client === 'agy') && agent.sessionId === sessionId && isConnected(agent));
}

/** A checked pause that survived settlement outranks an older list that still shows a link. */
export function pausedSessions(records: Map<string, PauseRecord>, hcom: AgentList): Set<string> {
	return new Set([...records].flatMap(([id, record]) =>
		typeof record.stop_check === 'string' || !(hcom.ok && linkedAgain(hcom.agents, id, record.client === 'agy')) ? [id] : []));
}

/** A stale ordinary pause can be offered for recovery only with native and HCOM absence. */
export function pausedAgyEnded(config: BoardConfig, pause: PauseRecord, hcom: AgentList): boolean {
	if (pause.client !== 'agy' || isEventWait(pause) || !hcom.ok || typeof pause.stop_check === 'object') return false;
	if (pause.agy_process && stillRuns(pause.agy_process)) return false;
	if (hcom.agents.some((agent) => agent.client === pause.client && agent.sessionId === pause.session_id && agent.status !== 'inactive')) return false;
	return agyAbsent(config, pause.session_id);
}

export function pausedAgyRecovery(config: BoardConfig, pause: PauseRecord, hcom: AgentList): 'closed' | 'paused' {
	return pausedAgyEnded(config, pause, hcom) && !agyOperation(config, pause.session_id) ? 'closed' : 'paused';
}

export function linuxBootId(): string | undefined {
	try {
		return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || undefined;
	} catch {
		return;
	}
}

export const supportsPauseExit = (client: string) => client === 'claude' || client === 'codex';

/** A paused link gives no current route. Read the pane's identity and verify its native holder
 *  immediately before terminal input, including for records that predate process capture. */
export async function pausedInputRefusal(config: BoardConfig, id: string, pane: string, pausedClient?: string): Promise<string | null> {
	const pause = readPause(config.pausedDir, id);
	const client = pausedClient ?? (isEventWait(pause) ? undefined : pause?.client);
	if (!client || !supportsPauseExit(client)) return null;
	const refused = '無法確認原本的對話仍在這個 Herdr 窗格，沒有輸入。';
	const herdr = await listHerdrAgents(config);
	if (!herdr.ok) return refused;
	const occupants = herdr.agents.filter((agent) => agent.pane === pane);
	if (occupants.length !== 1 || occupants[0].sessionId !== id || occupants[0].client !== client) return refused;
	const run = await pausedClientRun(config, { id, client }, pane);
	return run && !isEventWait(readPause(config.pausedDir, id)) ? null : refused;
}

/** Never fall back to a remembered HCOM name while there is still a pause on disk. */
export async function pausedLinkRefusal(config: BoardConfig, id: string, name: string): Promise<string | null> {
	const pause = readPause(config.pausedDir, id);
	if (!pause || isEventWait(pause) || !supportsPauseExit(pause.client)) return null;
	const began = Date.now();
	const list = await listAgents(config);
	const target = list.ok ? list.agents.find((agent) => agent.name === name && agent.client === pause.client && agent.sessionId === id && isConnected(agent)) : undefined;
	if (!target || typeof pause.stop_check === 'object' || Date.parse(pause.stop_check ?? pause.paused_at) >= began)
		return '無法確認這段暫停的對話已恢復 HCOM 連線，沒有送出。';
	const pane = target.pane ?? pause.pane;
	return pane ? pausedInputRefusal(config, id, pane, pause.client) : '無法確認暫停的對話在哪個窗格，沒有送出。';
}

function pausedClientProcessEnded(config: BoardConfig, pause: PauseRecord): boolean {
	const run = pause.client_process;
	return !!run && isProcessRun(run) && !!run.boot_id && run.boot_id === linuxBootId() && !stillRuns(run) &&
		noClientHolds(config, { id: pause.session_id, client: pause.client });
}

/** Require positive evidence of exit, then rule out a replacement run of the same conversation. */
export function pausedClientEnded(config: BoardConfig, pause: PauseRecord, lists: PauseLists | null): boolean {
	if (!supportsPauseExit(pause.client) || !lists?.hcom.ok || !lists.herdr.ok || isEventWait(pause) ||
		pausing.has(pause.session_id) || typeof pause.stop_check !== 'string' ||
		Date.parse(pause.stop_check) >= lists.listedAt) return false;
	const id = pause.session_id;
	return !lists.hcom.agents.some((agent) => agent.sessionId === id) &&
		!lists.herdr.agents.some((agent) => agent.sessionId === id) &&
		pausedClientProcessEnded(config, pause);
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
export async function settlePauses(config: BoardConfig, hcom: AgentList, herdr: HerdrAgentList, listedAt: number, askHerdr = true, hookless: Set<string> = new Set()): Promise<(lists?: PauseLists | null) => Map<string, PauseRecord>> {
	if (!config.preview && askHerdr) settleExitedAgyInputs(config);
	const dir = config.pausedDir;
	const lists = { hcom, herdr, listedAt };
	const backups = readPauses(agyFallbacks(dir));
	const dismissed = new Map<string, PauseRecord>();
	for (const record of readPauses(config.pausedDir).values()) {
		const id = record.session_id;
		if (isEventWait(record) || pausing.has(id)) continue;
		if (record.client === 'agy' && record.agy_process && hcom.ok && herdr.ok) {
			const fallback = backups.get(id);
			backups.delete(id);
			try {
				const next = config.preview ? projectAgyPause(dir, id, record, fallback, lists) : applyAgyPause(dir, id, lists);
				if (next.handled) continue;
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
					if (supportsPauseExit(record.client)) withLock(dir, () => finishPauseCheck(dir, record));
					else finishPauseCheck(dir, record);
				} catch {
					// Leave the pending check for the next read.
				}
			}
			continue;
		}
		if (!(Date.parse(check ?? record.paused_at) < listedAt)) continue;
		const linked = hcom.ok ? linkedAgain(hcom.agents, id, record.client === 'agy') : undefined;
		const pane = record.client_process
			? (herdr.ok ? herdr.agents.find((agent) => agent.sessionId === id)?.pane : null) ?? linked?.pane ?? record.pane
			: record.pane;
		let over = linked !== undefined && !(pane && hookless.has(pane));
		if (record.client === 'agy' && over && hcom.ok) {
			const links = hcom.agents.filter((agent) => agent.client === 'agy' && agent.sessionId === id && isConnected(agent));
			const [link] = links;
			over = links.length === 1 && herdr.ok &&
				herdr.agents.some((agent) => agent.client === 'agy' && agent.sessionId === id && (link.pane === null || agent.pane === link.pane || agent.agyMovedFrom === link.pane));
		}
		if (!config.preview && record.client === 'agy' && record.agy_process && hcom.ok && herdr.ok) {
			const disconnected = !hcom.agents.some((agent) => agent.client === 'agy' && agent.sessionId === id && agent.status !== 'inactive');
			if ((over || disconnected) && !settleAgyInput(config, id, record.agy_process, 'pause', record.hcom_name, listedAt)) over = false;
			if (over) settleAgyInput(config, id, record.agy_process, 'unpause', String(Date.parse(record.paused_at)));
		}
		if (!over && askHerdr && herdr.ok && record.pane && !herdr.agents.some((agent) => agent.sessionId === id || agent.pane === record.pane)) {
			const pane = await paneExists(config, record.pane);
			over = 'exists' in pane && !pane.exists && (record.client !== 'agy' || agyAbsent(config, id)) &&
				(!record.client_process || pausedClientProcessEnded(config, record));
		}
		if (!over) continue;
		// The preview board (#1041) only stops showing it: the live board removes the record.
		if (config.preview) {
			dismissed.set(id, record);
			continue;
		}
		try {
			if (supportsPauseExit(record.client)) withLock(dir, () => clearOrdinaryPause(dir, id, record));
			else if (samePause(readPause(dir, id), record)) clearPause(dir, id);
		} catch {
			// Still paused as far as anyone reading the folder knows; the next read tries again.
		}
	}
	if (!config.preview && hcom.ok && herdr.ok) {
		for (const id of backups.keys()) {
			if (pausing.has(id)) continue;
			try {
				applyAgyPause(dir, id, lists);
			} catch {
				// Keep the fallback for the next read.
			}
		}
	}
	return (observation = lists) => {
		const current = readPauses(dir);
		if (config.preview && observation?.hcom.ok && observation.herdr.ok) {
			const fallbacks = readPauses(agyFallbacks(dir));
			const ids = new Set([...fallbacks.keys(), ...[...current.values()]
				.filter((record) => record.client === 'agy' && record.agy_process).map((record) => record.session_id)]);
			for (const id of ids) {
				const pause = current.get(id);
				const next = projectAgyPause(dir, id, pause, fallbacks.get(id), observation);
				if (next.pause) current.set(id, next.pause);
				else current.delete(id);
			}
		}
		for (const [id, record] of dismissed) {
			if (record.client === 'agy' && observation?.listedAt !== listedAt) continue;
			if (samePause(current.get(id), record)) current.delete(id);
		}
		return current;
	};
}
