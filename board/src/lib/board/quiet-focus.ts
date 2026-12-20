/** What wakes the on-screen keyboard again. */
const WAKE_EVENTS = ['pointerdown', 'keydown', 'blur'] as const;

/** Make the box one whose focus brings up no on-screen keyboard until it is tapped, typed in or
 *  left, as after spoken text went in; the returned function focuses it. */
export function focusQuietly(box: HTMLElement): (options?: FocusOptions) => void {
	box.inputMode = 'none';
	const wake = () => {
		box.removeAttribute('inputmode');
		for (const type of WAKE_EVENTS) box.removeEventListener(type, wake);
	};
	for (const type of WAKE_EVENTS) box.addEventListener(type, wake);
	return (options) => box.focus(options);
}
