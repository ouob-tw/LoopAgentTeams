// The 終端分頁 open on this page, shared by its panel, the 按鍵面板 and the command line: whose
// screen it shows, the latest update, whether keys may be sent now, and whether this is a phone.
// A phone, or a tablet, is a device whose main pointer is not a fine one that can hover, whatever
// the width of its screen. Each agent keeps its sender while the page is open, so a press waiting for
// its 恢復畫面 still waits when the panel is shown again, after a reconnect for one.
import { testDevice } from './test-device.svelte.ts';
import { createRequest, request } from './api.ts';
import { notTyped } from './keys-answer.ts';
import { KeySender, type KeysAnswer } from './key-sender.ts';
import { KEYS_UNSURE_TEXT, MAX_INPUTS, type KeyInput, type KeysResponse, type ScreenUpdate, type ServerTimes, type TypingLimits } from './screen.ts';
import { ServerClock } from './server-clock.ts';
import { hasLate, hasStalled, joinTyped, LATE_MS, STALL_MS, STOP_MS, typedLimit, typingLimits } from './typed-pace.ts';
import { toasts } from './toasts.svelte.ts';
import { agentControl } from './agent-control.svelte.ts';

const DESKTOP = '(pointer: fine) and (hover: hover)';

class ScreenView {
	/** The agent whose 終端分頁 is shown now; null while none is. */
	agentId = $state<string | null>(null);
	/** Its latest update; null until the first comes. */
	update = $state.raw<ScreenUpdate | null>(null);
	/** Keys are refused until the 恢復畫面 of a request that failed or may not have arrived. */
	waiting = $state(false);
	/** Whether this device is a phone or a tablet, as its main pointer tells. */
	phone = $state(false);
	/** Whether keys pressed now go straight into the pane (a computer's direct operation). */
	direct = $state(false);
	/** Told when a request to an agent failed or may not have arrived, with the inputs certain not to
	 *  have been typed in (直打 puts its own back into its box). */
	onfailed: ((agentId: string, unsent: KeyInput[]) => void) | null = null;
	/** Told that Backspaces typed for an agent have waited too long to be sent, or (`stalled`) that
	 *  something typed has gone too long without its answer. */
	onlate: ((agentId: string, stalled: boolean) => void) | null = null;
	/** The inputs sent by `type`, as against presses, and when each was typed. */
	readonly typed = new WeakMap<KeyInput, number>();
	#senders = new Map<string, KeySender>();
	#clock = new ServerClock();

	constructor() {
		if (typeof matchMedia !== 'function') return;
		const query = matchMedia(DESKTOP);
		this.phone = !query.matches;
		query.addEventListener('change', () => (this.phone = !query.matches));
	}

	/** Why keys cannot be sent now, or null when they can. Before the first screen comes they can:
	 *  typing into the pane does not need the page's screen. */
	get blocked(): string | null {
		const locked = testDevice.lockedReason(this.agentId);
		if (locked) return locked;
		const unread = this.update && !this.update.ok ? this.update.reason : null;
		if (this.waiting) return unread ? `${KEYS_UNSURE_TEXT}；重新讀畫面失敗：${unread}` : KEYS_UNSURE_TEXT;
		return unread;
	}

	/** The panel shows this agent's screen, with its own sender: nothing carried over from another agent. */
	open(agentId: string): void {
		this.agentId = agentId;
		this.update = null;
		const sender = this.#senders.get(agentId) ?? this.#newSender(agentId);
		this.#senders.set(agentId, sender);
		this.waiting = sender.waiting;
	}

