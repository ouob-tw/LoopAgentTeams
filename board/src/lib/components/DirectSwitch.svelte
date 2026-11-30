<script lang="ts">
	// The command line's 直打 switch, on a phone while a 終端分頁 is shown. A press keeps the on-screen
	// keyboard: the focus goes straight from one box to the other.
	import Keyboard from '@lucide/svelte/icons/keyboard';
	import { flushSync } from 'svelte';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import { screenView } from '#lib/board/screen-view.svelte.ts';

	const shown = $derived(screenView.agentId !== null && screenView.phone);
	const blocked = $derived(directTyping.on ? null : screenView.blocked);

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
	<button type="button" class="direct-switch" role="switch" aria-label="直打" aria-checked={directTyping.on} disabled={blocked !== null} title={blocked ?? undefined} onpointerdown={(event) => event.preventDefault()} onclick={toggle}>
		<Keyboard size="1.1em" aria-hidden="true" />直打：{directTyping.on ? '開' : '關'}
	</button>
{/if}

<style>
	button {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 0.3rem;
		min-width: 44px;
		min-height: 44px;
		padding: 0 0.6rem;
		font-size: max(1rem, 16px, var(--min-font, 0px));
		white-space: nowrap;
	}
	button[aria-checked='true'] {
		border-color: var(--selected-bg);
		background: var(--selected-bg);
		color: var(--selected-text);
		font-weight: 700;
	}
</style>
