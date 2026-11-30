// How far one paging press goes, from what is read in the part nothing covers (#794,
// ZEZU-794-STEP). Pure: positions are in CSS pixels from the top of that part, as it will be when
// the scroll under way ends.

/** A line box of text, or (`whole`) something else that does not break: a picture, a button. */
export type Line = { top: number; bottom: number; whole?: boolean };

/** The share of what is in sight a press moves at most, as Chrome's own paging. */
const MOST = 0.875;
/** The share it moves at least, unless something unread or the end of the box asks for less. */
const LEAST = 0.5;
/** How far, in CSS pixels, an edge may be past another and still count as at it. */
const AT = 0.5;

/**
 * The distance of one press over `visible` (> 0) pixels in sight, in this order: nothing unread
 * goes past (never more than `visible`, nor past the start of what was not wholly in sight and fits
 * in it); a press moves by at least half of it where that allows; the line read last (the last one
 * wholly in sight going down, the first going up) stays wholly in sight unless that would take the
 * press under half; else it moves by MOST of it. Where there is no text at all, as on the folded
 * rail, what does not break counts as the lines.
 */
export function pageStep(visible: number, lines: Line[], direction: 'up' | 'down'): number {
	// Counted toward where the press goes, so both directions read the same.
	const ahead = direction === 'down' ? lines : lines.map((line) => ({ ...line, top: visible - line.bottom, bottom: visible - line.top }));
	const unread = ahead.filter((line) => line.bottom > visible + AT && line.bottom - line.top <= visible + AT);
	const text = ahead.filter((line) => !line.whole);
	const full = (text.length ? text : ahead).filter((line) => line.top >= -AT && line.bottom <= visible + AT);
	const keeps = full.length ? Math.max(...full.map((line) => line.top)) : -Infinity;
	return Math.min(keeps >= visible * LEAST ? Math.min(visible * MOST, keeps) : visible * LEAST, ...unread.map((line) => line.top));
}

/** Parts of text drawn side by side, such as inline code in a sentence, as the line boxes they make. */
export function lineBoxes(parts: Line[]): Line[] {
	const boxes: Line[] = [];
	const middle = (line: Line) => (line.top + line.bottom) / 2;
	const holds = (line: Line, at: number) => at >= line.top && at <= line.bottom;
	for (const part of [...parts].sort((a, b) => a.top - b.top)) {
		const box = boxes.findLast((found) => holds(found, middle(part)) || holds(part, middle(found)));
		if (box) box.bottom = Math.max(box.bottom, part.bottom);
		else boxes.push({ top: part.top, bottom: part.bottom });
	}
	return boxes;
}
