// Which page a sentence of a call was begun on (ouob-tw/LoopAgentTeams-work#1139). Only the browser
// knows both what was open and when the microphone heard something begin. The voice's own word that the
// user began comes 1.16 to 1.6 s after they did (11 sentences, 2026-12-27; notes of 2026-12-30 agree),
// so a page opened near that moment is told apart by the microphone. What stays doubtful is said to be
// so: an action must not reach the wrong agent.

/** The page a sentence was begun on, `id` null for one that is no controller's or agent's; null when
 *  it cannot be told. */
export type SpokenOn = { id: string | null } | null;

/** The sentence began this long before the voice's word of it, at least and at most, with room to spare. */
const LATE_LEAST_MS = 800;
const LATE_MS = 1_400;
const LATE_MOST_MS = 3_000;
/** Any sound above this level may be the user's first: a voice is known for one only up to 0.9 s after
 *  it began, or never (74 recordings, 2026-12-30), while this is reached within 0.09 s. */
const SOUND = 0.005;
/** A sound this short is a click: of the mouse, with the switch. */
const CLICK_MS = 100;
/** A sound after this much quiet begins anew; within a sentence there were up to 0.21 s. */
const GAP_MS = 300;
/** A sound is noticed this long after it was made, at most, with room for a slow microphone. */
const NOTICED_MS = 250;

export class SpokenPage {
	#opened: { id: string | null; at: number }[] = [{ id: null, at: -Infinity }];
	/** Unbroken stretches of sound; `echo`: the assistant was heard meanwhile, so it may be its own. */
	#sounds: { from: number; to: number; echo: boolean }[] = [];
	/** The last reading of the microphone. */
	#polled = -Infinity;
	/** `began` and `word`: about when it and its last word were spoken; `start`: its start by the voice's own clock. */
	#turn: { id: string; page: SpokenOn; start: number; began: number; word: number } | null = null;

	opened(id: string | null, now: number): void {
		this.#opened = [...this.#opened.slice(-50), { id, at: now }];
	}
	/** How loud the microphone is now, the assistant's `playing` or not. */
	heard(now: number, level: number, playing: boolean): void {
		const before = this.#polled;
		this.#polled = now;
		if (level <= SOUND) return;
		const last = this.#sounds.at(-1);
		if (last && now - last.to <= GAP_MS) Object.assign(last, { to: now, echo: last.echo || playing });
		// It may have begun at any time since the reading before, which a busy page can delay.
		else this.#sounds = [...this.#sounds.slice(-50), { from: before, to: now, echo: playing }];
	}
	/** The voice says that the user began to speak, at `start` by its own clock. */
	begun(turn: string, start: number, now: number): SpokenOn {
		const from = now - LATE_MOST_MS;
		const to = now - LATE_LEAST_MS;
		const page = this.#changed(from, to) ? this.#bySound(from, to) : { id: this.#at(to) };
		this.#turn = { id: turn, page, start, began: now - LATE_MS, word: now - LATE_MS };
		return page;
	}
	/** More words of that sentence came. True when they were begun on another page than the rest: it can
	 *  no longer be told which one it is about. */
	went(turn: string, start: number): boolean {
		const said = this.#turn;
		if (said?.id !== turn) return false;
		said.word = said.began + start - said.start;
		const moved = this.#opened.find((entry) => entry.at > said.began && entry.at <= said.word);
		// A sound that began after the switch, or one that may be the assistant's and hides where theirs did.
		if (!said.page || !moved || !this.#spoken().some(({ from, to, echo }) => from <= said.word && to > moved.at && (from > moved.at || echo))) return false;
		said.page = null;
		return true;
	}

	/** With a page opened in that time, it is told only of a sound that clearly began on the last one:
	 *  none that may be the user's was there before. */
	#bySound(from: number, to: number): SpokenOn {
		const opened = this.#opened.findLast((entry) => entry.at <= to)!;
		// Those of the sentence before are not this one's.
		const after = Math.max(from, this.#turn?.word ?? -Infinity);
		const sounds = this.#spoken().filter((sound) => sound.from <= to + NOTICED_MS && (sound.from > after || sound.to + GAP_MS > opened.at || (sound.echo && sound.to > after)));
		return sounds.length && sounds.every((sound) => sound.from > opened.at + NOTICED_MS) ? { id: opened.id } : null;
	}
	#spoken() {
		return this.#sounds.filter(({ from, to }) => to - from > CLICK_MS);
	}
	#at(at: number): string | null {
		return this.#opened.findLast((entry) => entry.at <= at)?.id ?? null;
	}
	#changed(from: number, to: number): boolean {
		return this.#opened.some((entry) => entry.at > from && entry.at <= to);
	}
}
