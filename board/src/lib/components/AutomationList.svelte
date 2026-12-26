<script lang="ts">
	import PreviewLock from './PreviewLock.svelte';
	// The 自動化 tab: one card per scheduled task with its state this period, its run window, the
	// next automatic try and how the latest run ended, or which periods were missed. A task file the board cannot read is a red
	// card of its own, never left out. Picking a card opens the task in the content column.
	import Plus from '@lucide/svelte/icons/plus';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import { clock } from '#lib/board/clock.svelte.ts';
	import { clientName, exhausted, kindText, lastRunText, missedText, runLimitText, scheduleText, timeFormat, type AutomationSnapshot, type AutomationTaskView } from '#lib/board/automation.ts';
	import { TRUST_WAIT_TAG } from '#lib/board/trust-confirm.ts';
	import AutomationState from './AutomationState.svelte';

	let {
		automation,
		trusting = new Set(),
		currentId,
		onopen,
		onnew
	}: { automation: AutomationSnapshot; /** Tasks whose run waits for a folder-trust answer (#941). */ trusting?: Set<string>; currentId: string | null; onopen: (id: string) => void; onnew: () => void } = $props();

	const at = $derived(timeFormat(automation.timeZone));
	let showCompleted = $state(false);
	const active = $derived(automation.tasks.filter((view) => view.state !== 'completed'));
	const completed = $derived(automation.tasks.filter((view) => view.state === 'completed').sort((a, b) => (b.task.completedAt ?? 0) - (a.task.completedAt ?? 0)));
	$effect(() => {
		if (!completed.length) showCompleted = false;
	});
</script>

{#snippet cards(views: AutomationTaskView[])}
	<ul>
		{#each views as view (view.task.id)}
			<li>
				<button type="button" class="card" class:current={view.task.id === currentId} class:trusting={trusting.has(view.task.id)} aria-current={view.task.id === currentId ? 'true' : undefined} data-task={view.task.id} onclick={() => onopen(view.task.id)}>
					<strong class="ell name" title={view.task.name}>{view.task.name}</strong>
					{#if trusting.has(view.task.id)}<span class="ell trust-wait" data-trust-wait>{TRUST_WAIT_TAG}</span>{/if}
					<span class="state"><AutomationState state={view.state} /></span>
					<span class="ell muted">{kindText(view.task.kind)} · {scheduleText(view.task.schedule, view.task.time)}</span>
					{#if view.task.maxRuns !== undefined}<span class="muted">{runLimitText(view.task)}</span>{/if}
					<span class="ell next"><span class="muted">下次</span> {exhausted(view.task) ? '次數已用完' : view.nextAt === null ? (view.task.paused ? '暫停中不會自動跑' : '—') : `${at.full(view.nextAt)}${view.nextAt <= clock.now ? '（已到時間）' : ''}`}</span>
					{#if view.folderUntrusted && view.task.agent}
						<!-- #703, #775: wraps rather than cut off, so the note is read whole on the card. -->
						<span class="untrusted" data-folder-untrusted={view.task.agent.client}>
							<b><TriangleAlert size="1em" aria-hidden="true" />資料夾未被 {clientName(view.task.agent.client)} 信任，執行前看板會先處理</b>
							<span class="fix">看板會替你信任；有額外設定時，執行前會在看板頁面問你。</span>
						</span>
					{/if}
					{#if view.missed.length && view.state !== 'completed'}
						<span class="ell last missed">{missedText(view.missed)}</span>
					{:else}
						<span class="ell muted last">{lastRunText(view.runs.find((run) => run.status !== 'skipped'), automation.timeZone, clock.now)}</span>
					{/if}
				</button>
			</li>
		{/each}
	</ul>
{/snippet}

<div class="automation">
	<PreviewLock>
	<div class="head">
		<button type="button" class="add" onclick={onnew}><Plus size="1.1em" />新增任務</button>
	</div>
	</PreviewLock>
	{#each automation.broken as broken (broken.file)}
		<p class="broken" role="alert" data-broken={broken.file}>
			<strong>設定檔讀不出來：{broken.file}</strong>
			<span>{broken.error}</span>
		</p>
	{/each}
	{#if automation.tasks.length === 0 && automation.broken.length === 0}
		<p class="none">還沒有任務。</p>
	{/if}
	{#if active.length}{@render cards(active)}{/if}
	{#if completed.length}
		<section class="completed" aria-label="已完成">
			<button type="button" class="completed-trigger" aria-expanded={showCompleted} aria-controls="automation-completed" onclick={() => (showCompleted = !showCompleted)}>
				<span aria-hidden="true">✓</span>
				<span class="completed-label">已完成 {completed.length}</span>
				<span class="chevron" class:open={showCompleted}><ChevronRight size="1em" aria-hidden="true" /></span>
			</button>
			<div id="automation-completed" hidden={!showCompleted}>
				{#if showCompleted}{@render cards(completed)}{/if}
			</div>
		</section>
	{/if}
</div>

<style>
	.automation {
		display: flex;
		flex-direction: column;
		line-height: 1.6;
		gap: 0.6rem;
		min-width: 0;
	}
	.head {
		display: flex;
		justify-content: flex-end;
	}
	.none {
		margin: 0;
		color: var(--muted);
	}
	.add {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		min-height: 44px;
	}
	.completed {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		margin-top: 0.3rem;
	}
	.completed-trigger {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		min-height: 44px;
		padding: 0.45rem 0.6rem;
		color: var(--muted);
		text-align: left;
	}
	.completed-label {
		flex: 1;
	}
	.chevron {
		display: inline-flex;
		transition: transform 0.15s;
	}
	.chevron.open {
		transform: rotate(90deg);
	}
	@media (prefers-reduced-motion: reduce) {
		.chevron {
			transition: none;
		}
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
		padding: 0.5rem 0.7rem;
		text-align: left;
		background: var(--surface);
		border: 1px solid var(--line);
	}
	.card.current {
		border: 2px solid var(--text);
		padding: calc(0.5rem - 1px) calc(0.7rem - 1px);
	}
	/* A run waits for the user's folder-trust answer on the task's page (#941). */
	.card.trusting,
	.card.trusting.current {
		border: 2px solid var(--warn);
		padding: calc(0.5rem - 1px) calc(0.7rem - 1px);
	}
	.trust-wait {
		color: var(--warn);
		font-weight: 700;
	}
	.ell {
		display: block;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
		min-width: 0;
	}
	.state {
		margin: 0.15rem 0;
	}
	.muted {
		color: var(--muted);
	}
	.missed {
		color: var(--warn);
		font-weight: 700;
	}
	.untrusted {
		display: flex;
		flex-direction: column;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.untrusted b {
		color: var(--warn);
	}
	.untrusted :global(svg) {
		vertical-align: -0.125em;
		margin-inline-end: 0.3rem;
	}
	.broken {
		display: flex;
		flex-direction: column;
		margin: 0;
		padding: 0.5rem 0.7rem;
		border: 1px solid var(--danger);
		border-left-width: 5px;
		border-radius: var(--radius);
		overflow-wrap: anywhere;
	}
	.broken strong {
		color: var(--danger);
	}
</style>
