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
	/** The board answered that it did not bring the agent back. */
	over?: true;
}

/** What is known of one agent's sends, oldest first, since it was last seen running. */
export interface Bringing {
	/** Browser clock milliseconds of the latest send. */
	at: number;
	attempts: Attempt[];
}

/** How many attempts are kept: an earlier one may be what shows up after a later one was refused. */
const ATTEMPTS_KEPT = 5;

/** With one more attempt; past the limit the oldest that is over goes first. */
export function withAttempt(before: Bringing | undefined, attempt: Attempt, now: number): Bringing {
	const attempts = [...(before?.attempts ?? []), attempt];
	if (attempts.length > ATTEMPTS_KEPT) attempts.splice(Math.max(0, attempts.findIndex((one) => one.over)), 1);
	return { at: now, attempts };
}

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

/** One agent's box as this browser keeps it, under a key of its own: a tab writes no other agent's.
 *  Files are kept only once sent to it while closed. */
export interface SavedBox extends Bringing {
	text: string;
	files: KeptFile[];
}
export const EMPTY_BOX: SavedBox = { text: '', files: [], at: 0, attempts: [] };

const isFile = (file: any): file is KeptFile => typeof file?.name === 'string' && typeof file.size === 'number' && typeof file.path === 'string';
const isAttempt = (one: any): one is Attempt => typeof one?.id === 'string' && typeof one.text === 'string' && Array.isArray(one.files) && one.files.every(isFile);

/** A saved box; its sends and files are left out once too old for a 接回, or not in that form. */
export function readBox(raw: string | null, now: number): SavedBox {
	try {
		const { text, files, at, attempts } = JSON.parse(raw ?? '{}');
		const box = { ...EMPTY_BOX, text: typeof text === 'string' ? text : '' };
		const usable = typeof at === 'number' && now - at < CLOSED_KEEP_MS && Array.isArray(attempts) && attempts.every(isAttempt) && Array.isArray(files) && files.every(isFile);
		return usable ? { ...box, files, at, attempts } : box;
	} catch {
		return EMPTY_BOX;
	}
}

/** How a box is saved; null when it holds nothing. */
export const writeBox = ({ text, files, at, attempts }: SavedBox): string | null =>
	text || files.length || attempts.length ? JSON.stringify({ text, ...(files.length || attempts.length ? { files, at, attempts } : {}) }) : null;

/** This tab's box after another tab saved `theirs` over `seen`, the one both had: what this tab
 *  changed since stays, everything else is theirs, so nothing cleared there comes back. */
export function mergeBox(mine: SavedBox, seen: SavedBox, theirs: SavedBox): SavedBox {
	const has = (files: KeptFile[], file: KeptFile) => files.some((one) => one.path === file.path);
	const knows = (attempts: Attempt[], attempt: Attempt) => attempts.some((one) => one.id === attempt.id);
	return {
		text: mine.text === seen.text ? theirs.text : mine.text,
		files: [
			...theirs.files.filter((file) => !has(seen.files, file) || has(mine.files, file)),
			...mine.files.filter((file) => !has(seen.files, file) && !has(theirs.files, file))
		],
		at: Math.max(mine.at, theirs.at),
		attempts: [...theirs.attempts, ...mine.attempts.filter((one) => !knows(seen.attempts, one) && !knows(theirs.attempts, one))]
	};
}
