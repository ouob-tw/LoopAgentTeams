<script lang="ts" module>
	/** The page's way to open an event task, set once for every link to one. */
	export const OPEN_TASK_CONTEXT = 'open-task';
</script>

<script lang="ts">
	// A link to the event task a controller is closed for, where 立即觸發 brings it back sooner.
	import { getContext } from 'svelte';
	import type { EventWaiting } from '#lib/board/types.ts';

	let { task, text }: { task: EventWaiting; text: string } = $props();

	const open = getContext<((id: string) => void) | undefined>(OPEN_TASK_CONTEXT);

	function go(event: MouseEvent) {
		// A click that asks for another tab or window stays the browser's.
		if (!open || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		open(task.taskId);
	}
</script>

<a href="?automation={encodeURIComponent(task.taskId)}&tab=events" data-event-task={task.taskId} title={task.taskName} onclick={go}>{text}</a>

<style>
	a {
		color: var(--accent);
	}
	@media (max-width: 760px) {
		a {
			display: inline-flex;
			align-items: center;
			min-height: 44px;
			/* A finger's size in little more than the room of a line of text. */
			margin-block: -0.4rem;
		}
	}
</style>
