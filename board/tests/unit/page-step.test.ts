// How far one paging press goes (#794, ZEZU-794-STEP): nothing unread goes past, at least half of
// what is in sight, the line read last kept where that allows, else seven eighths.
import { expect, test } from 'bun:test';
import { lineBoxes, pageStep, type Line } from '../../src/lib/board/page-step.ts';

const line = (top: number, height = 20): Line => ({ top, bottom: top + height });
/** Lines of 20 px every `gap` px from `from`. */
const lines = (from: number, gap: number, count: number) => Array.from({ length: count }, (_, index) => line(from + index * gap));
const mirrored = (visible: number, all: Line[]) => all.map((found) => ({ ...found, top: visible - found.bottom, bottom: visible - found.top }));
/** The step over 400 px, the same for the mirrored page going up. */
function step(all: Line[], visible = 400) {
	const down = pageStep(visible, all, 'down');
	expect(pageStep(visible, mirrored(visible, all), 'up')).toBe(down);
	return down;
}

test('with the line read last far enough ahead, seven eighths of what is in sight', () => {
	expect(step(lines(0, 20, 25))).toBe(350);
});

test('a gap under the line read last shortens the move so that it stays in sight', () => {
	expect(step([...lines(0, 100, 4), line(390)])).toBe(300);
	expect(step([line(200), line(390)])).toBe(200);
});

test('where keeping it would move under half, half is moved and the read line may go', () => {
	expect(step([line(100), line(390)])).toBe(200);
});

test('the half is cut so what was not wholly in sight, and fits, starts in sight', () => {
	// A block from 150 to 500, which fits in the 400 px: moved no further than its top.
	expect(step([line(0), line(150, 350)])).toBe(150);
});

test('with no line wholly in sight, half, or less up to the start of the first that fits', () => {
	expect(step([line(-10, 600)])).toBe(200);
	expect(step([])).toBe(200);
	expect(step([line(60, 380)])).toBe(60);
});

test('a block taller than what is in sight does not hold the press back, which never passes it', () => {
	const moved = step([line(0), line(30, 900)]);
	expect(moved).toBe(200);
	expect(step([line(350), line(380, 900)])).toBe(350);
});

test('a button or picture counts as unread, but is not the line read last where there is text', () => {
	const button = (top: number): Line => ({ ...line(top), whole: true });
	expect(step([line(200), button(360)])).toBe(200);
	// A box that starts before the line read last and ends out of sight holds the press to its start.
	expect(step([line(300), { top: 250, bottom: 450, whole: true }])).toBe(250);
	// No text at all: the marks are the lines.
	expect(step([button(0), button(300), button(390)])).toBe(300);
});

test('text side by side makes one line box; lines under each other stay apart', () => {
	expect(lineBoxes([{ top: 22, bottom: 40 }, { top: 20, bottom: 44 }, { top: 50, bottom: 70 }, { top: 0, bottom: 18 }])).toEqual([
		{ top: 0, bottom: 18 },
		{ top: 20, bottom: 44 },
		{ top: 50, bottom: 70 }
	]);
});
