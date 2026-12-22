<script lang="ts">
	// The Herdr tab's 已關閉 section, under every workspace: one folded row, like the inbox's row of
	// ended controllers, that unfolds the closed agents by when they stopped (今天, 昨天, 近 7 天 by
	// the host's calendar days), newest first. Each shows its tab's and HCOM names, client, folder,
	// old workspace and how a 接回 goes, and opens the agent's page, where its conversation is read
	// and it is brought back. Unfolded, two tabs split them by who launched them: 我開的 (also those
	// with no launch record) and 主控開的; each shows its count, and 我開的 is open first.
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import { folderName, lastSegment } from '#lib/board/agents.ts';
	import { agentControl } from '#lib/board/agent-control.svelte.ts';
	import { closedResumeText, CLOSED_TABS, closedGroups, closedTab, stoppedText, type ClosedList, type ClosedTab } from '#lib/board/closed-agents.ts';
	import StatusMark from './StatusMark.svelte';

	let {
		closed,
		currentId,
		onopen
	}: {
		closed: ClosedList;
		/** The agent whose page is open. */
		currentId: string | null;
		onopen: (id: string) => void;
	} = $props();

	let open = $state(false);
	let now = $state(Date.now());
	let tab = $state<ClosedTab>('mine');

	const counts = $derived(new Map(CLOSED_TABS.map(({ key }) => [key, closed.agents.filter((agent) => closedTab(agent) === key).length])));
	const groups = $derived(
		open
			? closedGroups(
					closed.agents.filter((agent) => closedTab(agent) === tab),
					now,
					closed.timeZone
				)
			: []
	);

	function tabKeys(event: KeyboardEvent) {
		const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
		if (!step) return;
		event.preventDefault();
		const at = CLOSED_TABS.findIndex(({ key }) => key === tab);
		tab = CLOSED_TABS[(at + step + CLOSED_TABS.length) % CLOSED_TABS.length].key;
		(event.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-closed-tab="${tab}"]`)?.focus();
	}

	// Today and yesterday move on at midnight, with the list open or not.
	$effect(() => {
		const timer = setInterval(() => (now = Date.now()), 60_000);
		return () => clearInterval(timer);
	});
</script>

{#if closed.agents.length || closed.error}
	<section class="closed" aria-label="已關閉">
		<button
			type="button"
			class="trigger"
			aria-expanded={open}
			title="已關閉的 Agent（7 天內）"
			onclick={() => {
				now = Date.now();
				open = !open;
			}}
		>
			<StatusMark status="closed" decorative />
			<span class="label">已關閉 {closed.agents.length}</span>
			<span class="chevron" class:open><ChevronRight size="1em" /></span>
		</button>
		{#if open}
			{#if closed.error}<p class="error">{closed.error}</p>{/if}
			<!-- svelte-ignore a11y_interactive_supports_focus -->
			<div class="tabs" role="tablist" aria-label="誰開的" onkeydown={tabKeys}>
				{#each CLOSED_TABS as entry (entry.key)}
					<button
						type="button"
						role="tab"
						id="closed-tab-{entry.key}"
						data-closed-tab={entry.key}
						aria-selected={tab === entry.key}
						aria-controls="closed-panel"
						tabindex={tab === entry.key ? 0 : -1}
						onclick={() => (tab = entry.key)}
					>
						{entry.label}<small>{counts.get(entry.key)}</small>
					</button>
				{/each}
			</div>
			<div class="panel" role="tabpanel" id="closed-panel" aria-labelledby="closed-tab-{tab}">
			{#if !groups.length}<p class="empty">這裡沒有已關閉的 Agent。</p>{/if}
			{#each groups as group (group.label)}
				<p class="age">{group.label}</p>
				{#each group.agents as agent (agent.id)}
					{@const resume = agentControl.resumeOf(agent)}
					<button type="button" class="row" class:current={agent.id === currentId} data-closed={agent.id} onclick={() => onopen(agent.id)}>
						<span class="who">
							<strong class="tab" title={agent.tab ? undefined : `@${agent.hcomName}`}>{agent.tab ?? `@${lastSegment(agent.hcomName)}`}</strong>
							{#if agent.tab}<span class="handle" title="@{agent.hcomName}">@{lastSegment(agent.hcomName)}</span>{/if}
							{#if agent.controller}<span class="tag" title="LAT 主控">主控</span>{/if}
						</span>
						<span class="facts">
							<span>{agent.client}</span>
							<span title={agent.folder}>{folderName(agent.folder)}</span>
							<span title="原工作區">{agent.workspaceLabel ?? agent.workspace}</span>
							<time datetime={agent.stoppedAt}>{stoppedText(agent.stoppedAt, now, closed.timeZone)}</time>
						</span>
						{#if resume}
							<span class={resume.state === 'failed' ? 'failed' : 'progress'}>{closedResumeText(resume)}</span>
						{/if}
					</button>
				{/each}
			{/each}
			</div>
		{/if}
	</section>
{/if}

<style>
	.closed {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		margin-top: 0.9rem;
	}
	.trigger {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		padding: 0.45rem 0.6rem;
		color: var(--muted);
		text-align: left;
	}
	.label {
		flex: 1;
		white-space: nowrap;
		font-size: max(0.85rem, var(--min-font, 0px));
	}
	.chevron {
		display: inline-flex;
		transition: transform 0.15s;
	}
	.chevron.open {
		transform: rotate(90deg);
	}
	/* Two tabs sharing the width, the open one underlined, as the record tabs of a page. */
	.tabs {
		display: flex;
		border-bottom: 1px solid var(--line);
	}
	.tabs button {
		display: inline-flex;
		flex: 1 0 0;
		min-width: max-content;
		min-height: 2.75rem;
		align-items: center;
		justify-content: center;
		gap: 0.35rem;
		margin-bottom: -1px;
		padding: 0.4rem 0.45rem;
		border: 0;
		border-bottom: 2px solid transparent;
		border-radius: 0;
		background: none;
		white-space: nowrap;
		/* Buttons on a phone: at least 16px, as the column's own tabs. */
		font-size: max(1rem, 16px, var(--min-font, 0px));
		color: var(--muted);
	}
	.tabs button[aria-selected='true'] {
		border-bottom-color: var(--accent);
		color: var(--text);
		font-weight: 700;
	}
	.tabs small {
		padding: 0 0.4rem;
		border-radius: var(--radius-pill);
		background: color-mix(in srgb, var(--text) 10%, var(--bg));
		font-size: max(1rem, 16px, var(--min-font, 0px));
		font-weight: 400;
	}
	:global(:root[data-theme='light']) .tabs button[aria-selected='true'] {
		border-bottom-color: var(--text);
	}
	.panel {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}
	.empty {
		margin: 0.3rem 0 0;
		padding: 0 0.6rem;
		font-size: max(1rem, 16px, var(--min-font, 0px));
		color: var(--muted);
	}
	/* A labelled line: when the rows under it stopped. */
	.age {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		margin: 0.3rem 0 0;
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.age::after {
		content: '';
		flex: 1;
		border-top: 1px solid color-mix(in srgb, var(--text) 15%, var(--bg));
	}
	.row {
		display: flex;
		flex-direction: column;
		align-items: stretch;
		gap: 0.15rem;
		padding: 0.55rem 0.6rem;
		border: 1px dashed var(--line);
		border-radius: var(--radius);
		background: var(--surface);
		color: var(--text);
		font: inherit;
		text-align: left;
	}
	.row.current {
		border-color: var(--accent);
	}
	.who,
	.facts,
	.failed,
	.progress {
		min-width: 0;
	}
	.who {
		display: flex;
		align-items: center;
		gap: 0.4rem;
	}
	.tab {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-family: var(--mono);
	}
	.handle {
		flex: none;
		font-family: var(--mono);
		color: var(--muted);
		font-size: max(0.8rem, var(--min-font, 0px));
	}
	.tag {
		flex: none;
		padding: 0 0.4rem;
		border: 1px solid var(--accent);
		border-radius: var(--radius-pill);
		color: var(--accent);
		font-size: max(0.7rem, var(--min-font, 0px));
	}
	.facts {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.6rem;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.facts span {
		overflow-wrap: anywhere;
	}
	.failed,
	.progress,
	.error {
		display: block;
		margin: 0;
		font-size: max(0.8rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	.failed,
	.error {
		color: var(--danger);
	}
	.progress {
		color: var(--muted);
	}
	:global(:root[data-theme='light']) .row.current {
		border-color: var(--text);
		outline: 2px solid var(--text);
		outline-offset: -3px;
	}
</style>
