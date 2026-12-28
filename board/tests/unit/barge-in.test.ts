// Speaking over the voice assistant (#1119): the page's own silence, when it begins and that it
// always ends. The times are those of the real calls of 2026-12-27.
import { expect, test } from 'bun:test';
import { BargeIn, MOST_MS, POLL_MS, voicedLevel } from '../../src/lib/board/barge-in.ts';

/** Levels over time, the microphone's also by whether the sound is off; `words`: when a word of the
 *  user came. Returns when the sound was off. */
type Reading = number | { rms: number; voiced: number };

function play(ms: number, { mic, voice, words = [] }: { mic: (at: number, off: boolean) => Reading; voice: (at: number) => number; words?: number[] }) {
	const off: [number, number][] = [];
	let now = 0;
	let silent = false;
	const barge = new BargeIn((next) => {
		silent = next;
		if (next) off.push([now, Infinity]);
		else off.at(-1)![1] = now;
	});
	const due = [...words];
	for (; now < ms; now += POLL_MS) {
		while (due.length && due[0] <= now) barge.userWord(due.shift()!);
		const input = mic(now, silent);
		barge.levels(now, typeof input === 'number' ? { rms: input, voiced: input } : input, voice(now));
	}
	return off;
}
const QUIET = 0.002;
const within = (at: number, spans: [number, number][]) => spans.some(([from, to]) => at >= from && at < to);
const voiceIn = (...spans: [number, number][]) => (at: number) => (within(at, spans) ? 0.1 : 0);
/** Speech: syllables with short gaps, over the room's own level. */
const speech = (spans: [number, number][], level = 0.1, room = QUIET) => (at: number) => (within(at, spans) && at % 250 < 180 ? level : room);
const heard = (off: [number, number][], from: number, to: number) => off.every(([start, end]) => end <= from || start >= to);

const tone = (seconds: number, hz: number) => Math.sin(2 * Math.PI * hz * seconds);
const vowel = (seconds: number) => 0.033 * tone(seconds, 130) + 0.018 * tone(seconds, 260) + 0.013 * tone(seconds, 390);
const read = (frame: Float32Array, rate: number, pitchSize = frame.length) => ({
	rms: Math.sqrt(frame.subarray(-1024).reduce((sum, sample) => sum + sample ** 2, 0) / Math.min(1024, frame.length)),
	voiced: voicedLevel(frame.subarray(-pitchSize), rate)
});

test('short tones and two-tone chimes leave the assistant audible at every poll phase', () => {
	const alerts = [
		{ ms: 180, tones: [880] }, { ms: 400, tones: [300] }, { ms: 350, tones: [440] },
		{ ms: 270, tones: [1600] }, { ms: 395, tones: [2000] }, { ms: 400, tones: [330, 660] },
		{ ms: 380, tones: [440, 554] }, { ms: 350, tones: [300, 1600] }
	];
	const mutes: string[] = [];
	for (const rate of [16_000, 44_100, 48_000]) {
		const pitchSize = rate === 16_000 ? 512 : 2048;
		const frame = new Float32Array(Math.max(1024, pitchSize));
		for (const { ms, tones } of alerts) {
			const clip = Float32Array.from({ length: Math.ceil(ms * rate / 1000) }, (_, i) => {
				const t = i * 1000 / rate;
				const envelope = Math.max(0, Math.min(t / 5, (ms - t) / 5, 1));
				return envelope * 0.05 / tones.length * tones.reduce((sum, hz) => sum + tone(t / 1000, hz), 0);
			});
			for (let phase = 0; phase < POLL_MS; phase++) {
				const off = play(650, { voice: () => 0.1, mic(at) {
					const start = Math.round((at - 80 - phase) * rate / 1000) - frame.length;
					for (let i = 0; i < frame.length; i++) {
						frame[i] = clip[start + i] ?? 0;
					}
					return read(frame, rate, pitchSize);
				} });
				if (off.length) mutes.push(`${rate} Hz, ${tones.join('+')} Hz, ${ms} ms, phase ${phase}: muted at ${off[0][0]} ms`);
			}
		}
	}
	expect({ count: mutes.length, first: mutes.slice(0, 6) }).toEqual({ count: 0, first: [] });
});

test('the same echo stays audible after pauses and unvoiced frames, while louder speech interrupts', () => {
	const voice = voiceIn([0, 240], [1_200, 1_800], [2_400, 3_000], [3_600, 4_200], [4_800, 5_400], [6_000, 6_600], [7_200, 9_000]);
	for (const rate of [16_000, 44_100, 48_000]) {
		const pitchSize = rate === 16_000 ? 512 : 2048;
		const frame = Float32Array.from({ length: Math.max(pitchSize, 1024) }, (_, i) => vowel(i / rate));
		const echo = read(frame, rate, pitchSize);
		const speech = { rms: 5 * echo.rms, voiced: 5 * echo.voiced };
		const off = play(10_000, {
			voice,
			mic: (at, silent) => at >= 8_400 && at < 9_000 ? speech : voice(at) > 0 && !silent && at % 120 > 20 ? echo : 0
		});
		expect(off).toHaveLength(2);
		expect(off[0][0]).toBeLessThan(600);
		expect(off[1][0]).toBeGreaterThanOrEqual(8_400);
		expect(off[1][0]).toBeLessThan(8_700);
	}
});

