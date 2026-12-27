// Which spoken sentence each hand-off of the voice belongs to (Spec #1119, 看板端補救). The voice does
// not hand every sentence to the backend, so the board hands on the ones it left out; and a hand-off
// may come before, after or long after the sentence's transcript, in other words, or for two
// sentences at once. This book decides what to hand on, and keeps one sentence from running the
// same change twice, whatever number of backend turns it led to.
//
// The sure link is by IDs only the page sees (its data channel): a hand-off's item names the user
// turn it came from, and a finished user turn has the transcript's own words. Without them the
// hand-off's words are compared with the transcripts'. When neither tells, nothing is handed on:
// rather one thing too few than one twice.

/** How long after its transcript a sentence waits for the voice's own hand-off. */
export const BACKSTOP_MS = 1_000;
/** How long a hand-off that fits no sentence may hold back the ones it could belong to. */
export const UNSURE_MS = 3_000;
/** How long a sentence without a hand-off can still get one. */
const OPEN_MS = 20_000;

export interface Utterance {
	/** Its number, from 1: two sentences with the same words are two. */
	n: number;
	text: string;
	at: number;
	/** `open`: waiting for a hand-off; `sent`: the board handed it on; `taken`: a hand-off is its;
	 *  `unsure`: a hand-off may be its, so it is left alone. */
	state: 'open' | 'sent' | 'taken' | 'unsure';
}

interface Handoff {
	item: string;
	at: number;
	/** The user's words it came with, compared without spaces and punctuation. */
	words: string[];
	/** The sentences it belongs to; empty until that is known. */
	of: Set<number>;
	/** Its sentences are guessed: it may only repeat what any of them did. */
	guessed: boolean;
}

type Cause = { utterance: number } | { handoff: string };
interface Done {
	key: string;
	/** The sentence it was done for, or the hand-off when that has none yet. */
	by: number | string;
	result: Promise<unknown>;
}

const words = (text: string) => text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

export class UtteranceBook {
	#now: () => number;
	#heard: Utterance[] = [];
	#handoffs = new Map<string, Handoff>();
	/** The user turn a hand-off's item names, and the number of each finished user turn. */
	#turnOfItem = new Map<string, string>();
	#numberOfTurn = new Map<string, number>();
	/** Finished user turns whose transcript has not come. */
	#finished: { turn: string; words: string }[] = [];
	/** What led to each backend turn; more than one when the voice added to a running turn. */
	#causes = new Map<string, Cause[]>();
	#done: Done[] = [];

	constructor(now: () => number) {
		this.#now = now;
	}

