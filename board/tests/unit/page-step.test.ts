// How far one paging press goes (#794): never more than is in sight, and no further than keeps the
// line at the edge it moves from.
import { expect, test } from 'bun:test';
import { pageStep, type Line } from '../../src/lib/board/page-step.ts';

/** Lines of 20 px every `gap` px from `from`. */
const lines = (from: number, gap: number, count: number): Line[] => Array.from({ length: count }, (_, index) => ({ top: from + index * gap, bottom: from + index * gap + 20 }));
const mirrored = (visible: number, all: Line[]) => all.map((line) => ({ top: visible - line.bottom, bottom: visible - line.top }));

test('with the edge line near the edge it moves most of what is in sight', () => {
	expect(pageStep(400, lines(0, 20, 20), 'down')).toBe(350);
	expect(pageStep(400, lines(0, 20, 20), 'up')).toBe(350);
});

test('a gap under the last full line shortens the move so that line stays in sight, either way', () => {
	// The last full line starts at 300; what follows is cut by the edge.
	const read = [...lines(0, 100, 4), { top: 390, bottom: 410 }];
	expect(pageStep(400, read, 'down')).toBe(300);
	expect(pageStep(400, mirrored(400, read), 'up')).toBe(300);
});

test('a taller part of the edge line is kept with it', () => {
	expect(pageStep(400, [{ top: 332, bottom: 362 }, { top: 336, bottom: 356 }], 'down')).toBe(332);
});

test('with no line wholly in sight there is none to keep', () => {
	expect(pageStep(400, [{ top: -10, bottom: 500 }], 'down')).toBe(350);
	expect(pageStep(40, [], 'up')).toBe(35);
});