test('a speech-shaped echo under the original level floor leaves the assistant audible', () => {
	expect(play(1_200, { mic: () => 0.017, voice: () => 0.1 })).toEqual([]);
});

test('long speech does not prevent normal interruptions in subsequent replies, even after echo', () => {
	const voice = voiceIn([0, 1_500], [2_000, 4_800], [5_800, 8_800], [9_800, 12_800], [13_800, 16_800]);
	const onsets = [4_000, 8_000, 12_000, 16_000];
	for (const rate of [16_000, 44_100, 48_000]) {
		const pitchSize = rate === 16_000 ? 512 : 2048;
		const frame = Float32Array.from({ length: Math.max(1024, pitchSize) }, (_, i) => vowel(i / rate));
		const echo = read(frame, rate, pitchSize);
		const mic = (at: number, silent: boolean) => {
			// Echo disappears with the speaker. Each user sentence keeps going after the old answer ends.
			const onset = onsets.find((start) => at >= start && at < start + 1_600);
			const gain = onset === undefined
				? !silent && voice(at) > 0 && (at < onsets[0] || at % 600 < 100) ? 1 : 0
				: at - onset > 900 ? 8 : 3;
			return { rms: gain * echo.rms, voiced: gain * echo.voiced };
		};
		const off = play(18_000, { mic, voice, words: onsets.map((at) => at + 480) });
		expect(off).toHaveLength(1 + onsets.length);
		expect(off[0][0]).toBeLessThan(600);
		for (const [index, onset] of onsets.entries()) {
			expect(off[index + 1][0]).toBeGreaterThanOrEqual(onset);
			expect(off[index + 1][0]).toBeLessThan(onset + 1_500);
		}
	}
});

test('an old echo estimate clears after sustained audible playback without echo', () => {
	const voice = voiceIn([0, 3_600], [4_000, 9_000]);
	const off = play(9_000, {
		voice,
		mic: (at, silent) => at < 3_600 && !silent ? 0.09 : at >= 6_100 && at < 7_100 ? 0.06 : 0
	});
	expect(off).toHaveLength(2);
	expect(off[0][0]).toBeLessThan(600);
	expect(off[1][0]).toBeGreaterThanOrEqual(6_100);
	expect(off[1][0]).toBeLessThan(7_600);
});

test('only audible playback clears a mistaken echo estimate, even while typing', () => {
	const voice = voiceIn([0, 3_720], [5_000, 5_600], [7_000, 10_000]);
	const off = play(10_000, {
		voice,
		mic(at, silent) {
			if (at < 480 && !silent) return 0.09;
			if (within(at, [[5_000, 5_300], [7_900, 8_900]])) return 0.06;
			return at >= 450 ? { rms: 0.06, voiced: 0 } : 0;
		}
	});
	expect(off).toHaveLength(2);
	expect(off[0][0]).toBeLessThan(450);
	expect(off[1][0]).toBeGreaterThanOrEqual(7_900);
	expect(off[1][0]).toBeLessThan(9_400);
});

test('keyboard noise during a mute does not erase the echo measured before the mute', () => {
	const off = play(7_000, {
		voice: () => 0.1,
		mic(at, silent) {
			if (at >= 5_000 && at < 6_000) return 0.2;
			if (!silent) return 0.08;
			return at >= 450 && at < 2_500 ? { rms: 0.06, voiced: 0 } : 0;
		}
	});
	expect(off).toHaveLength(2);
	expect(off[0][0]).toBeLessThan(450);
	expect(off[1][0]).toBeGreaterThanOrEqual(5_000);
	expect(off[1][0]).toBeLessThan(6_000);
});

test('even a loud echo leaves room for a later interruption', () => {
	const off = play(7_500, {
		voice: () => 0.1,
		mic: (at, silent) => at >= 5_000 && at < 6_000 ? 0.15 : silent ? 0 : 0.09
	});
	expect(off).toHaveLength(2);
	expect(off[0][0]).toBeLessThan(600);
	expect(off[1][0]).toBeGreaterThanOrEqual(5_000);
	expect(off[1][0]).toBeLessThan(6_000);
});

