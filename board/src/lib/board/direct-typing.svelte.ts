// 直打 on this page: for which agent it is on, whether it is paused, and what was typed and not
// sent. `DirectInput` says what the box's events type; this sends it through the 終端分頁's own
// sender, and only while the agent it was typed for is the one shown.
import { reloadingForLogin } from './api.ts';
import { holdsUnsent } from './build-update.ts';
import { addToRound, byRound, DirectInput, unsentOf, wholeOf, type BoxEvent, type Round, type Step, type Unsent } from './direct-typing.ts';
import { saveUnsent, takeUnsent } from './direct-unsent.ts';
import { holdsLoose } from './link-open.ts';
import { screenView } from './screen-view.svelte.ts';
import type { KeyInput } from './screen.ts';
import { testDevice } from './test-device.svelte.ts';

const isTyped = (input: KeyInput) => screenView.typed.has(input);

/** How long what a composition ended with waits. Its end comes before the box's `blur`, and may
 *  come before the page is hidden: either within this time means that it was not chosen. */
const CHOSEN_MS = 50;
/** How long after the 按鍵面板 took the box's focus a composition ending, and the box's leaving, are that. */
const FOR_KEYS_MS = 300;
/** A word of a spaced alphabet, as Gboard composes one until a space: chosen as it stands. Anything
 *  else a composition holds (zhuyin, a guess of the characters not yet confirmed, pinyin or Cangjie
 *  keys of an input method that shows them in the box) is still to be chosen. */
