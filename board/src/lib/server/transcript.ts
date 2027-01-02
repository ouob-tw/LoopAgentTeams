// A controller's or another agent's conversation history: which client and session an ID stands for, and
// a live feed that re-reads the client's record file whenever it changes, and a Claude
// status-line controller's usage file whenever the status line rewrites it.
import { isSteerClient, parseQueuedMessages, STEER_CLIENTS } from '../board/queued-messages.ts';
import { emptyQueue, nextRelease, reconcileQueue, shownQueue, startedHolding, type QueueEvent, type QueueRead } from '../board/queued-reconciler.ts';
import type { TranscriptPage, TranscriptUpdate } from '../board/transcript.ts';
import { everyController } from '../board/types.ts';
import { usageFrom, type Usage } from '../board/usage.ts';
import type { Board } from './board.ts';
import { readTranscript } from './helper.ts';
import { readPaneScreen } from './herdr.ts';
import { exceptionFields, log } from './log.ts';
import { withRelayed } from './relayed.ts';
import { readAgyUsage, readStatusLineUsage, usagePath } from './usage.ts';
import { addFile, createSourceWatcher, type WatchTargets } from './watch.ts';

/** How soon a record that could not be found or read is tried again. */
const RETRY_MS = 4_000;
/** A revert may create a rollout in another date directory, outside the current file watch. */
const CODEX_DISCOVERY_MS = 1_000;
/** How often the client's queue is read off its screen: no event tells that it changed. */
const QUEUE_MS = 1_000;

/** The client and session of a controller the roster lists, active or ended, or a bound one off it;
 *  null for any other ID. */
export async function transcriptSource(board: Board, controllerId: string): Promise<{ client: string; sessionId: string } | null> {
	const controller = everyController(await board.current()).find((candidate) => candidate.id === controllerId);
	return controller ? { client: controller.client, sessionId: controller.id } : null;
}

/** The client and session of an agent the Herdr 分頁 lists, or its 已關閉 section, by the
 *  client it was closed with, or else of a conversation an automation run recorded (its task
 *  agent's, fix round's or checker's, by the client the record gives, #857), or else of one the
 *  board saw in Herdr and still keeps a record of, so an agent's open page keeps its conversation
 *  after the agent is closed, also before or without the 已關閉 section listing it (#869); null for
 *  any other session ID, so no unrecorded conversation can be read. */
export async function agentTranscriptSource(board: Board, sessionId: string): Promise<{ client: string; sessionId: string } | null> {
	const { agents, closed } = await board.current();
	const agent = agents.find((candidate) => candidate.id === sessionId) ?? closed.agents.find((candidate) => candidate.id === sessionId);
	if (agent) return { client: agent.client, sessionId };
	const recorded = board.automation.recorded(sessionId);
	if (recorded) return { client: recorded.client, sessionId: recorded.sessionId };
	const seen = board.seenAgent(sessionId);
	return seen ? { client: seen.client, sessionId } : null;
}

/** One page following a conversation; its own object, so the same callback can follow twice. */
interface Subscriber {
	push: (update: TranscriptUpdate) => void;
	/** Whether it got any update yet, so the one for a page that joins is not sent twice. */
	served: boolean;
}

/** What the board did to these queued messages, as the screen showed them. */
export type QueueChange = Extract<QueueEvent, { kind: 'steered' | 'dismissed' }>;

/** One follower per conversation, shared by every page open on it, per board. */
interface Follower {
	subscribers: Set<Subscriber>;
	/** The update last sent, for a page that opens later. */
	sent: TranscriptUpdate | null;
	/** Read the client's queue again now. */
	readQueueSoon: () => void;
	/** The board itself changed the client's queue. */
	queueChanged: (change: QueueChange) => void;
	close: () => void;
}
const followers = new WeakMap<Board, Map<string, Follower>>();

/**
 * Push the latest page now and again each time the record file changes, until closed. A record
 * that cannot be read is pushed as its reason and tried again shortly, so it shows up once it is
 * written. A Claude controller's page carries the usage its status line last recorded, read
 * again on its own when only that changes, with the permission mode from its record.
 * Every page open on one conversation shares one follower: a page that joins gets the update
 * last sent at once, and the last page to close stops it.
 */
