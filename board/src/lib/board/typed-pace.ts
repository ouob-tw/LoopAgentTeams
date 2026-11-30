// How far behind 直打's Backspaces may fall. A held one goes on as long as it is held, and what is
// queued would go on being typed after it is let go. So a Backspace that has waited `LATE_MS` is not
// sent any more (直打 pauses), and a request with typed input carries no more than is typed within
// `REQUEST_MS` of its leaving, as the last one went: the last Backspace goes in within about a second
// of its press. The connection's time is the same for any number of inputs, so it is told apart from
// what typing takes, which the server says; half of it is taken to be the way there. A connection
// that is slow all of a sudden is not foreseen. Commands that are: after `STOP_MS` of typing the
// server starts no further input. What a slow connection brings too late is not started either: a
// request says until when each input may be, in the server's clock (`typingLimits`). Without
// that clock a request carries one input, which has no such time.
import { MAX_TEXT, type KeyInput, type TypingLimits } from './screen.ts';
import type { ServerClock } from './server-clock.ts';

export const LATE_MS = 600;
export const REQUEST_MS = 400;
/** The least that keeps a held Backspace (one each 52 ms) going with 300 ms of connection and 20 ms
 *  an input. */
export const TYPED_MAX = 9;
export const STOP_MS = 500;
/** How long anything typed may go without its answer before 直打 pauses: ten times the 300 ms of
 *  connection above, so a slow moment is not a stall, and short enough that little is typed unseen. */
export const STALL_MS = 3_000;
/** How long after it was typed a Backspace may still be started, and anything else: as long as a
 *  stall takes to show. */
export const START_MS = { backspace: 1_000, other: STALL_MS };

/** When each input was typed, by the page's clock. */
type Typed = { get(input: KeyInput): number | undefined };
const isBackspace = (input: KeyInput) => 'key' in input && input.key === 'backspace';

/** How a request went: how many inputs it carried, how long its answer took, and how much of that
 *  was typing; null when the server did not say. */
export interface Trip {
	sent: number;
	ms: number;
	typingMs: number | null;
}

/** How many inputs the next request with typed input may carry; one while nothing is known, the
 *  server's clock (`timed`) included. */
export function typedLimit(last: Trip | null, timed: boolean): number {
	if (!timed || !last || last.typingMs === null) return 1;
	const connection = Math.max(0, last.ms - last.typingMs);
	const fits = Math.floor((REQUEST_MS - connection / 2) / Math.max(1, last.typingMs / last.sent));
	return Math.min(TYPED_MAX, Math.max(1, fits));
}

/** Text waiting in the queue and the text typed after it, as one input, however much there is; null
 *  when they cannot be, as with a press. It counts as typed when the first was. */
export function joinTyped(last: KeyInput, input: KeyInput, typed: WeakMap<KeyInput, number>): KeyInput | null {
	const at = typed.get(last);
	if (at === undefined || !('text' in last) || !('text' in input) || last.text.length + input.text.length > MAX_TEXT) return null;
	const joined = { text: last.text + input.text };
	typed.set(joined, at);
	return joined;
}

/** Until when each input of a request may be started: a press at any time. Null while the server's clock is not known. */
export function typingLimits(inputs: readonly KeyInput[], typed: Typed, clock: ServerClock, now: number): TypingLimits | null {
	const ahead = clock.at(0, now);
	if (!ahead) return null;
	return {
		clock: ahead.clock,
		until: inputs.map((input) => {
			const at = typed.get(input);
			return at === undefined ? null : at + (isBackspace(input) ? START_MS.backspace : START_MS.other) + ahead.time;
		})
	};
}

/** Whether a typed Backspace in the queue has waited too long. */
export function hasLate(queue: readonly KeyInput[], typed: Typed, now: number): boolean {
	return queue.some((input) => {
		const at = isBackspace(input) ? typed.get(input) : undefined;
		return at !== undefined && now - at >= LATE_MS;
	});
}

/** Whether anything typed among `pending`, under way or queued, has gone too long without its answer. */
export function hasStalled(pending: readonly KeyInput[], typed: Typed, now: number): boolean {
	return pending.some((input) => now - (typed.get(input) ?? now) >= STALL_MS);
}
