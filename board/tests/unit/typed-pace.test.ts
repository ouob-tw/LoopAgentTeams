// How far behind 直打 may fall, how many inputs its requests carry and until when each may be
// started: the page's real sender and the server's real rule, over a made-up connection.
import { expect, test } from 'bun:test';
import { MAX_TEXT, type KeyInput } from '../../src/lib/board/screen.ts';
import { ServerClock } from '../../src/lib/board/server-clock.ts';
import { hasLate, hasStalled, joinTyped, LATE_MS, STALL_MS, START_MS, TYPED_MAX, typedLimit, typingLimits } from '../../src/lib/board/typed-pace.ts';
import { heldBack } from '../../src/lib/server/typing-limits.ts';
import { hold, letters, run, steady, type Link, type Press } from './typed-link.ts';

/** The share of a request's two ways that is the way there, which the page cannot tell. */
const THERE = [0.1, 0.5, 0.9];

test('up to 300 ms of connection and 20 ms an input, however its ways divide, a held Backspace never pauses, and none is started more than a second after its release', async () => {
	const bad: object[] = [];
	for (let connection = 0; connection <= 300; connection += 20)
		for (const each of [0.4, 2, 5, 10, 20])
			for (const there of THERE)
				for (const asked of [true, false]) {
					const { paused, after, most, overdue, whole } = await run(hold(5_000), steady(connection, each, there), { asked });
					if (paused || after > 1_000 || most > TYPED_MAX || overdue.length || !whole) bad.push({ connection, each, there, asked, paused, after, most, overdue, whole });
				}
	expect(bad).toEqual([]);
}, 60_000);

test('nor when the share that is the way there is another for each request', async () => {
	const bad: object[] = [];
	for (let connection = 20; connection <= 300; connection += 20)
		for (const each of [0.4, 10, 20])
			for (const asked of [true, false])
				for (const shares of [[0.9, 0.1], [0.05, 0.95, 0.5], [0.95, 0.95, 0.95, 0.05]]) {
					let request = 0;
					const link = { ...steady(connection, each), there: () => shares[request++ % shares.length] };
					const { paused, after, overdue, whole } = await run(hold(5_000), link, { asked });
					if (paused || after > 1_000 || overdue.length || !whole) bad.push({ connection, each, asked, shares, paused, after, overdue, whole });
				}
	expect(bad).toEqual([]);
}, 60_000);

test('nor does one Backspace among quick letters', async () => {
	const bad: object[] = [];
	for (let connection = 0; connection <= 300; connection += 50)
		for (const each of [0.4, 10, 20])
			for (const gap of [200, 100])
				for (const there of THERE) {
					const { paused, overdue, whole } = await run(letters(gap, 50), steady(connection, each, there));
					if (paused || overdue.length || !whole) bad.push({ connection, each, gap, there, paused, overdue, whole });
				}
	expect(bad).toEqual([]);
}, 60_000);

/** From a moment on, the ways or Herdr take this long. */
const SLOWED: Record<string, (from: number, link: Link) => Link> = {
	'a connection of 3 s': (from, link) => ({ ...link, trip: (now) => (now >= from ? 3_000 : link.trip(now)) }),
	'a connection of 10 s': (from, link) => ({ ...link, trip: (now) => (now >= from ? 10_000 : link.trip(now)) }),
	'a Herdr of 0.5 s': (from, link) => ({ ...link, each: (now) => (now >= from ? 500 : link.each(now)) }),
	'a Herdr of 2 s': (from, link) => ({ ...link, each: (now) => (now >= from ? 2_000 : link.each(now)) })
};
for (const [name, slowed] of Object.entries(SLOWED)) {
	test(`with ${name} all of a sudden, nothing is started after its time, and all that was not comes back`, async () => {
		const bad: object[] = [];
		let before = 0;
		const presses: Record<string, Press[]> = { hold: hold(5_000), letters: letters(100, 50).map((press, n) => (n % 10 === 9 ? { ...press, kind: 'enter' } : press)) };
		for (const [what, list] of Object.entries(presses))
			for (const [connection, each] of [
				[20, 2],
				[300, 20],
				[800, 20]
			])
				for (const there of THERE)
					for (let from = 4_000; from < 5_000; from += 110) {
						const link = slowed(from, steady(connection, each, there));
						const { overdue, whole } = await run(list, link);
						if (overdue.length || !whole) bad.push({ what, connection, each, there, from, overdue, whole });
						before += (await run(list, link, { untimed: true })).overdue.length;
					}
		expect(bad).toEqual([]);
		// Where the times are what stops it, not the pauses.
		if (name.startsWith('a connection')) expect(before).toBeGreaterThan(0);
	}, 60_000);
}

