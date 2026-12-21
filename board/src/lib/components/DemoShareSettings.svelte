<script lang="ts">
	// 示意頁分享 in the settings dialog's 帳號與分享: how many published demos are open without the
	// board's login, and a button to the 示意頁 tab, where each demo is previewed and shared. The list
	// itself is the tab's (DemoList.svelte); the count is the page's copy, read again each time the
	// dialog shows.
	import { demoPages } from '#lib/board/demo-pages.svelte.ts';

	let { onopen }: { onopen: () => void } = $props();

	/** Read the count again. */
	export const load = () => demoPages.load();
</script>

<section class="share">
	<h4>示意頁分享</h4>
	<p class="note">開啟分享的頁面，任何拿到網址的人不必登入都看得到。</p>
	{#if demoPages.status === 'failed' && demoPages.pages === null}
		<p class="failed" role="alert">讀不到示意頁分享設定，請檢查網路後再試。</p>
	{:else if demoPages.pages !== null}
		<p class="count">目前已分享 {demoPages.sharedCount} 頁，共 {demoPages.pages.length} 頁。</p>
	{/if}
	<button type="button" onclick={onopen}>前往示意頁管理</button>
</section>

<style>
	.share {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.35rem;
	}
	h4 {
		margin: 0;
		font-size: max(1rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.note,
	.count {
		margin: 0;
		font-size: max(1rem, var(--min-font, 0px));
		color: var(--muted);
	}
	:global(:root[data-theme='light']) h4,
	:global(:root[data-theme='light']) .note,
	:global(:root[data-theme='light']) .count {
		color: var(--text);
	}
	.failed {
		margin: 0;
		color: var(--danger);
		overflow-wrap: anywhere;
	}
	button {
		min-height: 44px;
	}
</style>
