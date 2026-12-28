// Speaking over the voice assistant (#1119: it stops within 1.5 s). The voice notices by itself, but
// its first word of the user comes 1.2 to 1.6 s after they began, and its own sound stops up to 2.5 s
// after (measured 2026-12-27). So the page silences playback when it hears sustained, voiced
// microphone sound over the assistant, and lets the sound through again for the next reply.
//
// Clicks and knocks lack sustained periodic sound, and simple alert tones lack the mix of
// harmonics in speech (#1135). The microphone can still hear the assistant's voice as an echo.
// Silence is brief, and a repeat then needs to be clearly louder than that echo.

export const POLL_MS = 30;
/** Require the original level evidence, with several voiced frames to distinguish speech. */
const LOUD_POLLS = 5;
const VOICED_POLLS = 3;
const LAST_POLLS = 8;
/** The least level (RMS) of speech, and how far it is above the room's own. */
const SPEECH = 0.02;
const ABOVE_ROOM = 2;
const MOST_ECHO = 0.06;
const ECHO_PROBE_MS = 150;
const ECHO_CLEAR_MS = 1_100;
/** A level at which the voice is heard, and how long after it a pause is still the same speech. */
const VOICE = 0.005;
const VOICE_HELD_MS = 300;
/** After a word of the user, a pause this long in the voice is the end of what they spoke over: no
 *  pause within an answer was as long, and replies began 0.6 s or more after it. */
const PAUSE_MS = 500;
/** The longest the sound is off: by then the voice has stopped its old answer by itself. */
export const MOST_MS = 3_000;

type MicLevel = { rms: number; voiced: number };

/** The level of a voiced microphone frame. Speech repeats at its pitch and has several harmonics.
 *  Loud clicks are brief and alert tones tend to concentrate their energy at one or two pitches. */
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
	const rms = Math.sqrt((power[0] + power[1] + power[2]) / length);
	if (rms < SPEECH) return 0;
	// Limit peaks relative to the quietest third so a click over a vowel cannot drown out its pitch.
	const peak = 2.25 * quietest;
	for (let i = 0; i < length; i++) signal[i] = Math.max(-peak, Math.min(peak, signal[i]));

	// Use the first strong correlation peak. Starting above the voice range prevents counting a
	// multiple of a short-period beep as a longer speech period.
	let before = 1;
	let previous = 1;
	for (let lag = Math.floor(rate / 2_200); lag <= Math.ceil(rate / 70) + 1; lag++) {
		const score = correlation(signal, lag);
		if (previous > 0.73 && previous > before && previous >= score) {
			const offset = 0.5 * (before - score) / (before - 2 * previous + score);
			const pitch = rate / (lag - 1 + offset);
			if (pitch <= 400) return hasHarmonics(signal, pitch, rate) ? rms : 0;
			// A weak short-lag peak can also come from a click riding on a lower voice.
			if (previous > 0.9) return 0;
		}
		before = previous;
		previous = score;
	}
	return 0;
}

function correlation(signal: Float32Array, lag: number): number {
	let cross = 0;
	let early = 0;
	let late = 0;
	for (let i = lag; i < signal.length; i++) {
		const a = signal[i - lag];
		const b = signal[i];
		cross += a * b;
		early += a * a;
		late += b * b;
	}
	return cross / Math.sqrt(early * late);
}

/** Measure energy at the pitch and its harmonics. Tapering the frame keeps a strong tone from
 *  spilling into neighbouring harmonics when the frame ends partway through its cycle. */
function hasHarmonics(signal: Float32Array, pitch: number, rate: number): boolean {
	let energy = 0;
	for (let i = 0; i < signal.length; i++) {
		signal[i] *= 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (signal.length - 1));
		energy += signal[i] ** 2;
	}
	let peaks = 0;
	for (let harmonic = 1; harmonic <= 8; harmonic++) {
		const coefficient = 2 * Math.cos(2 * Math.PI * harmonic * pitch / rate);
		let previous = 0;
		let older = 0;
		for (const sample of signal) {
			const next = sample + coefficient * previous - older;
			older = previous;
			previous = next;
		}
		const power = previous ** 2 + older ** 2 - coefficient * previous * older;
		if (power > 0.002 * energy * signal.length && ++peaks >= 3) return true;
	}
	return false;
}

