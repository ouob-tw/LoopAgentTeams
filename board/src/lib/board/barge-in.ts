// Speaking over the voice assistant (#1119: it stops within 1.5 s). The voice notices by itself, but
// its first word of the user comes 1.2 to 1.6 s after they began, and its own sound stops up to 2.5 s
// after (measured 2026-12-27). So the page silences playback when it hears sustained, voiced
// microphone sound over the assistant, and lets the sound through again for the next reply.
//
// Brief clicks and knocks lack that sustained periodic sound (#1135). The microphone can still
// hear the assistant's voice as an echo. Silence is brief, and a repeat then needs to be clearly
// louder than that echo.

export const POLL_MS = 30;
/** Voiced and above the room for this many of the last polls is someone speaking. */
const LOUD_POLLS = 5;
const LAST_POLLS = 8;
/** The least level (RMS) of speech, and how far it is above the room's own. */
const SPEECH = 0.014;
const ABOVE_ROOM = 2;
/** A level at which the voice is heard, and how long after it a pause is still the same speech. */
const VOICE = 0.005;
const VOICE_HELD_MS = 300;
/** After a word of the user, a pause this long in the voice is the end of what they spoke over: no
 *  pause within an answer was as long, and replies began 0.6 s or more after it. */
const PAUSE_MS = 500;
/** The longest the sound is off: by then the voice has stopped its old answer by itself. */
export const MOST_MS = 3_000;

/** The level of a voiced microphone frame. A voice repeats at its pitch across the frame; a
 *  click can be louder, but its energy dies away quickly and does not repeat across the frame. */
export function voicedLevel(samples: Float32Array, sampleRate: number): number {
	const stride = Math.max(1, Math.floor(sampleRate / 8_000));
	const length = Math.floor(samples.length / stride);
	const rate = sampleRate / stride;
	const signal = new Float32Array(length);
	let sum = 0;
	for (let i = 0; i < length; i++) {
		let value = 0;
		for (let j = 0; j < stride; j++) value += samples[i * stride + j];
		signal[i] = value / stride;
		sum += signal[i];
	}
	const mean = sum / length;
	const power = [0, 0, 0];
	for (let i = 0; i < length; i++) {
		signal[i] -= mean;
		power[Math.floor(3 * i / length)] += signal[i] ** 2;
	}
	const quietest = Math.sqrt(Math.min(...power) * 3 / length);
	if (quietest < SPEECH / 2) return 0;
	// Limit peaks relative to the quietest third so a click over a vowel cannot drown out its pitch.
	const peak = 3 * quietest;
	let energy = 0;
	for (let i = 0; i < length; i++) {
		signal[i] = Math.max(-peak, Math.min(peak, signal[i]));
		energy += signal[i] ** 2;
	}
	const rms = Math.sqrt(energy / length);
	if (rms < SPEECH) return 0;

	// Search the pitch range of ordinary voices, including low-pitched voices.
	for (let lag = Math.floor(rate / 400); lag <= Math.ceil(rate / 70); lag++) {
		let cross = 0;
		let early = 0;
		let late = 0;
		for (let i = lag; i < length; i++) {
			const a = signal[i - lag];
			const b = signal[i];
			cross += a * b;
			early += a * a;
			late += b * b;
		}
		if (cross > 0.73 * Math.sqrt(early * late)) return rms;
	}
	return 0;
}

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

	/** The voiced microphone level and the level of what the assistant sends, heard or not. */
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