test('until the clock is known a request carries one input with no time, however slow: a known limit', async () => {
	const { started, whole } = await run([{ at: 0, kind: 'backspace' }], steady(3_000, 20, 0.9), { asked: false });
	expect(started).toEqual([{ ids: [0], kind: 'backspace', at: 0, start: 2_700, timed: false }]);
	expect(whole).toBe(true);
	const first = await run(hold(1_000), steady(100, 2), { asked: false });
	expect(first.started.map((one) => one.timed).slice(0, 3)).toEqual([false, true, true]);
	expect((await run(hold(1_000), steady(20, 2), { asked: true })).started.every((one) => one.timed)).toBe(true);
});

test('a press made once it has paused goes in, whenever a timer of what was typed earlier looks again', async () => {
	// "a" hangs and pauses it after 3 s; the timer of "b" looks 1 s later, "a" still without its answer.
	for (const pressedAt of [3_500, 4_500]) {
		const presses: Press[] = [
			{ at: 0, kind: 'text' },
			{ at: 1_000, kind: 'text' },
			{ at: pressedAt, kind: 'panel' }
		];
		const { paused, started, whole } = await run(presses, { ...steady(6_000, 2), each: () => 2 }, { untimed: true });
		expect({ pressedAt, paused: paused?.why, started: started.map((one) => one.ids), whole }).toEqual({ pressedAt, paused: 'stalled', started: [[0], [2]], whole: true });
	}
});

test("the server's clock is told by what cannot be otherwise, and never too late", () => {
	const clock = new ServerClock();
	expect(clock.known).toBe(false);
	expect(clock.at(0, 0)).toBeNull();
	// 1000 ahead; 90 there and 10 back.
	clock.learn({ id: 'a', arrived: 1_090, answered: 1_090 }, 0, 100);
	expect(clock.at(500, 100)).toEqual({ clock: 'a', time: 1_490 });
	// A shorter way back tells more, a longer one nothing.
	clock.learn({ id: 'a', arrived: 1_198, answered: 1_198 }, 100, 200);
	expect(clock.at(500, 200)!.time).toBeCloseTo(1_498, 0);
	clock.learn({ id: 'a', arrived: 1_210, answered: 1_210 }, 200, 300);
	expect(clock.at(500, 300)!.time).toBeCloseTo(1_498, 0);
	expect(clock.at(500, 300)!.time).toBeLessThanOrEqual(1_500);
	// Its worth goes down with time, as the two clocks may run apart.
	expect(clock.at(500, 10_300)!.time).toBeLessThanOrEqual(clock.at(500, 300)!.time - 10);
	// Ahead by 900 now: the server's clock stood still. What was known no longer fits.
	clock.learn({ id: 'a', arrived: 1_250, answered: 1_250 }, 300, 400);
	expect(clock.at(500, 400)).toEqual({ clock: 'a', time: 1_350 });
	// The page's stood still: now far ahead, and told by the next answer.
	clock.learn({ id: 'a', arrived: 9_550, answered: 9_560 }, 500, 600);
	expect(clock.at(500, 600)).toEqual({ clock: 'a', time: 9_460 });
	// Another start of the server: nothing of before counts.
	clock.learn({ id: 'b', arrived: 50, answered: 60 }, 600, 700);
	expect(clock.at(700, 700)).toEqual({ clock: 'b', time: 60 });
	for (const odd of [undefined, null, 5, {}, { id: '', arrived: 1, answered: 1 }, { id: 'c', arrived: '1', answered: 1 }, { id: 'c', arrived: 1, answered: NaN }]) clock.learn(odd, 700, 800);
	expect(clock.at(700, 700)).toEqual({ clock: 'b', time: 60 });
});

