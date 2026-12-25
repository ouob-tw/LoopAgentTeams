// The user's own messages of a whole conversation. The helper only pages through a record, one
// process per page, so a long conversation takes a while to read through. The newest page is
// answered at once (for the newest part only: once it holds as many messages as asked for) and the rest is read on behind it; the answer says whether it is complete yet.
// Within one branch a record grows at its end, so what was read before is kept, and a later read goes back only
// as far as what is new. What a finished read holds is also kept in a file per conversation under
// the board's state folder, so a restarted board does the same instead of reading it all again.
import { writeJsonAsync } from './state-file.ts';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { myMessages, type MyMessage, type MyMessagesUpdate } from '../board/my-messages.ts';
import type { TranscriptPage } from '../board/transcript.ts';
import type { BoardConfig } from './config.ts';
import { readTranscript } from './helper.ts';
import { textKey, type ReadTo, type SaidKey } from './relayed.ts';

/** A message with its whole text's digest, which the page is not sent. */
type Held = MyMessage & SaidKey;

/** What a finished read holds of one conversation: its user messages and the last `seq` seen. */
interface Seen {
	messages: Map<number, Held>;
	last: number;
	revision?: string;
}

/** A read going back through a conversation, newest page first. */
interface Job {
	messages: Map<number, Held>;
	revision?: string;
	/** What an earlier read holds; dropped when the record no longer matches it. */
	before: Seen | undefined;
	/** The first `seq` read so far: what lies below it is not read yet. */
	lowest: number;
	/** The time of the first item read so far that has one, in ms. */
	from: number;
	failure: string | null;
	/** Settles after the newest page, or sooner when it failed. */
	started: Promise<void>;
	finished: boolean;
	/** Only the newest part was asked for: reading stops once this many messages are held (0 for all of it), and the answer is not complete then. */
	newest: number;
	stopped: boolean;
}

/** The folder under the board's state folder with one file per conversation. */
const MY_MESSAGES_DIR = 'my-messages';
/** Raised when item positions change, so kept files are read again. 2: Claude's progress notes, recaps
 *  and API errors became items (#1018). 3: with each message's digest (#1091). */
const CACHE_VERSION = 3;

const seen = new Map<string, Seen>();
const jobs = new Map<string, Job>();
/** Why a read failed after its newest page was already answered: told to the next ask, which then reads again. */
const failures = new Map<string, string>();
/** The write of each cache file under way, so the writes of reads one after another land in their order. */
const writing = new Map<string, Promise<void>>();

/** The messages the user said in this conversation, newest first. One read per conversation at a
 *  time; callers that arrive meanwhile share it. With `shape`, which makes the pages' user side
 *  what the user said, nothing is kept on disk (a resident agent's, #1034). `relayed` tells which of them the LINE agent sent (`relayed.ts`),
 *  asked with every answer: it is never kept. */
export async function readMyMessages(config: BoardConfig, client: string, sessionId: string, newest = 0, { shape, relayed }: { shape?: (page: TranscriptPage) => TranscriptPage; relayed?: (said: SaidKey[], readTo: ReadTo | null) => Promise<ReadonlySet<number>> } = {}): Promise<MyMessagesUpdate> {
	const key = `${config.helperCommand.join('\0')}\0${client}\0${sessionId}${shape ? '\0shaped' : ''}`;
	const failed = failures.get(key);
	if (failed !== undefined) {
		failures.delete(key);
		return { ok: false, reason: failed };
	}
	let job = jobs.get(key);
	if (!job) job = start(config, client, sessionId, key, newest, shape);
	await job.started;
	const update = snapshot(job);
	if (!update.ok) return update;
	const { readTo, messages, ...rest } = update;
	const marks = await relayed?.(messages, readTo);
	return { ...rest, messages: messages.map(({ seq, time, line }) => ({ seq, time, line, ...(marks?.has(seq) && { via: 'line' as const }) })) };
}

function snapshot(job: Job): { ok: true; messages: Held[]; complete: boolean; readTo: ReadTo | null; revision?: string } | { ok: false; reason: string } {
	if (job.failure !== null && job.messages.size === 0) return { ok: false, reason: job.failure };
	const messages = new Map(job.messages);
	// What an earlier read holds below where this one has got to stands in until it gets there.
	if ((!job.finished || job.stopped) && job.before) for (const [seq, message] of job.before.messages) if (seq < job.lowest) messages.set(seq, message);
	const complete = job.finished && job.failure === null && !job.stopped;
	return { ok: true, messages: [...messages.values()].sort((a, b) => b.seq - a.seq), complete, readTo: complete ? null : { seq: job.lowest, time: job.from }, ...(job.revision !== undefined && { revision: job.revision }) };
}

/** Whether the page agrees with what the earlier read holds where both reach: the same user
 *  messages there, and a record at least as long as before. */
function matches(before: Seen, page: Map<number, Held>, first: number, last: number, newestPage: boolean): boolean {
	if (newestPage && last < before.last) return false;
	const top = Math.min(last, before.last);
	for (const [seq, message] of page) if (seq <= top && (before.messages.get(seq)?.line !== message.line || before.messages.get(seq)?.time !== message.time)) return false;
	for (const seq of before.messages.keys()) if (seq >= first && seq <= top && !page.has(seq)) return false;
	return true;
}

