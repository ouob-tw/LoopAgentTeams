// Speaking over the voice assistant (#1119): the page's own silence, when it begins and that it
// always ends. The times are those of the real calls of 2026-12-27.
import { expect, test } from 'bun:test';
import { BargeIn, POLL_MS } from '../../src/lib/board/barge-in.ts';

/** Levels over time: `mic` and `voice` by the millisecond, events at theirs; when the sound was off. */
function play(ms: number, { mic, voice, events = {} }: { mic: (at: number) => number; voice: (at: number) => number; events?: Record<number, 'word' | 'ended' | 'reply'> }) {
	const off: [number, number | null][] = [];
	let now = 0;
	const barge = new BargeIn((silent) => (silent ? off.push([now, null]) : (off.at(-1)![1] = now)));
	const due = Object.entries(events).map(([at, what]) => [Number(at), what] as const);
	for (; now < ms; now += POLL_MS) {
		while (due.length && due[0][0] <= now) {
			const [, what] = due.shift()!;
			if (what === 'word') barge.userWord(now);
			else if (what === 'ended') barge.voiceEnded();
			else barge.voiceWord(now);
		}
		barge.levels(now, mic(now), voice(now));
	}
	return off;
}
const during = (from: number, to: number, level: number) => (at: number) => (at >= from && at < to ? level : 0.002);
/** Speech: syllables with short gaps. */
const speech = (from: number, to: number, level = 0.1) => (at: number) => (at >= from && at < to && (at - from) % 250 < 180 ? level : 0.002);

test('speaking over an answer silences it at once; the next reply is heard from its start', () => {
	// Began at 1000, first word at 2300, the voice's sound over at 3500, its reply at 4250.
	const off = play(6_000, { mic: speech(1_000, 3_200), voice: (at) => ((at > 900 && at < 3_500) || at >= 4_250 ? 0.1 : 0), events: { 2300: 'word' } });
	expect(off).toHaveLength(1);
	expect(off[0][0]).toBeLessThan(1_400);
	expect(off[0][1]).toBeGreaterThan(3_500);
	expect(off[0][1]).toBeLessThan(4_250);
});

test('a reply right after, without a pause: heard from the word that comes before its sound', () => {
	const off = play(6_000, { mic: speech(1_000, 2_600), voice: (at) => (at > 0 ? 0.1 : 0), events: { 2300: 'word', 2330: 'ended', 3100: 'reply' } });
	expect(off).toHaveLength(1);
	expect(off[0][1]).toBeLessThan(3_150);
});

test('the rest of what was spoken over comes as a turn of its own: not heard while the user speaks', () => {
	// Call 18: the turn was cut at the user's first word, and its last word came as the next turn's first.
	const off = play(6_000, { mic: speech(1_000, 3_000), voice: (at) => ((at > 0 && at < 3_300) || at >= 4_100 ? 0.1 : 0), events: { 2300: 'word', 2350: 'ended', 2450: 'reply', 3500: 'reply' } });
	expect(off).toHaveLength(1);
	expect(off[0][1]).toBeGreaterThanOrEqual(3_300);
	expect(off[0][1]).toBeLessThan(4_100);
});

test('a pause in the voice while the user still speaks does not let the rest through', () => {
	const off = play(6_000, { mic: speech(1_000, 3_500), voice: (at) => ((at > 0 && at < 2_300) || (at > 2_900 && at < 3_300) || at >= 4_400 ? 0.1 : 0), events: { 2250: 'word' } });
	expect(off).toHaveLength(1);
	expect(off[0][1]).toBeGreaterThanOrEqual(3_300);
	expect(off[0][1]).toBeLessThan(4_400);
});

test('the voice alone, a quiet echo and short noises do not silence it; nor does speech while it is quiet', () => {
	expect(play(6_000, { mic: () => 0.002, voice: () => 0.1 })).toEqual([]);
	expect(play(6_000, { mic: () => 0.012, voice: () => 0.1 })).toEqual([]);
	expect(play(6_000, { mic: during(1_000, 1_090, 0.4), voice: () => 0.1 })).toEqual([]);
	expect(play(6_000, { mic: speech(1_000, 4_000), voice: () => 0 })).toEqual([]);
});

test('an echo loud enough cuts it once, not for good and not again; someone louder still does', () => {
	const echo = (at: number) => (at > 500 ? 0.05 : 0.002);
	const off = play(12_000, { mic: (at) => (at >= 9_000 && at < 11_000 ? 0.2 : echo(at)), voice: () => 0.1 });
	expect(off).toHaveLength(2);
	expect(off[0][1]! - off[0][0]).toBeLessThanOrEqual(2_550);
	expect(off[1][0]).toBeGreaterThanOrEqual(9_000);
});

test('words the voice does not stop for: it is heard again soon after the user is quiet', () => {
	const off = play(9_000, { mic: speech(1_000, 1_800), voice: () => 0.1, events: { 2300: 'word' } });
	expect(off).toHaveLength(1);
	expect(off[0][1]).toBeLessThan(4_000);
});

test('a noise that never ends does not keep it silent for good', () => {
	const off = play(20_000, { mic: during(1_000, 20_000, 0.1), voice: () => 0.1, events: { 2300: 'word' } });
	expect(off[0][1]! - off[0][0]).toBeLessThanOrEqual(8_100);
});
