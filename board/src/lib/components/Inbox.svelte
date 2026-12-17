<script lang="ts">
	// The inbox list, by time or by project, or the processed items (已處理). Agents' requests to
	// share a demo, then the automation red cards, come first in both orders.
	import { lastSegment } from '#lib/board/agents.ts';
	import { mergeProcessed, type AskRow } from '#lib/board/ask-inbox.ts';
	import { entryKey, groupEntriesByProject, sortEntries, type InboxSort } from '#lib/board/inbox.ts';
	import type { ArchivePage } from '#lib/board/archive.ts';
	import type { Controller, DemoShareRequest, InboxItem } from '#lib/board/types.ts';
	import DemoShareRequestCard from './DemoShareRequestCard.svelte';
	import AskItemRow from './AskItemRow.svelte';
	import AlertItemRow from './AlertItemRow.svelte';
	import type { AutomationAlert } from '#lib/board/alerts.ts';
	import ItemRow from './ItemRow.svelte';
	import StatusMark from './StatusMark.svelte';

	let {
		items,
		asks,
		alerts,
		shareRequests,
		focusedShare = null,
		currentAlert,
		onalert,
		endedAsks,
		controllers,
		sort,
		showArchive,
		archive,
		earlier,
		processedCount,
		currentKey,
		onsort,
		onarchive,
		onearlier,
		onretry,
		onopen,
		onask,
		oncontroller
	}: {
		/** What the inbox lists: questions and unread reports, and the report open since it was read. */
		items: InboxItem[];
		/** The board asks that have not ended: each is an entry. */
		asks: AskRow[];
		/** The automation red cards not closed, newest first: on top of both orders. */
		alerts: AutomationAlert[];
		/** Agents' requests to share a demo without the login, oldest first. */
		shareRequests: DemoShareRequest[];
		/** The demo whose share request a notification opened: marked. */
		focusedShare?: string | null;
		/** The red card open in the content column. */
		currentAlert: string | null;
		onalert: (alert: AutomationAlert) => void;
		/** The board asks that ended, kept 7 days: among the processed items. */
		endedAsks: AskRow[];
		controllers: Controller[];
		sort: InboxSort;
		showArchive: boolean;
		/** Processed items loaded so far, newest first; null while loading, 'failed' when they could
		 *  not be read. */
		archive: ArchivePage | 'failed' | null;
		/** Loading the page after the loaded ones. */
		earlier: 'idle' | 'loading' | 'failed';
		processedCount: number;
		currentKey: string | null;
		onsort: (sort: InboxSort) => void;
		onarchive: () => void;
		onearlier: () => void;
		/** Read the processed items again after they could not be read. */
		onretry: () => void;
		onopen: (item: InboxItem) => void;
		onask: (row: AskRow) => void;
		oncontroller: (id: string) => void;
	} = $props();

	const byId = $derived(new Map(controllers.map((controller) => [controller.id, controller])));
	// The label opens the information page only while the controller is on the roster.
	const owner = (item: InboxItem) => (byId.has(item.controllerId) ? () => oncontroller(item.controllerId) : undefined);

	/** Requests confirmed or rejected here, hidden before the board's next snapshot drops them. A
	 *  new request for the same demo is another card. */
	let settled = $state<string[]>([]);
	const shareKey = (share: DemoShareRequest) => `${share.name}@${share.folder}@${share.at}`;
	const shares = $derived(shareRequests.filter((share) => !settled.includes(shareKey(share))));
	const waiting = $derived(alerts.length + shares.length);

	const processedEntries = $derived(typeof archive === 'object' && archive !== null ? mergeProcessed(archive.items, endedAsks, archive.before !== null) : []);

	let end = $state<HTMLElement>();
	// Watched again after every load, so an end that is still in view loads the next page. After a
	// failure only the button retries.
	$effect(() => {
		if (!showArchive || !end || earlier !== 'idle' || typeof archive !== 'object' || !archive?.before) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) onearlier();
		});
		observer.observe(end);
		return () => observer.disconnect();
	});
</script>

<header>
	<h2 class="visually-hidden">待辦</h2>
	<div class="toggle" role="group" aria-label="待辦檢視">
		<button aria-pressed={!showArchive && sort === 'time'} onclick={() => onsort('time')}>依時間</button>
		<button aria-pressed={!showArchive && sort === 'project'} onclick={() => onsort('project')}>依專案</button>
		<button aria-pressed={showArchive} onclick={onarchive}>已處理{processedCount ? ` ${processedCount}` : ''}</button>
	</div>
</header>

