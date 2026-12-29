// Which spoken sentence each hand-off of the voice belongs to (Spec #1119, 看板端補救). The voice does
// not hand every sentence to the backend, so the board hands on the ones it left out; and a hand-off
// may come before, after or long after the sentence's transcript, in other words, or for two
// sentences at once. This book decides what to hand on, and keeps one sentence from running the
// same change twice, whatever number of backend turns it led to.
//
// A hand-off carries everything said since the one before: its last sentence is the one it is for,
// the ones before it are context, and carried along when nothing took them yet. Which one the last
// is, is sure by IDs only the page sees (its data channel): the hand-off's item names the user turn
// it came from, and a finished user turn has the transcript's own words. Without them the words are
// compared with the transcripts'. When neither tells, nothing is handed on and nothing repeated:
// rather one thing too few than one twice.

/** How long after its transcript a sentence waits for the voice's own hand-off. */
export const BACKSTOP_MS = 1_000;
/** How long a hand-off that fits no sentence may hold back the ones it could belong to. */
export const UNSURE_MS = 3_000;
/** A finished turn and its transcript come within 50 ms of each other (2026-12-27); further apart, the
 *  same words are another sentence's. */
const SAME_MS = 1_000;
/** How long before its sentence's transcript a hand-off may come: 0.15 to 1.1 s on 2026-12-27. */
const EARLY_MS = 2_000;
/** How long a sentence without a hand-off can still get one. */
const OPEN_MS = 20_000;

export interface Utterance {
	/** Its number, from 1: two sentences with the same words are two. */
	n: number;
	text: string;
	at: number;
	/** `sent`: the board handed it on; `unsure`: a hand-off may be its, so it is left alone. */
	state: 'open' | 'sent' | 'unsure';
}

interface Handoff {
	item: string;
	at: number;
	/** The user's sentences it came with, in order, compared without spaces and punctuation. */
	words: string[];
	/** The last of them as it was said. */
	said: string;
	/** How many sentences were finished when it came: its own is one of them or the next. */
	heard: number;
	/** The sentence it is for, once known. */
	own: number | null;
	/** Those before it that nothing had taken yet: handed over with it. */
	carried: Set<number>;
	/** Those before it that something had. */
	context: Set<number>;
	/** The sentences it could be for, when time ran out before that was known. */
	guess: Set<number> | null;
}

type Cause = { utterance: number } | { handoff: string };
interface Done {
	key: string;
	/** What led to the turn that did it: the sentences are looked up when asked, as they may only be known later. */
	causes: Cause[];
	/** Sentences of those it was not done for: the same words said again. */
	except: Set<number>;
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
	#finished: { turn: string; words: string; at: number }[] = [];
	/** What led to each backend turn; more than one when the voice added to a running turn. */
	#causes = new Map<string, Cause[]>();
	#done: Done[] = [];

	constructor(now: () => number) {
		this.#now = now;
	}

