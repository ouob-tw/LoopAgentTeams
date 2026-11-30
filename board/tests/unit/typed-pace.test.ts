// How far behind 直打's Backspaces may fall, and how many inputs its requests carry: the loop that
// sends them, run with made-up times (nothing waits).
import { expect, test } from 'bun:test';
import type { KeyInput } from '../../src/lib/board/screen.ts';
import { hasLate, hasStalled, LATE_MS, STALL_MS, TYPED_MAX, typedLimit, type Trip } from '../../src/lib/board/typed-pace.ts';

type Press = { at: number; input: KeyInput };
const BACKSPACE = 52;
const hold = (ms: number): Press[] => Array.from({ length: Math.floor(ms / BACKSPACE) + 1 }, (_, n) => ({ at: n * BACKSPACE, input: { key: 'backspace' } }));
/** Letters `gap` ms apart, one of them a Backspace instead. */
const letters = (gap: number, count: number): Press[] => Array.from({ length: count }, (_, n) => ({ at: n * gap, input: n === count >> 1 ? { key: 'backspace' } : { text: 'x' } }));

/** One request at a time as in key-sender.ts, waiting text joined; an input is typed half the
 *  connection's time after its request leaves, and then `command` ms for each up to it. */
function simulate(presses: Press[], connection: number, command: number, told = true) {
	const typed = new WeakMap<KeyInput, number>();
	const queue: KeyInput[] = [];
	let next = 0;
	let now = 0;
	let last: Trip | null = null;
	let end = 0;
	let most = 0;
	const arrive = (until: number) => {
		for (; next < presses.length && presses[next].at <= until; next++) {
			const { at, input } = presses[next];
			const before = queue.at(-1);
			if ('text' in input && before && 'text' in before) before.text += input.text;
			else {
				const own = { ...input };
				typed.set(own, at);
				queue.push(own);
			}
		}
	};
	for (;;) {
		arrive(now);
		if (!queue.length) {
			if (next >= presses.length) return { pausedAt: null, after: end - presses.at(-1)!.at, most };
			now = presses[next].at;
			continue;
		}
		if (hasLate(queue, typed, now)) return { pausedAt: now, after: end - presses.at(-1)!.at, most };
		const sent: number = queue.splice(0, typedLimit(last)).length;
		most = Math.max(most, sent);
		end = now + connection / 2 + sent * command;
		const answered = now + connection + sent * command;
		// The timer looks while the request is under way too.
		arrive(answered);
		if (hasLate(queue, typed, answered)) return { pausedAt: answered, after: end - presses.at(-1)!.at, most };
		last = { sent, ms: answered - now, typingMs: told ? sent * command : null };
		now = answered;
	}
}

test('up to 300 ms of connection and 20 ms an input, a held Backspace never pauses, and none goes in more than a second after its release', () => {
	const bad: object[] = [];
	for (let connection = 0; connection <= 300; connection += 10)
		for (const command of [0.4, 1, 2, 5, 10, 15, 20]) {
			const { pausedAt, after, most } = simulate(hold(5_000), connection, command);
			if (pausedAt !== null || after > 1_000 || most > TYPED_MAX) bad.push({ connection, command, pausedAt, after, most });
		}
	expect(bad).toEqual([]);
});

test('nor does one Backspace among quick letters', () => {
	const bad: object[] = [];
	for (let connection = 0; connection <= 300; connection += 20)
		for (const command of [0.4, 2, 10, 20])
			for (const gap of [200, 100]) {
				const { pausedAt } = simulate(letters(gap, 50), connection, command);
				if (pausedAt !== null) bad.push({ connection, command, gap, pausedAt });
			}
	expect(bad).toEqual([]);
});

test('the limit is told apart by what typing took: one until it is known, and again where the server does not say', () => {
	expect(typedLimit(null)).toBe(1);
	expect(typedLimit({ sent: 1, ms: 20, typingMs: null })).toBe(1);
	expect(simulate(hold(1_000), 20, 2, false).most).toBe(1);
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
