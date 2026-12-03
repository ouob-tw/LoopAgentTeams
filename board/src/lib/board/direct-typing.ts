// 直打: what the box's input events type into one agent's pane. No Svelte and no DOM: events in,
// operations out, each with the agent it was typed for, and what the box must hold afterwards.
// Nothing is decided on a key press: a phone's keyboard reports nearly every key as 229, and may
// commit a Zhuyin character as plain `insertText` without composition events (Gboard, #784). So the
// box's own text is what is sent, once nothing is being composed and a word is finished, and the box
// is emptied; a Backspace is a delete asked for while the box is empty, which comes as `beforeinput`
// alone. A word stays in the box until it is finished because the keyboard corrects it there: it
// deletes from its own copy of the text before the cursor, which the box must still hold (#792).
// While paused the box is an ordinary one: nothing is sent, and what is typed stays in it.
import { keyKind, MAX_TEXT, TEXT_KIND, type KeyInput } from './screen.ts';

export interface BoxEvent {
	type: 'compositionstart' | 'compositionend' | 'beforeinput' | 'input';
	/** What the box holds as the event comes: for `beforeinput`, before the change. */
	value: string;
	inputType?: string;
	data?: string | null;
	isComposing?: boolean;
	/** A composition ended by something else than choosing, so its text may not be what the user would choose. */
	interrupted?: boolean;
}

export type Operation = { kind: 'type'; agent: string; input: KeyInput } | { kind: 'pause'; agent: string };

export interface Step {
	operations: Operation[];
	/** What the box must hold now; null to leave it alone, as while an input method composes in it. */
	box: string | null;
}

const BACKSPACE = /^delete(?:Content|Word|SoftLine|HardLine)Backward$/;
/** What finishes a word: a space or a punctuation mark at the end of what was put in. */
const FINISHING = /[\s.,;:!?)\]}"，。、！？；：」』）…]$/u;
/** One character that a word written with spaces is made of; anything else, Chinese too, is sent at once. */
const WORDLY = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Nd}'’-]$/u;
const isNewline = (event: BoxEvent) => /^insert(?:LineBreak|Paragraph)$/.test(event.inputType ?? '') || (event.inputType === 'insertText' && event.data === '\n');
/** Control characters a paste may carry, which a terminal would take as commands; not tab or newline. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** The text as inputs the server takes, never cutting a character in two. */
function textInputs(text: string): KeyInput[] {
	const inputs: KeyInput[] = [];
	let rest = text.replace(CONTROL, '');
	while (rest) {
		let end = Math.min(MAX_TEXT, rest.length);
		if (end < rest.length && /[\ud800-\udbff]/.test(rest[end - 1])) end--;
		inputs.push({ text: rest.slice(0, end) });
		rest = rest.slice(end);
	}
	return inputs;
}

/** What was typed and not sent: the text, to go back into the box, and the keys (Enters, Backspaces
 *  and the 按鍵面板's behind them), which a box cannot show: they are only named to the user, never
 *  applied to the text or sent. */
export interface Unsent {
	text: string;
	keys: KeyInput[];
}

/** `typed` tells what was typed from the 按鍵面板's presses, of which 1 to 4 are sent as text too:
 *  such a press is a key with that name. */
export function unsentOf(inputs: KeyInput[], typed: (input: KeyInput) => boolean = () => true): Unsent {
	const unsent: Unsent = { text: '', keys: [] };
	for (const input of inputs) {
		if (!('text' in input)) unsent.keys.push(input);
		else if (typed(input)) unsent.text += input.text;
		else unsent.keys.push(keyKind(input) === TEXT_KIND ? { key: input.text } : input);
	}
	return unsent;
}

/** What was not sent of one round of 直打 (from when it was turned on to when it ended), begun at `since`. */
export interface Round extends Unsent {
	since: number;
}

/** Inputs in order, by the round each was typed in: the last begun by then. A press, which was not
 *  typed, goes with the input before it, or at the front with the first that was typed. */
export function byRound(inputs: KeyInput[], begun: readonly number[], typedAt: (input: KeyInput) => number | undefined): { since: number; inputs: KeyInput[] }[] {
	const rounds: { since: number; inputs: KeyInput[] }[] = [];
	const first = inputs.map(typedAt).find((at) => at !== undefined);
	for (const input of inputs) {
		const at = typedAt(input) ?? (rounds.length ? undefined : first);
		const since = at === undefined ? rounds.at(-1)?.since : begun.findLast((start) => start <= at);
		const round = rounds.at(-1);
		if (round && (since === undefined || since === round.since)) round.inputs.push(input);
		else rounds.push({ since: since ?? begun.at(-1) ?? -Infinity, inputs: [input] });
	}
	return rounds;
}

/** Put what was not sent into its round, `before` or `after` what that holds, the rounds in the order begun. */
export function addToRound(rounds: readonly Round[], since: number, { text, keys }: Unsent, place: 'before' | 'after'): Round[] {
	const own = rounds.find((round) => round.since === since) ?? { since, text: '', keys: [] };
	const [first, second] = place === 'before' ? [{ text, keys }, own] : [own, { text, keys }];
	const joined = { since, text: first.text + second.text, keys: [...first.keys, ...second.keys] };
	return [...rounds.filter((round) => round.since !== since), joined].sort((a, b) => a.since - b.since);
}