	/** A sentence of the user is finished. */
	heard(text: string): Utterance {
		const utterance: Utterance = { n: this.#heard.length + 1, text: text.trim(), at: this.#now(), state: 'open' };
		// Nothing but punctuation is no sentence.
		if (!words(text)) return utterance;
		this.#heard.push(utterance);
		this.#settle();
		return utterance;
	}

	/** The voice handed something to the backend, with the user's words it came from. */
	handoff(item: string, texts: string[]): void {
		if (this.#handoffs.has(item)) return;
		this.#handoffs.set(item, { item, at: this.#now(), words: texts.map(words).filter(Boolean), said: texts.at(-1)?.trim() ?? '', heard: this.#heard.length, own: null, carried: new Set(), context: new Set(), guess: null });
		this.#settle();
	}

	/** An ID the page saw: the user turn of a hand-off's item, or a finished user turn with its words. */
	link(link: { item: string; turn: string } | { turn: string; text: string }): void {
		if ('item' in link) this.#turnOfItem.set(link.item, link.turn);
		else if (words(link.text) && !this.#numberOfTurn.has(link.turn)) this.#finished.push({ turn: link.turn, words: words(link.text), at: this.#now() });
		this.#settle();
	}

	/** A backend turn runs because of this, or this was added to it. */
	started(turnId: string, cause: Cause): void {
		this.#causes.set(turnId, [...(this.#causes.get(turnId) ?? []), cause]);
	}

	/** How many sentences the user has finished. */
	get count(): number {
		return this.#heard.length;
	}
	/** The number of the last sentence this turn is for; null when that one is not known. */
	last(turnId: string): number | null {
		const own = (this.#causes.get(turnId) ?? []).map((cause) => ('utterance' in cause ? cause.utterance : (this.#handoffs.get(cause.handoff)?.own ?? null)));
		return !own.length || own.includes(null) ? null : Math.max(...(own as number[]));
	}

	/** The user turns of the voice that a hand-off, or a sentence handed on, tells of, its own last, with
	 *  their words; `turn` is null while that is not known. */
	spoken(cause: Cause): { turn: string | null; text: string }[] {
		const turnOf = (n: number) => [...this.#numberOfTurn].find(([, number]) => number === n)?.[0] ?? null;
		const sentence = (n: number) => ({ turn: turnOf(n), text: this.#heard[n - 1]?.text ?? '' });
		if ('utterance' in cause) return [sentence(cause.utterance)];
		const handoff = this.#handoffs.get(cause.handoff);
		const own = this.#turnOfItem.get(cause.handoff) ?? (handoff && handoff.own !== null ? turnOf(handoff.own) : null);
		return [...[...(handoff?.carried ?? [])].sort((a, b) => a - b).map(sentence), { turn: own, text: handoff?.said ?? '' }];
	}
	/** The same of all that led to a backend turn. */
	spokenFor(turnId: string): { turn: string | null; text: string }[] {
		return (this.#causes.get(turnId) ?? []).flatMap((cause) => this.spoken(cause));
	}

	/** The next sentence to hand on now, if any, and whether one may have been left out for good.
	 *  Asked often while the backend is free: a sentence not given out can still get its hand-off. */
	due(): { send: Utterance | null; lost: boolean } {
		const now = this.#now();
		let lost = false;
		const unknown = [...this.#handoffs.values()].filter((handoff) => handoff.own === null && !handoff.guess);
		const old = unknown.filter((handoff) => now - handoff.at >= UNSURE_MS);
		if (old.length) {
			const might = this.#candidates(old);
			// As many as there are hand-offs, with none given up before that they could be for instead, nor
			// one presumed to have come before while this one came after.
			const presumed = old.some(({ heard, carried, context }) => carried.size + context.size > 0 && might.some(({ n }) => n > heard));
			const only = !presumed && this.#candidates(old, true).length <= old.length;
			lost = !only && might.some((utterance) => utterance.state === 'open');
			for (const handoff of old) handoff.guess = new Set(might.map((utterance) => utterance.n));
			for (const utterance of might) if (utterance.state === 'open') utterance.state = 'unsure';
		}
		for (const utterance of this.#heard) {
			if (utterance.state !== 'open' || now - utterance.at < BACKSTOP_MS) continue;
			// Taken for sure once the hand-off's own sentence is known; until then only presumed.
			const taker = this.#taker(utterance.n);
			if (taker && (taker.own !== null || now - taker.at < UNSURE_MS)) continue;
			// Whatever the matching made of it: a hand-off that came after it with its words may have told
			// the backend of it, so it is never handed on.
			const told = this.#tellers(utterance);
			if (!told.length) continue;
			utterance.state = 'unsure';
			// More sentences have these words than any of the hand-offs has them: it may be the one left out.
			const said = words(utterance.text);
			const alike = this.#heard.filter((entry) => words(entry.text) === said && this.#tellers(entry).some((handoff) => told.includes(handoff)));
			if (alike.length > Math.max(...told.map((handoff) => handoff.words.filter((entry) => entry === said).length))) lost = true;
		}
		// Taken by its words alone, while the hand-off may as well be the late one of the same words the
		// board had handed on before: then this one is left out.
		for (const utterance of this.#heard) {
			const taker = utterance.state === 'open' ? this.#taker(utterance.n) : undefined;
			if (!taker || taker.own !== utterance.n || this.#byId(taker) !== undefined || utterance.n <= taker.heard || now - taker.at < UNSURE_MS) continue;
			const said = words(utterance.text);
			if (!this.#heard.some((entry) => entry.n <= taker.heard && entry.state === 'sent' && words(entry.text) === said && taker.at - entry.at <= OPEN_MS && !this.#taker(entry.n) && !this.#other(taker, entry.n))) continue;
			utterance.state = 'unsure';
			lost = true;
		}
		const held = new Set(this.#candidates(unknown.filter((handoff) => !handoff.guess)).map((utterance) => utterance.n));
		const send = this.#heard.find((utterance) => utterance.state === 'open' && now - utterance.at >= BACKSTOP_MS && !held.has(utterance.n) && !this.#taker(utterance.n));
		if (send) send.state = 'sent';
		return { send: send ?? null, lost };
	}

	/**
	 * Run a change a backend turn asked for, unless one of the turn's sentences already ran it with
	 * the same `key` (the tool and its arguments): then that first outcome is given again. Another
	 * sentence, the same words said again too, runs it again. It never runs more often than there are
	 * sentences it could be for. `repeated` is told when it is not run: `unsure` when another
	 * sentence may have asked for it, which is then left undone.
	 */
	once<T>(turnId: string, key: string, run: () => Promise<T>, repeated?: (unsure: boolean) => void): Promise<T> {
		if (!this.#causes.has(turnId)) this.started(turnId, { handoff: turnId });
		const causes = this.#causes.get(turnId)!;
		/** The turn's sentences, and all it may have been told of. */
		const numbers = new Set<number>();
		/** Those of them that are known: what came before a sentence not yet known is only presumed. */
		const firm = new Set<number>();
		const near = new Set<number | string>();
		let sure = true;
		/** The words of a sentence it is for whose transcript has not come. */
		let unheard: string | undefined;
		for (const cause of causes) {
			if ('utterance' in cause) {
				numbers.add(cause.utterance);
				firm.add(cause.utterance);
				continue;
			}
			near.add(cause.handoff);
			const handoff = this.#handoffs.get(cause.handoff);
			for (const n of handoff ? [...handoff.carried, ...(handoff.own === null ? [] : [handoff.own])] : []) {
				numbers.add(n);
				if (handoff!.own !== null) firm.add(n);
			}
			for (const n of handoff?.context ?? []) near.add(n);
			// All it may tell of; one another hand-off took only as something said before its own.
			for (const utterance of handoff ? this.#heard : []) {
				const taker = this.#taker(utterance.n);
				if (this.#tellers(utterance).includes(handoff!) && (!taker || taker === handoff || handoff!.words.slice(0, -1).includes(words(utterance.text)))) near.add(utterance.n);
			}
			if (handoff && handoff.own !== null) continue;
			if (handoff && !handoff.guess && (handoff.carried.size || handoff.context.size) && !this.#byWords(handoff).length) unheard = handoff.words.at(-1);
			else sure = false;
			for (const n of handoff?.guess ?? []) near.add(n);
			if (handoff) for (const utterance of this.#candidates([handoff])) near.add(utterance.n);
		}
		for (const n of numbers) near.add(n);
		const said = (n: number | string) => (typeof n === 'number' ? words(this.#heard[n - 1]?.text ?? '') : '');
		const before = this.#done.filter((done) => done.key === key && [...this.#owners(done)].some((owner) => near.has(owner)));
		const owners = new Set(before.flatMap((done) => [...this.#owners(done)]));
		const known = new Set(before.flatMap((done) => [...this.#owners(done, true)]));
		// The same words said again are another sentence, and run again: known by its number, or, when its
		// transcript is still to come, from the hand-off that has both.
		// Not when another of the turn's sentences may be what it was done for: then that is repeated.
		const other = (text: string) => [...near].some((n) => typeof n === 'number' && owners.has(n) && said(n) !== text);
		const again = sure ? [...firm].find((n) => !owners.has(n) && !other(said(n)) && [...known].some((owner) => said(owner) && said(owner) === said(n))) : undefined;
		const mine = causes.some((cause) => 'handoff' in cause && owners.has(cause.handoff));
		const next = sure && !mine && unheard !== undefined && !other(unheard) && [...known].some((owner) => said(owner) === unheard);
		const room = this.#room(key, causes);
		// Never done at all, whatever is not known of its sentence: nothing would be repeated.
		const first = before[0] ?? this.#done.find((done) => done.key === key);
		if (first && ((before.length && again === undefined && !next) || !room)) {
			repeated?.(room);
			return first.result as Promise<T>;
		}
		const result = run();
		result.catch(() => undefined);
		const one = again ?? (next ? undefined : [...numbers][0]);
		this.#done.push({ key, causes: [...causes], except: new Set([...numbers].filter((n) => n !== one && (next || said(n) === said(one ?? '')))), result });
		return result;
	}

	/** Whether each run of this change so far, and one more for these causes, can be for a sentence of
	 *  its own. */
	#room(key: string, causes: Cause[]): boolean {
		const runs = [...this.#done.filter((done) => done.key === key).map((done) => this.#could(done.causes)), this.#could(causes)];
		const taken = new Map<number, number>();
		const place = (run: number, tried: Set<number>): boolean => {
			for (const n of runs[run]) {
				if (tried.has(n)) continue;
				tried.add(n);
				const holder = taken.get(n);
				if (holder !== undefined && !place(holder, tried)) continue;
				taken.set(n, run);
				return true;
			}
			return false;
		};
		return runs.every((_, run) => place(run, new Set()));
	}

	/** Every sentence a turn with these causes could act for, one whose transcript is still to come too. */
	#could(causes: Cause[]): Set<number> {
		const could = new Set<number>();
		for (const cause of causes) {
			if ('utterance' in cause) {
				could.add(cause.utterance);
				continue;
			}
			const handoff = this.#handoffs.get(cause.handoff);
			for (const n of handoff?.carried ?? []) could.add(n);
			if (handoff && handoff.own !== null) {
				could.add(handoff.own);
				continue;
			}
			const heard = handoff?.heard ?? this.#heard.length;
			for (const { n } of this.#heard) if (n <= heard && !(handoff && this.#other(handoff, n))) could.add(n);
			const next = this.#heard[heard];
			if (!handoff || ((next?.at ?? this.#now()) - handoff.at <= EARLY_MS && !this.#other(handoff, heard + 1))) could.add(heard + 1);
		}
		return could;
	}

	/** The sentences a change was done for, and the hand-offs that led to it; `sure`: only those known. */
	#owners(done: Done, sure = false): Set<number | string> {
		const owners = new Set<number | string>();
		for (const cause of done.causes) {
			if ('utterance' in cause) owners.add(cause.utterance);
			else {
				owners.add(cause.handoff);
				const handoff = this.#handoffs.get(cause.handoff);
				for (const n of [...(handoff?.carried ?? []), ...((!sure && handoff?.guess) || [])]) owners.add(n);
				if (!handoff) continue;
				if (handoff.own !== null) owners.add(handoff.own);
				// Not known for which: for any it could have been.
				else if (!sure) for (const { n } of this.#heard) if (n <= handoff.heard + 1 && !this.#other(handoff, n)) owners.add(n);
			}
		}
		for (const n of done.except) owners.delete(n);
		return owners;
	}

	/** The hand-offs with a sentence's words among theirs that can tell of it: up to their own sentence
	 *  where the IDs have it, else what came before them or, just after, its transcript. */
	#tellers({ n, text, at }: Utterance): Handoff[] {
		return [...this.#handoffs.values()].filter((handoff) => {
			if (!handoff.words.includes(words(text))) return false;
			const own = this.#byId(handoff);
			return own !== undefined ? n <= own : n <= handoff.heard || (n === handoff.heard + 1 && at - handoff.at <= EARLY_MS);
		});
	}

	/** The number of a hand-off's own sentence as the IDs have it. */
	#byId(handoff: Handoff): number | undefined {
		const turn = this.#turnOfItem.get(handoff.item);
		return turn === undefined ? undefined : this.#numberOfTurn.get(turn);
	}

	/** The hand-off a sentence went with. */
	#taker(n: number): Handoff | undefined {
		return [...this.#handoffs.values()].find((handoff) => handoff.own === n || handoff.carried.has(n));
	}

	/** Whether the IDs say this sentence is not the one the hand-off is for. */
	#other(handoff: Handoff, n: number): boolean {
		const turn = this.#turnOfItem.get(handoff.item);
		const its = [...this.#numberOfTurn].find(([, number]) => number === n)?.[0];
		return !!turn && !!its && turn !== its;
	}

	/** The sentences any of these hand-offs could still be for; `unsure`: also those given up. */
	#candidates(handoffs: Handoff[], unsure = false): Utterance[] {
		return this.#heard.filter(
			(utterance) => (unsure || utterance.state !== 'unsure') && !this.#taker(utterance.n) && handoffs.some((handoff) => handoff.at - utterance.at <= OPEN_MS && utterance.at - handoff.at <= EARLY_MS && !handoff.context.has(utterance.n) && !this.#other(handoff, utterance.n))
		);
	}

	/** Find each hand-off's own sentence as far as IDs or words now tell, and those it carried. */
	#settle(): void {
		this.#finished = this.#finished.filter((done) => {
			const numbered = new Set(this.#numberOfTurn.values());
			const utterance = this.#heard.find((entry) => !numbered.has(entry.n) && words(entry.text) === done.words && Math.abs(entry.at - done.at) <= SAME_MS);
			if (utterance) this.#numberOfTurn.set(done.turn, utterance.n);
			return !utterance;
		});
		for (const handoff of this.#handoffs.values()) {
			const byId = this.#byId(handoff);
			if (byId !== undefined) handoff.own = byId;
			else if (handoff.own !== null && this.#other(handoff, handoff.own)) handoff.own = null;
			const found = handoff.own === null ? this.#byWords(handoff) : [];
			if (found.length === 1) handoff.own = found[0];
			if (handoff.own !== null) handoff.guess = null;
			this.#look(handoff);
		}
	}

	/** The sentences with the hand-off's last words that could be its own, with what was said before it as the hand-off has it. */
	#byWords(handoff: Handoff): number[] {
		const last = handoff.words.at(-1);
		if (!last) return [];
		// Hand-offs come in the order of their sentences.
		let after = 0;
		for (const earlier of this.#handoffs.values()) {
			if (earlier === handoff) break;
			after = Math.max(after, earlier.own ?? 0, ...earlier.carried, ...earlier.context);
		}
		const same = this.#heard.filter(({ n, text, at }) => n > after && (n <= handoff.heard || (n === handoff.heard + 1 && at - handoff.at <= EARLY_MS)) && words(text) === last && !this.#other(handoff, n) && ![...this.#handoffs.values()].some((entry) => entry !== handoff && (entry.own === n || entry.carried.has(n))));
		const fits = same.filter(({ n }) => handoff.words.slice(0, -1).every((before, i, all) => words(this.#heard[n - 1 - all.length + i]?.text ?? '') === before));
		// One finished after the hand-off came is its own, even when what came before was heard otherwise.
		return (fits.length ? fits : same.filter(({ n }) => n > handoff.heard)).map(({ n }) => n);
	}

	/** Go back from the hand-off's own sentence, or from where it will be, over those it came with. */
	#look(handoff: Handoff): void {
		const { carried } = handoff;
		handoff.carried = new Set();
		handoff.context = new Set();
		const own = handoff.own ?? handoff.heard + 1;
		for (let back = 1; back < handoff.words.length; back++) {
			const utterance = this.#heard[own - 1 - back];
			if (!utterance || words(utterance.text) !== handoff.words.at(-1 - back)) break;
			if (utterance.state !== 'sent' && (carried.has(utterance.n) || !this.#taker(utterance.n))) handoff.carried.add(utterance.n);
			else handoff.context.add(utterance.n);
		}
	}
}
