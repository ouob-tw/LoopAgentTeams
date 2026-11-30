// How far behind 直打's Backspaces may fall, and how short its requests are kept.
import { expect, test } from 'bun:test';
import type { KeyInput } from '../../src/lib/board/screen.ts';
import { hasLate, LATE_MS, REQUEST_MS, TYPED_MAX, typedLimit, type Trip } from '../../src/lib/board/typed-pace.ts';

test('whatever a command takes, the requests stay within their time, so a Backspace is in within a second of its press', () => {
	expect(LATE_MS + REQUEST_MS).toBe(1_000);
	for (const [command, connection] of [[2, 5], [2, 80], [20, 5], [20, 80], [100, 20], [190, 10], [300, 20]]) {
		let last: Trip | null = null;
		const sizes: number[] = [];
		for (let request = 0; request < 6; request++) {
			const sent = typedLimit(last);
			last = { sent, ms: connection + sent * command };
			sizes.push(sent);
			expect({ command, connection, sent, fits: last.ms <= REQUEST_MS }).toMatchObject({ fits: true });
		}
		expect(sizes[0]).toBe(1);
		if (command <= 20) expect(sizes.at(-1)).toBe(TYPED_MAX);
	}
	// Too slow for even one: never more than one. And after a long request of the 按鍵面板's.
	expect(typedLimit({ sent: 1, ms: 5_000 })).toBe(1);
	expect(typedLimit({ sent: 4, ms: 5_000 })).toBe(1);
	expect(typedLimit({ sent: 200, ms: 200_000 })).toBe(1);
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