export class BargeIn {
	#silence: (silent: boolean) => void;
	/** The microphone's last levels. */
	#last: MicLevel[] = [];
	/** What the microphone hears of the room and the voice's echo while the voice speaks. */
	#room = 0;
	#clearPlaybackMs = 0;
	#voiceAt = -Infinity;
	#wordAt = -Infinity;
	/** An echo candidate must go quiet when the speaker does, with the remote voice still active. */
	#silent: { at: number; word: number | null; echo: { level: number; quiet: number } | null } | null = null;
	/** The same sound may continue after release. Forget it once it has a gap. */
	#tail: { level: number; quiet: number } | null = null;

	constructor(silence: (silent: boolean) => void) {
		this.#silence = silence;
	}

	/** The microphone levels and the level of what the assistant sends, heard or not. */
	levels(now: number, mic: MicLevel, voice: number): void {
		const playing = voice > VOICE;
		if (playing) this.#voiceAt = now;
		this.#last = [...this.#last.slice(1 - LAST_POLLS), mic];
		const silent = this.#silent;
		if (silent) {
			// Once the speaker's mute confirms the echo, room sounds while it is off tell us
			// nothing about that echo. A user transcript is handled separately at release.
			if (silent.echo && silent.word === null && silent.echo.quiet < 2 && now - silent.at <= ECHO_PROBE_MS) {
				const quietWhilePlaying = mic.rms < SPEECH && (playing || silent.echo.quiet > 0);
				silent.echo.quiet = quietWhilePlaying ? silent.echo.quiet + 1 : 0;
			}
			const paused = silent.word !== null && now - Math.max(this.#voiceAt, silent.word) >= PAUSE_MS;
			if (!paused && now - silent.at < MOST_MS) return;
			if (silent.word === null && silent.echo && silent.echo.quiet >= 2) {
				this.#room = Math.max(this.#room, Math.min(silent.echo.level, MOST_ECHO));
			}
			const tail = Math.max(...this.#last.map((entry) => entry.voiced));
			this.#tail = tail > SPEECH ? { level: tail, quiet: 0 } : null;
			this.#last = [];
			this.#silent = null;
			return this.#silence(false);
		}
		if (playing && this.#room > 0) {
			// Even a quiet voiced frame can be the remaining echo. Unvoiced typing
			// does not reset the clock, and pauses do not advance it.
			const clear = mic.voiced < SPEECH;
			this.#clearPlaybackMs = clear ? this.#clearPlaybackMs + POLL_MS : 0;
			if (this.#clearPlaybackMs >= ECHO_CLEAR_MS) this.#room = 0;
		}
		if (this.#tail) {
			this.#tail.quiet = mic.voiced <= Math.max(SPEECH, this.#room * ABOVE_ROOM) ? this.#tail.quiet + 1 : 0;
			if (this.#tail.quiet >= LAST_POLLS) this.#tail = null;
		}
		if (now - this.#voiceAt > VOICE_HELD_MS) return;
		const speech = Math.max(SPEECH, this.#room * ABOVE_ROOM, (this.#tail?.level ?? 0) * ABOVE_ROOM);
		if (this.#last.filter((entry) => entry.rms > speech).length < LOUD_POLLS) return;
		if (this.#last.filter((entry) => entry.voiced > speech).length < VOICED_POLLS) return;
		const word = now - this.#wordAt <= POLL_MS * LAST_POLLS ? this.#wordAt : null;
		const echo = playing && mic.voiced > speech ? { level: mic.voiced, quiet: 0 } : null;
		this.#clearPlaybackMs = 0;
		this.#silent = { at: now, word, echo };
		this.#silence(true);
	}

	/** A word of the user came. */
	userWord(now: number): void {
		this.#wordAt = now;
		if (this.#silent) this.#silent.word ??= now;
	}
}
