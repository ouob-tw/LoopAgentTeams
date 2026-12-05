// A phone's on-screen keyboard as headless Chrome can show it: the visual viewport shrinks while a text box
// has the focus and grows back when none has, each in steps over KEYBOARD_MS, as Android's slides in and out.
// A real keyboard also needs a user gesture for a focus by script to bring it up: that is not modelled.
export const KEYBOARD_MS = 240;
export const keyboardModel = (px: number) => `(() => {
	let shown = 0, target = 0, timer;
	Object.defineProperty(VisualViewport.prototype, 'height', { configurable: true, get: () => innerHeight - shown });
	const typing = () => { const at = document.activeElement; return !!at && (at.tagName === 'TEXTAREA' || (at.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'file', 'range', 'submit'].includes(at.type))); };
	const step = () => {
		const move = Math.sign(target - shown) * Math.min(Math.abs(target - shown), ${px} / 4);
		shown += move;
		visualViewport.dispatchEvent(new Event('resize'));
		timer = shown === target ? undefined : setTimeout(step, ${KEYBOARD_MS} / 4);
	};
	const follow = () => queueMicrotask(() => {
		target = typing() ? ${px} : 0;
		window.keyboardTrace?.push({ at: performance.now(), target });
		if (target !== shown && !timer) timer = setTimeout(step, ${KEYBOARD_MS} / 4);
	});
	document.addEventListener('focusin', follow, true);
	document.addEventListener('focusout', follow, true);
	window.keyboardShown = () => shown;
})()`;
