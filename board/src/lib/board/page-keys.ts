// Page Up, Page Down and Space skip no line where something covers an edge of what scrolls: on a
// narrow screen the command line fixed at the bottom and the bars stuck at the top, on a wide one
// the folded rail's buttons. Each such part is marked `data-covers="top"` or `"bottom"`; a box that
// scrolls under one without holding it (the copy shown while a report is found) is marked
// `data-covered`. A press that would page a box with a covered edge is scrolled here, by how much
// of it is in sight and what is read there (`page-step.ts`); every other press stays the browser's,
// as does one whose box cannot be told (#794).
import { lineBoxes, pageStep, type Line } from './page-step.ts';

/** What takes Space for itself: boxes typed in, and controls it presses or opens. */
const TAKES_SPACE = 'input, textarea, select, button, summary, video, audio, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="slider"]';
/** What takes Page Up and Page Down for itself. */
const TAKES_PAGES = 'input, textarea, select, video, audio, [contenteditable]:not([contenteditable="false"])';
/** Windows over the page: which box the browser would page from inside one is left to it. */
const WINDOWS = 'dialog, [popover], [role="dialog"], [role="menu"], [role="listbox"]';
/** What does not break. */
const WHOLE = 'img, svg, canvas, video, input, textarea, select, button';
/** Without `scrollend`, how long after its last move a scroll is taken to be over. */
const OVER_MS = 200;

const page = () => document.documentElement;

/** Whether a press of this key is one that pages, and which way. */
function directionOf(event: KeyboardEvent): 'up' | 'down' | null {
	if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return null;
	const target = event.target instanceof Element ? event.target : null;
	if (event.key === ' ') return target?.closest(TAKES_SPACE) ? null : event.shiftKey ? 'up' : 'down';
	if (event.shiftKey || (event.key !== 'PageUp' && event.key !== 'PageDown') || target?.closest(TAKES_PAGES)) return null;
	return event.key === 'PageUp' ? 'up' : 'down';
}

const scrolls = (box: Element) => /(auto|scroll)/.test(getComputedStyle(box).overflowY) && box.scrollHeight > box.clientHeight + 1;
const roomIn = (box: HTMLElement, direction: 'up' | 'down') => (direction === 'up' ? box.scrollTop > 0.5 : box.scrollTop < box.scrollHeight - box.clientHeight - 0.5);

/** The box the browser pages from `start`: the nearest one that scrolls and has room that way, or
 *  holds the scroll to itself, else the page. Null where that cannot be told, or none has room. */
function pagedFrom(start: Element | null, direction: 'up' | 'down'): HTMLElement | null {
	if (start?.closest(WINDOWS)) return null;
	for (let box = start; box && box !== document.body && box !== page(); box = box.parentElement) {
		if (!(box instanceof HTMLElement) || !scrolls(box)) continue;
		if (roomIn(box, direction)) return box;
		if (getComputedStyle(box).overscrollBehaviorY !== 'auto') return null;
	}
	return roomIn(page(), direction) ? page() : null;
}

/** The nearest box the element scrolls in, else the page. */
function scrollerOf(element: Element): HTMLElement {
	for (let box = element.parentElement; box && box !== document.body; box = box.parentElement) {
		if (/(auto|scroll)/.test(getComputedStyle(box).overflowY)) return box;
	}
	return page();
}

/** How far a bar stuck to the top, or what hangs from it, is still above its place: scrolling down
 *  brings it there. */
function yetToStick(cover: Element): number {
	for (let element: Element | null = cover; element; element = element.parentElement) {
		const style = getComputedStyle(element);
		if (style.position === 'sticky') return Math.max(0, element.getBoundingClientRect().top - (parseFloat(style.top) || 0));
	}
	return 0;
}

/** The part of `box` on screen that nothing covers once a press that way has moved it; null where
 *  nothing covers any of it. */
function inSight(box: HTMLElement, direction: 'up' | 'down'): { top: number; bottom: number } | null {
	const rect = box.getBoundingClientRect();
	const port = box === page() ? { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth } : { top: rect.top, bottom: rect.top + box.clientHeight, left: rect.left, right: rect.right };
	let { top, bottom } = port;
	for (const cover of document.querySelectorAll<HTMLElement>('[data-covers]')) {
		if (!cover.getClientRects().length) continue;
		const over = cover.getBoundingClientRect();
		const overlaps = over.left < port.right && over.right > port.left && over.top < port.bottom && over.bottom > port.top;
		if (scrollerOf(cover) !== box && !(box.hasAttribute('data-covered') && overlaps)) continue;
		if (cover.dataset.covers === 'top') top = Math.max(top, over.bottom - (direction === 'down' ? yetToStick(cover) : 0));
		else bottom = Math.min(bottom, over.top);
	}
	return top > port.top || bottom < port.bottom ? { top, bottom } : null;
}

