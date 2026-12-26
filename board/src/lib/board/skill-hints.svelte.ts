// The skill lists the hints show, read from the server per client and folder when a hint first
// needs one, and again once it is old, so a skill installed meanwhile shows up. A list that could
// not be read, the first time or again, shows no hints and never stops a message being sent; it is
// asked for again a little later. For agy the hints also say that it is being read or could not be,
// give up on it after a while, and ask again as soon as another name is typed.
import { request } from './api.ts';
import type { Skill, SkillList } from './skills.ts';

/** How long a list is shown before it is read again. */
const KEEP_MS = 5 * 60_000;
/** How long a list that could not be read waits before it is asked for again. */
const RETRY_MS = 30_000;
/** How long agy's list is waited for. */
const WAIT_MS = 20_000;

class SkillHints {
	/** By `client folder`: the list last read. */
	lists = $state<Record<string, Skill[]>>({});
	/** By the same key: agy's list is on its way, or could not be read. */
	states = $state<Record<string, 'reading' | 'unreadable'>>({});
	/** By the same key: when it was last asked for. */
	#askedAt = new Map<string, number>();

	/** The list of the client in the folder; null until it has been read. */
	get(client: string, folder: string): Skill[] | null {
		return this.lists[`${client} ${folder}`] ?? null;
	}

	/** Where agy's list of the folder stands while there is none to show. */
	state(client: string, folder: string): 'reading' | 'unreadable' | null {
		const key = `${client} ${folder}`;
		return key in this.lists ? null : (this.states[key] ?? null);
	}

	/** Read the list of the client in the folder, unless it was asked for a short while ago.
	 *  `anew`: another name is being typed, so one that could not be read is asked for at once. */
	async load(client: string, folder: string, anew = false): Promise<void> {
		const key = `${client} ${folder}`;
		const asked = this.#askedAt.get(key);
		const again = anew && this.states[key] === 'unreadable';
		if (!again && asked !== undefined && Date.now() - asked < (key in this.lists ? KEEP_MS : RETRY_MS)) return;
		this.#askedAt.set(key, Date.now());
		const waited = client === 'agy';
		// An old list of agy's may name a skill that is gone: it is not offered while it is read again.
		if (waited) {
			delete this.lists[key];
			this.states[key] = 'reading';
		}
		const result = await request<SkillList>(`/api/skills?client=${encodeURIComponent(client)}&folder=${encodeURIComponent(folder)}`, waited ? { signal: AbortSignal.timeout(WAIT_MS) } : undefined);
		delete this.states[key];
		if (result.ok && Array.isArray(result.value.skills)) this.lists[key] = result.value.skills;
		else {
			delete this.lists[key];
			if (waited) this.states[key] = 'unreadable';
		}
	}
}

export const skillHints = new SkillHints();
