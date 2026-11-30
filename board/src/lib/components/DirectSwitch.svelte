<script lang="ts">
	// The command line's 直打 switch, on a phone while a 終端分頁 is shown. A press keeps the on-screen
	// keyboard: the focus goes straight from one box to the other. It keeps its place and
	// size, off and on, so a second press finds it again and never another button. On a phone it is an
	// icon alone at the left of the box, away from the send button at its right; a tablet has room for
	// its state in words.
	import Keyboard from '@lucide/svelte/icons/keyboard';
	import { flushSync } from 'svelte';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import { screenView } from '#lib/board/screen-view.svelte.ts';

	const shown = $derived(screenView.agentId !== null && screenView.phone);
	const blocked = $derived(directTyping.on ? null : screenView.blocked);

	const NAME = '直打：打的字直接進終端';

	function toggle(event: MouseEvent) {
		const form = (event.currentTarget as HTMLElement).closest('form');
		const typing = document.activeElement instanceof HTMLTextAreaElement;
		const starting = !directTyping.on;
		flushSync(() => (starting ? directTyping.start() : directTyping.stop(true)));
		if (directTyping.on) form?.querySelector<HTMLTextAreaElement>('.direct-box')?.focus();
		else if (typing) form?.querySelector<HTMLTextAreaElement>('.message-box textarea')?.focus();
	}
</script>

{#if shown}
	<button type="button" class="direct-switch" role="switch" aria-label={NAME} aria-checked={directTyping.on} disabled={blocked !== null} title={blocked ?? NAME} onpointerdown={(event) => event.preventDefault()} onclick={toggle}>
		<Keyboard size="1.1em" aria-hidden="true" /><span>直打：{directTyping.on ? '開' : '關'}</span>
	</button>
{/if}

<style>
	button {
		display: inline-flex;
		flex: none;
		align-items: center;
		justify-content: center;
		gap: 0.3rem;
		min-width: 44px;
		min-height: 44px;
		padding: 0 0.6rem;
		font-size: max(1rem, 16px, var(--min-font, 0px));
		/* The same when off, so it is as wide. */
		font-weight: 700;
		white-space: nowrap;
	}
	@media (max-width: 760px) {
		button {
			width: 44px;
			height: 44px;
			/* Level with a one-line box, and adding nothing to its row's height. */
			margin-block: calc((1.5 * max(1rem, var(--min-font, 0px)) + 1rem + 2px - 44px) / 2);
			padding: 0;
		}
		span {
			display: none;
		}
	}
	button[aria-checked='true'] {
		border-color: var(--selected-bg);
		background: var(--selected-bg);
		color: var(--selected-text);
	}
</style>
