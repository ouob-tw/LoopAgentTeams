// What the page keeps about messages to controllers: the sent log of the controllers it has
// opened, and whether Enter sends on this device.
import { MediaQuery } from 'svelte/reactivity';
import type { SentEntry } from './answers.ts';
import { request } from './api.ts';
import { hasPendingAgySwitch } from './agy-switch-request.ts';
import { CLOSED_REASON, ENTER_NEWLINE_QUERY, type SendResponse } from './messages.ts';
import { NO_CHOICE, type ModelChoice } from './models.ts';
import { CHECK_FIRST_TEXT, MESSAGE_TEXT, RESUME_PENDING_TEXT, wakeText, type AbandonResponse, type WakeResponse, type WakeView } from './wake.ts';

/** True when Enter makes a new line and only the button sends. */
export const enterMakesNewline = new MediaQuery(ENTER_NEWLINE_QUERY, false);

export interface Outcome {
	ok: boolean;
	reason: string | null;
	/** After a refused wake: the open resume attempt the user may give up. */
	abandon?: string | null;
	/** No usable answer came, or a wake's text was not seen to arrive: it may have been done. */
	unknown?: true;
	/** A wake's entry in the sent log, whose text is still looked for. */
	entryId?: string;
	/** A permission pick only: the agent was restarted for it (a switch or a relink), not switched in place. */
	restarted?: boolean;
	nativeSwitch?: 'pending' | 'applied';
	agyApplied?: import('./models.ts').ModelChoice;
	alreadySet?: boolean;
}

/** No answer came back, so the message may or may not have been typed into the client. */
const UNKNOWN_OUTCOME = '沒有收到看板伺服器的回應，不確定有沒有送出；重送前請先看該主控的送出紀錄。';

/** A log read with no answer by then has failed. */
const LOAD_MS = 30_000;
/** How often, and how many times, a wake's text is looked for before the box is let go. */
const ARRIVAL_MS = 1_000;
const ARRIVAL_LOOKS = 30;

class Messaging {
	/** Sent log by controller ID, newest first; a controller is missing until its log is loaded. */
	sent = $state<Record<string, SentEntry[]>>({});
	loadFailed = $state<Record<string, boolean>>({});
	/** Why the server could not bring the sent log up to date, by controller ID: what the list shows
	 *  of an answer's state may then be out of date. */
	logError = $state<Record<string, string | null>>({});
	/** The latest load started per controller; an older one that answers later is dropped. */
	#loads: Record<string, number> = {};

