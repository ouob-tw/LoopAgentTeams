// What is typed to each agent, and for a closed one its files and sends until their outcome is known
// (bringing.ts): one record per agent in this browser's storage. Every change is saved at once, over
// what is saved now and not over what this tab last read, and other tabs' changes are taken in as
// they happen or when this tab is shown again, so tabs neither lose nor bring back each other's text.
import { attaching } from './attaching.svelte.ts';
import { EMPTY_BOX, mergeBox, readBox, withAttempt, writeBox, type Attempt, type Bringing, type SavedBox } from './bringing.ts';
import { AGENT_BOX_PREFIX, AGENT_DRAFTS_KEY, forget, remember, rememberedText } from './prefs.ts';

/** An agent's box, as its attachments' owner. */
export const boxOf = (id: string) => `agent:${id}`;

const stored = (id: string): string | null => rememberedText(AGENT_BOX_PREFIX + id) || null;

function savedIds(): string[] {
	try {
		return Object.keys(localStorage).flatMap((key) => (key.startsWith(AGENT_BOX_PREFIX) ? [key.slice(AGENT_BOX_PREFIX.length)] : []));
	} catch {
		return [];
	}
}

class AgentBoxes {
	text = $state<Record<string, string>>({});
	/** The sends whose outcome is not known, by agent; none left, none here. */
	sends = $state<Record<string, Bringing>>({});
	/** Agents whose files are kept over a reload: sent once while closed, and not gone from the box. */
	kept = $state<Record<string, true>>({});
	/** What storage held for each agent when this tab last looked. */
	#seen = new Map<string, string | null>();

	/** Read what is saved, and follow other tabs; returns how to stop. */
	open(): () => void {
		this.#takeOld();
		const all = () => {
			for (const id of new Set([...savedIds(), ...this.#seen.keys()])) this.sync(id);
		};
		const changed = (event: StorageEvent) => {
			if (event.key === null) all();
			else if (event.key.startsWith(AGENT_BOX_PREFIX)) this.sync(event.key.slice(AGENT_BOX_PREFIX.length));
		};
		all();
		addEventListener('storage', changed);
		addEventListener('focus', all);
		addEventListener('pageshow', all);
		document.addEventListener('visibilitychange', all);
		return () => {
			removeEventListener('storage', changed);
			removeEventListener('focus', all);
			removeEventListener('pageshow', all);
			document.removeEventListener('visibilitychange', all);
		};
	}

	/** Drafts an earlier build kept in one map, each moved to its own record. */
	#takeOld(): void {
		try {
			const old: unknown = JSON.parse(rememberedText(AGENT_DRAFTS_KEY) || '{}');
			for (const [id, text] of Object.entries(old ?? {})) {
				if (typeof text === 'string' && text && stored(id) === null) remember(AGENT_BOX_PREFIX + id, writeBox({ ...EMPTY_BOX, text })!);
			}
		} catch {
			// Not a map of text: dropped.
		}
		forget(AGENT_DRAFTS_KEY);
	}

	#mine(id: string): SavedBox {
		const files = this.kept[id] ? attaching.list(boxOf(id)).flatMap(({ name, size, path }) => (path ? [{ name, size, path }] : [])) : [];
		const { at, attempts } = this.sends[id] ?? { at: files.length ? this.#at(id) : 0, attempts: [] };
		return { text: this.text[id] ?? '', files, at, attempts: [...attempts] };
	}

	#at = (id: string) => readBox(this.#seen.get(id) ?? null, Date.now()).at || Date.now();

	/** Take in what another tab saved for this agent, then save what this tab has of its own. */
	sync(id: string): void {
		const raw = stored(id);
		const seenRaw = this.#seen.get(id) ?? null;
		if (raw !== seenRaw) {
			const now = Date.now();
			const seen = readBox(seenRaw, now);
			this.#show(id, mergeBox(this.#mine(id), seen, readBox(raw, now)), seen);
		}
		const next = writeBox(this.#mine(id));
		if (next !== raw) {
			if (next) remember(AGENT_BOX_PREFIX + id, next);
			else forget(AGENT_BOX_PREFIX + id);
		}
		this.#seen.set(id, next);
		if (next === null || !next.includes('"files"')) delete this.kept[id];
	}

	#show(id: string, box: SavedBox, seen: SavedBox): void {
		if (box.text) this.text[id] = box.text;
		else delete this.text[id];
		if (box.attempts.length) this.sends[id] = { at: box.at, attempts: box.attempts };
		else delete this.sends[id];
		const has = (path: string | null) => box.files.some((file) => file.path === path);
		for (const file of [...attaching.list(boxOf(id))]) {
			if (!has(file.path) && seen.files.some((one) => one.path === file.path)) attaching.remove(boxOf(id), file.key);
		}
		const here = attaching.list(boxOf(id)).map((file) => file.path);
		attaching.restore(boxOf(id), box.files.filter((file) => !here.includes(file.path)));
		if (box.files.length || box.attempts.length) this.kept[id] = true;
	}

	write(id: string, text: string): void {
		if (text) this.text[id] = text;
		else delete this.text[id];
		this.sync(id);
	}

	send(id: string, attempt: Attempt): void {
		this.sync(id);
		this.sends[id] = withAttempt(this.sends[id], attempt, Date.now());
		this.kept[id] = true;
		this.sync(id);
	}

	/** The board answered that this attempt did not bring it back. */
	over(id: string, attemptId: string): void {
		const attempt = this.sends[id]?.attempts.find((one) => one.id === attemptId);
		if (attempt) attempt.over = true;
		this.sync(id);
	}

	/** The outcome is known: no more to follow. The text and files stay. */
	settled(id: string): void {
		delete this.sends[id];
		this.sync(id);
	}

	/** Empty the box, its sends with it, and give what it held. */
	take(id: string): string {
		this.sync(id);
		const text = this.text[id] ?? '';
		delete this.text[id];
		delete this.sends[id];
		delete this.kept[id];
		this.sync(id);
		return text;
	}
}

export const agentBoxes = new AgentBoxes();
