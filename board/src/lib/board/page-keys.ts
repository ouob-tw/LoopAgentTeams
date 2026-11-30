// Page Up, Page Down and Space skip no line where something covers an edge of what scrolls: on a
// narrow screen the command line fixed at the bottom and the bars stuck at the top, on a wide one
// the folded rail's buttons. Each such part is marked `data-covers="top"` or `"bottom"`; a box that
// scrolls under one without holding it (the copy shown while a report is found) is marked
// `data-covered`. A press that would page a box with a covered edge is scrolled here, by how much
// of it is in sight and what is read there (`page-step.ts`); every other press stays the browser's,
// as does one whose box cannot be told (#794). A control that is read as one line though it holds no
// text, as a mark on the folded rail, is marked `data-line`.
import { lineBoxes, pageStep, type Line } from './page-step.ts';

/** What takes Space for itself: boxes typed in, and controls it presses or opens. */
const TAKES_SPACE = 'input, textarea, select, button, summary, video, audio, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="slider"]';
/** What takes Page Up and Page Down for itself, whatever it holds. */
const TAKES_PAGES = 'select, video, audio, input[type="range"], input[type="date"], input[type="time"], input[type="datetime-local"], input[type="month"], input[type="week"], [contenteditable]:not([contenteditable="false"])';
/** Boxes of one line, from which Chrome pages the page and WebKit does not. */
const LINE_BOXES = 'input:not([type]), input[type="text"], input[type="search"], input[type="password"], input[type="email"], input[type="tel"], input[type="url"], input[type="number"]';
/** Windows over the page: which box the browser would page from inside one is left to it. */
const WINDOWS = 'dialog, [popover], [role="dialog"], [role="menu"], [role="listbox"]';
/** What does not break. */
const WHOLE = 'img, svg, canvas, video, input, textarea, select, button';
/** How long a press takes to scroll, about as Chrome's own paging does. */
const GLIDE_MS = 160;

const page = () => document.documentElement;

/** Whether the focused element does something of its own with Page Up or Page Down, so that the
 *  browser leaves the page where it is; every other control lets the page be paged. A box of text
 *  keeps the keys in WebKit and every browser not built on Chromium. In Chromium (tried: Chrome on
 *  Linux) a box of one line never does, and one of several lines only while its cursor or its text
 *  can still go that way. */
function keptByControl(target: Element, direction: 'up' | 'down'): boolean {
	if (target.closest(TAKES_PAGES)) return true;
	if (!target.matches(`textarea, ${LINE_BOXES}`)) return false;
	// Both: an iPhone's or iPad's Chrome is WebKit inside, whatever it says its vendor is.
	if (!navigator.vendor.startsWith('Google') || !navigator.userAgent.includes('Chrome/')) return true;
	if (!(target instanceof HTMLTextAreaElement)) return false;
	const edge = direction === 'up' ? 0 : target.value.length;
	return target.selectionStart !== edge || target.selectionEnd !== edge || roomIn(target, direction, (box) => box.scrollTop);
}

/** Whether a press of this key is one that pages, and which way. */
function directionOf(event: KeyboardEvent): 'up' | 'down' | null {
	if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return null;
	const target = event.target instanceof Element ? event.target : null;
	if (event.key === ' ') return target?.closest(TAKES_SPACE) ? null : event.shiftKey ? 'up' : 'down';
	if (event.shiftKey || (event.key !== 'PageUp' && event.key !== 'PageDown')) return null;
	const direction = event.key === 'PageUp' ? 'up' : 'down';
	return target && keptByControl(target, direction) ? null : direction;
}

const scrolls = (box: Element) => /(auto|scroll)/.test(getComputedStyle(box).overflowY) && box.scrollHeight > box.clientHeight + 1;
/** Whether `box` has room that way from where `place` says it stands. */
const roomIn = (box: HTMLElement, direction: 'up' | 'down', place: Place) => (direction === 'up' ? place(box) > 0.5 : place(box) < box.scrollHeight - box.clientHeight - 0.5);
/** Where a box stands for the next press: where the scroll under way will end, else where it is. */
type Place = (box: HTMLElement) => number;

/** The box the browser pages from `start`: the nearest one that scrolls and has room that way, or
 *  holds the scroll to itself, else the page. Null where that cannot be told, or none has room. */