const SPACED_WORD = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}][\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{M}\p{Nd}'’-]*$/u;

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
	/** What those agents are called, as their pages last said. */
	names = $state<Record<string, string>>({});
	/** On, for the agent whose 終端分頁 this phone shows now. */
	readonly on = $derived(this.agentId !== null && this.agentId === screenView.agentId && screenView.phone);
	/** What `kept` is made of. */
	#rounds: Record<string, Round[]> = {};
	/** When each round began, by agent, by the page's clock; the last one's is also the one that is on. */
	#begun: Record<string, number[]> = {};
	#input: DirectInput | null = null;
	#box: HTMLTextAreaElement | null = null;
	/** What a composition just ended with and what was typed since, in order, until `CHOSEN_MS` are over. */
	#held: KeyInput[] = [];
	#chosen: ReturnType<typeof setTimeout> | undefined;
	#rereading = false;
	/** Until when the box's focus is being taken by the 按鍵面板 (`leaveForKeys`). */
	#forKeysUntil = -Infinity;

	constructor() {
		screenView.onfailed = (agentId, unsent) => this.#failed(agentId, unsent);
		// A press of the 按鍵面板 comes after the word typed before it, which the box still holds: only
		// a press that is sent, not one that a closed notice keeps from being one.
		const press = screenView.press.bind(screenView);
		screenView.press = (input) => {
			this.finishWord();
			press(input);
		};
		// Deleting too little, and saying so, is safe; going on after the key was let go is not.
		screenView.onlate = (agentId, stalled) => {
			// Once it has ended nothing typed is queued any more: what is, is pressed since, and goes.
			if (this.#input?.agent !== agentId) return;
			this.pause();
			this.stalled ||= stalled;
		};
		// Only in memory: the page does not load itself again while there is any, and asks before leaving.
		const unsent = () => !!this.#input?.unsent || this.#held.length > 0 || this.keys.length > 0 || Object.keys(this.kept).length > 0 || screenView.typedPending;
		// What was typed may still come back while it has no answer.
		holdsUnsent(unsent);
		const names = () => Object.keys(this.kept).map((id) => this.names[id]).filter(Boolean).join('、');
		holdsLoose({
			get label() {
				return `直打沒送出的字${names() ? `（${names()}）` : ''}`;
			},
			present: unsent,
			discard: () => true
		});
	}

	start(): void {
		this.stop();
		if (screenView.agentId === null || !screenView.phone || screenView.blocked !== null) return;
		this.agentId = screenView.agentId;
		this.#input = new DirectInput(this.agentId);
		(this.#begun[this.agentId] ??= []).push(performance.now());
	}

	/** End it; what was not sent is kept for the agent it was typed for. */
	stop(): void {
		const input = this.#input;
		const keys = this.keys;
		this.#input = null;
		this.#box = null;
		this.agentId = null;
		this.paused = false;
		this.stalled = false;
		this.keys = [];
		if (!input) return;
		// Nothing goes on being sent afterwards, a press either, but what a request already carries.
		const rest = [unsentOf(screenView.withdraw(input.agent), isTyped), unsentOf(this.#takeHeld()), { text: input.unsent, keys }];
		this.#keep(input.agent, { text: rest.map(({ text }) => text).join(''), keys: rest.flatMap((one) => one.keys) }, 'after', this.#latest(input.agent));
	}

	/** The page goes: written down only when it is for the login screen. */
	leave(): void {
		this.stop();
		if (reloadingForLogin() && testDevice.view === null) saveUnsent($state.snapshot(this.kept), performance.timeOrigin);
	}

	/** The page has started: what was written down before the login screen, once. */
	restore(): void {
		for (const [agentId, unsent] of Object.entries(takeUnsent(testDevice.view !== null))) this.#keep(agentId, unsent, 'before', -Infinity);
	}

	pause(): void {
		this.#pause({ text: '', keys: [] }, 'before');
	}

	/** The user put what was kept for this agent into the box, or wants it gone. */
	drop(agentId: string): void {
		delete this.kept[agentId];
		delete this.#rounds[agentId];
		delete this.names[agentId];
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
		this.#run(input, input.event(event), event.type === 'compositionend');
	}

	/** Before a key of the 按鍵面板: the word in the box goes first, so the two arrive in the order typed. */
	finishWord(): void {
		const input = this.#input;
		if (!input || !this.on || input.paused) return;
		this.#run(input, input.finish(), false);
	}

	/** Whether the box's focus is being moved out and back by the page itself (`#reread`). */
	get rereading(): boolean {
		return this.#rereading;
	}

	#run(input: DirectInput, step: Step, composed: boolean): void {
		const emptied = !!this.#box?.value && step.box === '';
		this.#show(step.box);
		const refused: KeyInput[] = [];
		for (const operation of step.operations) {
			if (operation.kind === 'pause') {
				this.pause();
				continue;
			}
			if (!input.paused && (composed || this.#held.length)) {
				this.#held.push(operation.input);
				this.#chosen ??= setTimeout(() => this.#sendHeld(), CHOSEN_MS);
			} else if (input.paused || !screenView.type(operation.agent, operation.input)) refused.push(operation.input);
		}
		if (refused.length) this.#pause(unsentOf(refused), 'after');
		if (emptied && this.#box?.value === '') this.#reread();
	}

	/** The keyboard keeps its own copy of the text before the cursor and does not read the box again
	 *  when the page empties it: its corrections would be typed on top of what was sent, and its
	 *  Backspaces spent on that copy (#792). Moving the focus out and back makes it read the box again;
	 *  the keyboard stays up. That blur is the page's own: nothing that leaving the box starts follows. */
	#reread(): void {
		const box = this.#box;
		if (!box || document.activeElement !== box) return;
		this.#rereading = true;
		try {
			box.blur();
			box.focus({ preventScroll: true });
		} finally {
			this.#rereading = false;
		}
	}

	/** The 按鍵 button takes the focus from the box (DockKeys.svelte), which puts the keyboard away. A word
	 *  the keyboard was still composing there (Gboard composes each English word until a space) is ended
	 *  by that, and was chosen: it goes at once, and 直打 goes on. Anything else being composed (zhuyin, a
	 *  guess not yet confirmed) ends as any composition the user did not choose. */
	leaveForKeys(box: HTMLElement): void {
		this.#forKeysUntil = performance.now() + FOR_KEYS_MS;
		box.blur();
	}

	/** The box is typed in again, or a composition ended: what follows is not the 按鍵面板's doing. */
	backFromKeys(): void {
		this.#forKeysUntil = -Infinity;
	}

	/** Whether a composition that ends now, with `data`, was ended by the 按鍵面板 taking the focus and
	 *  counts as chosen. Only the first one does. */
	chosenForKeys(data: string | null | undefined): boolean {
		if (performance.now() >= this.#forKeysUntil) return false;
		this.#forKeysUntil = performance.now() + FOR_KEYS_MS;
		const word = SPACED_WORD.test(data ?? '');
		// Its leaving, which follows, still is (`left`); nothing after that.
		queueMicrotask(() => this.backFromKeys());
		return word;
	}

	/** The box lost the focus or the page was hidden: what a composition just ended with was not chosen. */
	left(): void {
		if (this.#rereading) return;
		// Its word was chosen (`leaveForKeys`): what is held goes as it would have.
		if (performance.now() < this.#forKeysUntil && this.#input && !this.#input.paused) return;
		// As in `handle`: removing the box takes its focus too.
		if (this.on && this.#held.length) this.pause();
	}

	/** The page was hidden: it may sleep, and what no request carries yet would go in after that. */
	hidden(): void {
		this.left();
		if (this.on && screenView.waitsFor(this.#input!.agent)) this.pause();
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

	/** When the agent's latest round began. */
	#latest(agentId: string): number {
		return this.#begun[agentId]?.at(-1) ?? -Infinity;
	}

	/** A request to `agentId` failed: its own 直打 pauses, and gets back what certainly was not sent
	 *  of what was typed since it was turned on; the rest is kept, with its own round. */
	#failed(agentId: string, inputs: KeyInput[]): void {
		// Presses alone are the 按鍵面板's or the computer's own, and its notice says enough.
		if (this.#input?.agent !== agentId && !inputs.some(isTyped)) return;
		const on = this.#input?.agent === agentId ? this.#latest(agentId) : null;
		let own: Unsent = { text: '', keys: [] };
		// One request is under way at a time, and none once its round has ended: each round's was
		// typed before whatever the box, or what is kept of that round, holds by now.
		for (const round of byRound(inputs, this.#begun[agentId] ?? [], (input) => screenView.typed.get(input)?.page)) {
			const unsent = unsentOf(round.inputs, isTyped);
			if (round.since === on) own = unsent;
			else this.#keep(agentId, unsent, 'before', round.since);
		}
		if (on !== null) this.#pause(own, 'before');
	}

	#pause(unsent: Unsent, place: 'before' | 'after'): void {
		if (!this.#input) return;
		// In the order typed: what failed, what no request carries yet, what is held, what the box
		// holds by now, and what was refused just now.
		// Once it has paused nothing typed is queued: what is, is pressed since, and goes.
		const queued = this.paused ? [] : [unsentOf(screenView.withdraw(this.#input.agent), isTyped), unsentOf(this.#takeHeld())];
		const before = place === 'before' ? [unsent, ...queued] : queued;
		const after = place === 'after' ? unsent : { text: '', keys: [] };
		this.#show(this.#input.pause(before.map(({ text }) => text).join('')));
		this.#show(this.#input.pause(after.text, true));
		this.keys = [...before.flatMap(({ keys }) => keys), ...this.keys, ...after.keys];
		this.paused = true;
	}

	#keep(agentId: string, unsent: Unsent, place: 'before' | 'after', since: number): void {
		if (!unsent.text && !unsent.keys.length) return;
		this.#rounds[agentId] = addToRound(this.#rounds[agentId] ?? [], since, unsent, place);
		this.kept[agentId] = wholeOf(this.#rounds[agentId]);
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
