<script lang="ts">
	// Why nothing reaches a controller closed for its event task, and the way to have it back sooner.
	import { EVENT_WAIT_REASON } from '#lib/board/event-tasks.ts';
	import type { EventWaiting } from '#lib/board/types.ts';
	import EventTaskLink from './EventTaskLink.svelte';

	let { task }: { task: EventWaiting } = $props();
</script>

<p role="status" data-note="event-wait">
	<span>{EVENT_WAIT_REASON}</span>
	<EventTaskLink {task} text="前往事件任務 ›" />
</p>

<style>
	p {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.8rem;
		align-items: center;
		margin: 0;
		font-size: max(1rem, var(--min-font, 0px));
		line-height: 1.6;
	}
</style>
