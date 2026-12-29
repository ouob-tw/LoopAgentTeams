// What the backend of a call knows of the page the user has open (#1139). The backend's turns are
// begun by Codex itself, so the page is put into its conversation before the sentence is: from the
// first word on, as if the backend had called `open_page` itself. A sentence is about the page that
// was open when it was begun. Of a page already given only what is new is given again. That
// conversation is emptied before it grows past a limit (voice-call.ts), and the page then given anew.
// The messages are data the user did not say: they are the result of a call, never the user's words,
// and never go into the log.
import type { TranscriptItem, TranscriptUpdate } from '../board/transcript.ts';
import { shortName } from '../board/agents.ts';
import type { BoardCaller } from './inner-request.ts';
import { log } from './log.ts';
import { named } from './voice-actions.ts';
import { agentStatus, controllerName, controllerStatus, read, snapshotOf } from './voice-tools.ts';

/** The most of a page that is given at once: so many messages, so much of each and of all. */
export const PAGE_MESSAGES = 12;
export const PAGE_MESSAGE_CHARS = 1_500;
export const PAGE_CHARS = 6_000;
/** Words reach the board about this long after they are begun (0.25 to 0.45 s on 2026-12-27). */
const HEARD_LATE_MS = 400;
/** While the user goes on talking the page is read again this often. */
const AGAIN_MS = 1_500;
const READ_MS = 5_000;
/** How long the messages may keep back which page it is. */
const PATIENCE_MS = 400;
/** The longest a sentence the board hands on waits for its page. */
const READY_MS = 1_000;

export const PAGE_TOOL = 'open_page';
const CUT = '…（這則太長，後面省略）';
const NO_PAGE = '使用者開著的頁面不屬於任何主控或 Agent。沒說對象就反問是哪一個，不可沿用前面的頁面。';

interface Message {
	from: 'user' | 'agent';
	time: string | null;
	text: string;
}
interface PageRead {
	id: string | null;
	page: { id: string; name: string | null; kind: string; status: string | null } | null;
	messages: Message[];
	/** There are earlier messages than these. */
	earlier: boolean;
	unread?: string;
}

/** The latest messages within the limits, oldest first. */
export function latestMessages(items: TranscriptItem[]): { messages: Message[]; left: boolean } {
	const texts = items.filter((item) => item.kind !== 'tool');
	const messages: Message[] = [];
	let room = PAGE_CHARS;
	for (const item of texts.slice(-PAGE_MESSAGES).reverse()) {
		const text = item.text.length > PAGE_MESSAGE_CHARS ? item.text.slice(0, PAGE_MESSAGE_CHARS - CUT.length) + CUT : item.text;
		if (text.length > room) break;
		room -= text.length;
		messages.unshift({ from: item.kind === 'user' ? 'user' : 'agent', time: item.time, text });
	}
	return { messages, left: messages.length < texts.length };
}

interface Given {
	id: string | null;
	messages: Set<string>;
	/** Its messages were given, not only which page it is. */
	whole: boolean;
	unread?: string;
	status: string | null;
}

export interface PageHost {
	board: BoardCaller;
	now(): number;
	/** A turn runs or is about to: what is given now is read in the middle of it. */
	busy(): boolean;
	/** Put this into the backend's conversation. */
	give(output: string): Promise<void>;
}

export class OpenPage {
	#host: PageHost;
	#opened: { id: string | null; at: number }[] = [];
	#n = -1;
	/** The page of the sentence at hand; `due`: its turn is there, so it is given even amid that. */
	#wanted: { id: string | null; since: number; due: boolean } | null = null;
	#data: PageRead | null = null;
	#reading: Promise<void> | null = null;
	/** A sentence began while the page was read: it is read once more. */
	#again = false;
	#readAt = -Infinity;
	/** What the backend has last been given. */
	#given: Given | null = null;

	constructor(host: PageHost) {
		this.#host = host;
	}

