<script lang="ts">
	// The box 直打 types in, in the command line's place for its own box: what is being composed shows
	// in it, and it is emptied as its text is sent (`direct-typing.ts`). While paused it keeps what is
	// typed, growing with it. `data-kept`: text put back into it by `link-open.ts` would be typed.
	import { onMount } from 'svelte';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import type { BoxEvent } from '#lib/board/direct-typing.ts';

	let box: HTMLTextAreaElement;
	let composing = $state(false);
	/** A press outside the dock while composing: the composition it ends was not the user's choice. */
	let interrupted = false;

	function handle(event: Event) {
		const { inputType, data, isComposing } = event as InputEvent;
		directTyping.handle({ type: event.type as BoxEvent['type'], value: box.value, inputType, data, isComposing, interrupted });
	}
	onMount(() => {
		directTyping.attach(box);
		const pressed = (event: PointerEvent) => {
			if (composing && !(event.target as Element).closest('.dock')) interrupted = true;
		};
		addEventListener('pointerdown', pressed, true);
		return () => removeEventListener('pointerdown', pressed, true);
	});
</script>

<textarea
	bind:this={box}
	class="direct-box"
	class:composing
	data-kept
	rows="1"
	aria-label="直打"
	autocomplete="off"
	autocapitalize="off"
	spellcheck="false"
	enterkeyhint="enter"
	onbeforeinput={handle}
	oninput={handle}
	oncompositionstart={(event) => {
		composing = true;
		interrupted = false;
		handle(event);
	}}
	oncompositionupdate={() => (interrupted = false)}
	oncompositionend={(event) => {
		composing = false;
		handle(event);
		interrupted = false;
	}}
></textarea>

<style>
	textarea {
		display: block;
		width: 100%;
		min-height: max(44px, calc(1.5 * max(1rem, var(--min-font, 0px)) + 1rem + 2px));
		max-height: 12rem;
		padding: 0.5rem 0.6rem;
		border: 2px solid var(--accent);
		border-radius: var(--radius);
		background: var(--bg);
		color: inherit;
		font: inherit;
		font-size: max(1rem, 16px, var(--min-font, 0px));
		resize: none;
		field-sizing: content;
	}
	/* Chrome puts a light yellow behind text being composed when the input method names no colour:
	   dark text on white is read in both themes. */
	textarea.composing {
		background: #fff;
		color: #000;
	}
</style>
