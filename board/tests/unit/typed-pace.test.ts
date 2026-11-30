// How far behind 直打 may fall and how many inputs its requests carry: the page's real sender over a
// made-up connection.
import { expect, test } from 'bun:test';
import { MAX_TEXT, type KeyInput } from '../../src/lib/board/screen.ts';
import { hasLate, hasStalled, joinTyped, LATE_MS, readCheck, readTyped, STALL_MS, TYPED_MAX, typedLimit, type Moment } from '../../src/lib/board/typed-pace.ts';
import { hold, letters, run, steady, type Link, type Press } from './typed-link.ts';

/** The share of a request's two ways that is the way there, which the page cannot tell. */
const THERE = [0.1, 0.5, 0.9];

test('up to 300 ms of connection and 20 ms an input, however its ways divide, a held Backspace never pauses, and none is started more than a second after its release', async () => {
	const bad: object[] = [];
	for (let connection = 0; connection <= 300; connection += 20)
		for (const each of [0.4, 2, 5, 10, 20])
			for (const there of THERE) {
				const { paused, after, most, late, whole } = await run(hold(5_000), steady(connection, each, there));
				if (paused || after > 1_000 || most > TYPED_MAX || late.length || !whole) bad.push({ connection, each, there, paused, after, most, late, whole });
			}
	expect(bad).toEqual([]);
}, 60_000);

test('nor when the share that is the way there is another for each request', async () => {
	const bad: object[] = [];
	for (let connection = 20; connection <= 300; connection += 20)
		for (const each of [0.4, 10, 20])
			for (const shares of [[0.9, 0.1], [0.05, 0.95, 0.5], [0.95, 0.95, 0.95, 0.05]]) {
				let request = 0;
				const link = { ...steady(connection, each), there: () => shares[request++ % shares.length] };
				const { paused, after, late, whole } = await run(hold(5_000), link);
				if (paused || after > 1_000 || late.length || !whole) bad.push({ connection, each, shares, paused, after, late, whole });
			}
	expect(bad).toEqual([]);
}, 60_000);