	/** A sentence of the user is finished. */
	heard(text: string): Utterance {
		const utterance: Utterance = { n: this.#heard.length + 1, text: text.trim(), at: this.#now(), state: words(text) ? 'open' : 'taken' };
		this.#heard.push(utterance);
		this.#settle();
		return utterance;
	}

	/** The voice handed something to the backend, with the user's words it came from. */
	handoff(item: string, texts: string[]): void {
		if (this.#handoffs.has(item)) return;
		this.#handoffs.set(item, { item, at: this.#now(), words: texts.map(words).filter(Boolean), of: new Set(), guessed: false });
		this.#settle();
	}

	/** An ID the page saw: the user turn of a hand-off's item, or a finished user turn with its words. */
	link(link: { item: string; turn: string } | { turn: string; text: string }): void {
		if ('item' in link) this.#turnOfItem.set(link.item, link.turn);
		else if (words(link.text) && !this.#numberOfTurn.has(link.turn)) this.#finished.push({ turn: link.turn, words: words(link.text) });
		this.#settle();
	}

	/** A backend turn runs because of this, or this was added to it. */
	started(turnId: string, cause: Cause): void {
		this.#causes.set(turnId, [...(this.#causes.get(turnId) ?? []), cause]);
	}

	/** The next sentence to hand on now, if any, and whether one may have been left out for good.
	 *  Asked often while the backend is free: a sentence not given out can still get its hand-off. */
	due(): { send: Utterance | null; lost: boolean } {
		const now = this.#now();
		let lost = false;
		const unsure = [...this.#handoffs.values()].filter((handoff) => !handoff.of.size);
		const old = unsure.filter((handoff) => now - handoff.at >= UNSURE_MS);
		if (old.length) {
			const might = this.#candidates(old);
			lost = might.length > old.length && might.some((utterance) => utterance.state === 'open');
			for (const handoff of old) {
				handoff.guessed = true;
				for (const utterance of might) handoff.of.add(utterance.n);
				// Of no sentence at all: nothing can be taken for it any more.
				if (!might.length) handoff.of.add(0);
			}
			for (const utterance of might) if (utterance.state === 'open') utterance.state = 'unsure';
		}
		const held = new Set(this.#candidates(unsure.filter((handoff) => !handoff.of.size)).map((utterance) => utterance.n));
		const send = this.#heard.find((utterance) => utterance.state === 'open' && now - utterance.at >= BACKSTOP_MS && !held.has(utterance.n));
		if (send) send.state = 'sent';
		return { send: send ?? null, lost };
	}

	/**
	 * Run a change a backend turn asked for, unless one of the turn's sentences already ran it with
	 * the same `key` (the tool and its arguments): then that first outcome is given again. Another
	 * sentence, the same words said again too, runs it again.
	 */
	once<T>(turnId: string, key: string, run: () => Promise<T>): Promise<T> {
		const causes = this.#causes.get(turnId) ?? [];
		const numbers = new Set<number>();
		const by = new Set<number | string>();
		let guessed = !causes.length;
		for (const cause of causes) {
			if ('utterance' in cause) numbers.add(cause.utterance);
			else {
				by.add(cause.handoff);
				const handoff = this.#handoffs.get(cause.handoff);
				for (const n of handoff?.of ?? []) numbers.add(n);
				if (handoff?.of.size && !handoff.guessed) continue;
				guessed = true;
				if (handoff) for (const utterance of this.#candidates([handoff])) numbers.add(utterance.n);
			}
		}
		for (const n of numbers) by.add(n);
		// What a hand-off did before its sentence was known counts for that sentence.
		const ownerOf = (done: Done): number | string => {
			if (typeof done.by === 'number') return done.by;
			const of = this.#handoffs.get(done.by)?.of;
			return of?.size ? [...of][0] : done.by;
		};
		const before = this.#done.filter((done) => done.key === key && (by.has(done.by) || by.has(ownerOf(done))));
		const owners = new Set(before.map(ownerOf));
		// The same words said twice and handed over together: once for each.
		const said = (n: number | string) => (typeof n === 'number' ? words(this.#heard[n - 1]?.text ?? '') : '');
		const again = guessed ? undefined : [...numbers].find((n) => !owners.has(n) && [...owners].some((owner) => said(owner) && said(owner) === said(n)));
		if (before.length && again === undefined) return before[0].result as Promise<T>;
		const result = run();
		result.catch(() => undefined);
		this.#done.push({ key, by: again ?? [...numbers][0] ?? [...by][0] ?? turnId, result });
		if (!causes.length) this.started(turnId, { handoff: turnId });
		return result;
	}

	/** The sentences any of these hand-offs could still belong to. */
	#candidates(handoffs: Handoff[]): Utterance[] {
		if (!handoffs.length) return [];
		const taken = new Set([...this.#handoffs.values()].flatMap((handoff) => (handoff.guessed ? [] : [...handoff.of])));
		const turns = new Map([...this.#numberOfTurn].map(([turn, n]) => [n, turn]));
		return this.#heard.filter(
			(utterance) =>
				(utterance.state === 'open' || utterance.state === 'sent') &&
				!taken.has(utterance.n) &&
				handoffs.some((handoff) => {
					if (handoff.at - utterance.at > OPEN_MS) return false;
					const [mine, its] = [this.#turnOfItem.get(handoff.item), turns.get(utterance.n)];
					return !mine || !its || mine === its;
				})
		);
	}

	/** Give each hand-off its sentences as far as IDs or words now tell. */
	#settle(): void {
		this.#finished = this.#finished.filter((done) => {
			const numbered = new Set(this.#numberOfTurn.values());
			const utterance = this.#heard.find((entry) => !numbered.has(entry.n) && words(entry.text) === done.words);
			if (utterance) this.#numberOfTurn.set(done.turn, utterance.n);
			return !utterance;
		});
		for (const handoff of this.#handoffs.values()) {
			if (handoff.of.size && !handoff.guessed) continue;
			const turn = this.#turnOfItem.get(handoff.item);
			const n = turn === undefined ? undefined : this.#numberOfTurn.get(turn);
			const open = this.#candidates([handoff]);
			const sure = new Set<number>();
			if (n !== undefined) sure.add(n);
			for (const said of new Set(handoff.words)) {
				const same = open.filter((utterance) => words(utterance.text) === said);
				// As many of the same words as it carries are all its; more, and it is not known which.
				if (same.length && same.length <= handoff.words.filter((entry) => entry === said).length) for (const utterance of same) sure.add(utterance.n);
			}
			if (sure.size) {
				handoff.of = sure;
				handoff.guessed = false;
			}
			for (const number of sure) {
				const utterance = this.#heard[number - 1];
				if (utterance && utterance.state !== 'sent') utterance.state = 'taken';
			}
		}
		// A sentence whose hand-off was known by its ID before its transcript came.
		for (const handoff of this.#handoffs.values())
			for (const number of handoff.of) {
				const utterance = this.#heard[number - 1];
				if (utterance?.state === 'open') utterance.state = handoff.guessed ? 'unsure' : 'taken';
			}
	}
}
