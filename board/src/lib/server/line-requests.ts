// The requests the LINE agent pass sent to change something (ADR 0018), by the request ID each came
// with: the board runs one ID once. A line is written when a request is taken, with what it asked
// and whether it carried the owner's consent mark, and another with how it ended; a second request
// with the same ID is answered from those lines and runs nothing, also after a restart. One whose
// end was never written (the board stopped meanwhile) stays `unknown`: it may or may not have run,
// and is not run again.
//
// The board is the only writer. A request older than 30 days keeps only that its ID was used, with
// its route, times, status, hash and consent mark (`used` line: no request, no body): it is
// `expired`, and still never run again. That is looked at when the file is first read and every hour
// the board runs.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureStateDir, writeAtomic } from './state-file.ts';

export const LINE_REQUESTS_FILE = 'line-agent-requests.jsonl';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** `running`: taken, not ended yet. `done`: ended, with the status and body it was answered.
 *  `unknown`: taken before the board last started, and never ended. `expired`: taken more than 30
 *  days ago; what it asked and was answered is no longer kept, only its status. */
export type LineRequestState = 'running' | 'done' | 'unknown' | 'expired';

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
/** All that is kept of a request past its 30 days. */
type Used = { kind: 'used' } & Pick<LineRequest, 'id' | 'action' | 'time' | 'hash' | 'ownerConsent' | 'endedAt' | 'status'>;

const loaded = new Map<string, Map<string, LineRequest>>();
/** The state directories whose file may end with a line cut short: the next line starts on a new
 *  one, or it would be joined to the fragment and lost at the next start. */
const ragged = new Set<string>();
/** When each state directory's requests were last looked through for those past their 30 days. */
const sweptAt = new Map<string, number>();
const SWEEP_EVERY_MS = 60 * 60 * 1000;
/** The state directories whose file still holds what was expired here: the write failed. */
const unwritten = new Set<string>();
const path = (stateDir: string) => join(stateDir, LINE_REQUESTS_FILE);

/** The same value with every object's keys in order, so two bodies that say the same hash alike. */
function ordered(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(ordered);
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered((value as Record<string, unknown>)[key])]));
}

export const requestHash = (action: string, body: unknown): string =>
	createHash('sha256').update(`${action}\n${JSON.stringify(ordered(body))}`).digest('hex');

/** The lines that hold a request as it is now. */
function linesOf(request: LineRequest): (Start | End | Used)[] {
	const { id, action, time, hash, ownerConsent, endedAt, status } = request;
	if (request.state === 'expired') return [{ kind: 'used', id, action, time, hash, ownerConsent, endedAt, status }];
	const start: Start = { kind: 'start', id, action, time, hash, ownerConsent, request: request.request };
	return request.state === 'done' ? [start, { kind: 'end', id, time: endedAt!, status: status!, body: request.body }] : [start];
}

/** Read the file into requests. Throws when it cannot be read. */
function read(stateDir: string): Map<string, LineRequest> {
	let text = '';
	try {
		text = readFileSync(path(stateDir), 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	if (text && !text.endsWith('\n')) ragged.add(stateDir);
	const found = new Map<string, LineRequest>();
	for (const raw of text.split('\n')) {
		if (!raw.trim()) continue;
		let line: Start | End | Used | null = null;
		try {
			line = JSON.parse(raw);
		} catch {
			// One cut short by a failed write: its request, if it was a start, never ran.
		}
		if (!line || typeof line.id !== 'string') continue;
		if (line.kind === 'start') {
			// Taken by a board that has stopped since: unknown until an end line says otherwise.
			const { kind: _kind, ...kept } = line;
			found.set(line.id, { ...kept, state: 'unknown', endedAt: null, status: null, body: null });
		} else if (line.kind === 'end') {
			const request = found.get(line.id);
			if (request && request.state !== 'expired') Object.assign(request, { state: 'done', endedAt: line.time, status: line.status, body: line.body });
		} else if (line.kind === 'used') {
			const { kind: _kind, ...kept } = line;
			found.set(line.id, { ...kept, state: 'expired', request: null, body: null });
		}
	}
	return found;
}

/** Past its 30 days a request keeps only that its ID was used, here and in the file: what it asked
 *  and was answered is dropped from both. One still running is left as it is. The file is written
 *  again whole, from the requests as they are; when that fails it keeps its lines and every later
 *  check writes it again until one does, and what is answered is the same meanwhile. */
function sweep(stateDir: string, known: Map<string, LineRequest>, now: number): void {
	sweptAt.set(stateDir, now);
	const old = [...known.values()].filter((request) => (request.state === 'done' || request.state === 'unknown') && now - Date.parse(request.endedAt ?? request.time) > RETENTION_MS);
	if (!old.length && !unwritten.has(stateDir)) return;
	for (const request of old) Object.assign(request, { state: 'expired', request: null, body: null });
	unwritten.add(stateDir);
	try {
		writeAtomic(path(stateDir), [...known.values()].flatMap(linesOf).map((line) => JSON.stringify(line) + '\n').join(''));
		ragged.delete(stateDir);
		unwritten.delete(stateDir);
	} catch {
		// The next check or request writes it again.
		sweptAt.delete(stateDir);
	}
}

/** The requests of this state directory, read from the file the first time, with those past their
 *  30 days expired then and every hour after. Throws when the file cannot be read: nothing may run
 *  under an ID the board cannot look up. */
function requests(stateDir: string, now: number): Map<string, LineRequest> {
	let known = loaded.get(stateDir);
	if (!known) loaded.set(stateDir, (known = read(stateDir)));
	const swept = sweptAt.get(stateDir);
	if (swept === undefined || now - swept >= SWEEP_EVERY_MS) sweep(stateDir, known, now);
	return known;
}

/** The board's own check, whether or not a request of the pass ever arrives: expire what is past
 *  its 30 days, and write again an expiry that could not be written. Returns why it could not, or
 *  null. */
export function expireLineRequests(stateDir: string, now: number): string | null {
	try {
		let known = loaded.get(stateDir);
		if (!known) loaded.set(stateDir, (known = read(stateDir)));
		sweep(stateDir, known, now);
		return unwritten.has(stateDir) ? 'the request record could not be written' : null;
	} catch (error) {
		return (error as Error).message;
	}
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
