// What the backend of a call knows of the page the user has open (ouob-tw/LoopAgentTeams-work#1139).
// The backend's turns are begun by Codex itself, so the page is put into its conversation before the
// sentence is: from the first word on, as if the backend had called `open_page` itself. The browser
// tells which page a sentence was begun on (spoken-page.ts). Sentences are kept apart by the voice's
// own IDs of them: one is given its page once those before it have reached the backend, or amid a
// turn with its words. What the backend makes of it is not relied on for actions: voice-call.ts holds
// those to the page. Of a page already given only what is new is given again. That conversation is
// emptied before it grows past a limit (voice-call.ts), and the page then given anew. The messages are
// data the user did not say: they are the result of a call, never the user's words, and never go into
// the log.
import type { SpokenOn } from '../board/spoken-page.ts';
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
/** While the user talks the page is read again this often. */
const AGAIN_MS = 500;
const READ_MS = 5_000;
/** How long the messages may keep back which page it is. */
const PATIENCE_MS = 400;
/** The longest a sentence the board hands on waits for its page. */
const READY_MS = 1_000;
/** The browser's word on the page comes this long after the user's first word at most, in ordinary use. */
const TOLD_MS = 500;
/** A sentence nothing took holds the next one's page back this long after the user went silent. */
const LEFT_MS = 4_000;

export const PAGE_TOOL = 'open_page';
const LATE = '看板太久沒有回應';
const CUT = '…（這則太長，後面省略）';
const UNCLEAR = '看不出使用者說這句話時開著哪一頁。沒說對象就反問是哪一個，什麼都不做，不可沿用前面的頁面。';
const BEHIND = '還在讀最新的訊息，先前給的可能不是最新';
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

/** What the backend has last been given. */
interface Given {
	/** The page's ID, null for one of neither; undefined when it is unclear. */
	id: string | null | undefined;
	messages: Set<string>;
	/** Its messages were given, not only which page it is. */
	whole: boolean;
	unread?: string;
	behind?: boolean;
	status: string | null;
}
interface Sentence {
	page: SpokenOn;
	/** What was read of its page before this says nothing of now: when it was begun, or handed on by the board. */
	since: number;
	/** A word of it, or what led to it, last came. */
	heard: number;
	words: string;
	/** Its hand-off came: a turn works on it, until `done`. */
	taken: boolean;
	done: boolean;
	told: boolean;
	/** The voice knows of it. */
	voiced: boolean;
}

export interface PageHost {
	board: BoardCaller;
	now(): number;
	/** A turn runs or is about to: what is given now is read in the middle of it. */
	busy(): boolean;
	/** Put this into the backend's conversation. */
	give(output: string): Promise<void>;
	/** Let the voice know whose page the sentence being said was begun on: `name` is null when that is not known. */
	tellVoice(name: string | null): void;
}

export class OpenPage {
	#host: PageHost;
	/** By the voice's ID of the user's turn, in order. */
	#sentences = new Map<string, Sentence>();
	#reads = new Map<string, { data: PageRead | null; asked: number; started: number; under: boolean; again: boolean }>();
	#given: Given | null = null;
	#giving: Promise<void> = Promise.resolve();
	#expecting: ReturnType<typeof setTimeout> | undefined;

	constructor(host: PageHost) {
		this.#host = host;
	}

	/** The page a sentence was begun on; undefined while the browser has not told it. */
	of(turn: string): SpokenOn | undefined {
		return this.#sentences.get(turn)?.page;
	}
	nameOf(id: string): string | null {
		return this.#reads.get(id)?.data?.page?.name ?? null;
	}
	/** A sentence was begun whose hand-off is still to come. */
	get waiting(): boolean {
		return !!this.#front();
	}

