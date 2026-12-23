// The controllers the board just sent a message to, or is resuming with one, taken to be at work
// until they are seen so (#1017): a client takes a moment to start its turn, a resumed one longer.
import { sessionsAtWork } from './launched-by.ts';
import { isClosed, type Sources } from './model.ts';

/** How long after a message went in: a turn that short may also be over between two reads. */
export const SENT_WAIT_MS = 15_000;

export interface SentWait {
	/** A message reached this controller's client, or its closed client is being resumed with one by the
	 *  wake `wakeId`. `since`: just before it was typed in, as its turn may start before that returns. */
	add(id: string, since: number, wakeId?: string): void;
	/** What became of that wake's message (`wake-message.ts`): it is in the conversation (`arrived`), or it
	 *  will not be, and is waited for no more. Whether this ended a wait. */
	told(id: string, wakeId: string, arrived: boolean): boolean;
	/** Drop those over by these sources, whose hcom and Herdr lists were both asked for at `listedAt` or
	 *  later: seen at work since the message, closed since, or waited for long enough. Returns the rest. */
	settle(from: Sources, listedAt: number): Set<string>;
	/** Those to look up now for a turn that came and went between two reads: listed by hcom and not at
	 *  work, by an hcom list asked for (at `listedAt`) after the message arrived; before that only its
	 *  conversation is looked at, by `wake-message.ts`. Each is given again only after a while, longer
	 *  each time. */
	toLookUp(from: Sources, listedAt: number): { id: string; name: string; since: number }[];
	/** Its turn is over; nothing when another message went to it after `since`. Whether it was waited for. */
	ended(id: string, since: number): boolean;
}

/** The first wait before the same message is looked up again, doubled up to the longest. */
const LOOK_AGAIN_MS = 2_000;
const LOOK_AGAIN_MAX_MS = 10_000;

/** `resumeWaitMs`: how long a resume may take from its start until its client is seen at work. A
 *  Codex reads its first message some 10 s after hcom lists it (#1007), more on a busy host, so
 *  being listed ends nothing. */
export function createSentWait(resumeWaitMs: number, now: () => number = Date.now): SentWait {
	const waiting = new Map<string, { at: number; since: number; wakeId?: string; arrivedAt: number | null; lookAt: number; gap: number }>();
	return {
		add: (id, since, wakeId) => void waiting.set(id, { at: now(), since, wakeId, arrivedAt: wakeId ? null : now(), lookAt: 0, gap: LOOK_AGAIN_MS }),
		told(id, wakeId, arrived) {
			const sent = waiting.get(id);
			if (sent?.wakeId !== wakeId) return false;
			if (!arrived) return waiting.delete(id);
			sent.arrivedAt ??= now();
			return false;
		},
		settle(from, listedAt) {
			const working = new Set(sessionsAtWork(from));
			const inHerdr = (id: string) => from.agents.some((agent) => agent.id === id && agent.inHerdr);
			for (const [id, { at, wakeId, arrivedAt }] of waiting) {
				const over = now() - at >= (wakeId ? resumeWaitMs : SENT_WAIT_MS);
				// Lists from before the message may still show the turn before it.
				const seen = listedAt > at && working.has(id);
				// A client being resumed is on no list yet; one that had its message and is gone has ended.
				const ended = arrivedAt !== null && listedAt > arrivedAt && isClosed(from, id) && !inHerdr(id);
				if (over || seen || ended) waiting.delete(id);
			}
			return new Set(waiting.keys());
		},
		toLookUp(from, listedAt) {
			const working = new Set(sessionsAtWork(from));
			return [...waiting].flatMap(([id, sent]) => {
				const name = from.hcomAgents?.find((agent) => agent.sessionId === id)?.name;
				if (!name || working.has(id) || sent.arrivedAt === null || listedAt <= sent.arrivedAt || now() < sent.lookAt) return [];
				sent.lookAt = now() + sent.gap;
				sent.gap = Math.min(sent.gap * 2, LOOK_AGAIN_MAX_MS);
				return [{ id, name, since: sent.since }];
			});
		},
		ended: (id, since) => waiting.get(id)?.since === since && waiting.delete(id)
	};
}
