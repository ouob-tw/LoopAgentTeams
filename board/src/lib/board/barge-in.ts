// Speaking over the voice assistant (#1119: it stops within 1.5 s). The voice notices by itself, but
// its first word of the user comes 1.2 to 1.6 s after they began, and its own sound stops up to 2.5 s
// after (measured 2026-12-27). So the page silences the playback as soon as the microphone hears
// someone while the voice is heard, and lets the sound through again for the next reply.
//
// What the microphone hears may as well be the phone's own speaker or a noise. So the silence is
// short, and the level it ends at is the room's from then on: only something clearly louder begins
// another.

export const POLL_MS = 30;
/** Loud for this many of the last polls is someone speaking. */
const LOUD_POLLS = 5;
const LAST_POLLS = 8;
/** The least level (RMS) of speech, and how far it is above the room's own. */
const SPEECH = 0.02;
const ABOVE_ROOM = 2;
/** A level at which the voice is heard, and how long after it a pause is still the same speech. */
const VOICE = 0.005;
const VOICE_HELD_MS = 300;
/** After a word of the user, a pause this long in the voice is the end of what they spoke over: no
 *  pause within an answer was as long, and replies began 0.6 s or more after it. */
const PAUSE_MS = 500;
/** The longest the sound is off: by then the voice has stopped its old answer by itself. */
export const MOST_MS = 3_000;

export class BargeIn {
	#silence: (silent: boolean) => void;
	/** The microphone's last levels. */
	#last: number[] = [];
	/** What the microphone hears of the room and the voice's echo while the voice speaks. */
	#room = 0;
	#voiceAt = -Infinity;
	/** The silence now: since when, the level that began it, and when a word of the user came. */
	#silent: { at: number; level: number; word: number | null } | null = null;

	constructor(silence: (silent: boolean) => void) {
		this.#silence = silence;
	}

	/** The levels now of the microphone and of what the voice sends, heard or not. */
	levels(now: number, mic: number, voice: number): void {
		if (voice > VOICE) this.#voiceAt = now;
		this.#last = [...this.#last.slice(1 - LAST_POLLS), mic];
		const level = Math.max(...this.#last);
		const silent = this.#silent;
		if (silent) {
			const paused = silent.word !== null && now - Math.max(this.#voiceAt, silent.word) >= PAUSE_MS;
			if (!paused && now - silent.at < MOST_MS) return;
			// Without a word it was a noise or the echo, and the echo is gone while the sound is off.
			this.#room = silent.word === null ? Math.max(silent.level, level) : level;
			this.#silent = null;
			return this.#silence(false);
		}
		if (now - this.#voiceAt > VOICE_HELD_MS) return;
		const speech = Math.max(SPEECH, this.#room * ABOVE_ROOM);
		if (mic <= speech) this.#room += (mic - this.#room) * 0.05;
		if (this.#last.filter((entry) => entry > speech).length < LOUD_POLLS) return;
		this.#silent = { at: now, level, word: null };
		this.#silence(true);
	}

	/** A word of the user came. */
	userWord(now: number): void {
		if (this.#silent) this.#silent.word ??= now;
	}
}
