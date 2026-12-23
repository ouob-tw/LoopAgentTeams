// A resident agent's conversations and what the user says to it (#1034), through the two optional
// commands of its registration. The list decides what may be read: a session's record is opened
// only while the newest successful answer of that agent names it. No text, name or reason of the
// agent's is ever logged.
import {
	NOTICE_ID_MAX,
	orderConversations,
	RESIDENT_HELD_TEXT,
	type ResidentChats,
	type ResidentConversation,
	type ResidentHeld,
	type ResidentNotice,
	type ResidentSendResult
} from '../board/resident-chats.ts';
import { runCommand } from './external.ts';
import { listRegistrations, noteResidentAction, ResidentError, type Registration } from './residents.ts';

const LIST_TIMEOUT_MS = 5_000;
const LIST_MAX_BYTES = 1024 * 1024;
const SEND_TIMEOUT_MS = 10_000;
const SEND_MAX_BYTES = 64 * 1024;
const NOTICES_SHOWN = 50;
const REASON_MAX = 200;
/** The helper's own form of a session ID: nothing that could name another file. */
const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const CLIENTS = ['claude', 'codex', 'agy'];

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

function bad(): never {
	throw new Error('回報的格式不符');
}
const utc = (value: unknown): string => {
	const at = typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+(Z|\+00:00)$/.test(value) ? Date.parse(value) : NaN;
	return Number.isNaN(at) ? bad() : new Date(at).toISOString();
};

/** The conversations of an answer (version 1), ordered as shown; throws when it does not follow
 *  the format, so a half-right answer opens nothing. */
export function parseConversations(text: string): ResidentConversation[] {
	const data = record(JSON.parse(text)) ?? bad();
	if (data.version !== 1) throw new Error('回報的版本不是 1');
	if (!Array.isArray(data.conversations)) return bad();
	const list = data.conversations.map((value): ResidentConversation => {
		const item = record(value) ?? bad();
		if (typeof item.own !== 'boolean') return bad();
		const id = item.id === null && item.own ? null : typeof item.id === 'string' && SESSION.test(item.id) ? item.id : bad();
		if (typeof item.client !== 'string' || !CLIENTS.includes(item.client)) return bad();
		if (typeof item.name !== 'string' || !item.name.trim()) return bad();
		if (!Number.isSafeInteger(item.waiting) || (item.waiting as number) < 0) return bad();
		if (!Array.isArray(item.notices)) return bad();
		const notices = item.notices.map((each): ResidentNotice => {
			const notice = record(each) ?? bad();
			if (typeof notice.id !== 'string' || !notice.id || notice.id.length > NOTICE_ID_MAX || typeof notice.text !== 'string') return bad();
			if (notice.from !== 'agent' && notice.from !== 'you') return bad();
			return { id: notice.id, at: utc(notice.at), from: notice.from, text: notice.text };
		});
		if (new Set(notices.map((notice) => notice.id)).size !== notices.length) return bad();
		return {
			id,
			client: item.client,
			name: item.name.trim().slice(0, 80),
			own: item.own,
			lastUsedAt: item.lastUsedAt === null || item.lastUsedAt === undefined ? null : utc(item.lastUsedAt),
			waiting: item.waiting as number,
			notices: notices.toSorted((a, b) => a.at.localeCompare(b.at)).slice(-NOTICES_SHOWN)
		};
	});
	if (list.filter((each) => each.own).length !== 1) return bad();
	if (new Set(list.map((each) => each.id)).size !== list.length) return bad();
	return orderConversations(list);
}

/** The agent's own short reason for taking nothing; one that shows a path is not repeated. */
function refusalReason(stderr: string): string {
	const line = (stderr.trim().split('\n').at(-1) ?? '').trim();
	return !line || /(^|[^\w])~?\/[\w.~-]/.test(line) ? 'Agent 沒有收下，也沒有說明原因。' : [...line].slice(0, REASON_MAX).join('');
}

const UNKNOWN = { ok: false, unknown: true, reason: '不確定有沒有送達；再按一次送出不會重複。' } as const;

function parseSent(text: string, at: string): ResidentSendResult {
	let data: Record<string, unknown> | null = null;
	try {
		data = record(JSON.parse(text));
	} catch {
		// Not JSON: told as not known below.
	}
	const { version, status, held = null } = data ?? {};
	if (version !== 1 || (status !== 'accepted' && status !== 'duplicate')) return UNKNOWN;
	// Taken either way: a reason newer than this board still says that it waits.
	return { ok: true, status, held: held === null ? null : typeof held === 'string' && Object.hasOwn(RESIDENT_HELD_TEXT, held) ? (held as ResidentHeld) : 'other', at };
}

export interface ResidentSource {
	client: string;
	sessionId: string;
	name: string;
	own: boolean;
}

