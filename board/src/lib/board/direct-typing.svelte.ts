// 直打 on this page: for which agent it is on, whether it is paused, and what was typed and not
// sent. `DirectInput` says what the box's events type; this sends it through the 終端分頁's own
// sender, and only while the agent it was typed for is the one shown.
import { reloadingForLogin } from './api.ts';
import { holdsUnsent } from './build-update.ts';
import { DirectInput, unsentOf, type BoxEvent, type Unsent } from './direct-typing.ts';
import { saveUnsent, takeUnsent, UNSENT_LIFE_MS } from './direct-unsent.ts';
import { holdsLoose } from './link-open.ts';
import { screenView } from './screen-view.svelte.ts';
import type { KeyInput } from './screen.ts';
import { testDevice } from './test-device.svelte.ts';

const isTyped = (input: KeyInput) => screenView.typed.has(input);

/** How long what a composition ended with waits. Its end comes before the box's `blur`, and may
 *  come before the page is hidden: either within this time means that it was not chosen. */
const CHOSEN_MS = 50;

class DirectTyping {
	/** The agent it was turned on for; null while off. */
	agentId = $state<string | null>(null);
	/** Nothing is sent until it is turned off and on again. */
	paused = $state(false);
	/** It paused while something typed had gone too long without its answer: that may still arrive. */
	stalled = $state(false);
	/** The keys that were not sent, named while it is paused. */
	keys = $state.raw<KeyInput[]>([]);
	/** What was typed for an agent and not sent, by agent, once 直打 ended: only for its own page. */
	kept = $state<Record<string, Unsent>>({});
	/** The drafts unsent text was added to, and what each held before: that is what may be saved of
	 *  it until it is sent or emptied. By agent; '' is the controllers'. */
	drafts = $state<Record<string, string>>({});
	/** On, for the agent whose 終端分頁 this phone shows now. */
	readonly on = $derived(this.agentId !== null && this.agentId === screenView.agentId && screenView.phone);
	#input: DirectInput | null = null;
	#box: HTMLTextAreaElement | null = null;
	/** What a composition just ended with and what was typed since, in order, until `CHOSEN_MS` are over. */
	#held: KeyInput[] = [];
	#chosen: ReturnType<typeof setTimeout> | undefined;
	/** When unsent text last came back. */
	#since = 0;

	constructor() {
		screenView.onfailed = (agentId, unsent) => this.#failed(agentId, unsent);
		// Deleting too little, and saying so, is safe; going on after the key was let go is not.
		screenView.onlate = (agentId, stalled) => {
			this.#failed(agentId, screenView.withdraw(agentId));
			if (this.#input?.agent !== agentId) return;
			this.pause();
			this.stalled ||= stalled;
		};
		// Only in memory: the page does not load itself again while there is any, and asks before leaving.
		const unsent = () => !!this.#input?.unsent || this.#held.length > 0 || this.keys.length > 0 || Object.keys(this.kept).length > 0 || Object.keys(this.drafts).length > 0;
		// Not forever, as an agent's page may never be opened again.
		holdsUnsent(() => unsent() && Date.now() - this.#since < UNSENT_LIFE_MS);
		holdsLoose({ label: '直打沒送出的字', present: unsent, discard: () => true });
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
		this.stalled = false;
		this.keys = [];
		if (!input) return;
		this.#keep(input.agent, { text: input.unsent, keys }, 'after');
		this.#keep(input.agent, unsentOf(this.#takeHeld()), 'before');
		// Nothing typed goes on being sent afterwards but what a request already carries.
		this.#keep(input.agent, unsentOf(screenView.withdraw(input.agent), isTyped), 'before');
	}

	/** The page goes: written down only when it is for the login screen. */
	leave(): void {
		this.stop();
		if (reloadingForLogin() && testDevice.view === null) saveUnsent($state.snapshot(this.kept), performance.timeOrigin);
	}

	/** The page has started: what was written down before the login screen, once. */
	restore(): void {
		for (const [agentId, unsent] of Object.entries(takeUnsent(testDevice.view !== null))) this.#keep(agentId, unsent, 'before');
	}

	pause(): void {
		this.#pause({ text: '', keys: [] }, 'before');
	}

	/** What was kept for this agent, handed over once. */
	take(agentId: string): Unsent {
		const kept = this.kept[agentId] ?? { text: '', keys: [] };
		delete this.kept[agentId];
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
				this.pause();
				continue;
			}
			if (!input.paused && (event.type === 'compositionend' || this.#held.length)) {
				this.#held.push(operation.input);
				this.#chosen ??= setTimeout(() => this.#sendHeld(), CHOSEN_MS);
			} else if (input.paused || !screenView.type(operation.agent, operation.input)) refused.push(operation.input);
		}
		if (refused.length) this.#pause(unsentOf(refused), 'after');
	}

	/** The box lost the focus or the page was hidden: what a composition just ended with was not chosen. */
	left(): void {
		// As in `handle`: removing the box takes its focus too.
		if (this.on && this.#held.length) this.pause();
	}

	#takeHeld(): KeyInput[] {
		clearTimeout(this.#chosen);
		this.#chosen = undefined;
		return this.#held.splice(0);
	}

	#sendHeld(): void {
		if (document.hidden) return this.pause();
		const agent = this.#input!.agent;
		const held = this.#takeHeld();
		const refused = held.findIndex((input) => !screenView.type(agent, input));
		if (refused >= 0) this.#pause(unsentOf(held.slice(refused)), 'before');
	}

	/** A request to `agentId` failed: its own 直打 pauses, and gets back what certainly was not sent. */
	#failed(agentId: string, inputs: KeyInput[]): void {
		// Presses alone are the 按鍵面板's or the computer's own, and its notice says enough.
		if (this.#input?.agent !== agentId && !inputs.some(isTyped)) return;
		const unsent = unsentOf(inputs, isTyped);
		// Typed before whatever the box, or what is kept, holds by now.
		if (this.#input?.agent === agentId) this.#pause(unsent, 'before');
		else this.#keep(agentId, unsent, 'before');
	}

	#pause(unsent: Unsent, place: 'before' | 'after'): void {
		if (!this.#input) return;
		this.#since = Date.now();
		// In the order typed: what failed, what no request carries yet, what is held, what the box
		// holds by now, and what was refused just now.
		const queued = [unsentOf(screenView.withdraw(this.#input.agent), isTyped), unsentOf(this.#takeHeld())];
		const before = place === 'before' ? [unsent, ...queued] : queued;
		const after = place === 'after' ? unsent : { text: '', keys: [] };
		this.#show(this.#input.pause(before.map(({ text }) => text).join('')));
		this.#show(this.#input.pause(after.text, true));
		this.keys = [...before.flatMap(({ keys }) => keys), ...this.keys, ...after.keys];
		this.paused = true;
	}

	#keep(agentId: string, unsent: Unsent, place: 'before' | 'after'): void {
		if (!unsent.text && !unsent.keys.length) return;
		this.#since = Date.now();
		const old = this.kept[agentId] ?? { text: '', keys: [] };
		const [first, second] = place === 'before' ? [unsent, old] : [old, unsent];
		this.kept[agentId] = { text: first.text + second.text, keys: [...first.keys, ...second.keys] };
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
