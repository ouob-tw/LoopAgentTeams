<script lang="ts">
	// The box 直打 types in, in the command line's place for its own box: what is being composed shows
	// in it, and it is emptied as its text is sent (`direct-typing.ts`). While paused it keeps what is
	// typed, growing with it. `data-kept`: text put back into it by `link-open.ts` would be typed.
	// It looks disabled and says what it does in itself, giving way to what is composed or kept: only
	// the 直打 switch changes the mode. It is never disabled or read-only, as the keyboard types into
	// it; a press on it keeps or brings back the keyboard and, but while paused, leaves the caret at the end.
	import { onMount } from 'svelte';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import type { BoxEvent } from '#lib/board/direct-typing.ts';

	let box: HTMLTextAreaElement;
	let composing = $state(false);
	/** A press on the page may end the composition, also a moment later, when the keyboard is told of
	 *  it: an end then was not the user's choice. Choosing on the keyboard presses nothing here. */
	const PRESS_MS = 500;
	let down = false;
	let pressedAt = -Infinity;
	const interrupted = () => down || performance.now() - pressedAt < PRESS_MS || document.hidden || !document.hasFocus() || document.activeElement !== box;

	/** While it types, a press moves no caret into what it holds (a word not yet sent, a paste waiting
	 *  for Enter): typing goes on at the end. Paused, what it keeps is the user's to edit. */
	function keepCaretAtEnd() {
		if (composing || directTyping.paused) return;
		const end = box.value.length;
		if (box.selectionStart !== end || box.selectionEnd !== end) box.setSelectionRange(end, end);
	}

	function handle(event: Event) {
		const { inputType, data, isComposing } = event as InputEvent;
		const ended = event.type === 'compositionend';
		// Ended by the 按鍵 button taking the focus, a word is as chosen (`leaveForKeys`).
		const chosen = ended && directTyping.chosenForKeys(data);
		directTyping.handle({ type: event.type as BoxEvent['type'], value: box.value, inputType, data, isComposing, interrupted: ended && !chosen && interrupted() });
	}
	onMount(() => {
		directTyping.attach(box);
		const pressed = (event: Event) => {
			if (event.type === 'pointerdown') down = true;
			else if (event.type !== 'click') down = false;
			pressedAt = performance.now();
		};
		const hidden = () => {
			if (document.hidden) directTyping.hidden();
		};
		const PRESSES = ['pointerdown', 'pointerup', 'pointercancel', 'touchend', 'click'];
		for (const type of PRESSES) addEventListener(type, pressed, true);
		document.addEventListener('visibilitychange', hidden);
		return () => {
			for (const type of PRESSES) removeEventListener(type, pressed, true);
			document.removeEventListener('visibilitychange', hidden);
		};
	});
</script>

<div class="direct-field" class:paused={directTyping.paused}>
	<textarea
		bind:this={box}
		class="direct-box"
		class:composing
		data-kept
		rows="1"
		aria-label="直打"
		placeholder={directTyping.paused ? '直打已暫停' : '打的字會直接進終端'}
		autocomplete="off"
		autocapitalize="off"
		spellcheck="false"
		enterkeyhint="enter"
		onbeforeinput={handle}
		oninput={handle}
		oncompositionstart={(event) => {
			composing = true;
			// A press before it, such as the one into the box, does not end it.
			pressedAt = -Infinity;
			handle(event);
		}}
		oncompositionend={(event) => {
			composing = false;
			handle(event);
		}}
		onblur={() => directTyping.left()}
		onclick={keepCaretAtEnd}
	></textarea>
</div>

<style>
	/* Disabled to the eye: the surface's colour, a thin edge, no caret; the 直打 colour along its
	   bottom. Its words are the 直打 colour. */
	textarea {
		display: block;
		width: 100%;
		min-height: max(44px, calc(1.5 * max(1rem, var(--min-font, 0px)) + 1rem + 2px));
		max-height: 12rem;
		padding: 0.5rem 0.6rem;
		border: 1px solid var(--line);
		border-bottom: 3px solid var(--accent);
		border-radius: var(--radius);
		background: color-mix(in srgb, var(--muted) 14%, var(--surface));
		color: inherit;
		caret-color: transparent;
		cursor: default;
		font: inherit;
		font-size: max(1rem, 16px, var(--min-font, 0px));
		resize: none;
		field-sizing: content;
	}
	textarea:focus {
		outline: none;
	}
	textarea::placeholder {
		color: var(--accent);
		font-weight: 700;
		opacity: 1;
	}
	/* What it keeps while paused is typed on, at its end. */
	.paused textarea {
		caret-color: auto;
	}
	.paused textarea::placeholder {
		color: var(--muted);
		font-weight: 400;
	}
	/* Chrome puts a light yellow behind text being composed when the input method names no colour:
	   dark text on white is read in both themes. */
	textarea.composing {
		background: #fff;
		color: #000;
	}
</style>
