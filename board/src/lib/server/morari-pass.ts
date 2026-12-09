// The Morari pass (ADR 0017): one secret the Morari assistant sends in a header to use the board on
// the user's behalf. The board keeps only its hash, in the state directory. It is made, disabled and
// replaced from the logged-in settings; each use writes when, what and how it ended (no content).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PassResult, PassStatus, PassUse } from '../board/morari-pass.ts';
import { withLock } from './devices.ts';

/** The request header the pass comes in. */
export const PASS_HEADER = 'x-morari-pass';
export const PASS_FILE = 'morari-pass.json';
const PREFIX = 'lat_pass_';

export type { PassResult, PassUse, PassStatus };

interface Stored {
	id: string;
	hash: string;
	createdAt: string;
	disabledAt: string | null;
	lastUse: PassUse | null;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const path = (stateDir: string) => join(stateDir, PASS_FILE);

function read(stateDir: string): Stored | null {
	let text: string;
	try {
		text = readFileSync(path(stateDir), 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
	const parsed = JSON.parse(text) as Stored | null;
	if (!parsed || typeof parsed.hash !== 'string' || typeof parsed.id !== 'string') throw new Error(`${PASS_FILE} has no pass`);
	return parsed;
}

function write(stateDir: string, stored: Stored): void {
	const file = path(stateDir);
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(stored, null, 2) + '\n', { mode: 0o600 });
	renameSync(temporary, file);
}

const statusOf = (stored: Stored | null): PassStatus =>
	stored
		? { state: stored.disabledAt ? 'disabled' : 'active', createdAt: stored.createdAt, disabledAt: stored.disabledAt, lastUse: stored.lastUse }
		: { state: 'none', createdAt: null, disabledAt: null, lastUse: null };

/** Throws when the file cannot be read. */
export const passStatus = (stateDir: string): PassStatus => statusOf(read(stateDir));

/** Make a new pass, which replaces the one before at once. Returns the pass itself: the only time
 *  it exists outside the caller's hands. */
export function createPass(stateDir: string, now: number): { pass: string; status: PassStatus } {
	return withLock(stateDir, () => {
		const pass = PREFIX + randomBytes(32).toString('base64url');
		const stored: Stored = { id: randomBytes(4).toString('hex'), hash: sha256(pass), createdAt: new Date(now).toISOString(), disabledAt: null, lastUse: null };
		write(stateDir, stored);
		return { pass, status: statusOf(stored) };
	});
}

/** Disable the pass: its next request is refused. Its last use stays to be seen. */
export function disablePass(stateDir: string, now: number): PassStatus {
	return withLock(stateDir, () => {
		const stored = read(stateDir);
		if (stored && !stored.disabledAt) {
			stored.disabledAt = new Date(now).toISOString();
			write(stateDir, stored);
		}
		return statusOf(stored);
	});
}

/** The id of the active pass this is, or null: a wrong, disabled or replaced one. Throws when the
 *  file cannot be read. */
export function checkPass(stateDir: string, pass: string): string | null {
	const stored = read(stateDir);
	if (!stored || stored.disabledAt || !pass) return null;
	const given = Buffer.from(sha256(pass), 'hex');
	const kept = Buffer.from(stored.hash, 'hex');
	return given.length === kept.length && timingSafeEqual(given, kept) ? stored.id : null;
}

/** Write down a use of the pass `id`. A pass replaced while its request ran keeps nothing of it:
 *  the settings show the current pass. */
export function notePassUse(stateDir: string, id: string, use: PassUse): void {
	withLock(stateDir, () => {
		const stored = read(stateDir);
		if (!stored || stored.id !== id) return;
		stored.lastUse = use;
		write(stateDir, stored);
	});
}
