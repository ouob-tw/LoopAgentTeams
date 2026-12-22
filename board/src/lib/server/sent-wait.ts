// The controllers the board just sent a message to, or is resuming with one, taken to be at work
// until they are seen so (#1017): a client takes a moment to start its turn, a resumed one longer.
import { sessionsAtWork } from './launched-by.ts';
import { isClosed, type Sources } from './model.ts';

/** How long after a message went in: a turn that short may also be over between two reads. */
const SENT_WAIT_MS = 15_000;

export interface SentWait {
	/** A message reached this controller's client, or (`resuming`) its closed client is being resumed with one. */
	add(id: string, resuming: boolean): void;
	/** It does not come with the message after all. Whether it was waited for. */
	drop(id: string): boolean;
	/** Drop those over by these sources, whose hcom and Herdr lists were both asked for at `listedAt` or
	 *  later: seen at work since the message, closed since, or waited for long enough. Returns the rest. */
	settle(from: Sources, listedAt: number): Set<string>;
}

/** `resumeWaitMs`: how long a resume may take from its start until its client is seen at work. A
 *  Codex reads its first message some 10 s after hcom lists it (#1007), more on a busy host, so
 *  being listed ends nothing. */
export function createSentWait(resumeWaitMs: number, now: () => number = Date.now): SentWait {
	const waiting = new Map<string, { at: number; resuming: boolean }>();
	return {
		add: (id, resuming) => void waiting.set(id, { at: now(), resuming }),
		drop: (id) => waiting.delete(id),
		settle(from, listedAt) {
			const working = new Set(sessionsAtWork(from));
			const inHerdr = (id: string) => from.agents.some((agent) => agent.id === id && agent.inHerdr);
			for (const [id, { at, resuming }] of waiting) {
				const over = now() - at >= (resuming ? resumeWaitMs : SENT_WAIT_MS);
				// Lists from before the message may still show the turn before it.
				const seen = listedAt > at && (working.has(id) || (!resuming && isClosed(from, id) && !inHerdr(id)));
				if (over || seen) waiting.delete(id);
			}
			return new Set(waiting.keys());
		}
	};
}
