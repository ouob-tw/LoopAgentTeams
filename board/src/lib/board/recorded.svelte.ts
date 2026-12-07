// Run conversations the page learned of from the board beyond the tasks' latest runs (#857): an old
// run a card fetched, or a session an address names. Each opens as a read-only agent page.
import { readRecorded } from './automation-actions.ts';
import type { AutomationTaskView } from './automation.ts';
import { findRecorded, type RecordedSession } from './run-sessions.ts';

class Recorded {
	found = $state<Record<string, RecordedSession>>({});
	/** Lookups under way, so an address seen twice asks once. */
	#asking = new Map<string, Promise<RecordedSession | null>>();

	/** The recorded conversation: in the tasks' latest runs, or one the board told of beyond them. */
	at(sessionId: string, tasks: readonly AutomationTaskView[]): RecordedSession | null {
		return findRecorded(sessionId, tasks) ?? this.found[sessionId] ?? null;
	}

	note(sessions: readonly RecordedSession[]): void {
		for (const session of sessions) if (!this.found[session.sessionId]) this.found[session.sessionId] = session;
	}

	/** Ask the board whether a run recorded this session; null when none did or it could not tell. */
	lookUp(sessionId: string): Promise<RecordedSession | null> {
		const known = this.found[sessionId];
		if (known) return Promise.resolve(known);
		let asking = this.#asking.get(sessionId);
		if (!asking) {
			asking = readRecorded(sessionId).then((answer) => {
				this.#asking.delete(sessionId);
				if (answer === null || answer === 'failed') return null;
				this.note([answer]);
				return answer;
			});
			this.#asking.set(sessionId, asking);
		}
		return asking;
	}
}

export const recorded = new Recorded();