/** What is read in `box` between `from` and `to` on screen: its line boxes, and what does not
 *  break. */
function linesIn(box: HTMLElement, from: number, to: number): Line[] {
	const lines: Line[] = [];
	const text: Line[] = [];
	const range = document.createRange();
	const add = (rect: DOMRect, into: Line[]) => {
		if (rect.width > 1 && rect.height > 1 && rect.bottom > from && rect.top < to) into.push({ top: rect.top, bottom: rect.bottom, whole: into === lines });
	};
	const walk = (element: Element) => {
		for (const child of element.childNodes) {
			if (child instanceof Text) {
				if (!child.data.trim()) continue;
				range.selectNodeContents(child);
				for (const rect of range.getClientRects()) add(rect, text);
			} else if (child instanceof Element && !child.matches('[data-covers]')) {
				// No box of its own (`display: contents`): what it holds still shows.
				if (getComputedStyle(child).display === 'contents') walk(child);
				if (!child.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
				const rect = child.getBoundingClientRect();
				// A box of no height may still hold what shows.
				if (rect.height > 0 && (rect.bottom <= from || rect.top >= to || rect.width <= 1)) continue;
				// Fixed over the page, it does not scroll with it.
				if (getComputedStyle(child).position === 'fixed') continue;
				// Its text goes with it.
				if (child.matches(WHOLE)) add(rect, lines);
				else walk(child);
			}
		}
	};
	walk(box === page() ? document.body : box);
	return [...lines, ...lineBoxes(text)];
}

/** Scroll the paging keys' presses where something covers an edge; returns what stops it. A 終端分頁
 *  (`.screen-open`) is left to the browser. */
export function pageUnderCovers(): () => void {
	/** The element last pressed on: where the keys scroll from while nothing has the focus. */
	let pressed: Element | null = null;
	/** The scroll under way from a press here: a further press goes on from where it will end. */
	let under: { box: HTMLElement; to: number; at: number } | null = null;
	let over: ReturnType<typeof setTimeout> | undefined;
	const done = () => {
		clearTimeout(over);
		under = null;
	};
	const waitForEnd = () => {
		clearTimeout(over);
		if (!('onscrollend' in window)) over = setTimeout(done, OVER_MS);
	};

	const press = (event: KeyboardEvent) => {
		const direction = directionOf(event);
		if (!direction || document.querySelector('.screen-open')) return;
		const focused = document.activeElement;
		const start = focused && focused !== document.body && focused !== page() ? focused : pressed?.isConnected ? pressed : null;
		const box = pagedFrom(start, direction);
		const sight = box && inSight(box, direction);
		// Nothing covers it, or all of it: the browser pages as it does.
		if (!box || !sight || sight.bottom <= sight.top) return;
		const from = under?.box === box ? under.to : box.scrollTop;
		// Read where the scroll under way will leave things.
		const ahead = from - box.scrollTop;
		const top = sight.top + ahead;
		const bottom = sight.bottom + ahead;
		const lines = linesIn(box, top, bottom).map((line) => ({ top: line.top - top, bottom: line.bottom - top }));
		const step = pageStep(bottom - top, lines, direction);
		// Whole pixels, and never none while there is more that way.
		const whole = Math.max(1, Math.round(step));
		const to = Math.min(Math.max(from + (direction === 'down' ? whole : -whole), 0), box.scrollHeight - box.clientHeight);
		event.preventDefault();
		under = { box, to, at: box.scrollTop };
		waitForEnd();
		box.scrollTo({ top: to, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
	};
	/** A move that is not on the way to where the press was going is some other scroll's. */
	const moved = () => {
		if (!under) return;
		const now = under.box.scrollTop;
		if (now < Math.min(under.at, under.to) - 1 || now > Math.max(under.at, under.to) + 1) return done();
		under.at = now;
		waitForEnd();
	};
	const pointer = (event: Event) => {
		pressed = event.target instanceof Element ? event.target : null;
		done();
	};

	const capture = { capture: true, passive: true };
	addEventListener('keydown', press);
	addEventListener('pointerdown', pointer, capture);
	addEventListener('wheel', done, capture);
	addEventListener('touchstart', done, capture);
	addEventListener('scroll', moved, capture);
	addEventListener('scrollend', done, capture);
	return () => {
		removeEventListener('keydown', press);
		removeEventListener('pointerdown', pointer, true);
		removeEventListener('wheel', done, true);
		removeEventListener('touchstart', done, true);
		removeEventListener('scroll', moved, true);
		removeEventListener('scrollend', done, true);
		done();
	};
}
