<script lang="ts">
	// The command line's 直打 switch, on a phone while a 終端分頁 is shown. A press keeps the on-screen
	// keyboard: the focus goes straight from one box to the other. A tablet has room for its
	// state in words, off as on. On a phone it ends a row that slides: off it is an icon alone, in a
	// place always as wide as it is when on, so nothing slides under the finger that pressed it.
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
	<span class="place">
		<button type="button" class="direct-switch" role="switch" aria-label={NAME} aria-checked={directTyping.on} disabled={blocked !== null} title={blocked ?? NAME} onpointerdown={(event) => event.preventDefault()} onclick={toggle}>
			<Keyboard size="1.1em" aria-hidden="true" /><span class:off={!directTyping.on}>直打：{directTyping.on ? '開' : '關'}</span>
		</button>
		<span class="width" aria-hidden="true"><Keyboard size="1.1em" />直打：開</span>
	</span>
{/if}

<style>
	.place {
		display: grid;
		flex: none;
		justify-items: start;
	}
	button,
	.width {
		display: inline-flex;
		grid-area: 1 / 1;
		align-items: center;
		justify-content: center;
		gap: 0.3rem;
		min-width: 44px;
		min-height: 44px;
		padding: 0 0.6rem;
		font-size: max(1rem, 16px, var(--min-font, 0px));
		white-space: nowrap;
	}
	/* As wide as the switch when on, and never seen. */
	.width {
		border: 1px solid transparent;
		font-weight: 700;
		visibility: hidden;
	}
	/* As wide in both states, where it is in words in both. */
	button {
		font-weight: 700;
	}
	@media (max-width: 760px) {
		.off {
			display: none;
		}
	}
	button[aria-checked='true'] {
		border-color: var(--selected-bg);
		background: var(--selected-bg);
		color: var(--selected-text);
		font-weight: 700;
	}
</style>