	/** The page's word on what it shows; `n` grows with every change, as word may come out of order. */
	opened(id: string | null, n: number): void {
		if (n <= this.#n) return;
		this.#n = n;
		this.#opened = [...this.#opened.slice(-20), { id, at: this.#host.now() }];
	}
	/** The page open when words heard now were spoken. */
	spokenOn(): string | null {
		const at = this.#host.now() - HEARD_LATE_MS;
		return (this.#opened.findLast((entry) => entry.at <= at) ?? this.#opened[0])?.id ?? null;
	}

	/** The user begins a sentence, about this page. */
	begun(id: string | null): void {
		this.#want(id);
		this.#read();
		this.#tell();
	}
	/** They go on with it. */
	goesOn(): void {
		if (this.#host.now() - this.#readAt >= AGAIN_MS) this.#read();
		this.#tell();
	}
	/** The sentence has reached the backend. */
	due(): void {
		if (!this.#wanted) return;
		this.#wanted.due = true;
		this.#tell();
	}
	/** Resolves once this page has been given, before the board hands on a sentence about it. */
	async ready(id: string | null): Promise<void> {
		if (!this.#wanted || this.#wanted.id !== id) this.#want(id);
		this.#wanted!.due = true;
		if (this.#data?.id !== id) this.#read();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const end = this.#host.now() + READY_MS;
		// The one under way may be another page's.
		while (this.#reading && this.#data?.id !== id && this.#host.now() < end) await Promise.race([this.#reading, new Promise((resolve) => (timer = setTimeout(resolve, end - this.#host.now())))]).finally(() => clearTimeout(timer));
		this.#tell(true);
	}
	/** No turn runs any more. */
	idle(): void {
		this.#tell();
	}
	/** The backend's conversation was emptied: a turn that runs is given its page again. */
	emptied(): void {
		this.#given = null;
		if (this.#host.busy()) this.due();
		else this.#wanted = null;
	}

	#want(id: string | null): void {
		this.#wanted = { id, since: this.#host.now(), due: false };
		if (this.#data?.id !== id) this.#data = null;
	}

	#read(): void {
		const wanted = this.#wanted;
		if (!wanted) return;
		if (this.#reading) return void (this.#again = true);
		this.#again = false;
		this.#readAt = this.#host.now();
		const late = setTimeout(() => this.#tell(), PATIENCE_MS);
		this.#reading = readPage(this.#host.board, wanted.id)
			.then((data) => {
				if (this.#wanted?.id === data.id) this.#data = data;
			})
			.finally(() => {
				clearTimeout(late);
				this.#reading = null;
				if (this.#again) this.#read();
				this.#tell();
			});
	}

	/** Give what the backend does not have yet. Amid a turn only when the sentence is part of it:
	 *  the turn would else go on to answer what nobody asked. */
	#tell(now = false): void {
		const wanted = this.#wanted;
		if (!wanted || (this.#host.busy() && !wanted.due)) return;
		const given = this.#given?.id === wanted.id ? this.#given : null;
		const data = this.#data?.id === wanted.id ? this.#data : null;
		if (!data) {
			// Which page it is cannot wait: without it the page before would be taken for this one.
			if (given || (!now && !wanted.due && this.#host.now() - wanted.since < PATIENCE_MS)) return;
			return this.#give({ id: wanted.id, messages: new Set(), whole: false, status: null }, wanted.id === null ? { page: null, note: NO_PAGE } : { page: { id: wanted.id }, messages_unread: '還在讀；需要內容時用 read_progress 讀' });
		}
		if (!data.page) {
			if (!given) this.#give({ id: null, messages: new Set(), whole: true, status: null }, { page: null, note: NO_PAGE });
			return;
		}
		const keys = data.messages.map((message) => JSON.stringify(message));
		const follows = !!given?.whole && (!given.messages.size || keys.some((key) => given.messages.has(key)));
		const news = follows ? data.messages.filter((_, i) => !given!.messages.has(keys[i])) : data.messages;
		if (given?.whole && follows && !news.length && given.unread === data.unread && given.status === data.page.status) return;
		if (data.unread && given && given.unread === data.unread) return;
		this.#give(
			{ id: data.id, messages: new Set(keys), unread: data.unread, whole: !data.unread, status: data.page.status },
			{
				page: data.page,
				...(data.unread ? { messages_unread: data.unread } : follows ? { new_messages: news } : { messages: news, ...(data.earlier ? { earlier: '更早的訊息沒有附上' } : {}) })
			}
		);
	}
	#give(given: Given, content: object): void {
		this.#given = given;
		const about = this.#host.busy() ? '使用者最新的一句話；更早的話不是說這一頁' : '使用者接下來說的話';
		this.#host.give(JSON.stringify({ about, ...content })).catch((error: Error) => {
			log('WARNING', 'board.voice', 'voice_page_not_given', { exc_type: error.name });
			if (this.#given === given) this.#given = null;
		});
	}
}

/** The page and its latest messages, through the board's own routes; one that cannot be read says why. */
async function readPage(board: BoardCaller, id: string | null): Promise<PageRead> {
	if (id === null) return { id, page: null, messages: [], earlier: false };
	const context = { board, signal: AbortSignal.timeout(READ_MS) };
	const nothing = { id, messages: [], earlier: false };
	let page: PageRead['page'] = { id, name: null, kind: 'Agent', status: null };
	try {
		const snapshot = await snapshotOf(context);
		if (!snapshot.ok) return { ...nothing, page, unread: snapshot.reason };
		const target = named(snapshot.value, id);
		const found = 'reason' in target || target.id !== id ? null : target;
		if (found) {
			const { controller, agent } = found;
			page = controller
				? { id, name: controllerName(controller), kind: '主控', status: controllerStatus(snapshot.value, controller) }
				: { id, name: agent ? shortName(agent) : found.name, kind: 'Agent', status: agent ? agentStatus(agent) : '已關閉' };
		}
		const talk = await read<TranscriptUpdate>(context, found?.controller ? `/api/transcript?controller=${encodeURIComponent(id)}` : `/api/agents/transcript?session=${encodeURIComponent(id)}`);
		if (!talk.ok) return { ...nothing, page, unread: talk.reason };
		if (!talk.value.ok) return { ...nothing, page, unread: talk.value.reason };
		const { messages, left } = latestMessages(talk.value.page.items);
		return { id, page, messages, earlier: left || talk.value.page.before !== null };
	} catch {
		return { ...nothing, page, unread: '看板太久沒有回應' };
	}
}
