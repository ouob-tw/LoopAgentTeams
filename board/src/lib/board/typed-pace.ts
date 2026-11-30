// How far behind 直打's Backspaces may fall. A held one goes on as long as it is held, and what is
// queued would go on being typed after it is let go. So a Backspace that has waited `LATE_MS` is not
// sent any more (直打 pauses), and a request with typed input is kept as short as fits in
// `REQUEST_MS` by how long the last one took: the last Backspace goes in within about a second of
// its press. One command that is slow all of a sudden is not foreseen.
import type { KeyInput } from './screen.ts';

export const LATE_MS = 600;
export const REQUEST_MS = 400;
/** The most inputs a request with typed input carries. */
export const TYPED_MAX = 4;

/** How a request went: how many inputs it carried and how long its answer took. */
export interface Trip {
	sent: number;
	ms: number;
}

/** How many inputs the next request with typed input may carry. Twice the last at most, as what of
 *  its time was the connection's is not known; one while nothing is known. */
export function typedLimit(last: Trip | null): number {
	if (!last) return 1;
	const fits = Math.floor(last.sent * Math.min(2, REQUEST_MS / Math.max(1, last.ms)));
	return Math.min(TYPED_MAX, Math.max(1, fits));
}

/** Whether a typed Backspace in the queue has waited too long; `typed` has when each was typed. */
export function hasLate(queue: readonly KeyInput[], typed: { get(input: KeyInput): number | undefined }, now: number): boolean {
	return queue.some((input) => {
		const at = 'key' in input && input.key === 'backspace' ? typed.get(input) : undefined;
		return at !== undefined && now - at >= LATE_MS;
	});
}
