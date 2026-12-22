// A message sent to a closed agent (#1007) stays in the box, text and files, until the board's
// record shows what became of it: each attempt has an ID of the page's own, the server's wake entry
// carries it, and only the entry of a resume that succeeded, the newest of its session, clears the
// box, and only while what is in it is what went with that attempt. Kept across a reload; an answer
// that never came, a resume given up as failed and one that shows up late all end the same way.
import { CLOSED_KEEP_MS } from './closed-agents.ts';
import type { SentEntry } from './answers.ts';

export interface KeptFile {
	name: string;
	size: number;
	/** Its full path on the board host. */
	path: string;
}

/** One send: the draft as typed and the files, not the message made of them. */
export interface Attempt {
	id: string;
	text: string;
	files: KeptFile[];
}

/** What is known of one agent's sends, oldest first, since it was last seen running. */
export interface Bringing {
	/** Browser clock milliseconds of the latest send. */
	at: number;
	attempts: Attempt[];
}

/** How many attempts are kept: an earlier one may be what shows up after a later one was refused. */
const ATTEMPTS_KEPT = 5;

export const withAttempt = (before: Bringing | undefined, attempt: Attempt, now: number): Bringing => ({
	at: now,
	attempts: [...(before?.attempts ?? []), attempt].slice(-ATTEMPTS_KEPT)
});

/** What the board's record of the session, newest first, says now that Herdr runs it: the attempt
 *  that brought it back; `waiting` while that is not settled; null when none of these did. */
export function broughtBack(entries: SentEntry[], { attempts }: Bringing): Attempt | 'waiting' | null {
	const newest = entries.find((entry) => entry.kind === 'wake' && entry.route === 'resume');
	const attempt = newest && attempts.find((one) => one.id === newest.id);
	if (!attempt || newest.kind !== 'wake') return null;
	return newest.closed === 'succeeded' ? attempt : newest.open ? 'waiting' : null;
}

/** Whether the box still holds just what went with the attempt. */
export const unedited = (attempt: Attempt, text: string, paths: (string | null)[]): boolean =>
	text === attempt.text && paths.length === attempt.files.length && attempt.files.every((file) => paths.includes(file.path));

export type SavedBringing = Record<string, Bringing & { files: KeptFile[] }>;

const isFile = (file: any): file is KeptFile => typeof file?.name === 'string' && typeof file.size === 'number' && typeof file.path === 'string';
const isAttempt = (one: any): one is Attempt => typeof one?.id === 'string' && typeof one.text === 'string' && Array.isArray(one.files) && one.files.every(isFile);

/** The saved sends with the files in each box then, without those too old for a 接回; whatever is
 *  not in that form is dropped. */
export function savedBringing(saved: string, now: number): SavedBringing {
	try {
		const all: Record<string, any> = JSON.parse(saved || '{}');
		return Object.fromEntries(
			Object.entries(all).filter(
				([, one]) => typeof one?.at === 'number' && now - one.at < CLOSED_KEEP_MS && Array.isArray(one.attempts) && one.attempts.every(isAttempt) && Array.isArray(one.files) && one.files.every(isFile)
			)
		);
	} catch {
		return {};
	}
}