export interface ResidentConversations {
	/** The agent's conversations, asked for again when older than `freshMs`. */
	read(id: string): Promise<ResidentChats>;
	/** The client and session of a conversation, after a read: null unless the newest successful
	 *  answer of this agent lists it. */
	source(id: string, session: string): Promise<ResidentSource | null>;
	/** Whether it still does, as last read. */
	lists(id: string, session: string): boolean;
	/** Hands the text to the agent, for the owner's own conversation; `seen` is the newest notice the
	 *  page showed then, which a bare word of consent may answer. */
	send(id: string, requestId: string, text: string, seen: string | null, source: string): Promise<ResidentSendResult>;
}

export function createResidentConversations(options: { stateDir: string; freshMs: number; now: () => number }): ResidentConversations {
	const { stateDir, freshMs, now } = options;
	interface Known extends ResidentChats {
		/** The registration it is an answer of: a changed one starts over. */
		signature: string;
		checkedMs: number;
	}
	const known = new Map<string, Known>();
	const running = new Map<string, Promise<void>>();
	const sending = new Map<string, Promise<ResidentSendResult>>();

	const registration = (id: string): Registration | null => listRegistrations(stateDir).find((listed) => listed.id === id)?.entry ?? null;
	const current = (entry: Registration): Known | null => {
		const found = known.get(entry.id);
		return found?.signature === JSON.stringify(entry) ? found : null;
	};

	function check(entry: Registration, command: string[]): Promise<void> {
		const signature = JSON.stringify(entry);
		let run = running.get(signature);
		if (run) return run;
		run = (async () => {
			const [program, ...args] = command;
			const answer = await runCommand([program], args, { timeoutMs: LIST_TIMEOUT_MS, maxBuffer: LIST_MAX_BYTES, killGroup: true });
			let conversations = current(entry)?.conversations ?? null;
			let readError: string | null = null;
			if (answer.ended === 'timeout') readError = '超過 5 秒沒回應';
			else if (answer.ended === 'too-large') readError = '回報超過 1 MB';
			else if (answer.failure) readError = '指令執行失敗';
			else {
				try {
					conversations = parseConversations(answer.stdout);
				} catch (error) {
					readError = error instanceof SyntaxError ? '回報的格式不符' : (error as Error).message;
				}
			}
			known.set(entry.id, { signature, conversations, readError, checkedMs: now() });
		})().finally(() => running.delete(signature));
		running.set(signature, run);
		return run;
	}

	async function read(id: string): Promise<ResidentChats> {
		const entry = registration(id);
		if (!entry?.conversationsCommand) throw new ResidentError(404, '這個常駐 Agent 沒有提供對話。');
		const last = current(entry);
		if (!last || now() - last.checkedMs > freshMs) await check(entry, entry.conversationsCommand);
		const { conversations = null, readError = null } = current(entry) ?? {};
		return { conversations, readError };
	}

	function find(id: string, session: string): ResidentConversation | undefined {
		// Read again here: it may have been removed or changed since.
		const entry = registration(id);
		return entry ? current(entry)?.conversations?.find((each) => each.id === session) : undefined;
	}

	async function hand(entry: Registration, command: string[], requestId: string, text: string, seen: string | null, source: string): Promise<ResidentSendResult> {
		const [program, ...args] = command;
		const run = await runCommand([program], args, {
			timeoutMs: SEND_TIMEOUT_MS,
			maxBuffer: SEND_MAX_BYTES,
			killGroup: true,
			input: JSON.stringify({ version: 1, requestId, text, seen })
		});
		const refused = run.ended === 'not-started' || (run.ended === 'exit' && run.code !== null);
		const result: ResidentSendResult = !run.failure
			? parseSent(run.stdout, new Date(now()).toISOString())
			: refused
				? { ok: false, unknown: false, reason: run.ended === 'not-started' ? '傳話指令無法執行，沒有送出。' : refusalReason(run.stderr) }
				: UNKNOWN;
		// What was said is in neither the record nor the reason it gives.
		noteResidentAction(stateDir, { time: new Date(now()).toISOString(), resident: entry.id, action: '傳話', ok: result.ok, reason: result.ok ? null : result.unknown ? '結果不明' : '沒有收下', source });
		// The next look at the conversations is a new one.
		const last = known.get(entry.id);
		if (last) last.checkedMs = -Infinity;
		return result;
	}

	return {
		read,
		async source(id, session) {
			try {
				await read(id);
			} catch (error) {
				if (error instanceof ResidentError) return null;
				throw error;
			}
			const found = find(id, session);
			return found ? { client: found.client, sessionId: session, name: found.name, own: found.own } : null;
		},
		lists: (id, session) => find(id, session) !== undefined,
		async send(id, requestId, text, seen, source) {
			const entry = registration(id);
			if (!entry?.sendCommand) throw new ResidentError(404, '這個常駐 Agent 不接受從看板傳話。');
			// The same request while it is under way is that one.
			const key = `${id} ${requestId}`;
			let run = sending.get(key);
			if (!run) {
				run = hand(entry, entry.sendCommand, requestId, text, seen, source).finally(() => sending.delete(key));
				sending.set(key, run);
			}
			return run;
		}
	};
}