{#if showArchive}
	{#if archive === null}
		<p class="none" role="status">讀取中…</p>
	{:else if archive === 'failed'}
		<p class="none" role="alert">已處理的項目讀不出來。</p>
		<button class="earlier" onclick={onretry}>再試一次</button>
	{:else}
		{#each processedEntries as entry (entryKey(entry))}
			{#if entry.kind === 'item'}
				<ItemRow item={entry.item} processed current={entry.item.key === currentKey} {onopen} onowner={owner(entry.item)} />
			{:else}
				<AskItemRow row={entry.row} onopen={onask} />
			{/if}
		{:else}
			<p class="none">沒有已處理的項目。</p>
		{/each}
		{#if archive.before !== null}
			<button class="earlier" bind:this={end} onclick={onearlier} disabled={earlier === 'loading'}>
				{earlier === 'loading' ? '載入中…' : '載入更早'}
			</button>
		{/if}
	{/if}
{:else}
	{#each shares as share (shareKey(share))}
		<DemoShareRequestCard {share} focused={share.name === focusedShare} ondone={() => (settled = [...settled, shareKey(share)])} />
	{/each}
	{#each alerts as alert (alert.id)}
		<AlertItemRow {alert} current={alert.id === currentAlert} onopen={onalert} />
	{/each}
	{#if sort === 'time'}
		{#each sortEntries(items, asks) as entry (entryKey(entry))}
			{#if entry.kind === 'item'}
				<ItemRow item={entry.item} current={entry.item.key === currentKey} {onopen} onowner={owner(entry.item)} />
			{:else}
				<AskItemRow row={entry.row} onopen={onask} />
			{/if}
		{:else}
			{#if !waiting}<p class="none">沒有待辦。</p>{/if}
		{/each}
	{:else}
		{#each groupEntriesByProject(items, asks) as project (project.workspace)}
			<h3 title={project.workspace}>{project.project}</h3>
			{#each project.controllers as group (group.controllerId)}
				<button class="owner" onclick={() => oncontroller(group.controllerId)}>
					<StatusMark status={byId.get(group.controllerId)?.status ?? 'closed'} />
					{project.project} · <span title="@{group.hcomName}">@{lastSegment(group.hcomName)}</span>
				</button>
				<div class="nest">
					{#each group.items as item (item.key)}
						<ItemRow {item} current={item.key === currentKey} showOwner={false} {onopen} />
					{/each}
				</div>
			{/each}
			{#each project.agents as group (group.agentId)}
				<span class="agent-label">{project.project} · {group.name}</span>
				<div class="nest">
					{#each group.rows as row (row.key)}
						<AskItemRow {row} showOwner={false} onopen={onask} />
					{/each}
				</div>
			{/each}
		{:else}
			{#if !waiting}<p class="none">沒有待辦。</p>{/if}
		{/each}
	{/if}
{/if}

<style>
	header {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-start;
		align-items: center;
		gap: 0.4rem;
		margin-bottom: 0.4rem;
	}
	/* Named for assistive technology only: the 待辦 tab above already says it. */
	.visually-hidden {
		position: absolute;
		top: 0;
		left: 0;
		width: 1px;
		height: 1px;
		margin: -1px;
		padding: 0;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.toggle {
		display: flex;
	}
	.toggle button {
		padding: 0.25rem 0.7rem;
		border-radius: 0;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
		white-space: nowrap;
	}
	.toggle button + button {
		border-left: 0;
	}
	.toggle button:first-child {
		border-radius: var(--radius) 0 0 var(--radius);
	}
	.toggle button:last-child {
		border-radius: 0 var(--radius) var(--radius) 0;
	}
	.toggle button[aria-pressed='true'] {
		color: var(--selected-text);
	}
	h3 {
		margin: 0.9rem 0 0.1rem;
		font-size: max(0.8rem, var(--min-font, 0px));
		font-weight: 600;
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.owner {
		display: flex;
		gap: 0.5rem;
		align-items: center;
		padding: 0;
		background: none;
		border: 0;
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--accent);
		text-align: left;
		overflow-wrap: anywhere;
	}
	.agent-label {
		display: flex;
		gap: 0.5rem;
		align-items: center;
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.owner:hover,
	:global(:root[data-theme='light']) .owner {
		text-decoration: underline;
	}
	.nest {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		margin-left: 0.3rem;
		padding-left: 0.6rem;
		border-left: 1px solid var(--line);
	}
	.none {
		margin: 0.5rem 0;
		color: var(--muted);
	}
	.earlier {
		align-self: flex-start;
		margin-top: 0.4rem;
	}
</style>