export function followTranscript(
	board: Board,
	source: { client: string; sessionId: string },
	push: (update: TranscriptUpdate) => void
): () => void {
	let shared = followers.get(board);
	if (!shared) followers.set(board, (shared = new Map()));
	const key = `${source.client}\0${source.sessionId}`;
	const subscriber: Subscriber = { push, served: false };
	let follower = shared.get(key);
	if (follower) {
		const joined = follower;
		// After the caller has its close function in hand, as with a first page.
		queueMicrotask(() => {
			if (joined.sent && joined.subscribers.has(subscriber) && !subscriber.served) deliver(subscriber, joined.sent, source);
		});
	} else {
		const created: Follower = {
			subscribers: new Set(),
			sent: null,
			...startFollower(board, source, (update) => {
				created.sent = update;
				// A page closed by another one's push during this round gets nothing more.
				for (const each of [...created.subscribers]) if (created.subscribers.has(each)) deliver(each, update, source);
			})
		};
		shared.set(key, (follower = created));
	}
	follower.subscribers.add(subscriber);
	const own = follower;
	return () => {
		if (!own.subscribers.delete(subscriber) || own.subscribers.size > 0) return;
		own.close();
		if (shared.get(key) === own) shared.delete(key);
	};
}

/** Have the queue of this agent read again at once, for the pages open on its conversation: 插隊 was pressed. */
export function readQueueSoon(board: Board, sessionId: string): void {
	const shared = followers.get(board);
	for (const client of STEER_CLIENTS) shared?.get(`${client}\0${sessionId}`)?.readQueueSoon();
}

/** Tell the pages open on this agent's conversation what the board did to its queue: `steered` holds
 *  those cards until the record has them, `dismissed` (cancelled or edited) takes them away at once. */
export function queueChanged(board: Board, sessionId: string, change: QueueChange): void {
	const shared = followers.get(board);
	for (const client of STEER_CLIENTS) shared?.get(`${client}\0${sessionId}`)?.queueChanged(change);
}

/** The messages waiting in the client's queue now, read off its screen. */
async function queueNow(board: Board, { client, sessionId }: { client: string; sessionId: string }, page: TranscriptPage | null): Promise<QueueRead> {
	if (!isSteerClient(client)) return 'gone';
	try {
		const agent = (await board.current()).agents.find((candidate) => candidate.id === sessionId && candidate.client === client);
		if (!agent?.inHerdr) return 'gone';
		const screen = await readPaneScreen(board.config, agent.herdr.pane);
		if ('reason' in screen) return screen.missing ? 'gone' : 'failed';
		const deliveredTexts = page?.items.flatMap((item) => (item.kind === 'user' ? [item.text] : []));
		return { texts: parseQueuedMessages(client, screen.text, { deliveredTexts }).items.map((item) => item.text) };
	} catch {
		return 'failed';
	}
}

/** One page's push; a page that throws must not keep the update from the others. */
function deliver(subscriber: Subscriber, update: TranscriptUpdate, source: { client: string; sessionId: string }): void {
	subscriber.served = true;
	try {
		subscriber.push(update);
	} catch (error) {
		log('ERROR', 'board.transcript', 'transcript_push_failed', { client: source.client, session_id: source.sessionId, ...exceptionFields(error) });
	}
}

