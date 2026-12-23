// What the other board of this host did (`LAT_BOARD_PEER_STATE_DIR`): the preview board and the live
// one act on the same agents, and each logs its own actions. Only the views count these lines; what
// settles, continues or repeats an action works from this board's own log alone, so that each action
// is finished by the board that started it.
import { join } from 'node:path';
import { exceptionFields, log } from './log.ts';
import { readPeerLines, SENT_LOG_FILE, type Line } from './sent-log.ts';
import { wakesOf } from './wake-record.ts';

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
