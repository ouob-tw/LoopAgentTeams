// Whether a phone's on-screen keyboard is up, as the page can tell it.

/** A visible part of the page this many px shorter than the page's window is one a keyboard covers; less is
 *  the bar a phone shows above the bottom edge for a keyboard of its own (a physical one), or rounding. */
export const KEYBOARD_MIN_PX = 100;

/** Whether the on-screen keyboard is up: it shrinks the visual viewport and not the window (Android
 *  Chrome's default, and iOS). The focus does not tell, as a box keeps it when the keyboard is put away.
 *  Where the visible part has moved to does not count, as iOS moves it down to show the box, and zooming
 *  in, which makes it smaller too, is undone. */
export function keyboardUp(windowHeight: number, viewport: { height: number; scale: number }): boolean {
	return windowHeight - viewport.height * viewport.scale > KEYBOARD_MIN_PX;
}
