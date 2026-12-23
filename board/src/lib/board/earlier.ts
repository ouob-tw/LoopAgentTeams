// Reading an earlier page of a controller's or an agent's conversation from the page, so that
// leaving the page or opening another one also ends the read on the server.
import { createRequest, type Request } from './api.ts';
import type { TranscriptUpdate } from './transcript.ts';

/** Whose conversation: a controller's on its information page, an agent's on the Herdr 分頁, or one
 *  of the resident agent named after the colon. */
export type TranscriptFeed = 'controller' | 'agent' | `resident:${string}`;

/** Where a conversation's pages are read, its live feed, or what the user said in all of it. */
export function transcriptUrl(feed: TranscriptFeed, id: string, part: 'page' | 'events' | 'mine' = 'page'): string {
	const resident = feed.startsWith('resident:') ? feed.slice('resident:'.length) : null;
	const path = resident !== null ? `/api/residents/${encodeURIComponent(resident)}/transcript` : feed === 'agent' ? '/api/agents/transcript' : '/api/transcript';
	return `${path}${part === 'page' ? '' : `/${part}`}?${feed === 'controller' ? 'controller' : 'session'}=${encodeURIComponent(id)}`;
}

export type EarlierRead =
	| { kind: 'page'; update: TranscriptUpdate }
	/** The device is no longer logged in; the page is being reloaded. */
	| { kind: 'unpaired' }
	/** No answer came back. */
	| { kind: 'failed' }
	/** Cancelled before it finished; nothing about it should show. */
	| { kind: 'cancelled' };

/** At most one earlier-page read at a time. `cancel` ends it, including its request to the server. */
export class EarlierReads {
	#abort: AbortController | null = null;
	readonly #request: Request;

	constructor(fetch?: (url: string, init: { signal: AbortSignal }) => Promise<Response>, unpaired?: () => void) {
		this.#request = createRequest({ fetch: fetch && ((url, init) => fetch(url, { signal: init.signal! })), unpaired });
	}

	async read(controllerId: string, before: number, feed: TranscriptFeed = 'controller'): Promise<EarlierRead> {
		this.cancel();
		const abort = (this.#abort = new AbortController());
		try {
			const result = await this.#request<TranscriptUpdate>(`${transcriptUrl(feed, controllerId)}&before=${before}`, {
				signal: abort.signal
			});
			if (abort.signal.aborted) return { kind: 'cancelled' };
			if (result.ok) return { kind: 'page', update: result.value };
			if (result.unpaired) return { kind: 'unpaired' };
			// A refusal says why in the same form as a page.
			return result.body ? { kind: 'page', update: result.body as TranscriptUpdate } : { kind: 'failed' };
		} finally {
			if (this.#abort === abort) this.#abort = null;
		}
	}

	cancel(): void {
		this.#abort?.abort();
		this.#abort = null;
	}
}
