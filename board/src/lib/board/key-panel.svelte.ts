// The phone's 按鍵面板 under the command line: whether it shows, and the switch the 按鍵 button on the
// line's second row presses. The dock (DockSwipe.svelte) owns what showing and hiding it does, and hands
// its switch over here while it can show the keys, so the button and the dock need not know each other.

class KeyPanel {
	/** The keys show under the line, where the on-screen keyboard was. */
	shown = $state(false);
	/** Set by the dock while a 終端分頁 is open on a phone: null when there are no keys to show. */
	toggle = $state<(() => void) | null>(null);
	/** Put away along with the line, or when the dock goes. */
	close = $state<(() => void) | null>(null);
}

export const keyPanel = new KeyPanel();