function pagedFrom(start: Element | null, direction: 'up' | 'down', place: Place): HTMLElement | null {
	if (start?.closest(WINDOWS)) return null;
	for (let box = start; box && box !== document.body && box !== page(); box = box.parentElement) {
		if (!(box instanceof HTMLElement) || !scrolls(box)) continue;
		if (roomIn(box, direction, place)) return box;
		if (getComputedStyle(box).overscrollBehaviorY !== 'auto') return null;
	}
	return roomIn(page(), direction, place) ? page() : null;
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

/** Whether the element stays put on screen as the page scrolls. */
function fixedOnPage(element: Element): boolean {
	for (let at: Element | null = element; at && at !== document.body; at = at.parentElement) if (getComputedStyle(at).position === 'fixed') return true;
	return false;
}

/** The part of `box` on screen that nothing covers once a press that way has moved it; null where
 *  nothing covers any of it. A cover counts for the box that holds it and scrolls it, and for one
 *  it lies over: a box marked `data-covered`, or one in the content the cover's box scrolls. A
 *  window fixed over the page lies over the covers, not under them. */
function inSight(box: HTMLElement, direction: 'up' | 'down'): { top: number; bottom: number } | null {
	const rect = box.getBoundingClientRect();
	let port = box === page() ? { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth } : { top: rect.top, bottom: rect.top + box.clientHeight, left: rect.left, right: rect.right };
	// Zoomed in by pinching, less of the page shows than it lays out.
	const view = window.visualViewport;
	if (box === page() && view && view.scale > 1.01) port = { ...port, top: view.offsetTop, bottom: view.offsetTop + view.height };
	let { top, bottom } = port;
	for (const cover of document.querySelectorAll<HTMLElement>('[data-covers]')) {
		if (!cover.getClientRects().length) continue;
		const over = cover.getBoundingClientRect();
		// By more than a pixel: a bar that only touches the box's edge covers none of it.
		const overlaps = over.left < port.right - 1 && over.right > port.left + 1 && over.top < port.bottom - 1 && over.bottom > port.top + 1;
		const holder = scrollerOf(cover);
		if (holder !== box && !(overlaps && (box.hasAttribute('data-covered') || (holder.contains(box) && !fixedOnPage(box))))) continue;
		if (cover.dataset.covers === 'top') top = Math.max(top, over.bottom - (direction === 'down' ? yetToStick(cover) : 0));
		else bottom = Math.min(bottom, over.top);
	}
	return top > port.top || bottom < port.bottom ? { top, bottom } : null;
}

/** What of `inner` shows inside the box `outer` cuts it off at too. */
function within(inner: DOMRect, outer: DOMRect | null): DOMRect {
	if (!outer) return inner;
	const top = Math.max(inner.top, outer.top);
	return new DOMRect(inner.x, top, inner.width, Math.max(0, Math.min(inner.bottom, outer.bottom) - top));
}

/** What is read in `box` between `from` and `to` on screen: its line boxes, and what does not
 *  break. What a box inside it cuts off is not read. */
function linesIn(box: HTMLElement, from: number, to: number): Line[] {
	const lines: Line[] = [];
	/** Parts of text, by the block whose lines they are: those of blocks side by side, as a table's
	 *  cells, are separate lines though they overlap. */
	const text = new Map<Element, Line[]>();
	const partsOf = (block: Element) => text.get(block) ?? text.set(block, []).get(block)!;
	const range = document.createRange();
	const add = (rect: DOMRect, into: Line[], clip: DOMRect | null) => {
		const cut = clip && (rect.top < clip.top - 1 || rect.bottom > clip.bottom + 1);
		if (!cut && rect.width > 1 && rect.height > 1 && rect.bottom > from && rect.top < to) into.push({ top: rect.top, bottom: rect.bottom, whole: into === lines });
	};
	const walk = (element: Element, clip: DOMRect | null, block: Element) => {
		for (const child of element.childNodes) {
			if (child instanceof Text) {
				if (!child.data.trim()) continue;
				range.selectNodeContents(child);
				for (const rect of range.getClientRects()) add(rect, partsOf(block), clip);
			} else if (child instanceof Element && !child.matches('[data-covers]')) {
				// No box of its own (`display: contents`): what it holds still shows.
				const { display, overflowY } = getComputedStyle(child);
				if (display === 'contents') walk(child, clip, block);
				if (!child.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
				const rect = child.getBoundingClientRect();
				// A box of no height may still hold what shows.
				if (rect.height > 0 && (rect.bottom <= from || rect.top >= to || rect.width <= 1)) continue;
				// Fixed over the page, it does not scroll with it.
				if (getComputedStyle(child).position === 'fixed') continue;
				const own = display === 'inline' ? block : child;
				// A line by itself, never part of another's.
				if (child.matches('[data-line]')) add(rect, partsOf(child), clip);
				else if (child.matches(WHOLE)) add(rect, lines, clip);
				// A drawing's and a box's own text are not lines of the page.
				if (!child.matches('svg, textarea, select, [data-line]')) walk(child, overflowY === 'visible' ? clip : within(rect, clip), own);
				// A box set in a line, such as a badge, holding one line of its own is part of that line.
				const set = own === child && display.startsWith('inline') ? text.get(child) : undefined;
				if (set && lineBoxes(set).length === 1) {
					partsOf(block).push(...set);
					text.delete(child);
				}
			}
		}
	};
	const root = box === page() ? document.body : box;
	walk(root, null, root);
	return [...lines, ...[...text.values()].flatMap(lineBoxes)];
}

/** A box being scrolled for a press: from `start`, by `left` pixels more from `since`; `wrote` is
 *  how far these frames have scrolled it. `anchor` is something it showed at the press: `held` that
 *  far down its content then, and `seen` that far down its visible part. */
type Glide = { box: HTMLElement; start: number; left: number; since: number; wrote: number; anchor: Element | null; held: number; seen: number; ending: boolean };

/** Where to look for something the box shows, as shares of its width and height: the middle first,
 *  as the reading-place keeper does. */
const LOOKS = [0.5, 0.35, 0.65, 0.2, 0.8].flatMap((down) => [0.5, 0.15].map((across) => ({ across, down })));

/** Something of the box's content on screen that moves as its content does: an element with text of
 *  its own, not a box around others, which stays put as they grow, nor anything fixed or stuck. */
function shownIn(box: HTMLElement): Element | null {
	const rect = box === page() ? { left: 0, width: window.innerWidth, top: 0, height: window.innerHeight } : box.getBoundingClientRect();
	for (const { across, down } of LOOKS) {
		const found = document.elementFromPoint(rect.left + rect.width * across, rect.top + rect.height * down);
		if (!found || found === box || !box.contains(found) || ![...found.childNodes].some((node) => node instanceof Text && node.data.trim())) continue;
		let stays = false;
		for (let at: Element | null = found; at && at !== box && !stays; at = at.parentElement) stays = /fixed|sticky/.test(getComputedStyle(at).position);
		if (!stays) return found;
	}
	return null;
}

/** How far down the box's visible part the element is, and how far down its content. */
const downSight = (box: HTMLElement, element: Element) => element.getBoundingClientRect().top - (box === page() ? 0 : box.getBoundingClientRect().top);
const downContent = (box: HTMLElement, element: Element) => downSight(box, element) + box.scrollTop;
/** How far the box still has to scroll to have moved what it shows by the whole press: by where its
 *  anchor shows, whatever has scrolled or changed it meanwhile; without one, by what was written. */
const stillToGo = ({ box, left, wrote, anchor, seen }: Glide) => (anchor?.isConnected ? downSight(box, anchor) - (seen - left) : left - wrote);

/** Scroll the paging keys' presses where something covers an edge; returns what stops it. A 終端分頁
 *  (`.screen-open`) is left to the browser. */
export function pageUnderCovers(): () => void {
	/** The element last pressed on and those around it: where the keys scroll from while nothing has
	 *  the focus, as the browser's do, from what is left of them once the element has gone. */
	let pressed: Element[] = [];
	/** The scroll under way from a press here: a further press goes on from where it will end. */
	let under: Glide | null = null;
	let frame = 0;
	const stop = () => {
		cancelAnimationFrame(frame);
		under = null;
	};
	/** Whether the box is where these frames brought it, or off by no more than what changed it can
	 *  account for: what it showed having moved within the content, which the browser or the reading
	 *  place's keeper makes up for, undoing a frame's own scrolling too and perhaps a frame later.
	 *  Anything else is another scroll, such as a jump, which the press gives way to. */
	const stillOurs = ({ box, start, wrote, anchor, held }: Glide) => {
		const others = box.scrollTop - start - wrote;
		if (Math.abs(others) <= 1.5) return true;
		if (!anchor?.isConnected) return false;
		const shifted = downContent(box, anchor) - held;
		if (Math.abs(shifted) <= 1.5) return false;
		return others >= Math.min(0, shifted) + Math.min(0, -wrote) - 1.5 && others <= Math.max(0, shifted) + Math.max(0, -wrote) + 1.5;
	};
	/** Move on to this frame's share of the press. After the last, one more frame puts right what
	 *  changed the box behind it. */
	const glide = (now: number) => {
		if (!under) return;
		if (!stillOurs(under)) return stop();
		const share = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : Math.min(1, Math.max(0, now - under.since) / GLIDE_MS);
		// Fast at first, easing into place: what is to remain after this frame.
		const remain = Math.round(under.left * (1 - share) ** 2);
		const before = under.box.scrollTop;
		under.box.scrollTo({ top: before + stillToGo(under) - remain, behavior: 'instant' });
		under.wrote += under.box.scrollTop - before;
		if (under.ending) under = null;
		else {
			under.ending = share === 1;
			frame = requestAnimationFrame(glide);
		}
	};

	const press = (event: KeyboardEvent) => {
		const direction = directionOf(event);
		// Another key that scrolls takes over.
		if (!direction && /^(Home|End|Arrow(Up|Down))$/.test(event.key)) stop();
		if (!direction || document.querySelector('.screen-open')) return;
		if (under && !stillOurs(under)) stop();
		const place: Place = (box) => box.scrollTop + (under?.box === box ? stillToGo(under) : 0);
		const focused = document.activeElement;
		const focus = focused && focused !== document.body && focused !== page() ? focused : null;
		const start = focus ?? pressed.find((element) => element.isConnected) ?? null;
		// Already on its way to the end of the box it pages: let it get there.
		if (under && pagedFrom(start, direction, (box) => box.scrollTop) === under.box && !roomIn(under.box, direction, place) && under.left > 0 === (direction === 'down')) return event.preventDefault();
		const box = pagedFrom(start, direction, place);
		const sight = box && inSight(box, direction);
		// Nothing covers it, or all of it: the browser pages as it does.
		if (!box || !sight || sight.bottom <= sight.top) return;
		const from = place(box);
		// Read where the scroll under way will leave things.
		const ahead = from - box.scrollTop;
		const top = sight.top + ahead;
		const bottom = sight.bottom + ahead;
		const lines = linesIn(box, top, bottom).map((line) => ({ ...line, top: line.top - top, bottom: line.bottom - top }));
		const step = pageStep(bottom - top, lines, direction);
		// Whole pixels, and never none while there is more that way.
		const whole = Math.max(1, Math.round(step));
		const to = Math.min(Math.max(from + (direction === 'down' ? whole : -whole), 0), box.scrollHeight - box.clientHeight);
		event.preventDefault();
		stop();
		const anchor = shownIn(box);
		under = { box, start: box.scrollTop, left: to - box.scrollTop, since: performance.now(), wrote: 0, anchor, held: anchor ? downContent(box, anchor) : 0, seen: anchor ? downSight(box, anchor) : 0, ending: false };
		if (matchMedia('(prefers-reduced-motion: reduce)').matches) glide(under.since);
		else frame = requestAnimationFrame(glide);
	};
	const pointer = (event: Event) => {
		pressed = [];
		for (let at = event.target instanceof Element ? event.target : null; at; at = at.parentElement) pressed.push(at);
		stop();
	};

	const capture = { capture: true, passive: true };
	addEventListener('keydown', press);
	addEventListener('pointerdown', pointer, capture);
	addEventListener('wheel', stop, capture);
	addEventListener('touchstart', stop, capture);
	return () => {
		removeEventListener('keydown', press);
		removeEventListener('pointerdown', pointer, true);
		removeEventListener('wheel', stop, true);
		removeEventListener('touchstart', stop, true);
		stop();
	};
}
