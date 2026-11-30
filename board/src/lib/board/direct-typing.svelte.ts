// 直打 on this page: for which agent it is on, whether it is paused, and what was typed and not
// sent. `DirectInput` says what the box's events type; this sends it through the 終端分頁's own
// sender, and only while the agent it was typed for is the one shown.
import { DirectInput, unsentOf, type BoxEvent, type Unsent } from './direct-typing.ts';
import { screenView } from './screen-view.svelte.ts';
import type { KeyInput } from './screen.ts';

/** What is kept, for this browser tab alone, across a reload (a login that ran out makes one):
 *  another tab must not put it into its draft too. */
const KEPT_KEY = 'lat-board-direct-unsent';

function savedKept(): Record<string, Unsent> {
	try {
		const saved: unknown = JSON.parse(sessionStorage.getItem(KEPT_KEY) ?? '{}');
		if (!saved || typeof saved !== 'object') return {};
		return Object.fromEntries(Object.entries(saved).filter(([, one]) => typeof one?.text === 'string' && Array.isArray(one.keys)));
	} catch {
		// The server has none, and a browser may block it.
		return {};
	}
}

class DirectTyping {
	/** The agent it was turned on for; null while off. */
	agentId = $state<string | null>(null);
	/** Nothing is sent until it is turned off and on again. */
	paused = $state(false);
	/** The Enters and Backspaces that were not sent, named while it is paused. */
	keys = $state.raw<KeyInput[]>([]);
	/** What was typed for an agent and not sent, by agent, once 直打 ended: only for its own page. */
	kept = $state<Record<string, Unsent>>(savedKept());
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

	/** End it; what was not sent is kept for the agent it was typed for. `seen`: the user ended it
	 *  here, with the keys that were not sent named in front of them. */
	stop(seen = false): void {
		const input = this.#input;
		const keys = seen ? [] : this.keys;
		this.#input = null;
		this.#box = null;
		this.agentId = null;
		this.paused = false;
		this.keys = [];
		if (input) this.#keep(input.agent, { text: input.unsent, keys }, 'after');
	}

	pause(): void {
		this.#pause({ text: '', keys: [] }, 'before');
	}

	/** What was kept for this agent, handed over once. */
	take(agentId: string): Unsent {
		const kept = this.kept[agentId] ?? { text: '', keys: [] };
		delete this.kept[agentId];
		this.#save();
		return kept;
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
		if (!input.paused && screenView.blocked !== null) this.pause();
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
		if (refused.length) this.#pause(unsentOf(refused), 'after');
	}

	/** A request to `agentId` failed: its own 直打 pauses, and gets back what certainly was not sent. */
	#failed(agentId: string, inputs: KeyInput[]): void {
		const unsent = unsentOf(inputs.filter((input) => this.#typed.has(input)));
		// Typed before whatever the box, or what is kept, holds by now.
		if (this.#input?.agent === agentId) this.#pause(unsent, 'before');
		else this.#keep(agentId, unsent, 'before');
	}

	#pause(unsent: Unsent, place: 'before' | 'after'): void {
		if (!this.#input) return;
		this.#show(this.#input.pause(unsent.text, place === 'after'));
		this.keys = place === 'after' ? [...this.keys, ...unsent.keys] : [...unsent.keys, ...this.keys];
		this.paused = true;
	}

	#keep(agentId: string, unsent: Unsent, place: 'before' | 'after'): void {
		if (!unsent.text && !unsent.keys.length) return;
		const old = this.kept[agentId] ?? { text: '', keys: [] };
		const [first, second] = place === 'before' ? [unsent, old] : [old, unsent];
		this.kept[agentId] = { text: first.text + second.text, keys: [...first.keys, ...second.keys] };
		this.#save();
	}

	#save(): void {
		try {
			sessionStorage.setItem(KEPT_KEY, JSON.stringify(this.kept));
		} catch {
			// Blocked storage: kept until the page goes.
		}
	}

	/** At once: the next event must find the box as `DirectInput` has it. The cursor stays by the
	 *  text it was at when more comes before it. */
	#show(text: string | null): void {
		const box = this.#box;
		if (text === null || !box || box.value === text) return;
		const added = text.endsWith(box.value) ? text.length - box.value.length : 0;
		const [start, end] = [box.selectionStart + added, box.selectionEnd + added];
		box.value = text;
		box.setSelectionRange(start, end);
	}
}

export const directTyping = new DirectTyping();
