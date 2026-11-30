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
/** What takes Page Up and Page Down for itself, whatever it holds. */
const TAKES_PAGES = 'select, video, audio, input[type="range"], input[type="date"], input[type="time"], input[type="datetime-local"], input[type="month"], input[type="week"], [contenteditable]:not([contenteditable="false"])';
/** Boxes of one line, from which Chrome pages the page and WebKit does not. */
const LINE_BOXES = 'input:not([type]), input[type="text"], input[type="search"], input[type="password"], input[type="email"], input[type="tel"], input[type="url"], input[type="number"]';
/** Windows over the page: which box the browser would page from inside one is left to it. */
const WINDOWS = 'dialog, [popover], [role="dialog"], [role="menu"], [role="listbox"]';
/** Pictures and form boxes: each is seen as a whole, never read in parts. */
const WHOLE = 'img, svg, canvas, video, input, textarea, select';
/** Controls: one whose text shows is read by its lines; one with none, as an icon alone, is a whole. */
const CONTROLS = 'button, [role="button"]';

/** Whether any text of the element's own shows in it. */
function showsText(element: Element): boolean {
	const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	const range = document.createRange();
	for (let node = texts.nextNode(); node; node = texts.nextNode()) {
		const parent = node.parentElement;
		if (!node.textContent?.trim() || !parent || parent.closest('svg') || !parent.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
		range.selectNodeContents(node);
		// Text kept for screen readers alone takes a pixel.
		if (parent.getBoundingClientRect().width !== 1 && [...range.getClientRects()].some((rect) => rect.width > 1)) return true;
	}
	return false;
}

/** Whether an element holding nothing is itself something seen, such as a status dot. */
function paintsAlone(element: Element, style: CSSStyleDeclaration): boolean {
	if (element.childElementCount || element.textContent?.trim()) return false;
	return style.backgroundImage !== 'none' || !/^(transparent|rgba\(.*, 0\))$/.test(style.backgroundColor) || parseFloat(style.borderTopWidth) + parseFloat(style.borderLeftWidth) > 0;
}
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
 *  break (pictures, form boxes, dots, controls with no text), which text in a control is not. What a
 *  box inside it cuts off is not read. */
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
				const style = getComputedStyle(child);
				const { display, overflowY } = style;
				if (display === 'contents') walk(child, clip, block);
				if (!child.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
				const rect = child.getBoundingClientRect();
				// A box of no height may still hold what shows.
				if (rect.height > 0 && (rect.bottom <= from || rect.top >= to || rect.width <= 1)) continue;
				// Fixed over the page, it does not scroll with it.
				if (getComputedStyle(child).position === 'fixed') continue;
				const own = display === 'inline' ? block : child;
				// A drawing's and a form box's own text are not lines of the page.
				if (child.matches(WHOLE) || paintsAlone(child, style)) {
					add(rect, lines, clip);
					continue;
				}
				if (child.matches(CONTROLS) && !showsText(child)) add(rect, lines, clip);
				walk(child, overflowY === 'visible' ? clip : within(rect, clip), own);
				// A box set in a line, such as a badge, holding one line of its own, however deep its text
				// lies, is part of that line.
				if (own !== child || !display.startsWith('inline')) continue;
				const inside = [...text.keys()].filter((key) => child.contains(key));
				const set = inside.flatMap((key) => text.get(key)!);
				if (set.length && lineBoxes(set).length === 1 && rect.height < 2 * Math.max(...set.map((part) => part.bottom - part.top))) {
					inside.forEach((key) => text.delete(key));
					partsOf(block).push(...set);
				}
			}
		}
	};
	const root = box === page() ? document.body : box;
	walk(root, null, root);
	return [...lines, ...[...text.values()].flatMap(lineBoxes)];
}

/** Whether a press is scrolling now: what keeps the reading place waits meanwhile, so that it does
 *  not undo the press as the content changes. */
export const paging = { under: false };
/** Something the box showed at a press: `held` that far down its content then, and `seen` that far
 *  down its visible part. */
