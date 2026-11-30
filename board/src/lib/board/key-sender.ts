// Sending the 按鍵面板's presses from one page into one agent's pane: in the order pressed, one request
// at a time, presses made meanwhile going together in the next. A request that fails or whose answer
// does not come back empties the queue and stops sending until the page gets the 恢復畫面 for it:
// a screen update listing the request's recovery ID, which may come before or after its answer.
// When no answer came back, the server is asked for that 恢復畫面 again and again until it takes
// the request, as the connection may be down; until then nothing else lets sending go on.
import { newId } from './new-id.ts';
import { MAX_INPUTS, type KeyInput, type ScreenUpdate } from './screen.ts';
import type { Trip } from './typed-pace.ts';

/** How a request ended: answered, all typed in or not and why; or no answer came back that can be
 *  read (`network`), so the server may not know it should read the screen again. `notTyped` are
 *  the request's inputs proven never typed in, in order; without it none are. `typingMs` is how
 *  long typing took, where the server says. */
export type KeysAnswer = ({ kind: 'answered'; ok: boolean; reason: string | null; typingMs?: number } | { kind: 'network' }) & { notTyped?: KeyInput[] };

export interface KeySenderHooks {
	/** Send the inputs, naming the request's recovery ID. */
	post: (inputs: KeyInput[], recovery: string) => Promise<KeysAnswer>;
	/** Ask the server for a 恢復畫面 for a request whose answer never came; true once it took it. */
	askRecovery: (recovery: string) => Promise<boolean>;
	/** How long after a try that did not get through to ask again. */
	retryMs?: number;
	/** A request failed or may not have arrived; `reason` is the server's, null when none came.
	 *  `unsent` are the inputs certain not to have been typed in, in order: its own `notTyped`, and
	 *  the queue behind them. One that may have arrived is never among them. */
	failed: (reason: string | null, unsent: KeyInput[]) => void;
	/** Something the page shows changed. */
	changed: () => void;
	newId?: () => string;
	/** How many of the queued inputs the next request may carry, given how the last one that was
	 *  answered went; `MAX_INPUTS` without it. */
	limit?: (queue: readonly KeyInput[], last: Trip | null) => number;
	/** Called before each request: what is taken back from the queue then is not in it. */
	ready?: () => void;
}

const RETRY_MS = 2_000;

export class KeySender {
	#queue: KeyInput[] = [];
	/** What the request under way carries. */
	#carried: KeyInput[] = [];
	#sending = false;
	#last: Trip | null = null;
	/** The recovery ID sending waits for; null while it may send. */
	#waiting: string | null = null;
	/** The awaited recovery ID the server has not taken yet; null when it has, or none is awaited. */
	#unasked: string | null = null;
	#asking = false;
	#retry: ReturnType<typeof setTimeout> | undefined;
	/** Every recovery ID screen updates have listed. */
	#recovered = new Set<string>();
	#hooks: KeySenderHooks;

	constructor(hooks: KeySenderHooks) {
		this.#hooks = hooks;
	}

	/** Whether presses are refused until the 恢復畫面 comes. */
	get waiting(): boolean {
		return this.#waiting !== null;
	}

	/** Queue one press; false, and nothing queued, while waiting for a 恢復畫面. */
	press(input: KeyInput): boolean {
		if (this.#waiting !== null) return false;
		this.#queue.push(input);
		void this.#pump();
		return true;
	}

	/** Have the queue's last input take more in: `joined` gives what it becomes, or null to leave it.
	 *  False when nothing changed. */
	extend(joined: (last: KeyInput) => KeyInput | null): boolean {
		const last = this.#queue.at(-1);
		const input = last && joined(last);
		if (!input) return false;
		this.#queue[this.#queue.length - 1] = input;
		return true;
	}

	/** What no request carries yet. */
	get queued(): readonly KeyInput[] {
		return this.#queue;
	}

	/** What has no answer yet: what the request under way carries, then the queue. */
	get pending(): readonly KeyInput[] {
		return [...this.#carried, ...this.#queue];
	}

	/** Take the queue back from the first input `own` names on, presses after it included, as they
	 *  were to follow it; what a request already carries is not touched. */
	withdraw(own: (input: KeyInput) => boolean): KeyInput[] {
		const from = this.#queue.findIndex(own);
		return from < 0 ? [] : this.#queue.splice(from);
	}

	/** Every screen update the page gets: one listing the awaited recovery ID lets sending go on. */
	screen(update: ScreenUpdate): void {
		for (const id of update.recovered) this.#recovered.add(id);
		if (this.#waiting !== null && this.#recovered.has(this.#waiting)) {
			this.#waiting = null;
			this.#unasked = null;
			clearTimeout(this.#retry);
			this.#hooks.changed();
		}
	}

	async #ask(): Promise<void> {
		const id = this.#unasked;
		if (id === null || this.#asking) return;
		this.#asking = true;
		const taken = await this.#hooks.askRecovery(id).catch(() => false);
		this.#asking = false;
		// Another request failed meanwhile: ask for its 恢復畫面 now.
		if (this.#unasked !== id) return void this.#ask();
		if (taken) this.#unasked = null;
		else this.#retry = setTimeout(() => void this.#ask(), this.#hooks.retryMs ?? RETRY_MS);
	}

	async #pump(): Promise<void> {
		if (this.#sending) return;
		this.#sending = true;
		try {
			for (;;) {
				this.#hooks.ready?.();
				if (!this.#queue.length || this.#waiting !== null) break;
				const batch = this.#queue.splice(0, this.#hooks.limit?.(this.#queue, this.#last) ?? MAX_INPUTS);
				const begun = performance.now();
				let id: string;
				try {
					id = (this.#hooks.newId ?? newId)();
				} catch (error) {
					// Nothing was sent: say so, and let the next press try again.
					this.#fail(error, batch);
					continue;
				}
				let answer: KeysAnswer;
				this.#carried = batch;
				try {
					answer = await this.#hooks.post(batch, id);
				} catch {
					// As if no answer came back: the server may or may not have the request.
					answer = { kind: 'network' };
				}
				this.#carried = [];
				if (answer.kind === 'answered') this.#last = { sent: batch.length, ms: performance.now() - begun, typingMs: answer.typingMs ?? null };
				if (answer.kind === 'answered' && answer.ok) continue;
				const unsent = [...(answer.notTyped ?? []), ...this.#queue.splice(0)];
				// Its 恢復畫面 may have come before the answer.
				if (!this.#recovered.has(id)) this.#waiting = id;
				if (answer.kind === 'network' && this.#waiting === id) {
					this.#unasked = id;
					void this.#ask();
				}
				this.#hooks.failed(answer.kind === 'answered' ? answer.reason : null, unsent);
				this.#hooks.changed();
			}
		} finally {
			this.#sending = false;
		}
	}

	/** The request was never made, so there is no 恢復畫面 to wait for: the queue goes and the next press tries again. */
	#fail(error: unknown, batch: KeyInput[]): void {
		const unsent = [...batch, ...this.#queue.splice(0)];
		this.#hooks.failed(`按鍵沒有送出（${error instanceof Error ? error.message : String(error)}）`, unsent);
		this.#hooks.changed();
	}
}
