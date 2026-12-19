// The tracker behind each folder's ticket numbers, read from the server when a page first shows
// that folder's agent, and again once it is old. Until it is known the numbers show as plain text.
import { request } from './api.ts';
import type { IssueTracker } from './issue-links.ts';

/** How long an answer is used before it is read again; the server itself asks GitHub once a day. */
const KEEP_MS = 60 * 60_000;
/** How long a folder that could not be read waits before it is asked for again. */
const RETRY_MS = 60_000;

class IssueTrackers {
	#known = $state.raw<Record<string, IssueTracker | null>>({});
	/** By folder: when it may be asked for again. */
	#nextAt = new Map<string, number>();

	/** The folder's tracker; null while not known, or when it has none. */
	get(folder: string | null | undefined): IssueTracker | null {
		return (folder && this.#known[folder]) || null;
	}

	/** Read the folder's tracker, unless it was read a short while ago. */
	async load(folder: string | null | undefined): Promise<void> {
		if (!folder || Date.now() < (this.#nextAt.get(folder) ?? 0)) return;
		this.#nextAt.set(folder, Date.now() + KEEP_MS);
		const result = await request<{ tracker: IssueTracker | null }>(`/api/issue-tracker?folder=${encodeURIComponent(folder)}`);
		if (!result.ok) {
			this.#nextAt.set(folder, Date.now() + RETRY_MS);
			return;
		}
		// The same answer again leaves every text as it is rendered.
		const { tracker } = result.value;
		if (JSON.stringify(this.#known[folder]) !== JSON.stringify(tracker)) this.#known = { ...this.#known, [folder]: tracker };
	}
}

export const issueTrackers = new IssueTrackers();