	/** The sender of the agent shown now. */
	get #sender(): KeySender | undefined {
		return this.agentId === null ? undefined : this.#senders.get(this.agentId);
	}

	#newSender(agentId: string): KeySender {
		const sender: KeySender = new KeySender({
			limit: (queue, last) => (queue.some((input) => this.typed.has(input)) ? typedLimit(last, this.#clock.known) : MAX_INPUTS),
			ready: () => this.#checkLate(agentId),
			post: async (inputs, recovery) => {
				const sent = performance.now();
				const limits = inputs.some((input) => this.typed.has(input)) ? { stopAfterMs: STOP_MS, limits: typingLimits(inputs, this.typed, this.#clock, sent) ?? undefined } : {};
				return postKeys(agentId, inputs, recovery, limits, (times) => this.#clock.learn(times, sent, performance.now()));
			},
			// Any answer but a server error means the server heard it.
			askRecovery: async (recovery) => {
				const result = await request('/api/agents/screen/recover', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: agentId, recovery }) });
				return result.ok || (result.status !== undefined && result.status < 500);
			},
			failed: (reason, unsent) => {
				this.onfailed?.(agentId, unsent);
				toasts.show('failed', `${KEYS_UNSURE_TEXT}：${reason ?? '沒有收到看板伺服器的回應。'}`);
			},
			changed: () => {
				if (this.#sender === sender) this.waiting = sender.waiting;
			}
		});
		return sender;
	}

	/** The panel no longer shows it. */
	close(agentId: string): void {
		if (this.agentId !== agentId) return;
		this.agentId = null;
		this.update = null;
	}

	/** An update from the open screen's stream. */
	received(agentId: string, update: ScreenUpdate): void {
		if (this.agentId !== agentId) return;
		this.update = update;
		this.#sender?.screen(update);
	}

	/** Send a press; one that cannot go now says why, never dropped unseen. */
	press(input: KeyInput): void {
		const blocked = this.blocked;
		if (blocked) toasts.show('info', `按鍵沒有送出：${blocked}`);
		else this.#sender?.press(input);
	}

	/** Send what was typed for `agentId`; false, and nothing queued or said, when another agent is
	 *  shown by now or keys cannot be sent: whoever typed it keeps it. */
	type(agentId: string, input: KeyInput): boolean {
		if (agentId !== this.agentId || this.blocked !== null) return false;
		// Text that waits is one input with the text before it, however much there is.
		const sender = this.#sender;
		if (sender?.extend((last) => joinTyped(last, input, this.typed))) return true;
		// Known as typed first: a request that cannot even be made fails inside `press`.
		this.typed.set(input, performance.now());
		// Also while a request is under way, which may take long.
		if ('key' in input && input.key === 'backspace') setTimeout(() => this.#checkLate(agentId), LATE_MS + 1);
		setTimeout(() => this.#checkLate(agentId), STALL_MS + 1);
		return sender?.press(input) ?? false;
	}

	/** Ask for the server's clock; typing goes on without its answer. */
	async askClock(): Promise<void> {
		const sent = performance.now();
		const result = await request<ServerTimes>('/api/server-clock', { cache: 'no-store' });
		if (result.ok) this.#clock.learn(result.value, sent, performance.now());
	}

	#checkLate(agentId: string): void {
		const sender = this.#senders.get(agentId);
		if (!sender) return;
		const now = performance.now();
		const stalled = hasStalled(sender.pending, this.typed, now);
		if (stalled || hasLate(sender.queued, this.typed, now)) this.onlate?.(agentId, stalled);
	}

	/** Whether anything typed, for any agent, has no answer yet. */
	get typedPending(): boolean {
		return [...this.#senders.values()].some((sender) => sender.pending.some((input) => this.typed.has(input)));
	}

	/** All that is to go to `agentId` and no request carries yet, presses too, taken back. */
	withdraw(agentId: string): KeyInput[] {
		return this.#senders.get(agentId)?.withdraw() ?? [];
	}
}

/** `limits` are for what was typed (直打), and have the answer say the server's clock: `told`. */
async function postKeys(
	agentId: string,
	inputs: KeyInput[],
	recovery: string,
	limits: { stopAfterMs?: number; limits?: TypingLimits },
	told: (times: unknown) => void
): Promise<KeysAnswer> {
	// A 401's body, which `request` leaves out: it alone tells the board's own from a proxy's.
	let refusal: unknown = null;
	const post = createRequest({
		fetch: async (path, init) => {
			const response = await fetch(path, init);
			if (response.status === 401) refusal = await response.clone().json().catch(() => null);
			return response;
		}
	});
	const result = await post<KeysResponse>('/api/agents/keys', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ session: agentId, keys: inputs, recovery, ...limits })
	});
	void agentControl.load(agentId);
	if (!result.ok && result.kind === 'network') return { kind: 'network' };
	const answer = (result.ok ? result.value : result.body) as Partial<KeysResponse> | null | undefined;
	told(answer?.clock);
	const unsent = result.ok ? notTyped(inputs, 200, answer) : notTyped(inputs, result.status, answer ?? refusal);
	// An answer that cannot be read says nothing of what was typed: as if none came back.
	if (typeof answer?.ok !== 'boolean') return { kind: 'network', notTyped: unsent };
	return { kind: 'answered', ok: answer.ok, reason: answer.reason ?? null, notTyped: unsent, ...(typeof answer.typingMs === 'number' && { typingMs: answer.typingMs }) };
}

export const screenView = new ScreenView();