function start(config: BoardConfig, client: string, sessionId: string, key: string, newest: number, shape?: (page: TranscriptPage) => TranscriptPage): Job {
	let began!: () => void;
	const job: Job = { messages: new Map(), before: seen.get(key), lowest: Infinity, from: Infinity, failure: null, started: new Promise<void>((resolve) => (began = resolve)), finished: false, newest, stopped: false };
	jobs.set(key, job);
	const path = cachePath(config, key);
	void (async () => {
		let last = -1;
		// Told to the next ask only when the answer was given already; before that the asker gets it.
		let answered = false;
		let cursor: number | null = null;
		try {
			// The first ask after a start: what a read before it kept.
			if (!shape) job.before ??= await load(path);
			for (;;) {
				const read = await readTranscript(config, client, sessionId, cursor);
				if (!read.ok) {
					job.failure = read.reason;
					if (answered) failures.set(key, read.reason);
					return;
				}
				const newestPage = cursor === null;
				if (newestPage) {
					job.revision = read.page.revision;
					if (job.before?.revision !== job.revision) job.before = undefined;
				} else if (read.page.revision !== job.revision) {
					// Rewound during pagination: restart at the new branch, never join two branches.
					job.messages.clear();
					job.before = undefined;
					job.lowest = Infinity;
					job.from = Infinity;
					last = -1;
					cursor = null;
					continue;
				}
				const { items } = shape?.(read.page) ?? read.page;
				const keys = new Map(items.flatMap((item) => (item.kind === 'user' ? [[item.seq, textKey(item.text)]] : [])));
				const page = new Map(myMessages(items).map((message) => [message.seq, { ...message, key: keys.get(message.seq)! }]));
				for (const [seq, message] of page) job.messages.set(seq, message);
				for (const item of read.page.items) last = Math.max(last, item.seq);
				const first = read.page.items[0]?.seq ?? read.page.before ?? 0;
				job.lowest = first;
				const start = read.page.items.find((item) => item.time)?.time;
				if (start) job.from = Date.parse(start);
				// The page reaches what an earlier read already holds: the rest is the same, unless the
				// record no longer matches it, which is then read through like a new one.
				if (job.before && first <= job.before.last) {
					if (matches(job.before, page, first, last, newestPage)) {
						for (const [seq, message] of job.before.messages) if (seq < first) job.messages.set(seq, message);
						break;
					}
					job.before = undefined;
				}
				// Asked for the newest part only, the answer waits for as many messages as were asked for.
				if (newest && read.page.before !== null && job.messages.size >= newest) {
					job.stopped = true;
					return;
				}
				if (!newest) {
					began();
					answered = true;
				}
				if (read.page.before === null) break;
				cursor = read.page.before;
			}
			const found: Seen = { messages: job.messages, last, revision: job.revision };
			seen.set(key, found);
			// Answered before the file is written. An ask during the write starts a read of its own, so
			// it gets what was said meanwhile instead of this answer.
			job.finished = true;
			began();
			if (jobs.get(key) === job) jobs.delete(key);
			if (!shape && !same(job.before, found)) await keep(path, found);
		} catch (error) {
			job.failure = `讀取失敗：${error instanceof Error ? error.message : String(error)}`;
			if (answered) failures.set(key, job.failure);
		} finally {
			job.finished = true;
			if (jobs.get(key) === job) jobs.delete(key);
			began();
		}
	})();
	return job;
}

/** Nothing new since the earlier read, which the file holds already. */
const same = (before: Seen | undefined, found: Seen) => before !== undefined && before.revision === found.revision && before.last === found.last && before.messages.size === found.messages.size &&
	[...found.messages].every(([seq, message]) => before.messages.get(seq)?.line === message.line && before.messages.get(seq)?.time === message.time);

const cachePath = (config: BoardConfig, key: string) => join(config.stateDir, MY_MESSAGES_DIR, `${createHash('sha256').update(key).digest('hex')}.json`);

/** What the file kept, or nothing when there is none or it cannot be trusted. */
async function load(path: string): Promise<Seen | undefined> {
	try {
		const stored = JSON.parse(await readFile(path, 'utf8'));
		if (stored?.version !== CACHE_VERSION || !Number.isInteger(stored.last) || !Array.isArray(stored.messages) || (stored.revision !== undefined && typeof stored.revision !== 'string')) return undefined;
		const messages = new Map<number, Held>();
		for (const message of stored.messages) {
			if (!Number.isInteger(message?.seq) || message.seq < 0 || message.seq > stored.last || typeof message.line !== 'string' || typeof message.key !== 'string' || (message.time !== null && typeof message.time !== 'string')) return undefined;
			messages.set(message.seq, { seq: message.seq, time: message.time, line: message.line, key: message.key });
		}
		return { messages, last: stored.last, revision: stored.revision };
	} catch {
		return undefined;
	}
}

/** Written after the writes already under way for the same file, which a newer read then replaces. */
function keep(path: string, found: Seen): Promise<void> {
	const queued = (writing.get(path) ?? Promise.resolve()).then(() => save(path, found));
	writing.set(path, queued);
	void queued.then(() => {
		if (writing.get(path) === queued) writing.delete(path);
	});
	return queued;
}

/** Written whole to a file beside it first, so a write cut short leaves the old file or none. A
 *  write that fails only costs the next start a full read. */
async function save(path: string, found: Seen): Promise<void> {
	try {
		const messages = [...found.messages.values()].sort((a, b) => a.seq - b.seq);
		await writeJsonAsync(path, { version: CACHE_VERSION, last: found.last, revision: found.revision, messages });
	} catch (error) {
		console.error(`my-messages: could not keep ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}
