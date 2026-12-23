// What the page holds of the resident agent it shows (#1034): its conversations, asked for every few
// seconds while the page is seen, which one is picked, and the message box of each agent. A box's
// text stays until the agent took it, also across a reload, with the request it was last sent as; from
// then on it shows in the conversation as not handled yet, until the record has it.
import { request } from './api.ts';
import { newId } from './new-id.ts';
import { forget, remember, rememberedText } from './prefs.ts';
import { attemptFor, firstSentAt, RESIDENT_HELD_TEXT, RESIDENT_TEXT_MAX, residentTextLength, shownConversation, type ResidentAttempt, type ResidentChats, type ResidentNotice, type ResidentSendResult } from './resident-chats.ts';

const POLL_MS = 4_000;
/** How long a text may be out of sight, with nothing waiting at the agent, before it counts as handled. */
const SETTLE_MS = 60_000;
const BOX_PREFIX = 'lat-board-resident-box:';
const UNKNOWN_TEXT = '沒有收到看板的回應，不確定有沒有送達；再按一次送出不會重複。';

class ResidentBox {
	text = $state('');
	sending = $state(false);
	/** Bumped each time a text was taken. */
	sent = $state(0);
	/** What became of the last send, when there is something to say. */
	note = $state<{ failed: boolean; text: string } | null>(null);
	/** What the agent took and has not handled, as far as this browser knows, oldest first. */
	pending = $state.raw<ResidentNotice[]>([]);
	/** The request the text was last sent as, until it was taken. */
	#attempt: ResidentAttempt | null = null;
	readonly #id: string;

	constructor(id: string) {
		this.#id = id;
		try {
			const saved = JSON.parse(rememberedText(BOX_PREFIX + id) || 'null');
			if (typeof saved?.text === 'string') this.text = saved.text;
			if (typeof saved?.attempt?.requestId === 'string' && typeof saved.attempt.text === 'string' && typeof saved.attempt.madeMs === 'number') this.#attempt = saved.attempt;
			if (Array.isArray(saved?.pending)) this.pending = saved.pending;
		} catch {
			// Not readable: an empty box.
		}
	}

	write(text: string): void {
		this.text = text;
		this.note = null;
		this.#save();
	}

	#save(): void {
		if (this.text || this.#attempt || this.pending.length) remember(BOX_PREFIX + this.#id, JSON.stringify({ text: this.text, attempt: this.#attempt, pending: this.pending }));
		else forget(BOX_PREFIX + this.#id);
	}

	/** These have come up in the conversation. */
	arrived(ids: string[]): void {
		if (!this.pending.some(({ id }) => ids.includes(id))) return;
		this.pending = this.pending.filter(({ id }) => !ids.includes(id));
		this.#save();
	}

	/** Nothing waits at the agent: what was taken a while ago is handled, seen or not. */
	settle(): void {
		this.arrived(this.pending.filter(({ at }) => Date.now() - Date.parse(at) > SETTLE_MS).map(({ id }) => id));
	}

	async send(): Promise<void> {
		const { text } = this;
		if (this.sending || !text.trim()) return;
		if (residentTextLength(text) > RESIDENT_TEXT_MAX) {
			this.note = { failed: true, text: `最多 ${RESIDENT_TEXT_MAX} 字，目前 ${residentTextLength(text)} 字。` };
			return;
		}
		// What the user had before them on pressing: a bare 好 answers nothing newer.
		const seen = residentTalk.id === this.#id ? residentTalk.seen : null;
		this.sending = true;
		this.note = null;
		// Kept before it leaves: a page loaded again meanwhile sends it as the same request.
		const attempt = (this.#attempt = attemptFor(this.#attempt, text, newId, Date.now()));
		this.#save();
		const result = await request<ResidentSendResult>(`/api/residents/${encodeURIComponent(this.#id)}/send`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ requestId: attempt.requestId, text, seen })
		});
		this.sending = false;
		if (result.ok && result.value.ok) {
			this.#attempt = null;
			const { requestId } = attempt;
			this.pending = [...this.pending.filter(({ id }) => id !== requestId), { id: requestId, at: firstSentAt(attempt, result.value.at, Date.now()), from: 'you', text, pending: true }];
			// What was typed meanwhile is another text.
			if (this.text === text) this.text = '';
			this.sent += 1;
			this.note = result.value.held ? { failed: false, text: RESIDENT_HELD_TEXT[result.value.held] } : null;
			void residentTalk.load();
		} else if (result.ok) this.note = { failed: true, text: `送出失敗：${(result.value as { reason: string }).reason}` };
		else {
			const said = result.body as { message?: unknown; reason?: unknown } | null | undefined;
			const why = said?.message ?? said?.reason;
			// Refused before the agent was asked; anything else may have reached it.
			const refused = result.status !== undefined && result.status >= 400 && result.status < 500;
			this.note = { failed: true, text: refused ? `送出失敗：${typeof why === 'string' ? why : '看板沒有接受。'}` : UNKNOWN_TEXT };
		}
		this.#save();
	}
}

class ResidentTalk {
	/** The agent the page shows, and its conversations as last read; null before that. */
	id = $state<string | null>(null);
	chats = $state.raw<ResidentChats | null>(null);
	/** The board itself gave no answer to the last read. */
	unreachable = $state(false);
	/** The session picked in the list; null is the owner's own. */
	picked = $state<string | null>(null);
	/** The newest notice of the owner's conversation on screen now. */
	seen: string | null = null;
	readonly shown = $derived(shownConversation(this.chats?.conversations ?? [], this.picked));
	#boxes = new Map<string, ResidentBox>();
	#reads = 0;

	box(id: string): ResidentBox {
		let box = this.#boxes.get(id);
		if (!box) this.#boxes.set(id, (box = new ResidentBox(id)));
		return box;
	}

	/** Follow an agent's conversations; returns how to stop. */
	follow(id: string): () => void {
		this.id = id;
		this.chats = null;
		this.unreachable = false;
		this.picked = null;
		this.seen = null;
		void this.load();
		const look = () => {
			if (!document.hidden) void this.load();
		};
		const timer = setInterval(look, POLL_MS);
		document.addEventListener('visibilitychange', look);
		return () => {
			clearInterval(timer);
			document.removeEventListener('visibilitychange', look);
			this.#reads += 1;
			this.id = null;
		};
	}

	async load(): Promise<void> {
		const { id } = this;
		if (id === null) return;
		const read = ++this.#reads;
		const result = await request<ResidentChats>(`/api/residents/${encodeURIComponent(id)}/conversations`);
		if (read !== this.#reads || id !== this.id) return;
		this.unreachable = !result.ok;
		if (!result.ok) return;
		this.chats = result.value;
		if (!result.value.readError && result.value.conversations?.find((each) => each.own)?.waiting === 0) this.box(id).settle();
	}
}

export const residentTalk = new ResidentTalk();
