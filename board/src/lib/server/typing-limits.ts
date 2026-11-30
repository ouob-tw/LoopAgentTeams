// Until when what 直打 typed may be started, checked right before each input. The times are this
// process's own clock (how long it has run), never the host's time of day, and go with an ID made
// at its start: those meant for another start's clock say nothing here, so none of it is started.
import { randomUUID } from 'node:crypto';
import type { ServerTimes, TypingLimits } from '../board/screen.ts';

const CLOCK: string = randomUUID();

/** What an answer says of the clock; made last, as the page takes `answered` for when it left. */
export const serverTimes = (arrived: number): ServerTimes => ({ id: CLOCK, arrived, answered: performance.now() });

export interface Limits {
	/** No further input is started once typing has taken this long; null for no such limit. */
	stopAfterMs: number | null;
	until: TypingLimits | null;
}

/** Why input `index` is not to be started now, after `typingMs` of typing the ones before it; null when it is. */
export function heldBack(index: number, typingMs: number, now: number, { stopAfterMs, until }: Limits, clock = CLOCK): 'slow' | 'late' | null {
	if (stopAfterMs !== null && index && typingMs >= stopAfterMs) return 'slow';
	const last = until?.until[index] ?? null;
	return last !== null && (until!.clock !== clock || now > last) ? 'late' : null;
}
