// 直打 on this page: for which agent it is on, whether it is paused, and what was typed and not
// sent. `DirectInput` says what the box's events type; this sends it through the 終端分頁's own
// sender, and only while the agent it was typed for is the one shown.
import { DirectInput, unsentText, type BoxEvent } from './direct-typing.ts';
import { screenView } from './screen-view.svelte.ts';
import type { KeyInput } from './screen.ts';

class DirectTyping {
	/** The agent it was turned on for; null while off. */
	agentId = $state<string | null>(null);
	/** Nothing is sent until it is turned off and on again. */
	paused = $state(false);
	/** What was typed for an agent and not sent, by agent, once 直打 ended: only for its own draft. */
	kept = $state<Record<string, string>>({});
	/** On, for the agent whose 終端分頁 this phone shows now. */
	readonly on = $derived(this.agentId !== null && this.agentId === screenView.agentId && screenView.phone);
	#input: DirectInput | null = null;
	#box: HTMLTextAreaElement | null = null;
	/** The inputs typed here and not pressed on the 按鍵面板, which share the sender's queue. */
	#typed = new WeakSet<KeyInput>();

	constructor() {
		screenView.onfailed = (agentId, unsent) => this.#failed(agentId, unsent);
	}

	start(): void {
		this.stop();
		if (screenView.agentId === null || !screenView.phone || screenView.blocked !== null) return;
		this.agentId = screenView.agentId;
		this.#input = new DirectInput(this.agentId);
	}

	/** End it; what was not sent is kept for the agent it was typed for. */
	stop(): void {
		const input = this.#input;
		this.#input = null;
		this.#box = null;
		this.agentId = null;
		this.paused = false;
		if (input?.unsent) this.kept[input.agent] = (this.kept[input.agent] ?? '') + input.unsent;
	}

	pause(): void {
		this.#pause();
	}

	/** The box, as it appears. */
	attach(box: HTMLTextAreaElement): void {
		this.#box = box;
		if (this.#input) this.#show(this.#input.unsent);
	}

	/** One event of the box. */
	handle(event: BoxEvent): void {
		const input = this.#input;
		// Another agent is shown by now: nothing more is typed, whatever the box still reports.
		// Removing the box can end a composition while the page updates, where no state may change, so
		// the dock ends 直打 and not this.
		if (!input || !this.on) return;
		if (!input.paused && screenView.blocked !== null) this.#pause();
		const step = input.event(event);
		this.#show(step.box);
		const refused: KeyInput[] = [];
		for (const operation of step.operations) {
			if (operation.kind === 'pause') {
				this.paused = true;
				continue;
			}
			// Known as typed first: a request that cannot even be made fails inside `type`.
			this.#typed.add(operation.input);
			if (input.paused || !screenView.type(operation.agent, operation.input)) refused.push(operation.input);
		}
		if (refused.length) this.#pause(unsentText(refused), true);
	}

	/** A request to `agentId` failed: its own 直打 pauses, and gets back what certainly was not sent. */
	#failed(agentId: string, unsent: KeyInput[]): void {
		const text = unsentText(unsent.filter((input) => this.#typed.has(input)));
		if (this.#input?.agent === agentId) this.#pause(text);
		else if (text) this.kept[agentId] = text + (this.kept[agentId] ?? '');
	}

	#pause(returned = '', after = false): void {
		if (!this.#input) return;
		this.#show(this.#input.pause(returned, after));
		this.paused = true;
	}

	/** At once: the next event must find the box as `DirectInput` has it. */
	#show(text: string | null): void {
		if (text !== null && this.#box && this.#box.value !== text) this.#box.value = text;
	}
}

export const directTyping = new DirectTyping();