test('nor does one Backspace among quick letters', async () => {
	const bad: object[] = [];
	for (let connection = 0; connection <= 300; connection += 50)
		for (const each of [0.4, 10, 20])
			for (const gap of [200, 100])
				for (const there of THERE) {
					const { paused, late, whole } = await run(letters(gap, 50), steady(connection, each, there));
					if (paused || late.length || !whole) bad.push({ connection, each, gap, there, paused, late, whole });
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
	test(`with ${name} all of a sudden, only what had left already still goes in, at most 9 of it late, and the rest comes back: a known limit`, async () => {
		const bad: object[] = [];
		let seen = 0;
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
						const { late, whole } = await run(list, link);
						if (late.length > 9 || !whole) bad.push({ what, connection, each, there, from, late, whole });
						seen += late.length;
					}
		expect(bad).toEqual([]);
		if (name.startsWith('a connection')) expect(seen).toBeGreaterThan(0);
	}, 60_000);
}

test('the first request carries one input, however slow, as nothing is known yet', async () => {
	const { started, whole } = await run([{ at: 0, kind: 'backspace' }], steady(3_000, 20, 0.9));
	expect(started).toEqual([{ ids: [0], kind: 'backspace', at: 0, start: 2_700 }]);
	expect(whole).toBe(true);
});

test('a press made once it has paused goes in, whenever a timer of what was typed earlier looks again', async () => {
	// "a" hangs and pauses it after 3 s; the timer of "b" looks 1 s later, "a" still without its answer.
	for (const pressedAt of [3_500, 4_500]) {
		const presses: Press[] = [
			{ at: 0, kind: 'text' },
			{ at: 1_000, kind: 'text' },
			{ at: pressedAt, kind: 'panel' }
		];
		const { paused, started, whole } = await run(presses, { ...steady(6_000, 2), each: () => 2 });
		expect({ pressedAt, paused: paused?.why, started: started.map((one) => one.ids), whole }).toEqual({ pressedAt, paused: 'stalled', started: [[0], [2]], whole: true });
	}
});

test('waiting text is joined, and counts as typed when its first part was', () => {
	const typed = new WeakMap<KeyInput, Moment>();
	const first: KeyInput = { text: 'a' };
	const backspace: KeyInput = { key: 'backspace' };
	typed.set(first, { page: 100, wall: 7 });
	typed.set(backspace, { page: 200, wall: 8 });
	const joined = joinTyped(first, { text: 'b' }, typed)!;
	expect(joined).toEqual({ text: 'ab' });
	expect(typed.get(joined)).toEqual({ page: 100, wall: 7 });
	expect(joinTyped({ text: 'x' }, { text: 'b' }, typed)).toBeNull();
	expect(joinTyped(backspace, { text: 'b' }, typed)).toBeNull();
	expect(joinTyped(first, { key: 'enter' }, typed)).toBeNull();
	const long: KeyInput = { text: 'x'.repeat(MAX_TEXT - 1) };
	typed.set(long, { page: 50, wall: 50 });
	expect(joinTyped(long, { text: 'y' }, typed)).toEqual({ text: 'x'.repeat(MAX_TEXT - 1) + 'y' });
	expect(joinTyped(long, { text: 'yy' }, typed)).toBeNull();
});

test('the limit is told apart by what typing took: one until it is known, and again where the server does not say', () => {
	expect(typedLimit(null)).toBe(1);
	expect(typedLimit({ sent: 1, ms: 20, typingMs: null })).toBe(1);
	expect(typedLimit({ sent: 1, ms: 320, typingMs: 20 })).toBe(TYPED_MAX);
	expect(typedLimit({ sent: 4, ms: 380, typingMs: 80 })).toBe(TYPED_MAX);
	// Slow commands, a slow connection, and both.
	expect(typedLimit({ sent: 2, ms: 200, typingMs: 100 })).toBe(7);
	expect(typedLimit({ sent: 1, ms: 700, typingMs: 10 })).toBe(5);
	expect(typedLimit({ sent: 1, ms: 5_000, typingMs: 10 })).toBe(1);
	expect(typedLimit({ sent: 1, ms: 600, typingMs: 590 })).toBe(1);
	// Nothing odd from a clock that disagrees, or a long request of the 按鍵面板's.
	expect(typedLimit({ sent: 1, ms: 5, typingMs: 8 })).toBe(TYPED_MAX);
	expect(typedLimit({ sent: 200, ms: 200_000, typingMs: 199_900 })).toBe(1);
});

/** The same on both clocks. */
const both = (time: number): Moment => ({ page: time, wall: time });

test('only a typed Backspace that has waited its time is late', () => {
	const typed = new WeakMap<KeyInput, Moment>();
	const backspace: KeyInput = { key: 'backspace' };
	const text: KeyInput = { text: 'a' };
	const pressed: KeyInput = { key: 'backspace' };
	typed.set(backspace, both(1_000));
	typed.set(text, both(0));
	expect(hasLate([text, backspace, pressed], typed, both(1_000 + LATE_MS - 1))).toBe(false);
	expect(hasLate([text, backspace, pressed], typed, both(1_000 + LATE_MS))).toBe(true);
	expect(hasLate([text, pressed], typed, both(99_000))).toBe(false);
});

test('anything typed that has waited its time is stalled, a press is not', () => {
	const typed = new WeakMap<KeyInput, Moment>();
	const text: KeyInput = { text: 'a' };
	typed.set(text, both(1_000));
	expect(hasStalled([{ key: 'esc' }, text], typed, both(1_000 + STALL_MS - 1))).toBe(false);
	expect(hasStalled([{ key: 'esc' }, text], typed, both(1_000 + STALL_MS))).toBe(true);
	expect(hasStalled([{ key: 'esc' }], typed, both(99_000))).toBe(false);
});

test("either clock's age is enough; the wall clock's counts 2 ms less, the page's all of it", () => {
	const backspace: KeyInput = { key: 'backspace' };
	const text: KeyInput = { text: 'a' };
	const at: Moment = { page: 5_000, wall: 1_700_000_000_000 };
	const typed = new WeakMap<KeyInput, Moment>([
		[backspace, at],
		[text, at]
	]);
	const after = (page: number, wall: number): Moment => ({ page: at.page + page, wall: at.wall + wall });
	for (const [limit, old] of [
		[LATE_MS, (now: Moment) => hasLate([backspace], typed, now)],
		[STALL_MS, (now: Moment) => hasStalled([text], typed, now)]
	] as const) {
		// The wall clock alone, as when the page's stood still.
		expect(old(after(0, limit + 1))).toBe(false);
		expect(old(after(0, limit + 2))).toBe(true);
		expect(old(after(0, 3_600_000))).toBe(true);
		// The page's alone, as when the wall clock was set back.
		expect(old(after(limit - 0.1, -60_000))).toBe(false);
		expect(old(after(limit, -60_000))).toBe(true);
		// Chrome on Android may show this after 599.96 ms.
		expect(old(after(limit - 0.1, limit + 1))).toBe(false);
	}
});

/** Both clocks stand at 0, and `gap` ms pass between two readings of them: what `read` takes them as. */
function readWith<T>(gap: number, read: () => T): T {
	let time = 0;
	const reading = () => {
		const now = time;
		time += gap;
		return now;
	};
	const page = Object.getOwnPropertyDescriptor(performance, 'now');
	const wall = Date.now;
	Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: reading });
	Date.now = reading;
	try {
		return read();
	} finally {
		Date.now = wall;
		if (page) Object.defineProperty(performance, 'now', page);
		else delete (performance as { now?: unknown }).now;
	}
}

test("typed, the page's clock is read first; at a check, the wall clock: what passes between never makes the wall clock's age the larger", () => {
	expect(readWith(5, readTyped)).toEqual({ page: 0, wall: 5 });
	expect(readWith(5, readCheck)).toEqual({ page: 5, wall: 0 });
});
