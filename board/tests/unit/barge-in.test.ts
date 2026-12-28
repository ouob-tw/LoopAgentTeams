// Speaking over the voice assistant (#1119): the page's own silence, when it begins and that it
// always ends. The times are those of the real calls of 2026-12-27.
import { expect, test } from 'bun:test';
import { BargeIn, MOST_MS, POLL_MS, voicedLevel } from '../../src/lib/board/barge-in.ts';

/** Levels over time, the microphone's also by whether the sound is off; `words`: when a word of the
 *  user came. Returns when the sound was off. */
function play(ms: number, { mic, voice, words = [] }: { mic: (at: number, off: boolean) => number; voice: (at: number) => number; words?: number[] }) {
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
		barge.levels(now, mic(now, silent), voice(now));
	}
	return off;
}
const QUIET = 0.002;
const within = (at: number, spans: [number, number][]) => spans.some(([from, to]) => at >= from && at < to);
const voiceIn = (...spans: [number, number][]) => (at: number) => (within(at, spans) ? 0.1 : 0);
/** Speech: syllables with short gaps, over the room's own level. */
const speech = (spans: [number, number][], level = 0.1, room = QUIET) => (at: number) => (within(at, spans) && at % 250 < 180 ? level : room);
const heard = (off: [number, number][], from: number, to: number) => off.every(([start, end]) => end <= from || start >= to);

test('repeated loud clicks leave playback audible, and quiet speech over them still interrupts', () => {
	for (const rate of [44_100, 48_000]) {
		const size = 2048;
		const click = (i: number) => i < rate * 0.002 ? 0.6 * Math.sin(i * i) : 0;
		const vowel = (i: number) => 0.033 * Math.sin(2 * Math.PI * 130 * i / rate);
		const clicks = Float32Array.from({ length: size }, (_, i) => click(i));
		const speaking = Float32Array.from({ length: size }, (_, i) => click(i) + vowel(i));
		const mic = (at: number) => voicedLevel(at < 600 ? clicks : speaking, rate);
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
