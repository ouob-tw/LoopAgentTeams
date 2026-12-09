<script lang="ts">
	// Who sent an entry of the logs for the user, when not the user on the board (ADR 0017).
	import Bot from '@lucide/svelte/icons/bot';
	import { ACTING_VIA_TEXT, type ActingVia } from '#lib/board/answers.ts';

	let { via }: { via: ActingVia | undefined } = $props();
</script>

{#if via}
	<span class="via" title="經 {ACTING_VIA_TEXT[via]}送出"><Bot size="1.1em" aria-hidden="true" />{ACTING_VIA_TEXT[via]}</span>
{/if}

<style>
	/* Set apart from the time and state beside it, never wrapped inside. */
	.via {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		border: 1px solid currentColor;
		border-radius: 999px;
		padding: 0 0.45rem;
		color: var(--accent);
		white-space: nowrap;
	}
</style>
