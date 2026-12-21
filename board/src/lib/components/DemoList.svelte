<script lang="ts">
	// The 示意頁 tab: the published demos with a 全部／已分享 filter and a search over title and name.
	// Each row: title (the name when the page has none), the name under it, when it was published
	// (Taiwan time), how long it is kept and a 已公開 mark. The demo the address names (the 分享 button
	// of a demo page leads here) is marked and scrolled into view once the list is read.
	import { tick } from 'svelte';
	import { demoPages } from '#lib/board/demo-pages.svelte.ts';
	import { heading, remainingText, stamp, visible, type DemoFilter } from '#lib/board/demo-pages.ts';

	let { currentName, timeZone, now, onopen }: { currentName: string | null; timeZone: string; now: number; onopen: (name: string) => void } = $props();

	let filter = $state<DemoFilter>('all');
	let search = $state('');
	let list = $state<HTMLUListElement>();

	const pages = $derived(demoPages.pages ?? []);
	const shown = $derived(visible(pages, filter, search));
	const missing = $derived(demoPages.status === 'ready' && currentName !== null && !pages.some((page) => page.name === currentName));

	/** The addressed demo is found whatever the filter and the search hide. */
	let revealed: string | null = null;
	$effect(() => {
		const name = currentName;
		const ready = demoPages.status === 'ready';
		if (name === null) return void (revealed = null);
		if (!ready || revealed === name || !pages.some((page) => page.name === name)) return;
		revealed = name;
		// Only a demo the filter or the search hides makes them give way; one picked in view keeps them.
		if (!visible(pages, filter, search).some((page) => page.name === name)) {
			filter = 'all';
			search = '';
		}
		void tick().then(() => list?.querySelector(`[data-demo="${CSS.escape(name)}"]`)?.scrollIntoView({ block: 'center' }));
	});
</script>

<div class="demos">
	{#if demoPages.status === 'failed'}
		<div class="problem" role="alert">
			<p>讀不到示意頁清單，請檢查網路後再試。{#if currentName}（要看的頁面 {currentName} 會在讀到清單後自動選中）{/if}</p>
			<button type="button" onclick={() => void demoPages.load()}>重新載入</button>
		</div>
	{/if}
	{#if missing}
		<p class="problem" role="status">清單裡沒有 {currentName}，這一頁可能已經刪除。</p>
	{/if}
	{#if demoPages.pages === null}
		{#if demoPages.status !== 'failed'}<p class="none">讀取中…</p>{/if}
	{:else if pages.length === 0}
		<p class="none">還沒有發布的示意頁。</p>
	{:else}
		<div class="filters" role="group" aria-label="篩選">
			<button type="button" aria-pressed={filter === 'all'} onclick={() => (filter = 'all')}>全部（{pages.length}）</button>
			<button type="button" aria-pressed={filter === 'shared'} onclick={() => (filter = 'shared')}>已分享（{demoPages.sharedCount}）</button>
		</div>
		<input type="search" aria-label="搜尋示意頁" placeholder="搜尋標題或名稱" bind:value={search} />
		<ul bind:this={list} aria-label="示意頁">
			{#each shown as page (page.name)}
				{@const left = remainingText(page, now)}
				<li>
					<button type="button" class="card" class:current={page.name === currentName} aria-current={page.name === currentName ? 'true' : undefined} data-demo={page.name} onclick={() => onopen(page.name)}>
						<span class="top">
							<strong class="title">{heading(page)}</strong>
							{#if page.shared}<span class="badge">已公開</span>{/if}
						</span>
						{#if page.title}<span class="name">{page.name}</span>{/if}
						<span class="meta">
							<span>{stamp(page.publishedAt, timeZone)}</span>
							<span class:warn={left.warn}>{left.warn ? '⚠ ' : ''}{left.text}</span>
						</span>
					</button>
				</li>
			{:else}
				<li class="none">沒有符合的示意頁。</li>
			{/each}
		</ul>
	{/if}
</div>

<style>
	.demos {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		min-width: 0;
		line-height: 1.6;
	}
	.none {
		margin: 0;
		color: var(--muted);
	}
	.problem {
		margin: 0;
		padding: 0.5rem 0.7rem;
		border: 2px solid var(--warn);
		border-radius: var(--radius);
		overflow-wrap: anywhere;
	}
	.problem p {
		margin: 0 0 0.4rem;
	}
	.problem button {
		min-height: 44px;
	}
	.filters {
		display: flex;
		gap: 0.4rem;
	}
	.filters button {
		flex: 1;
		min-height: 44px;
		white-space: nowrap;
	}
	.filters button[aria-pressed='true'] {
		border: 2px solid var(--text);
		font-weight: 700;
	}
	input[type='search'] {
		min-height: 44px;
		width: 100%;
		box-sizing: border-box;
	}
	ul {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.card {
		display: flex;
		flex-direction: column;
		align-items: stretch;
		gap: 0.1rem;
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding: 0.5rem 0.7rem;
		text-align: left;
		background: var(--surface);
		border: 1px solid var(--line);
	}
	.card.current {
		border: 2px solid var(--text);
		padding: calc(0.5rem - 1px) calc(0.7rem - 1px);
	}
	.top {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
	}
	.title,
	.name {
		display: block;
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.title {
		flex: 1;
	}
	.name {
		color: var(--muted);
	}
	/* E-ink light theme: solid text, the warning keeps its glyph and weight. */
	:global(:root[data-theme='light']) .name,
	:global(:root[data-theme='light']) .meta,
	:global(:root[data-theme='light']) .warn,
	:global(:root[data-theme='light']) .none,
	:global(:root[data-theme='light']) input[type='search']::placeholder {
		color: var(--text);
		opacity: 1;
	}
	.badge {
		flex: none;
		padding: 0 0.6rem;
		border: 1px solid var(--text);
		border-radius: var(--radius-pill);
		white-space: nowrap;
		font-weight: 700;
	}
	.meta {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 0 0.6rem;
		color: var(--muted);
	}
	.meta span {
		white-space: nowrap;
	}
	.warn {
		color: var(--warn);
		font-weight: 700;
	}
</style>
