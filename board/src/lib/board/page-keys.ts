// Page Up, Page Down and Space leave no line unread under what covers the edges of what scrolls: on
// a narrow screen the command line fixed at the bottom and the bars stuck at the top, on a wide one
// the folded rail's buttons. The browser pages, by what its scroll padding leaves in sight, so each
// such part is marked `data-covers="top"` or `"bottom"` and its size is given as that padding for
// the key press only. Left on the page for good it would also move where cards, jumps and focused
// boxes are scrolled to, which all count from the window's own edges (#794). A box that scrolls
// under such a part without holding it (the copy shown while a report is found) is marked
// `data-covered`. WebKit pages without looking at scroll padding, and padding set during its key
// press can stop the press from scrolling at all, so nothing is padded there.

/** The least of a box, in CSS pixels, that must stay in sight for it to be padded: two lines. With
 *  less the browser would barely move, or not at all, where a command line is taller than the window. */
const LEAST_IN_SIGHT = 48;

/** The nearest box the element scrolls in, else the page. */
function scrollerOf(element: Element): HTMLElement {
	for (let box = element.parentElement; box && box !== document.body; box = box.parentElement) {
		if (/(auto|scroll)/.test(getComputedStyle(box).overflowY)) return box;
	}
	return document.documentElement;
}

/** Give every box with a covered edge its scroll padding; returns what takes it away again. */
function padCovered(): () => void {
	const padded = new Map<HTMLElement, { top: number; bottom: number }>();
	const under = [...document.querySelectorAll<HTMLElement>('[data-covered]')];
	for (const cover of document.querySelectorAll<HTMLElement>('[data-covers]')) {
		if (!cover.getClientRects().length) continue;
		const rect = cover.getBoundingClientRect();
		const overlapped = under.filter((box) => {
			const other = box.getBoundingClientRect();
			return rect.left < other.right && rect.right > other.left && rect.top < other.bottom && rect.bottom > other.top;
		});
		for (const box of [scrollerOf(cover), ...overlapped]) {
			const port = box === document.documentElement ? { top: 0, bottom: window.innerHeight } : box.getBoundingClientRect();
			const padding = padded.get(box) ?? { top: 0, bottom: 0 };
			if (cover.dataset.covers === 'top') padding.top = Math.max(padding.top, rect.bottom - port.top);
			else padding.bottom = Math.max(padding.bottom, port.bottom - rect.top);
			padded.set(box, padding);
		}
	}
	for (const [box, { top, bottom }] of padded) {
		const height = box === document.documentElement ? window.innerHeight : box.clientHeight;
		if (height - top - bottom < LEAST_IN_SIGHT) continue;
		box.style.scrollPaddingTop = `${top}px`;
		box.style.scrollPaddingBottom = `${bottom}px`;
	}
	return () => {
		for (const box of padded.keys()) box.style.scrollPaddingTop = box.style.scrollPaddingBottom = '';
	};
}

const typedInto = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea'));

/** Pad what is covered while a paging key scrolls; returns what stops it. A 終端分頁 (`.screen-open`)
 *  is left as it is. */
export function padPagingKeys(): () => void {
	if (navigator.vendor.startsWith('Apple')) return () => {};
	let undo: (() => void) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const clear = () => {
		clearTimeout(timer);
		undo?.();
		undo = undefined;
	};
	const pad = (event: KeyboardEvent) => {
		if (event.defaultPrevented || document.querySelector('.screen-open')) return;
		clear();
		undo = padCovered();
		// The browser scrolls as soon as the event has been handled, before any timer.
		timer = setTimeout(clear);
	};
	const down = (event: KeyboardEvent) => {
		if (event.key === 'PageUp' || event.key === 'PageDown') pad(event);
	};
	// Space pages when its character is not typed anywhere, which is when `keypress` is handled.
	const press = (event: KeyboardEvent) => {
		if (event.key === ' ' && !typedInto(event.target)) pad(event);
	};
	addEventListener('keydown', down);
	addEventListener('keypress', press);
	return () => {
		removeEventListener('keydown', down);
		removeEventListener('keypress', press);
		clear();
	};
}
