// Speaking over the voice assistant (#1119: it stops within 1.5 s). The voice notices by itself, but
// its first word of the user comes 1.2 to 1.6 s after they began, and its own sound stops up to 2.5 s
// after (measured 2026-12-27). So the page silences the playback as soon as the microphone hears
// someone while the voice is heard, and lets the sound through again for the next reply.
//
// What the microphone hears may be the phone's own speaker or a noise: when no word of the user
// follows, the sound comes back, and only something louder than that silences it again.

/** Loud for this many of the last polls is someone speaking; a poll is every POLL_MS. */
export const POLL_MS = 30;
const LOUD_POLLS = 5;
const LAST_POLLS = 8;
/** The least level (RMS) of speech, and how far it is above the room's own. */
const SPEECH = 0.02;
const ABOVE_ROOM = 3;
/** A level at which the voice is heard, and how long after it a pause is still the same speech. */
const VOICE = 0.005;
const VOICE_HELD_MS = 300;
/** No word of the user this long after: it was no speech. */
const NO_WORD_MS = 2_500;
/** After the user's words, a pause this long in the voice is the end of what they spoke over. */
const PAUSE_MS = 400;
/** The user is quiet this long: they are done, and what comes next is a reply. */
const DONE_MS = 400;
/** The user is quiet this long and the voice still goes on: it did not take it as an interruption. */
const WENT_ON_MS = 1_500;
/** The longest the sound may be off, whatever happens. */
const MOST_MS = 8_000;
/** After a false alarm: how much louder than that it has to be. */
const LOUDER = 1.5;

export class BargeIn {
	#silence: (silent: boolean) => void;
	#loud: boolean[] = [];
	/** The level of the room while the voice is quiet. */
	#room = 0;
	/** What a false alarm reached: the voice's own echo, or noise. */
	#bar = 0;
	#peak = 0;
	#voiceAt = -Infinity;
	#micAt = -Infinity;
	#silent: { at: number; word: number | null; ended: boolean } | null = null;

	constructor(silence: (silent: boolean) => void) {
		this.#silence = silence;
	}

	/** The levels now of the microphone and of what the voice sends, heard or not. */
	levels(now: number, mic: number, voice: number): void {
		if (voice > VOICE) this.#voiceAt = now;
		const talking = now - this.#voiceAt <= VOICE_HELD_MS;
		const loud = mic > Math.max(SPEECH, this.#room * ABOVE_ROOM, this.#bar * LOUDER);
		if (loud) this.#micAt = now;
		else if (!talking) this.#room += (mic - this.#room) * 0.05;
		this.#loud = [...this.#loud.slice(1 - LAST_POLLS), loud];
		const silent = this.#silent;
		if (!silent) {
			if (!talking || this.#loud.filter(Boolean).length < LOUD_POLLS) return;
			this.#silent = { at: now, word: null, ended: false };
			this.#peak = mic;
			return this.#silence(true);
		}
		if (silent.word === null) {
			this.#peak = Math.max(this.#peak, mic);
			if (now - silent.at < NO_WORD_MS) return;
			this.#bar = this.#peak;
			return this.#sound();
		}
		if ((now - Math.max(this.#voiceAt, silent.word) >= PAUSE_MS && now - this.#micAt >= DONE_MS) || now - Math.max(this.#micAt, silent.word) >= WENT_ON_MS || now - silent.at >= MOST_MS) this.#sound();
	}

	/** The voice's own events: a word of the user, the end of one of its turns, a word it is about to say. */
	userWord(now: number): void {
		if (this.#silent) this.#silent.word ??= now;
	}
	voiceEnded(): void {
		if (this.#silent) this.#silent.ended = true;
	}
	voiceWord(now: number): void {
		// The first word after the turn spoken over: it comes just before its sound. While the user still
		// speaks it is the rest of that turn, which the voice cuts in two at their first word.
		if (this.#silent?.ended && this.#silent.word !== null && now - this.#micAt >= DONE_MS) this.#sound();
	}

	#sound(): void {
		this.#silent = null;
		this.#loud = [];
		this.#silence(false);
	}
}