	/** The log as this read had it, also when a newer read has taken over what is shown; null when it
	 *  could not be read. */
	async load(controllerId: string): Promise<SentEntry[] | null> {
		const switchPending = hasPendingAgySwitch(controllerId);
		const load = (this.#loads[controllerId] = (this.#loads[controllerId] ?? 0) + 1);
		const result = await request<{ entries?: SentEntry[]; logError?: string | null }>(`/api/messages?controller=${encodeURIComponent(controllerId)}`, { signal: AbortSignal.timeout(LOAD_MS) });
		if (!result.ok && result.unpaired) return null;
		// A switch waiting to reconnect will refresh its log after reading its exact result.
		if (!result.ok && result.kind === 'network' && (switchPending || hasPendingAgySwitch(controllerId))) return null;
		// A failure is reported below, unless a newer load has taken over.
		const entries = result.ok ? result.value.entries : undefined;
		const logError = result.ok ? (result.value.logError ?? null) : null;
		if (load !== this.#loads[controllerId]) return entries ?? null;
		if (entries) this.sent[controllerId] = entries;
		this.logError[controllerId] = entries ? logError : null;
		this.loadFailed[controllerId] = !entries;
		return entries ?? null;
	}

	#unknown(controllerId: string): Outcome {
		// The log tells whether the attempt was made, if the server can be reached again.
		void this.load(controllerId);
		return { ok: false, reason: UNKNOWN_OUTCOME };
	}

	/** One attempt; the caller keeps the text when it fails. */
	async send(controllerId: string, text: string): Promise<Outcome> {
		const result = await request<SendResponse>('/api/messages', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ controllerId, text })
		});
		if (!result.ok && result.kind === 'network') return this.#unknown(controllerId);
		if (!result.ok && result.unpaired) return { ok: false, reason: '這台裝置已不是登入狀態，沒有送出。' };
		const body = (result.ok ? result.value : result.body) as SendResponse | null | undefined;
		if (!result.ok && result.status === 400) return { ok: false, reason: '看板伺服器不接受這則訊息，沒有送出。' };
		if (!body?.entry) return this.#unknown(controllerId);

		// Its client is gone (the page had not heard): nothing was typed, so it is brought back with the text,
		// once (#1006). A refused wake says why, and the caller keeps the text.
		if (!body.ok && body.reason === CLOSED_REASON) return this.wake(controllerId, text);

		// The server's log is what every device sees, so read it again rather than patch the list.
		void this.load(controllerId);
		const logNote = body.logError ? `（送出紀錄寫入失敗：${body.logError}）` : '';
		return { ok: body.ok, reason: body.ok ? logNote || null : body.reason + logNote };
	}

	/** One wake of an ended controller; the caller keeps the text when it fails. The model and
	 *  effort apply only when the conversation is resumed. */
	async wake(controllerId: string, text: string, choice: ModelChoice = NO_CHOICE): Promise<Outcome> {
		const result = await request<WakeResponse>('/api/wake', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ controllerId, text, ...choice })
		});
		if (!result.ok && result.kind === 'network') return this.#unknown(controllerId);
		if (!result.ok && result.unpaired) return { ok: false, reason: '這台裝置已不是登入狀態，沒有送出。' };
		const body = (result.ok ? result.value : result.body) as WakeResponse | null | undefined;
		if (!result.ok && result.status === 400) return { ok: false, reason: '看板伺服器不接受這則訊息，沒有送出。' };
		if (!body?.entry) return this.#unknown(controllerId);

		void this.load(controllerId);
		const logNote = body.logError ? `（送出紀錄寫入失敗：${body.logError}）` : '';
		if (body.ok) {
			// One hcom could not tell about may take long: the box is let go at once, its text kept.
			const entry = body.entry.message === 'waiting' && body.entry.outcome !== 'pending' ? await this.arrival(controllerId, body.entry.id, ARRIVAL_LOOKS) : body.entry;
			if (entry?.message === 'lost') return { ok: false, reason: entry.messageReason ?? '沒有送達。' };
			if (!entry || entry.message === 'waiting' || entry.message === 'unknown') return { ok: false, unknown: true, reason: `${body.entry.outcome === 'pending' ? `${RESUME_PENDING_TEXT}；${CHECK_FIRST_TEXT}` : MESSAGE_TEXT.unknown}。`, entryId: body.entry.id };
			return { ok: true, reason: wakeText(entry) + logNote };
		}
		return { ok: false, reason: body.reason + logNote, abandon: body.abandon };
	}

	/** Follow a wake's text in the sent log, for so many looks, until it arrived or is lost; its entry as last
	 *  read, or null when it never was. */
	async arrival(controllerId: string, entryId: string, looks: number): Promise<WakeView | null> {
		let seen: WakeView | null = null;
		for (let look = 0; look < looks; look++) {
			await new Promise((resolve) => setTimeout(resolve, ARRIVAL_MS));
			const entry = (await this.load(controllerId))?.find((one) => one.kind === 'wake' && one.id === entryId);
			if (entry?.kind === 'wake') seen = entry;
			if (seen && seen.message !== 'waiting') return seen;
		}
		return seen;
	}

	/** Give up an open resume attempt, after the user confirmed it. */
	async abandon(controllerId: string, wakeId: string): Promise<Outcome> {
		const result = await request<AbandonResponse>('/api/wake/abandon', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ controllerId, wakeId })
		});
		// No answer is reported below.
		const body = (result.ok ? result.value : result.body) as AbandonResponse | null | undefined;
		void this.load(controllerId);
		if (!body || typeof body.ok !== 'boolean') return { ok: false, reason: '沒有收到看板伺服器的回應，請看送出紀錄確認是否已放棄。' };
		return { ok: body.ok, reason: body.ok ? null : `${body.reason}${body.logError ? `：${body.logError}` : ''}` };
	}
}

export const messaging = new Messaging();
