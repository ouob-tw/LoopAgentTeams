<script lang="ts">
	// On the preview board (#1041), an action it refuses: said beside it, and what is given is disabled, and still read.
	// Without children, the sentence alone. Nothing changes on the live board.
	import type { Snippet } from 'svelte';
	import Lock from '@lucide/svelte/icons/lock';
	import { preview, PREVIEW_NOTE } from '#lib/board/preview.ts';

	let { children, note = PREVIEW_NOTE }: { children?: Snippet; note?: string } = $props();
</script>

{#if preview.on}
	<p class="preview-note" data-note="preview"><Lock size="1em" aria-hidden="true" />{note}</p>
	{#if children}<fieldset class="preview-locked" disabled>{@render children()}</fieldset>{/if}
{:else}
	{@render children?.()}
{/if}

<style>
	.preview-note {
		display: flex;
		align-items: center;
		gap: 0.35em;
		margin: 0.3rem 0;
		color: var(--warn);
		font-size: max(1rem, var(--min-font, 0px));
	}
	.preview-locked {
		min-width: 0;
		margin: 0;
		padding: 0;
		border: 0;
		opacity: 0.55;
	}
</style>
