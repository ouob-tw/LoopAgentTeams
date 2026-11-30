<script lang="ts">
	// Notices float over the page's corner, so showing or closing one never moves the content.
	// `standing` are the board's own conditions (read errors), shown while they last, like
	// those components put in `toasts.standing`.
	import CircleAlert from '@lucide/svelte/icons/circle-alert';
	import X from '@lucide/svelte/icons/x';
	import { toasts, type ToastKind } from '#lib/board/toasts.svelte.ts';
	import CountdownClose from './CountdownClose.svelte';

	let { standing = [] }: { standing?: { kind: ToastKind; text: string }[] } = $props();

	/** Standing notices the user closed; one comes back once its condition has cleared. */
	let hidden = $state<string[]>([]);
	$effect(() => {
		const current = new Set(all.map((notice) => notice.text));
		if (hidden.some((text) => !current.has(text))) hidden = hidden.filter((text) => current.has(text));
	});
	const reads = $derived(toasts.linkDown ? [] : Object.values(toasts.standingReads).map((text) => ({ kind: 'failed' as const, text })));
	const all = $derived([...standing, ...Object.values(toasts.standing), ...reads]);
	const shown = $derived(all.filter((notice) => !hidden.includes(notice.text)));
</script>

<div class="toasts">
	{#each shown as notice (notice.text)}
		<div class="toast" data-kind={notice.kind} role={notice.kind === 'failed' ? 'alert' : 'status'}>
			<p>{notice.text}</p>
			<button aria-label="關閉" title="關閉" onclick={() => (hidden = [...hidden, notice.text])}><X size="1em" /></button>
		</div>
	{/each}
	{#each toasts.list as toast (toast.id)}
		<div class="toast" class:counting={toast.until !== undefined} data-kind={toast.kind} role={toast.kind === 'failed' ? 'alert' : 'status'}>
			<!-- A failure leads with a circled "!", not an "✗" that reads as a second close. -->
			{#if toast.kind === 'failed'}<span class="lead" aria-hidden="true"><CircleAlert size="1.15em" /></span>{/if}
			<p>{toast.kind === 'ok' ? '✓ ' : ''}{toast.text}</p>
			{#if toast.until !== undefined}
				<CountdownClose until={toast.until} onclick={() => toasts.close(toast.id)} />
			{:else}
				<button aria-label="關閉" title="關閉" onclick={() => toasts.close(toast.id)}><X size="1em" /></button>
			{/if}
		</div>
	{/each}
</div>

<style>
	/* Placed just above the command line by the page; see `.dock` there. */
	.toasts {
		position: absolute;
		right: 1rem;
		bottom: calc(100% + 0.5rem);
		z-index: 50;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		width: min(24rem, calc(100vw - 2rem));
		pointer-events: none;
	}
	.toast {
		display: flex;
		gap: 0.5rem;
		align-items: flex-start;
		padding: 0.55rem 0.5rem 0.55rem 0.8rem;
		background: var(--surface);
		border: 2px solid var(--line);
		border-left-width: 4px;
		border-radius: var(--radius);
		box-shadow: 0 4px 16px rgb(0 0 0 / 0.35);
		pointer-events: auto;
	}
	.toast.counting {
		align-items: center;
		padding-block: 0.3rem;
		padding-right: 0.3rem;
	}
	.toast[data-kind='ok'] {
		border-left-color: var(--ok);
	}
	.toast[data-kind='failed'] {
		border-color: var(--danger);
	}
	p {
		flex: 1;
		margin: 0;
		font-size: max(0.85rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	.toast[data-kind='failed'] p {
		color: var(--danger);
	}
	/* As tall as the text's first line, the icon in its middle. */
	.lead {
		display: flex;
		flex: none;
		align-items: center;
		height: 1lh;
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--danger);
	}
	.toast > button {
		display: flex;
		flex: none;
		padding: 0.2rem;
		border: 0;
		background: none;
		color: var(--muted);
	}
	/* A phone has its message box low on the screen; the notices sit under the top bar instead. */
	@media (max-width: 760px) {
		.toasts {
			position: fixed;
			top: 4rem;
			bottom: auto;
		}
		/* With the bar hidden on a phone's 終端分頁 they sit at the very top, the folded card's "←" and
		   "展開" at its two ends kept clear. Where that leaves a notice too little room for 8 characters
		   a line beside its icon and button, they go below the card, nearly as wide as the screen. */
		:global(.screen-phone:has(.screen-bar)) .toasts {
			/* The folded card's text size: "←" and "展開" at its ends grow with it. */
			--bar-text: max(0.875rem, var(--min-font, 0px));
			--notice-text: max(0.85rem, var(--min-font, 0px));
			--room: calc(100vw - 11.1 * var(--bar-text));
			--needed: calc(9.15 * var(--notice-text) + 3.7rem + 6px);
			/* Nothing where there is room, and more than any place below where there is not. */
			--short: clamp(0px, (var(--needed) - var(--room)) * 1000, 100vw);
			--top: min(0.3rem + var(--short), max(3.1rem, 1.7 * var(--bar-text) + 1.1rem));
			/* Kept around them for their shadows, as they slide inside. */
			--shade: 0.5rem;
			top: var(--top);
			left: calc(max(0.6rem, 3.7 * var(--bar-text) - var(--short)) - var(--shade));
			right: calc(max(0.6rem, 7.4 * var(--bar-text) - var(--short)) - var(--shade));
			width: auto;
			/* However many and long they are, they end above the dock and the on-screen keyboard. */
			max-height: calc(100dvh - var(--keyboard, 0px) - var(--dock-h, 0px) - var(--top));
			padding: 0 var(--shade) var(--shade);
			overflow-y: auto;
		}
		:global(.screen-phone:has(.screen-bar)) .toast {
			flex: none;
		}
		/* In sight for as much of a long notice as is. */
		:global(.screen-phone:has(.screen-bar)) .toast > button {
			position: sticky;
			top: 0;
		}
	}
</style>
