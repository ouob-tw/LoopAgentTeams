// How far one paging press goes, from what is wholly in sight (#794). Pure: positions are in CSS
// pixels from the top of the part nothing covers, as it will be when the scroll under way ends.

/** A line of text, or something else read as one (a picture, a mark on the folded rail). */
export type Line = { top: number; bottom: number };

/** The share of what is in sight a press moves when nothing asks for less, as Chrome's own paging. */
const PAGE_SHARE = 0.875;
/** UNDECIDED (ZEZU-794-STEP): the least share a press moves where keeping the line at the edge
 *  would take it under this. */
const LEAST_SHARE = 0.5;

/**
 * The distance for one press over `visible` pixels in sight: at most PAGE_SHARE of it, and no
 * further than keeps the line at the edge wholly in sight (the last one going down, the first one
 * going up). Never more than `visible`, so nothing unread goes past. With no line wholly in sight
 * there is none to keep.
 */
export function pageStep(visible: number, lines: Line[], direction: 'up' | 'down'): number {
	const most = visible * PAGE_SHARE;
	const full = lines.filter((line) => line.top >= -0.5 && line.bottom <= visible + 0.5);
	if (!full.length) return most;
	// Counted from the edge the press moves toward, so both directions read the same.
	const ahead = direction === 'down' ? full : full.map((line) => ({ top: visible - line.bottom, bottom: visible - line.top }));
	const edge = ahead.reduce((found, line) => (line.top > found.top ? line : found));
	// Parts of the same line, such as taller inline code, are kept with it.
	const keeps = Math.min(...ahead.filter((line) => (line.top + line.bottom) / 2 >= edge.top && (line.top + line.bottom) / 2 <= edge.bottom).map((line) => line.top), edge.top);
	return Math.min(most, Math.max(Math.floor(keeps), visible * LEAST_SHARE));
}
