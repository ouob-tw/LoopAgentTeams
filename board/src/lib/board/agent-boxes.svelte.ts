// What is typed to each agent, and for a closed one its files and the send whose outcome is not known
// yet (bringing.ts). What this page holds is the truth; browser storage is a copy, one record per
// agent, read once when the page loads and written when this tab changes that agent's box. A copy that
// cannot be read or written never changes the page. Another tab's change is taken in only while this
// tab's box is what that tab changed; the browser tells of it only once it was written.
import { attaching } from './attaching.svelte.ts';
import { readBox, writeBox, type Attempt, type SavedBox } from './bringing.ts';
import { AGENT_BOX_PREFIX, AGENT_DRAFTS_KEY, forget, remember, rememberedText } from './prefs.ts';

/** An agent's box, as its attachments' owner. */
export const boxOf = (id: string) => `agent:${id}`;

function savedIds(): string[] {
	try {
		return Object.keys(localStorage).flatMap((key) => (key.startsWith(AGENT_BOX_PREFIX) ? [key.slice(AGENT_BOX_PREFIX.length)] : []));
	} catch {
		return [];
	}
}

class AgentBoxes {
	text = $state<Record<string, string>>({});
	/** The send whose outcome is not known, by agent. */
	pending = $state<Record<string, Attempt>>({});
	/** When each was last sent to while closed, until its box is empty: its files are kept too. */
	#at: Record<string, number> = {};

	/** Read what is saved, and follow other tabs; returns how to stop. */
	open(): () => void {
		for (const id of savedIds()) this.#show(id, readBox(rememberedText(AGENT_BOX_PREFIX + id), Date.now()));
		this.#takeOld();
		attaching.changed = (owner) => {
			const id = Object.keys(this.#at).find((one) => boxOf(one) === owner);
			if (id !== undefined) this.#save(id);
		};
		const changed = ({ key, oldValue, newValue }: StorageEvent) => {
			if (!key?.startsWith(AGENT_BOX_PREFIX)) return;
			const id = key.slice(AGENT_BOX_PREFIX.length);
			if (oldValue === writeBox(this.#box(id))) this.#show(id, readBox(newValue, Date.now()));
		};
		addEventListener('storage', changed);
		return () => {
			removeEventListener('storage', changed);
			attaching.changed = null;
		};
	}

	/** Drafts an earlier build kept in one map: each gets a record of its own, and the map goes only
	 *  once all of them are read back as they were. */
	#takeOld(): void {
		let old: unknown;
		try {
			old = JSON.parse(rememberedText(AGENT_DRAFTS_KEY) || 'null');
		} catch {
			return;
		}
		if (!old || typeof old !== 'object') return;
		let copied = true;
		for (const [id, text] of Object.entries(old)) {
			if (typeof text !== 'string' || !text || this.text[id] !== undefined) continue;
			this.text[id] = text;
			this.#save(id);
			if (readBox(rememberedText(AGENT_BOX_PREFIX + id), Date.now()).text !== text) copied = false;
		}
		if (copied) forget(AGENT_DRAFTS_KEY);
	}

	#box(id: string): SavedBox {
		const at = this.#at[id] ?? 0;
		const files = at ? attaching.list(boxOf(id)).flatMap(({ name, size, path }) => (path ? [{ name, size, path }] : [])) : [];
		return { text: this.text[id] ?? '', files, at, pending: this.pending[id] ?? null };
	}

	#save(id: string): void {
		if (!this.text[id] && !this.pending[id] && !attaching.list(boxOf(id)).length) delete this.#at[id];
		const value = writeBox(this.#box(id));
		if (value === null) forget(AGENT_BOX_PREFIX + id);
		else remember(AGENT_BOX_PREFIX + id, value);
	}

	#show(id: string, { text, files, at, pending }: SavedBox): void {
		const had = this.#box(id).files;
		if (text) this.text[id] = text;
		else delete this.text[id];
		if (pending) this.pending[id] = pending;
		else delete this.pending[id];
		if (at) this.#at[id] = at;
		else delete this.#at[id];
		attaching.show(boxOf(id), files, had);
	}

	write(id: string, text: string): void {
		if (text) this.text[id] = text;
		else delete this.text[id];
		this.#save(id);
	}

	/** A message goes out to it while closed; gives the send that was pending, for `refused`. */
	send(id: string, attempt: Attempt): Attempt | null {
		const before = this.pending[id] ?? null;
		this.pending[id] = attempt;
		this.#at[id] = Date.now();
		this.#save(id);
		return before;
	}

	/** The board answered that this send did not bring it back: an earlier one still may. */
	refused(id: string, attemptId: string, before: Attempt | null): void {
		if (!before || this.pending[id]?.id !== attemptId) return;
		this.pending[id] = before;
		this.#save(id);
	}

	/** Nobody can tell whether it arrived: the user was told, and nothing waits for it. */
	told(id: string): void {
		if (!this.pending[id]) return;
		this.pending[id].told = true;
		this.#save(id);
	}

	/** The outcome is known: no more to follow. The text and files stay. */
	settled(id: string): void {
		delete this.pending[id];
		this.#save(id);
	}

	/** Empty the box but for its files, the caller's to move or drop first; `keepCopy` leaves what is saved. A
	 *  send the user was told of (`told`) stays with it, to be seen if it arrives after all. */
	take(id: string, keepCopy = false): void {
		delete this.text[id];
		if (this.pending[id]?.told) return void (!keepCopy && this.#save(id));
		delete this.pending[id];
		delete this.#at[id];
		if (!keepCopy) forget(AGENT_BOX_PREFIX + id);
	}
}

export const agentBoxes = new AgentBoxes();
