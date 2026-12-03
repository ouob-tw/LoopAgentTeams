<script lang="ts">
	// One shape per status, in both themes, so the five can be told apart without colour:
	// ▲ 等你, ● 進行中, ■ 已交付, ○ 閒置, ◇ 已關閉; and □ for a Herdr agent whose status is not
	// known. `--mark-size` sets the size.
	import { STATUS_LABEL, type ControllerStatus } from '#lib/board/types.ts';

	let {
		status,
		decorative = false
	}: {
		status: ControllerStatus | 'unknown';
		/** The surrounding control already says the status: no label and no tooltip of its own. */
		decorative?: boolean;
	} = $props();
</script>

{#if decorative}
	<i class="mark" data-status={status} data-whole aria-hidden="true"></i>
{:else}
	{@const label = status === 'unknown' ? '不明' : STATUS_LABEL[status]}
	<i class="mark" data-status={status} data-whole role="img" aria-label={label} title={label}></i>
{/if}

<style>
	.mark {
		display: inline-block;
		flex: none;
		width: var(--mark-size, 0.7rem);
		height: var(--mark-size, 0.7rem);
		background: var(--status-working);
		border-radius: 50%;
	}
	.mark[data-status='waiting'] {
		background: var(--status-waiting);
		border-radius: 0;
		clip-path: polygon(50% 0, 100% 100%, 0 100%);
	}
	.mark[data-status='delivered'] {
		background: var(--status-delivered);
		border-radius: 0;
	}
	.mark[data-status='idle'] {
		background: transparent;
		border: 2px solid var(--status-ended);
	}
	/* A square on its corner, shrunk to take no more room than the others. */
	.mark[data-status='closed'] {
		background: transparent;
		border: 2px solid var(--status-ended);
		border-radius: 0;
		transform: rotate(45deg) scale(0.75);
	}
	.mark[data-status='unknown'] {
		background: transparent;
		border: 2px solid var(--status-ended);
		border-radius: 0;
	}
</style>
