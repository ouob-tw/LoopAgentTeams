<script lang="ts">
	// What stays above the tabs while the 語音 tab has a call on (#1136): whose page it is, and the
	// way to a question that waits. A phone's top bar already says whose page it is, and takes the
	// way to the question into its own row.
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import { voiceStage } from '#lib/board/voice-stage.svelte.ts';

	let {
		title,
		handle,
		closing = false,
		waiting,
		onopen
	}: {
		title: string;
		handle?: string;
		/** Whether its close is under way. */
		closing?: boolean;
		/** What waits for the user, or nothing. */
		waiting?: string | null;
		onopen?: () => void;
	} = $props();

	$effect(() => {
		if (!voiceStage.on || !waiting) return;
		voiceStage.waiting = { text: waiting, open: () => onopen?.() };
		return () => (voiceStage.waiting = null);
	});
</script>

{#if voiceStage.on}
	<div class="voice-head">
		<h2 class:closing-name={closing}>{title}</h2>
		{#if handle}<span class="handle" class:closing-name={closing}>{handle}</span>{/if}
		{#if waiting}
			<button type="button" onclick={onopen}><TriangleAlert size="1.1em" aria-hidden="true" />{waiting}</button>
		{/if}
	</div>
{/if}

<style>
	.voice-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.3rem 0.6rem;
	}
	h2 {
		margin: 0;
		font-size: max(1.05rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	.handle {
		min-width: 0;
		overflow-wrap: anywhere;
		font-family: var(--mono);
		font-size: max(1rem, var(--min-font, 0px));
		color: var(--muted);
	}
	button {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		min-height: 44px;
		margin-left: auto;
		border-color: var(--warn);
		font-size: max(1rem, var(--min-font, 0px));
		font-weight: 700;
	}
	button :global(svg) {
		color: var(--warn);
	}
	@media (max-width: 760px) {
		.voice-head {
			display: none;
		}
	}
</style>