	/** The browser's word on a sentence the user begins; a second one makes its page unclear. */
	begun(turn: string, page: SpokenOn): void {
		clearTimeout(this.#expecting);
		const known = this.#sentences.get(turn);
		if (known && page) return;
		if (known) Object.assign(known, { page, told: false, voiced: false });
		else this.#sentences.set(turn, { page, since: this.#host.now(), heard: this.#host.now(), words: '', taken: false, done: false, told: false, voiced: false });
		if (this.#sentences.size > 50) this.#sentences.delete(this.#sentences.keys().next().value!);
		if (page?.id) this.#read(page.id);
		this.#tell();
	}
	/** Words of the user came. */
	speaks(): void {
		const last = [...this.#sentences.values()].at(-1);
		if (last && !last.taken && !last.done) {
			last.heard = this.#host.now();
			if (last.page?.id && last.heard - (this.#reads.get(last.page.id)?.asked ?? 0) >= AGAIN_MS) this.#read(last.page.id);
			return this.#tell();
		}
		// The browser has not told of it: until it does, the page before is not this one's.
		clearTimeout(this.#expecting);
		this.#expecting = setTimeout(() => {
			if (!this.#host.busy() && !this.waiting) this.#unclear();
		}, TOLD_MS);
	}
	/** A sentence has reached the backend. */
	taken({ turn, text }: { turn: string | null; text: string }): void {
		const sentence = turn === null ? undefined : this.#sentences.get(turn);
		if (!sentence) return;
		clearTimeout(this.#expecting);
		if (sentence.taken) return;
		Object.assign(sentence, { taken: true, words: text });
		// Once more: something may have come while it was said.
		if (sentence.page?.id) this.#read(sentence.page.id);
		this.#tell();
	}
	/** Resolves once the page of a sentence the board hands on has been given; rejects when it cannot be. */
	async ready(spoken: { turn: string | null; text: string } | undefined): Promise<void> {
		clearTimeout(this.#expecting);
		const sentence = spoken?.turn ? this.#sentences.get(spoken.turn) : undefined;
		if (!spoken || !sentence) {
			this.#unclear();
			return this.#giving;
		}
		if (sentence.page?.id) {
			sentence.since = this.#host.now();
			this.#read(sentence.page.id);
			for (const end = sentence.since + READY_MS; this.#behind(sentence) && this.#host.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
			// Not read in time: that is told, and what comes is given once its turn runs.
			if (this.#behind(sentence)) sentence.told = false;
		}
		Object.assign(sentence, { taken: true, words: spoken.text });
		this.#about(sentence, '使用者接下來說的話');
		await this.#giving;
	}
	/** A turn began: what came while it was asked for is given now. */
	runs(): void {
		this.#tell();
	}
	/** No turn runs any more. */
	idle(): void {
		clearTimeout(this.#expecting);
		for (const sentence of this.#sentences.values()) if (sentence.taken) sentence.done = true;
		this.#tell();
	}
	/** The backend's conversation was emptied: what is still worked on, or said, is given its page again. */
	emptied(): void {
		this.#given = null;
		for (const sentence of this.#sentences.values()) if (!sentence.done) sentence.told = false;
		this.#tell();
	}

	/** The first sentence nothing has taken. */
	#front(): Sentence | undefined {
		return [...this.#sentences.values()].find((sentence) => !sentence.taken && this.#host.now() - sentence.heard < LEFT_MS);
	}

	/** What the board has of the sentence's page was asked for too early for it. */
	#behind({ page, since }: Sentence): boolean {
		return !!page?.id && (this.#reads.get(page.id)?.started ?? -Infinity) < since;
	}

	#read(id: string): void {
		const entry = this.#reads.get(id) ?? { data: null, asked: 0, started: -Infinity, under: false, again: false };
		this.#reads.set(id, entry);
		if (entry.under) return void (entry.again = true);
		const started = this.#host.now();
		Object.assign(entry, { asked: started, under: true, again: false });
		// Which page it is cannot wait for its messages.
		const late = setTimeout(() => this.#tell(true), PATIENCE_MS);
		let given: ReturnType<typeof setTimeout>;
		const hung = new Promise<PageRead>((resolve) => (given = setTimeout(() => resolve({ ...entry.data, id, page: entry.data?.page ?? { id, name: null, kind: 'Agent', status: null }, messages: [], earlier: false, unread: LATE }), READ_MS + 100)));
		void Promise.race([readPage(this.#host.board, id), hung]).then((data) => {
			clearTimeout(late);
			clearTimeout(given);
			Object.assign(entry, { data, started, under: false });
			if (entry.again) this.#read(id);
			this.#tell();
		});
	}

	/** Give what the backend does not have yet: the page of the first sentence to come, or amid a turn
	 *  those it works on. Another's would be taken for theirs. */
	#tell(late = false): void {
		this.#tellVoice();
		if (!this.#host.busy()) {
			const front = this.#front();
			if (front) this.#about(front, '使用者接下來說的話', late);
			return;
		}
		const running = [...this.#sentences.values()].filter((sentence) => sentence.taken && !sentence.done);
		for (const sentence of running) {
			// The page of one before is not given again for what is new there.
			if (sentence.told && (sentence !== running.at(-1) || this.#given?.id !== sentence.page?.id)) continue;
			this.#about(sentence, sentence.words ? `使用者說的「${sentence.words}」` : '使用者最新的一句話', true);
		}
	}
	/** Before every sentence: the voice cannot see the page, and else says the name it heard last. */
	#tellVoice(): void {
		const last = [...this.#sentences.values()].at(-1);
		if (!last || last.voiced || last.done) return;
		const name = last.page?.id ? this.nameOf(last.page.id) : null;
		// Its name is still being read.
		if (last.page?.id && !name && !this.#reads.get(last.page.id)?.data) return;
		last.voiced = true;
		this.#host.tellVoice(name);
	}
	#about(sentence: Sentence, about: string, now = sentence.taken): void {
		const { page } = sentence;
		if (!page) return sentence.told ? undefined : (sentence.told = true, this.#unclear(about));
		const { id } = page;
		const given = this.#given && this.#given.id === id ? this.#given : null;
		if (id === null) {
			sentence.told = true;
			if (!given) this.#give({ id, messages: new Set(), whole: true, status: null }, { about, page: null, note: NO_PAGE });
			return;
		}
		const data = this.#reads.get(id)?.data;
		if (!data?.page) {
			if (sentence.told || !now) return;
			sentence.told = true;
			return this.#give({ id, messages: new Set(), whole: false, status: null }, { about, page: { id }, messages_unread: '還在讀；需要內容時用 read_progress 讀' });
		}
		const behind = this.#behind(sentence);
		// The same page again can wait until the turn is there: it mostly is read by then.
		if (behind && (sentence.told || !now || (given && !sentence.taken))) return;
		const first = !sentence.told;
		sentence.told = true;
		const keys = data.messages.map((message) => JSON.stringify(message));
		const follows = !!given?.whole && (!given.messages.size || keys.some((key) => given.messages.has(key)));
		const news = follows ? data.messages.filter((_, i) => !given!.messages.has(keys[i])) : data.messages;
		const same = !!given && !given.behind && given.unread === data.unread && (data.unread ? true : follows && !news.length && given.status === data.page.status);
		if (same && !(first && behind)) return;
		this.#give(
			{ id, messages: new Set(keys), unread: data.unread, behind, whole: !data.unread, status: data.page.status },
			{
				about,
				page: data.page,
				...(behind ? { may_be_behind: BEHIND } : {}),
				...(data.unread ? { messages_unread: data.unread } : follows ? { new_messages: news } : { messages: news, ...(data.earlier ? { earlier: '更早的訊息沒有附上' } : {}) })
			}
		);
	}
	#unclear(about = '使用者接下來說的話'): void {
		this.#give({ id: undefined, messages: new Set(), whole: false, status: null }, { about, page: null, unclear: true, note: UNCLEAR });
	}
	#give(given: Given, content: object): void {
		this.#given = given;
		this.#giving = this.#host.give(JSON.stringify(content)).catch((error: Error) => {
			log('WARNING', 'board.voice', 'voice_page_not_given', { exc_type: error.name });
			if (this.#given === given) this.#given = null;
			throw error;
		});
		// Whoever waits for it is told; nobody may.
		this.#giving.catch(() => undefined);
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
		return { ...nothing, page, unread: LATE };
	}
}
