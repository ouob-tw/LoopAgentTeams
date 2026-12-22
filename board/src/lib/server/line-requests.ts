// The requests the LINE agent pass sent to change something (ADR 0018), by the request ID each came
// with: the board runs one ID once. A line is written when a request is taken, with what it asked
// and whether it carried the owner's consent mark, and another with how it ended; a second request
// with the same ID is answered from those lines and runs nothing, also after a restart. One whose
// end was never written (the board stopped meanwhile) stays `unknown`: it may or may not have run,
// and is not run again.
//
// The board is the only writer. Lines older than 30 days are dropped when the file is first read.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureStateDir, writeAtomic } from './state-file.ts';

export const LINE_REQUESTS_FILE = 'line-agent-requests.jsonl';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** `running`: taken, not ended yet. `done`: ended, with the status and body it was answered.
 *  `unknown`: taken before the board last started, and never ended. */
export type LineRequestState = 'running' | 'done' | 'unknown';

export interface LineRequest {
	id: string;
	/** `METHOD /route/id`. */
	action: string;
	/** When it was taken. */
	time: string;
	/** A hash of the action and body: the same ID with another is a different request. */
	hash: string;
	/** Whether it carried the owner's consent mark. */
	ownerConsent: boolean;
	/** The body as sent. */
	request: unknown;
	state: LineRequestState;
	endedAt: string | null;
	/** The HTTP status and JSON body it was answered; null until it ended. */
	status: number | null;
	body: unknown;
}

type Start = { kind: 'start' } & Pick<LineRequest, 'id' | 'action' | 'time' | 'hash' | 'ownerConsent' | 'request'>;
type End = { kind: 'end'; id: string; time: string; status: number; body: unknown };

const loaded = new Map<string, Map<string, LineRequest>>();
/** The state directories whose file may end with a line cut short: the next line starts on a new
 *  one, or it would be joined to the fragment and lost at the next start. */
const ragged = new Set<string>();
const path = (stateDir: string) => join(stateDir, LINE_REQUESTS_FILE);

/** The same value with every object's keys in order, so two bodies that say the same hash alike. */
function ordered(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(ordered);
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered((value as Record<string, unknown>)[key])]));
}

export const requestHash = (action: string, body: unknown): string =>
	createHash('sha256').update(`${action}\n${JSON.stringify(ordered(body))}`).digest('hex');

/** The requests of this state directory, read from the file the first time. Throws when the file
 *  cannot be read: nothing may run under an ID the board cannot look up. */
function requests(stateDir: string, now: number): Map<string, LineRequest> {
	const known = loaded.get(stateDir);
	if (known) return known;
	let text = '';
	try {
		text = readFileSync(path(stateDir), 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	if (text && !text.endsWith('\n')) ragged.add(stateDir);
	const found = new Map<string, LineRequest>();
	const rows: { raw: string; id: string | null; time: number }[] = [];
	for (const raw of text.split('\n')) {
		if (!raw.trim()) continue;
		let line: Start | End | null = null;
		try {
			line = JSON.parse(raw);
		} catch {
			// One cut short by a failed write: its request, if it was a start, never ran.
		}
		const id = line && typeof line.id === 'string' ? line.id : null;
		rows.push({ raw, id, time: line ? Date.parse(line.time) : NaN });
		if (!line || !id) continue;
		if (line.kind === 'start') {
			// Taken by a board that has stopped since: unknown until an end line says otherwise.
			found.set(id, { ...line, state: 'unknown', endedAt: null, status: null, body: null });
		} else if (line.kind === 'end') {
			const request = found.get(id);
			if (request) Object.assign(request, { state: 'done', endedAt: line.time, status: line.status, body: line.body });
		}
	}
	const old = new Set([...found.values()].filter((request) => now - Date.parse(request.endedAt ?? request.time) > RETENTION_MS).map((request) => request.id));
	if (old.size) {
		for (const id of old) found.delete(id);
		try {
			writeAtomic(path(stateDir), rows.filter((row) => row.id === null || !old.has(row.id)).map((row) => row.raw + '\n').join(''));
			ragged.delete(stateDir);
		} catch {
			// The file stays whole until the next start; what is read from it is the same.
		}
	}
	loaded.set(stateDir, found);
	return found;
}

function append(stateDir: string, line: Start | End): void {
	ensureStateDir(stateDir);
	// A request's text may hold what the sent log holds: only the board's user reads it.
	const lead = ragged.has(stateDir) ? '\n' : '';
	// A write that fails may have left part of the line behind.
	ragged.add(stateDir);
	appendFileSync(path(stateDir), lead + JSON.stringify(line) + '\n', { mode: 0o600 });
	ragged.delete(stateDir);
}

/** Take a request under its ID: `fresh` when no request had it, and it is written down before
 *  anything runs; else the request that has it, which is not run again. Throws when the record
 *  cannot be read or written: then nothing may run. */
export function takeRequest(
	stateDir: string,
	now: number,
	asked: Pick<LineRequest, 'id' | 'action' | 'hash' | 'ownerConsent' | 'request'>
): { fresh: true } | { fresh: false; request: LineRequest } {
	const known = requests(stateDir, now);
	const request = known.get(asked.id);
	if (request) return { fresh: false, request };
	const start: Start = { kind: 'start', ...asked, time: new Date(now).toISOString() };
	append(stateDir, start);
	const { kind: _kind, ...kept } = start;
	known.set(asked.id, { ...kept, state: 'running', endedAt: null, status: null, body: null });
	return { fresh: true };
}

/** Write down how a taken request ended. Throws when the line cannot be written; what this board
 *  answers for the ID is right either way, until it restarts. */
export function endRequest(stateDir: string, now: number, id: string, status: number, body: unknown): void {
	const request = loaded.get(stateDir)?.get(id);
	const time = new Date(now).toISOString();
	if (request) Object.assign(request, { state: 'done', endedAt: time, status, body });
	append(stateDir, { kind: 'end', id, time, status, body });
}

/** The request with this ID, or null. Throws when the record cannot be read. */
export const findRequest = (stateDir: string, now: number, id: string): LineRequest | null => requests(stateDir, now).get(id) ?? null;