test('repeated loud clicks leave playback audible, and quiet speech over them still interrupts', () => {
	for (const rate of [16_000, 44_100, 48_000]) {
		const size = rate === 16_000 ? 512 : 2048;
		const click = (i: number) => i < rate * 0.002 ? 0.6 * Math.sin(i * i) : 0;
		const clicks = Float32Array.from({ length: size }, (_, i) => click(i));
		const speaking = Float32Array.from({ length: size }, (_, i) => click(i) + vowel(i / rate));
		const mic = (at: number) => read(at < 600 ? clicks : speaking, rate);
		const off = play(1_500, { mic, voice: () => 0.1 });
		expect(off).toHaveLength(1);
		expect(off[0][0]).toBeGreaterThanOrEqual(600);
		expect(off[0][0]).toBeLessThan(900);
	}
});

test('speaking over an answer silences it at once; the next reply is heard from its start', () => {
	// Began at 1000, first word at 2300, the voice's sound over at 3300, its reply at 4000.
	const off = play(6_000, { mic: speech([[1_000, 3_200]]), voice: voiceIn([0, 3_300], [4_000, 6_000]), words: [2_300] });
	expect(off).toHaveLength(1);
	expect(off[0][0]).toBeLessThan(1_400);
	expect(off[0][1]).toBeGreaterThan(3_300);
	expect(off[0][1]).toBeLessThanOrEqual(4_000);
});

test('the voice alone, a quiet echo and short noises do not silence it; nor does speech while it is quiet', () => {
	expect(play(6_000, { mic: () => QUIET, voice: () => 0.1 })).toEqual([]);
	expect(play(6_000, { mic: () => 0.012, voice: () => 0.1 })).toEqual([]);
	expect(play(6_000, { mic: (at) => (within(at, [[1_000, 1_090]]) ? 0.4 : QUIET), voice: () => 0.1 })).toEqual([]);
	expect(play(6_000, { mic: speech([[1_000, 4_000]]), voice: () => 0 })).toEqual([]);
});

test('an echo loud enough cuts it once, not again in later replies; someone louder still does', () => {
	// The echo is of the sound itself: none while that is off, nor between replies.
	const voice = voiceIn([500, 6_000], [8_000, 12_000], [14_000, 20_000]);
	const off = play(20_000, { mic: (at, silent) => (within(at, [[17_000, 18_500]]) ? 0.2 : voice(at) && !silent ? 0.05 : QUIET), voice });
	expect(off).toHaveLength(2);
	expect(off[0][1] - off[0][0]).toBeLessThanOrEqual(MOST_MS + POLL_MS);
	expect(off[1][0]).toBeGreaterThanOrEqual(17_000);
});

test('a steady noise after speaking over it does not silence the replies', () => {
	for (const noise of [0.025, 0.03, 0.05, 0.1, 0.2]) {
		const voice = voiceIn([0, 3_300], [4_200, 7_000], [9_600, 11_600], [14_000, 17_000], [19_000, 22_000]);
		const mic = (at: number) => (at < 900 ? 0.003 : at < 3_000 ? 0.1 : noise);
		const off = play(22_000, { mic, voice, words: [2_250] });
		expect(off).toHaveLength(1);
		expect(heard(off, 4_200, 22_000)).toBe(true);
	}
});

test('a steady noise from the start silences the voice once at most; speech clearly above it still does', () => {
	const voice = voiceIn([1_000, 6_000], [8_000, 11_000], [13_000, 16_000], [18_000, 24_000]);
	for (const noise of [0.01, 0.03, 0.05]) {
		// Not quite steady: up and down by a fifth.
		const room = (at: number) => noise * (1 + 0.2 * Math.sin(at / 170));
		const off = play(24_000, { mic: (at) => Math.max(room(at), speech([[21_000, 22_500]], 0.2)(at)), voice });
		expect(heard(off, 1_000 + MOST_MS + 500, 21_000)).toBe(true);
		expect(off.at(-1)![0]).toBeGreaterThanOrEqual(21_000);
		expect(off.at(-1)![0]).toBeLessThan(21_500);
	}
});

test('a user who talks longer than the silence lasts hears the voice again, and can speak over it later', () => {
	const off = play(16_000, { mic: speech([[1_000, 7_000], [12_000, 13_500]]), voice: voiceIn([0, 3_300], [4_500, 9_000], [10_500, 16_000]), words: [2_300, 13_300] });
	expect(off).toHaveLength(2);
	expect(off[0][1] - off[0][0]).toBeLessThanOrEqual(MOST_MS + POLL_MS);
	expect(off[1][0]).toBeGreaterThanOrEqual(12_000);
	expect(off[1][0]).toBeLessThan(12_500);
});

test('the voice never pausing: heard again after the longest silence', () => {
	const off = play(9_000, { mic: speech([[1_000, 1_800]]), voice: () => 0.1, words: [2_300] });
	expect(off).toHaveLength(1);
	expect(off[0][1] - off[0][0]).toBeLessThanOrEqual(MOST_MS + POLL_MS);
});
