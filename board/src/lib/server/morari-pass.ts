// The Morari pass (ADR 0017): one secret the Morari assistant sends in a header to use the board on
// the user's behalf. The board keeps only its hash, in the state directory. It is made, disabled and
// replaced from the logged-in settings; each use writes when, what and how it ended (no content).
//
// The LINE agent pass (ADR 0018) is a second pass kept the same way in a file and header of its
// own, so making, disabling or replacing either leaves the other as it was. What each may do is
// not here: pass-rules.ts and line-pass-rules.ts.
import { withLock, writeJson } from './state-file.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PassResult, PassStatus, PassUse } from '../board/morari-pass.ts';

/** One of the board's passes: the request header it comes in, the file that keeps its hash, and
 *  what a pass of this kind starts with. */
export interface PassKind {
	header: string;
	file: string;
	prefix: string;
}
export const MORARI_PASS: PassKind = { header: 'x-morari-pass', file: 'morari-pass.json', prefix: 'lat_pass_' };
export const LINE_PASS: PassKind = { header: 'x-line-agent-pass', file: 'line-agent-pass.json', prefix: 'lat_line_' };

/** The request header the Morari pass comes in. */
export const PASS_HEADER = MORARI_PASS.header;
export const PASS_FILE = MORARI_PASS.file;

export type { PassResult, PassUse, PassStatus };

interface Stored {
	id: string;
	hash: string;
	createdAt: string;
	disabledAt: string | null;
	lastUse: PassUse | null;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function read(stateDir: string, kind: PassKind): Stored | null {
	let text: string;
	try {
		text = readFileSync(join(stateDir, kind.file), 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
	const parsed = JSON.parse(text) as Stored | null;
	if (!parsed || typeof parsed.hash !== 'string' || typeof parsed.id !== 'string') throw new Error(`${kind.file} has no pass`);
	return parsed;
}

function write(stateDir: string, kind: PassKind, stored: Stored): void {
	writeJson(join(stateDir, kind.file), stored, 2);
}

const statusOf = (stored: Stored | null): PassStatus =>
	stored
		? { state: stored.disabledAt ? 'disabled' : 'active', createdAt: stored.createdAt, disabledAt: stored.disabledAt, lastUse: stored.lastUse }
		: { state: 'none', createdAt: null, disabledAt: null, lastUse: null };

/** Throws when the file cannot be read. */
export const passStatus = (stateDir: string, kind: PassKind = MORARI_PASS): PassStatus => statusOf(read(stateDir, kind));

/** Make a new pass, which replaces the one before at once. Returns the pass itself: the only time
 *  it exists outside the caller's hands. */
export function createPass(stateDir: string, now: number, kind: PassKind = MORARI_PASS): { pass: string; status: PassStatus } {
	return withLock(stateDir, () => {
		const pass = kind.prefix + randomBytes(32).toString('base64url');
		const stored: Stored = { id: randomBytes(4).toString('hex'), hash: sha256(pass), createdAt: new Date(now).toISOString(), disabledAt: null, lastUse: null };
		write(stateDir, kind, stored);
		return { pass, status: statusOf(stored) };
	});
}

/** Disable the pass: its next request is refused. Its last use stays to be seen. */
export function disablePass(stateDir: string, now: number, kind: PassKind = MORARI_PASS): PassStatus {
	return withLock(stateDir, () => {
		const stored = read(stateDir, kind);
		if (stored && !stored.disabledAt) {
			stored.disabledAt = new Date(now).toISOString();
			write(stateDir, kind, stored);
		}
		return statusOf(stored);
	});
}

/** The id of the active pass this is, or null: a wrong, disabled or replaced one. Throws when the
 *  file cannot be read. */
export function checkPass(stateDir: string, pass: string, kind: PassKind = MORARI_PASS): string | null {
	const stored = read(stateDir, kind);
	if (!stored || stored.disabledAt || !pass) return null;
	const given = Buffer.from(sha256(pass), 'hex');
	const kept = Buffer.from(stored.hash, 'hex');
	return given.length === kept.length && timingSafeEqual(given, kept) ? stored.id : null;
}

/** Write down a use of the pass `id`. A pass replaced while its request ran keeps nothing of it:
 *  the settings show the current pass. */
export function notePassUse(stateDir: string, id: string, use: PassUse, kind: PassKind = MORARI_PASS): void {
	withLock(stateDir, () => {
		const stored = read(stateDir, kind);
		if (!stored || stored.id !== id) return;
		stored.lastUse = use;
		write(stateDir, kind, stored);
	});
}
