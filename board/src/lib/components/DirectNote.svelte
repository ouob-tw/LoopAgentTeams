<script lang="ts">
	// 直打's note. Paused, it is over the dock, the command line or the 按鍵面板 showing, and says so.
	// While it types, the command line's box says it itself (DirectBox.svelte), so only the 按鍵面板 has
	// it, at its top: what is typed goes into the terminal from there too.
	import Keyboard from '@lucide/svelte/icons/keyboard';
	import Pause from '@lucide/svelte/icons/pause';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import { countKeys, countsText } from '#lib/board/screen.ts';

	let { place }: { place: 'over' | 'keys' } = $props();
	const shown = $derived(directTyping.on && (place === 'over' ? directTyping.paused : !directTyping.paused));
</script>

{#if shown}
	<p class="direct-note {place}" class:paused={directTyping.paused} role="status">
		{#if directTyping.paused}
			<Pause size="1.1em" aria-hidden="true" /><span>直打已暫停{#if directTyping.stalled}：太久沒有回應，送出中的可能還會打進去{/if}，請看畫面確認，再關掉重開{#if directTyping.keys.length}。沒有送出：{countsText(countKeys(directTyping.keys))}{/if}</span>
		{:else}
			<Keyboard size="1.1em" aria-hidden="true" /><span>打的字會直接進終端</span>
		{/if}
	</p>
{/if}

<style>
	.direct-note {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.4rem;
		margin: 0;
		/* Room at the top for the dock's dots. */
		padding: 0.6rem 0.6rem 0.25rem;
		background: var(--accent);
		color: var(--bg);
		font-size: max(1rem, 16px, var(--min-font, 0px));
		font-weight: 700;
		line-height: 1.4;
		pointer-events: auto;
	}
	.direct-note :global(svg) {
		flex: none;
	}
	span {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.paused {
		background: var(--warn);
	}
</style>
