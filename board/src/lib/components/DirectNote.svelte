<script lang="ts">
	// 直打's note while it is paused, over the dock: the command line or the 按鍵面板 showing. While it
	// types, the command line's box says it itself (DirectBox.svelte).
	import Pause from '@lucide/svelte/icons/pause';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import { countKeys, countsText } from '#lib/board/screen.ts';
</script>

{#if directTyping.on && directTyping.paused}
	<p class="direct-note paused" role="status">
		<Pause size="1.1em" aria-hidden="true" /><span>直打已暫停{#if directTyping.stalled}：太久沒有回應，送出中的可能還會打進去{/if}，請看畫面確認，再關掉重開{#if directTyping.keys.length}。沒有送出：{countsText(countKeys(directTyping.keys))}{/if}</span>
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
		background: var(--warn);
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
</style>