/** The one follower behind every page open on a conversation; see `followTranscript`. */
function startFollower(
	board: Board,
	source: { client: string; sessionId: string },
	push: (update: TranscriptUpdate) => void
): Pick<Follower, 'readQueueSoon' | 'queueChanged' | 'close'> {
	const { config } = board;
	let closed = false;
	const abort = new AbortController();
	let running = false;
	let again = false;
	let last = '';
	/** The record file being watched; a file is read once more when first watched. */
	let watched: string | null = null;
	let debounce: ReturnType<typeof setTimeout> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** The helper's last answer, and a status-line controller's usage, read apart from it. */
	let latest: TranscriptUpdate | null = null;
	const statusLine = source.client === 'claude' || source.client === 'agy';
	let usage: Usage | null = null;
	let usageDebounce: ReturnType<typeof setTimeout> | undefined;
	/** Every push takes the queued messages from here, so they always fit the page they go with. */
	let queue = isSteerClient(source.client) ? emptyQueue(source.client) : null;
	let releaseTimer: ReturnType<typeof setTimeout> | undefined;
	let readingQueue = false;
	let queueAgain = false;
	let queueTimer: ReturnType<typeof setTimeout> | undefined;

	const watcher = createSourceWatcher(() => {
		debounce ??= setTimeout(() => {
			debounce = undefined;
			void read();
		}, config.debounceMs);
	});
	const usageWatcher = statusLine
		? createSourceWatcher(() => {
				usageDebounce ??= setTimeout(() => {
					usageDebounce = undefined;
					usage = source.client === 'agy' ? readAgyUsage(config, source.sessionId) : readStatusLineUsage(config, source.sessionId);
					send();
				}, config.debounceMs);
			})
		: null;

	/** Take this into the queue; the caller pushes it. */
	function reconcile(event: QueueEvent): void {
		if (!queue) return;
		const before = queue;
		queue = reconcileQueue(before, event, performance.now());
		clearTimeout(releaseTimer);
		const release = nextRelease(queue);
		if (release !== null)
			releaseTimer = setTimeout(() => {
				reconcile({ kind: 'time' });
				send();
			}, Math.max(1, release - performance.now()));
		// Its message may be in the record already.
		if (startedHolding(before, queue)) void read();
	}

	function send(): void {
		if (!latest) return;
		// The permission mode is the record's, read with the page.
		const update: TranscriptUpdate = latest.ok
			? { ok: true, page: { ...latest.page, ...(statusLine && { usage: usageFrom({ ...usage, permission: latest.page.usage?.permission }) }), queuedMessages: queue ? shownQueue(queue) : [] } }
			: latest;
		const text = JSON.stringify(update);
		if (text !== last) {
			last = text;
			push(update);
		}
	}

	async function readQueue(): Promise<void> {
		if (closed || !queue) return;
		if (readingQueue) return void (queueAgain = true);
		readingQueue = true;
		clearTimeout(queueTimer);
		const { generation } = queue;
		const now = await queueNow(board, source, latest?.ok ? latest.page : null);
		readingQueue = false;
		if (closed) return;
		// Changed meanwhile: what was read is from before that.
		if (queue.generation !== generation) queueAgain = true;
		reconcile({ kind: 'screen', read: now, generation });
		send();
		if (queueAgain) {
			queueAgain = false;
			void readQueue();
		} else queueTimer = setTimeout(() => void readQueue(), QUEUE_MS);
	}

	async function read(): Promise<void> {
		// One read at a time; a change during a read is picked up by one more read after it.
		if (running) return void (again = true);
		running = true;
		clearTimeout(timer);
		const result = await readTranscript(config, source.client, source.sessionId, null, abort.signal);
		// Marked before it is pushed, so a message never shows as the user's first.
		if (result.ok && !closed) result.page = await withRelayed(board, source, result.page, abort.signal);
		running = false;
		if (closed) return;
		// A session just started has no record yet: an empty conversation, not a failure.
		latest = result.ok ? { ok: true, page: result.page } : result.missing ? { ok: true, page: { items: [], before: null, skipped: 0 } } : { ok: false, reason: result.reason };
		if (latest.ok) reconcile({ kind: 'page', page: latest.page });
		const targets: WatchTargets = new Map();
		if (result.ok) addFile(targets, result.path);
		// The other board logs what it typed in once that is over, after the client's record has it.
		if (board.peerLog.file) addFile(targets, board.peerLog.file);
		watcher.sync(targets);
		// A line written while this read ran was missed, and no watch event covers it: read again.
		const path = result.ok ? result.path : null;
		if (path && path !== watched) again = true;
		watched = path;
		if (usageWatcher) {
			// Read with every record read too, which also covers a missed watch event.
			usage = source.client === 'agy' ? readAgyUsage(config, source.sessionId) : readStatusLineUsage(config, source.sessionId);
			const usageTargets: WatchTargets = new Map();
			addFile(usageTargets, usagePath(config, source.sessionId));
			usageWatcher.sync(usageTargets);
		}
		// A missed watch event is caught by the board's own fallback interval; a record not found or
		// unreadable is retried sooner so it appears soon after the client writes it.
		const retryMs = result.ok ? config.fallbackMs : RETRY_MS;
		timer = setTimeout(() => void read(), source.client === 'codex' ? Math.min(retryMs, CODEX_DISCOVERY_MS) : retryMs);
		send();
		// A message this record now has is no longer in the queue. Starts the queue's own reads too.
		if (isSteerClient(source.client)) void readQueue();
		if (again) {
			again = false;
			void read();
		}
	}

	void read();
	const close = () => {
		closed = true;
		abort.abort();
		clearTimeout(debounce);
		clearTimeout(usageDebounce);
		clearTimeout(timer);
		clearTimeout(queueTimer);
		clearTimeout(releaseTimer);
		watcher.close();
		usageWatcher?.close();
	};
	return {
		readQueueSoon: () => void readQueue(),
		queueChanged: (change) => {
			reconcile(change);
			send();
			void readQueue();
		},
		close
	};
}
