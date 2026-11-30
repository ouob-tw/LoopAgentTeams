// How far behind 直打's Backspaces may fall. A held one goes on as long as it is held, and what is
// queued would go on being typed after it is let go. So a Backspace that has waited `LATE_MS` is not
// sent any more (直打 pauses), and a request with typed input carries no more than is typed within
// `REQUEST_MS` of its leaving, as the last one went: the last Backspace goes in within about a second
// of its press. The connection's time is the same for any number of inputs, so it is told apart from
// what typing takes, which the server says; half of it is taken to be the way there. A connection
// that is slow all of a sudden is not foreseen. Commands that are: after `STOP_MS` of typing the
// server starts no further input.
import { MAX_TEXT, type KeyInput } from './screen.ts';

export const LATE_MS = 600;
export const REQUEST_MS = 400;
/** The least that keeps a held Backspace (one each 52 ms) going with 300 ms of connection and 20 ms
 *  an input. */
export const TYPED_MAX = 9;
export const STOP_MS = 500;
/** How long anything typed may go without its answer before 直打 pauses: ten times the 300 ms of
 *  connection above, so a slow moment is not a stall, and short enough that little is typed unseen. */
export const STALL_MS = 3_000;

/** How a request went: how many inputs it carried, how long its answer took, and how much of that
 *  was typing; null when the server did not say. */
export interface Trip {
	sent: number;
	ms: number;
	typingMs: number | null;
}

/** How many inputs the next request with typed input may carry; one while nothing is known. */
export function typedLimit(last: Trip | null): number {
	if (!last || last.typingMs === null) return 1;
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

/** Whether a typed Backspace in the queue has waited too long; `typed` has when each was typed. */
export function hasLate(queue: readonly KeyInput[], typed: { get(input: KeyInput): number | undefined }, now: number): boolean {
	return queue.some((input) => {
		const at = 'key' in input && input.key === 'backspace' ? typed.get(input) : undefined;
		return at !== undefined && now - at >= LATE_MS;
	});
}

/** Whether anything typed among `pending`, under way or queued, has gone too long without its answer. */
export function hasStalled(pending: readonly KeyInput[], typed: { get(input: KeyInput): number | undefined }, now: number): boolean {
	return pending.some((input) => now - (typed.get(input) ?? now) >= STALL_MS);
}