type Anchor = { element: Element; held: number; seen: number };
/** A box being scrolled for a press: from `start`, by `left` pixels more from `since`; `wrote` is
 *  how far these frames have scrolled it, `others` how far anything else has, as last accepted.
 *  `anchors` are two things it showed at the press, which tell what its content has done since, or
 *  none where it showed no two. */
type Glide = { box: HTMLElement; start: number; left: number; since: number; wrote: number; others: number; anchors: Anchor[]; ending: boolean };

/** Where to look for something the box shows, as shares of its width and height: the middle first,
 *  as the reading-place keeper does. */
const LOOKS = [0.5, 0.35, 0.65, 0.2, 0.8].flatMap((down) => [0.5, 0.15].map((across) => ({ across, down })));

/** Two things of the box's content on screen that move as its content does: elements with text of
 *  their own, not boxes around others, which stay put as those grow, nor anything fixed or stuck. */
function shownIn(box: HTMLElement): Element[] {
	const rect = box === page() ? { left: 0, width: window.innerWidth, top: 0, height: window.innerHeight } : box.getBoundingClientRect();
	const shown: Element[] = [];
	for (const { across, down } of LOOKS) {
		const found = document.elementFromPoint(rect.left + rect.width * across, rect.top + rect.height * down);
		if (!found || found === box || !box.contains(found) || ![...found.childNodes].some((node) => node instanceof Text && node.data.trim())) continue;
		if (shown.some((other) => other.contains(found) || found.contains(other))) continue;
		let stays = false;
		// Nor anything in a box of its own that scrolls: that box's scrolling moves it too.
		for (let at: Element | null = found; at && at !== box && !stays; at = at.parentElement) stays = /fixed|sticky/.test(getComputedStyle(at).position) || (at !== document.body && at !== page() && scrolls(at));
		if (!stays && shown.push(found) === 2) return shown;
	}
	return [];
}

/** How far down the box's visible part the element is, and how far down its content. */
const downSight = (box: HTMLElement, element: Element) => element.getBoundingClientRect().top - (box === page() ? 0 : box.getBoundingClientRect().top);
const downContent = (box: HTMLElement, element: Element) => downSight(box, element) + box.scrollTop;
/** How far the content has moved under the anchors since the press, or null where they no longer
 *  tell: one gone or no longer drawn, or the two moved differently, as when one alone is moved. */
function shiftOf({ box, anchors }: Glide): number | null {
	if (!anchors.every(({ element }) => shows(element))) return null;
	const [first, second] = anchors.map(({ element, held }) => downContent(box, element) - held);
	return Math.abs(first - second) <= 1.5 ? first : null;
}
/** How far the box still has to scroll to have moved what it shows by the whole press: by where its
 *  first anchor shows, whatever has scrolled or changed it meanwhile; without one, by what was
 *  written. */
const stillToGo = ({ box, left, wrote, anchors }: Glide) => (anchors.length ? downSight(box, anchors[0].element) - (anchors[0].seen - left) : left - wrote);
/** Whether the element is still on the page and drawn. */
const shows = (element: Element) => element.isConnected && element.getClientRects().length > 0;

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
		paging.under = false;
	};
	/** Whether the press can go on: its anchors still tell what the content has done, and nothing else
	 *  has scrolled the box but the browser keeping what is read in place, by as much as the content
	 *  moved, perhaps a frame later. Anything else is another scroll, such as a jump, which the press
	 *  gives way to. */
	const stillOurs = (glide: Glide) => {
		const others = glide.box.scrollTop - glide.start - glide.wrote;
		const shifted = glide.anchors.length ? shiftOf(glide) : 0;
		if (shifted === null) return false;
		if (Math.abs(others - glide.others) > 1.5 && Math.abs(others - shifted) > 1.5) return false;
		glide.others = others;
		return true;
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
		if (under.ending) stop();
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
		if (under && pagedFrom(start, direction, (box) => box.scrollTop) === under.box && !roomIn(under.box, direction, place) && (under.left > 0) === (direction === 'down')) return event.preventDefault();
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
		const anchors = shownIn(box).map((element) => ({ element, held: downContent(box, element), seen: downSight(box, element) }));
		under = { box, start: box.scrollTop, left: to - box.scrollTop, since: performance.now(), wrote: 0, others: 0, anchors, ending: false };
		paging.under = true;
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