/** All rounds as one, each one's text on a line of its own. */
export function wholeOf(rounds: readonly Round[]): Unsent {
	return { text: rounds.map(({ text }) => text).filter(Boolean).join('\n'), keys: rounds.flatMap(({ keys }) => keys) };
}

/** Whether what was put into the box finishes the word in it: a space or punctuation at its end, a
 *  paste, more than one character at once (a suggestion or a correction the keyboard put in), or a
 *  character that is no letter of such a word (a Chinese one, chosen by Zhuyin without composing).
 *  A letter alone leaves the word in the box, where the keyboard may still correct it. */
function finishes(event: BoxEvent): boolean {
	if (/^insertFrom(?:Paste|Drop|PasteAsQuotation)$/.test(event.inputType ?? '')) return true;
	if (event.inputType !== 'insertText' || !event.data) return false;
	return [...event.data].length > 1 || FINISHING.test(event.data) || !WORDLY.test(event.data);
}

export class DirectInput {
	readonly agent: string;
	#paused = false;
	#composing = false;
	/** A newline came while composing: the Enter that chose the text, never sent as one. */
	#newline = false;
	/** The `beforeinput` just before was sent as a Backspace: its `input`, if one comes, is the same one. */
	#deleted = false;
	/** What the box holds. */
	#value = '';
	/** Text to go back before what is being composed, once that ends. */
	#returned = '';

	constructor(agent: string) {
		this.agent = agent;
	}

	get paused(): boolean {
		return this.#paused;
	}

	event(event: BoxEvent): Step {
		const before = this.#value;
		this.#value = event.value;
		switch (event.type) {
			case 'compositionstart':
				this.#composing = true;
				this.#newline = false;
				this.#deleted = false;
				return this.#nothing();
			case 'beforeinput':
				this.#deleted = false;
				if (this.#composing || event.isComposing || this.#paused) return this.#nothing();
				if (!BACKSPACE.test(event.inputType ?? '') || event.value) return this.#nothing();
				this.#deleted = true;
				return this.#type([{ key: 'backspace' }], null);
			case 'input': {
				const deleted = this.#deleted;
				this.#deleted = false;
				if (this.#composing || event.isComposing) {
					// One that began before its `compositionstart` could be heard.
					this.#composing = true;
					if (isNewline(event)) this.#newline = true;
					return this.#nothing();
				}
				if (this.#paused) return this.#nothing();
				// A delete inside the word being typed changes only the box: the box held text before it.
				if (BACKSPACE.test(event.inputType ?? '')) return before || deleted ? this.#nothing() : this.#type([{ key: 'backspace' }], null);
				return isNewline(event) || finishes(event) ? this.#take(isNewline(event)) : this.#nothing();
			}
			case 'compositionend': {
				this.#composing = false;
				if (this.#newline) this.#value = this.#value.replaceAll('\n', '');
				this.#newline = false;
				if (this.#paused || (event.interrupted && this.#value)) {
					const pause: Operation[] = this.#paused ? [] : [{ kind: 'pause', agent: this.agent }];
					this.#paused = true;
					this.#value = this.#returned + this.#value;
					this.#returned = '';
					return { operations: pause, box: this.#value };
				}
				return this.#take(false);
			}
		}
	}

	/** Send the word the box holds, unfinished, before a key of the 按鍵面板; nothing while composing or paused. */
	finish(): Step {
		if (this.#composing || this.#paused) return this.#nothing();
		return this.#take(false);
	}

	/** Send nothing more. `returned`, never typed in, goes back into the box: before what it holds,
	 *  typed since, or `after` it. Returns what the box must hold now; null to leave it alone. */
	pause(returned = '', after = false): string | null {
		this.#paused = true;
		if (!returned) return null;
		if (this.#composing) {
			this.#returned = after ? this.#returned + returned : returned + this.#returned;
			return null;
		}
		this.#value = after ? this.#value + returned : returned + this.#value;
		return this.#value;
	}

	/** Everything typed and not sent, when it ends. */
	get unsent(): string {
		return this.#returned + this.#value;
	}

	#nothing(): Step {
		return { operations: [], box: null };
	}

	#type(inputs: KeyInput[], box: string | null): Step {
		return { operations: inputs.map((input) => ({ kind: 'type', agent: this.agent, input })), box };
	}

	/** Send the box's text and empty it; only a newline that was typed is an Enter, not one pasted. */
	#take(newline: boolean): Step {
		const text = this.#value;
		if (!text) return this.#nothing();
		this.#value = '';
		const parts = newline ? text.split('\n') : [text];
		return this.#type(parts.flatMap((part, index): KeyInput[] => [...(index ? [{ key: 'enter' }] : []), ...textInputs(part)]), '');
	}
}
