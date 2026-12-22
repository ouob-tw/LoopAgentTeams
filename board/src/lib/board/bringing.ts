// A message sent to a closed agent (#1007) stays in the box, text and files, until the board's
// record shows what became of it: each send has an ID of the page's own, which the server's wake entry
// carries. Only that entry, once it was delivered, clears the box, and only while what is in it is what
// went with that send. Kept across a reload; an answer that never came, a resume given up as failed
// and one that shows up late all end the same way.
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
	/** The user was told that nobody can tell whether it arrived: not waited for any more, only cleared
	 *  when a later read of the record says it did. */
	told?: true;
}

/** What the board's record of the session says of the send with this ID, now that Herdr runs it:
 *  delivered only once the conversation has it, or typed into the client, found running after all. */
export function outcomeOf(entries: SentEntry[], id: string): 'delivered' | 'waiting' | 'unknown' | 'not' {
	const entry = entries.find((one) => one.kind === 'wake' && one.id === id);
	if (entry?.kind !== 'wake') return 'not';
	if (entry.message === 'delivered' || (entry.route === 'inject' && entry.outcome === 'sent')) return 'delivered';
	return entry.message === 'waiting' || entry.message === 'unknown' ? entry.message : 'not';
}

/** Whether the box still holds just what went with the attempt. */
export const unedited = (attempt: Attempt, text: string, paths: (string | null)[]): boolean =>
	text === attempt.text && paths.length === attempt.files.length && attempt.files.every((file) => paths.includes(file.path));

/** One agent's box as this browser keeps it. Files are kept only once sent to it while closed. */
export interface SavedBox {
	text: string;
	files: KeptFile[];
	/** Browser clock milliseconds of the latest send to it while closed; 0 without one. */
	at: number;
	/** The send whose outcome is not known. */
	pending: Attempt | null;
}

const isFile = (file: any): file is KeptFile => typeof file?.name === 'string' && typeof file.size === 'number' && typeof file.path === 'string';
const isAttempt = (one: any): one is Attempt => typeof one?.id === 'string' && typeof one.text === 'string' && Array.isArray(one.files) && one.files.every(isFile);

/** A saved box; its send and files are left out once too old for a 接回, or not in that form. */
export function readBox(raw: string | null, now: number): SavedBox {
	const empty = { text: '', files: [], at: 0, pending: null };
	try {
		const { text, files, at, pending } = JSON.parse(raw || '{}');
		const box = { ...empty, text: typeof text === 'string' ? text : '' };
		const usable = typeof at === 'number' && now - at < CLOSED_KEEP_MS && Array.isArray(files) && files.every(isFile);
		return usable ? { ...box, files, at, pending: isAttempt(pending) ? pending : null } : box;
	} catch {
		return empty;
	}
}

/** How a box is saved; null when it holds nothing. */
export const writeBox = ({ text, files, at, pending }: SavedBox): string | null =>
	text || files.length || pending ? JSON.stringify({ text, ...(at ? { files, at, pending } : {}) }) : null;
