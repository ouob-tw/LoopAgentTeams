// When the page takes the on-screen keyboard to be up.
import { expect, test } from 'bun:test';
import { KEYBOARD_MIN_PX, keyboardUp } from '../../src/lib/board/keyboard.ts';

test('the keyboard is up when it covers part of the window, not for a small bar or zooming in', () => {
	expect(keyboardUp(844, { height: 844, scale: 1 })).toBe(false);
	expect(keyboardUp(844, { height: 504, scale: 1 })).toBe(true);
	// Held sideways, where the keyboard is short too.
	expect(keyboardUp(390, { height: 200, scale: 1 })).toBe(true);
	// The bar over a physical keyboard.
	expect(keyboardUp(844, { height: 844 - 55, scale: 1 })).toBe(false);
	expect(keyboardUp(844, { height: 844 - KEYBOARD_MIN_PX, scale: 1 })).toBe(false);
	// Zoomed in twice, without and with the keyboard.
	expect(keyboardUp(844, { height: 422, scale: 2 })).toBe(false);
	expect(keyboardUp(844, { height: 252, scale: 2 })).toBe(true);
});
