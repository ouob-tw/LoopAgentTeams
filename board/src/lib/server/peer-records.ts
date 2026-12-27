// What the other board of this host did (`LAT_BOARD_PEER_STATE_DIR`): the preview board and the live
// one act on the same agents, and each logs its own actions. Only the views count these lines; what
// settles, continues or repeats an action works from this board's own log alone, so that each action
// is finished by the board that started it.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { SwitchView } from '../board/models.ts';
import type { BoardConfig } from './config.ts';
import { startTicks } from './client-exit.ts';
import { readLaunches } from './launch-record.ts';
import { exceptionFields, log } from './log.ts';
import { openResumes } from './resume-record.ts';
import { appendSent, readPeerLines, SENT_LOG_FILE, type Line, type RestartMark } from './sent-log.ts';
import { openSwitches } from './switch-record.ts';
import { wakesOf } from './wake-record.ts';
import { stillRuns } from './untracked-stop.ts';
import { withLock } from './state-file.ts';

export function createPeerRecords(peerStateDir: string | null) {
	let last: readonly Line[] = [];
	let failed = false;
	return {
		/** The file to watch, so that what the other board just did is read in; null without one. */
		file: peerStateDir && join(peerStateDir, SENT_LOG_FILE),
		/** Its lines as of now; the last ones read while it cannot be read. */
		lines(): readonly Line[] {
			if (!peerStateDir) return last;
			try {
				last = readPeerLines(peerStateDir);
				failed = false;
			} catch (error) {
				// Once, not at every read of the board.
				if (!failed) log('WARNING', 'board.peer', 'peer_log_unreadable', exceptionFields(error));
				failed = true;
			}
			return last;
		}
	};
}

/** What the other board sent a controller's client, or is resuming it with: each is waited on to be
 *  at work here too (`sent-wait.ts`). `wakeId` and `arrived` are a resume's: null while its message
 *  is still out. */
export function peerSends(lines: readonly Line[], now: number, waitMs: number) {
	const sends: { id: string; controllerId: string; time: number; wakeId?: string; arrived: boolean | null }[] = [];
	for (const line of lines) {
		// Typed in: a message, or a wake of a client that was running.
		if ((line.kind === 'message' && line.ok) || (line.kind === 'wake' && line.outcome === 'sent')) {
			sends.push({ id: line.id, controllerId: line.controllerId, time: Date.parse(line.time), arrived: null });
		}
	}
	for (const wake of wakesOf(lines, now, waitMs)) {
		if (!wake.message) continue;
		const arrived = wake.message === 'waiting' ? null : wake.message === 'delivered';
		sends.push({ id: wake.id, controllerId: wake.controllerId, time: Date.parse(wake.time), wakeId: wake.id, arrived });
	}
	return sends;
}

/*
 * What the other board still has under way holds up the same here, for the launch wait
 * (`LAT_BOARD_LAUNCH_WAIT_SECONDS`) after its last line: the wait after which a board gives up on
 * its own resume or launch (`overdue`). An open record of its own has no other end, so one a board
 * left behind when it stopped would otherwise hold this one up for good; from then on this board's
 * own checks of what runs decide.
 */

/** The other board's open model or permission switches still under way. */
export function peerSwitches(lines: readonly Line[], now: number, waitMs: number): SwitchView[] {
	const open = openSwitches(lines, now, waitMs);
	if (!open.length) return open;
	const latest = new Map<string, number>();
	for (const line of lines) {
		const id = line.kind === 'switch' ? line.id : line.kind === 'switch-step' || line.kind === 'wake' ? line.switchId : null;
		if (id) latest.set(id, Math.max(latest.get(id) ?? 0, Date.parse(line.time)));
	}
	return open.filter((view) => view.client === 'agy' || now - latest.get(view.id)! < waitMs);
}

const busy = (doing: string) => `另一個看板正在${doing}，這裡沒有執行。請到那個看板查看，或稍後再試。`;

/** Tell the other board, in this board's own log, that a restart or an automation's resume is under
 *  way; call what is returned once it can start no further client. Nothing is written without
 *  another board. Throws when the start cannot be written: the action must not go on then. */
export function markUnderWay(config: BoardConfig, sessionId: string, op: RestartMark['op'], trackOwner = false, expiresAt?: string): (() => void) & { id?: string } {
	if (!config.peerStateDir && !trackOwner) return () => {};
	const owner = trackOwner ? { pid: process.pid, ticks: startTicks(process.pid).ticks } : undefined;
	const mark = { kind: 'restart-mark' as const, id: randomUUID(), sessionId, op, ...(owner && { owner }), ...(expiresAt && { expiresAt }) };
	appendSent(config.stateDir, { ...mark, time: new Date(config.now()).toISOString() });
	const finish = () => {
		try {
			appendSent(config.stateDir, { ...mark, time: new Date(config.now()).toISOString(), done: true });
		} catch (error) {
			// The other board then waits out the launch wait.
			log('WARNING', 'board.peer', 'restart_mark_unwritten', exceptionFields(error));
		}
	};
	return Object.assign(finish, { id: mark.id });
}

/** What the other board is restarting or resuming outside its wakes and switches. */
export function marked(lines: readonly Line[], sessionId: string, now: number, waitMs: number): RestartMark | null {
	const marks = lines.filter((line) => line.kind === 'restart-mark' && line.sessionId === sessionId) as RestartMark[];
	const done = new Set(marks.filter((mark) => mark.done).map((mark) => mark.id));
	return marks.find((mark) => !done.has(mark.id) && (!mark.expiresAt || now < Date.parse(mark.expiresAt)) && (
		mark.owner ? stillRuns(mark.owner) : now - Date.parse(mark.time) < waitMs
	)) ?? null;
}

/** Why nothing may wake, switch or restart this conversation now: what the other board is doing to
 *  it, or to the agent it is launching under this HCOM name; null when nothing. */
export function peerBusyReason(lines: readonly Line[], sessionId: string, hcomName: string | null, now: number, waitMs: number): string | null {
	if (peerSwitches(lines, now, waitMs).some((view) => view.controllerId === sessionId)) return busy('切換它的模型或權限');
	if (openResumes(lines, now, waitMs).some((wake) => wake.controllerId === sessionId && !wake.overdue)) return busy('喚醒它');
	const mark = marked(lines, sessionId, now, waitMs);
	if (mark) return busy(mark.op === 'terminal-input' ? '操作它的終端機' : mark.op === 'restart' ? '重新啟動它' : '喚醒它');
	const starting = hcomName && readLaunches(lines, now, waitMs).some((launch) => launch.state === 'starting' && launch.hcomName === hcomName && !launch.earlierSessions.includes(sessionId));
	return starting ? busy('啟動它') : null;
}

/** Serialize terminal writes by boards sharing the existing pause directory and activity logs. */
export function reserveTerminalInput(config: BoardConfig, sessionId: string, expiresAfterMs?: number): { release(): void } | { reason: string } {
	if (!config.peerStateDir) return { release() {} };
	try {
		return withLock(config.pausedDir, () => {
			const now = config.now();
			const reason = peerBusyReason(readPeerLines(config.peerStateDir!), sessionId, null, now, config.launchWaitMs);
			const expiresAt = expiresAfterMs ? new Date(now + expiresAfterMs).toISOString() : undefined;
			return reason ? { reason } : { release: markUnderWay(config, sessionId, 'terminal-input', true, expiresAt) };
		});
	} catch {
		return { reason: '無法確認另一個看板是否正在操作終端機，請稍後再試。' };
	}
}