test('each input has its own time: a Backspace a second, text and Enter three, joined text by its first, a press none', () => {
	const typed = new WeakMap<KeyInput, number>();
	const clock = new ServerClock();
	const first: KeyInput = { text: 'a' };
	const [backspace, enter, pressed]: KeyInput[] = [{ key: 'backspace' }, { key: 'enter' }, { key: 'backspace' }];
	typed.set(first, 100);
	typed.set(backspace, 200);
	typed.set(enter, 300);
	const joined = joinTyped(first, { text: 'b' }, typed)!;
	expect(joined).toEqual({ text: 'ab' });
	expect(joinTyped({ text: 'x' }, { text: 'b' }, typed)).toBeNull();
	expect(joinTyped(backspace, { text: 'b' }, typed)).toBeNull();
	expect(joinTyped(first, { key: 'enter' }, typed)).toBeNull();
	const long: KeyInput = { text: 'x'.repeat(MAX_TEXT - 1) };
	typed.set(long, 50);
	expect(joinTyped(long, { text: 'y' }, typed)).toEqual({ text: 'x'.repeat(MAX_TEXT - 1) + 'y' });
	expect(joinTyped(long, { text: 'yy' }, typed)).toBeNull();
	expect(typingLimits([joined], typed, clock, 0)).toBeNull();
	clock.learn({ id: 'a', arrived: 1_000, answered: 1_000 }, 0, 0);
	expect(typingLimits([joined, backspace, pressed, enter], typed, clock, 0)).toEqual({ clock: 'a', until: [4_100, 2_200, null, 4_300] });
	expect(START_MS).toEqual({ backspace: 1_000, other: 3_000 });
});

test('the server holds back what is past its time, or timed by another start, and the first input never for slow typing', () => {
	const until = { clock: 'this', until: [100, null, 200] };
	expect(heldBack(0, 0, 100, { stopAfterMs: 500, until }, 'this')).toBeNull();
	expect(heldBack(0, 0, 100.1, { stopAfterMs: 500, until }, 'this')).toBe('late');
	expect(heldBack(1, 0, 99_999, { stopAfterMs: 500, until }, 'this')).toBeNull();
	expect(heldBack(0, 0, 0, { stopAfterMs: 500, until }, 'another')).toBe('late');
	expect(heldBack(1, 0, 0, { stopAfterMs: 500, until }, 'another')).toBeNull();
	expect(heldBack(0, 600, 0, { stopAfterMs: 500, until: null }, 'this')).toBeNull();
	expect(heldBack(1, 500, 0, { stopAfterMs: 500, until: null }, 'this')).toBe('slow');
	expect(heldBack(2, 99_999, 99_999, { stopAfterMs: null, until: null }, 'this')).toBeNull();
});

test('the limit is told apart by what typing took: one until it is known, and again where the server does not say', () => {
	expect(typedLimit(null, true)).toBe(1);
	expect(typedLimit({ sent: 1, ms: 320, typingMs: 20 }, false)).toBe(1);
	expect(typedLimit({ sent: 1, ms: 20, typingMs: null }, true)).toBe(1);
	expect(typedLimit({ sent: 1, ms: 320, typingMs: 20 }, true)).toBe(TYPED_MAX);
	expect(typedLimit({ sent: 4, ms: 380, typingMs: 80 }, true)).toBe(TYPED_MAX);
	// Slow commands, a slow connection, and both.
	expect(typedLimit({ sent: 2, ms: 200, typingMs: 100 }, true)).toBe(7);
	expect(typedLimit({ sent: 1, ms: 700, typingMs: 10 }, true)).toBe(5);
	expect(typedLimit({ sent: 1, ms: 5_000, typingMs: 10 }, true)).toBe(1);
	expect(typedLimit({ sent: 1, ms: 600, typingMs: 590 }, true)).toBe(1);
	// Nothing odd from a clock that disagrees, or a long request of the 按鍵面板's.
	expect(typedLimit({ sent: 1, ms: 5, typingMs: 8 }, true)).toBe(TYPED_MAX);
	expect(typedLimit({ sent: 200, ms: 200_000, typingMs: 199_900 }, true)).toBe(1);
});

test('only a typed Backspace that has waited its time is late', () => {
	const typed = new WeakMap<KeyInput, number>();
	const backspace: KeyInput = { key: 'backspace' };
	const text: KeyInput = { text: 'a' };
	const pressed: KeyInput = { key: 'backspace' };
	typed.set(backspace, 1_000);
	typed.set(text, 0);
	expect(hasLate([text, backspace, pressed], typed, 1_000 + LATE_MS - 1)).toBe(false);
	expect(hasLate([text, backspace, pressed], typed, 1_000 + LATE_MS)).toBe(true);
	expect(hasLate([text, pressed], typed, 99_000)).toBe(false);
});

test('anything typed that has waited its time is stalled, a press is not', () => {
	const typed = new WeakMap<KeyInput, number>();
	const text: KeyInput = { text: 'a' };
	typed.set(text, 1_000);
	expect(hasStalled([{ key: 'esc' }, text], typed, 1_000 + STALL_MS - 1)).toBe(false);
	expect(hasStalled([{ key: 'esc' }, text], typed, 1_000 + STALL_MS)).toBe(true);
	expect(hasStalled([{ key: 'esc' }], typed, 99_000)).toBe(false);
});
