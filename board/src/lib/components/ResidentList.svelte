<script lang="ts">
	// The 常駐 Agent tab (#1012): one card per registered agent, with its one state and one line.
	import { onMount } from 'svelte';
	import { residentLine, residentState, residentTime, STALE_MS, type ResidentsSnapshot } from '#lib/board/residents.ts';

	let { residents, timeZone, currentId, onopen }: { residents: ResidentsSnapshot; timeZone: string; currentId: string | null; onopen: (id: string) => void } = $props();

	let now = $state(Date.now());
	onMount(() => {
		const timer = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(timer);
	});
	const time = (iso: string) => residentTime(iso, timeZone, now);
</script>

<div class="residents">
	{#if residents.revision === 0}
		<p class="none">讀取中…</p>
	{:else if residents.residents.length === 0}
		<p class="none">還沒有常駐 Agent。</p>
	{/if}
	<ul>
		{#each residents.residents as view (view.id)}
			{@const state = residentState(view)}
			<li>
				<button type="button" class="card" class:current={view.id === currentId} aria-current={view.id === currentId ? 'true' : undefined} data-resident={view.id} onclick={() => onopen(view.id)}>
					<strong class="ell">{view.name}</strong>
					<span class="state {state.tone}" data-state={state.kind}><span aria-hidden="true">{state.icon}</span> {state.label}</span>
					<span class="muted">{residentLine(view, time, now)}</span>
					{#if view.checkedAt && now - Date.parse(view.checkedAt) > STALE_MS}
						<span class="stale" data-stale>最後檢查 {time(view.checkedAt)}</span>
					{/if}
				</button>
			</li>
		{/each}
	</ul>
</div>

<style>
	.residents {
		line-height: 1.6;
		min-width: 0;
	}
	.none {
		margin: 0;
		color: var(--muted);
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
		width: 100%;
		min-width: 0;
		padding: 0.5rem 0.7rem;
		text-align: left;
		background: var(--surface);
		border: 1px solid var(--line);
		overflow-wrap: anywhere;
	}
	.card.current {
		border: 2px solid var(--text);
		padding: calc(0.5rem - 1px) calc(0.7rem - 1px);
	}
	.ell {
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.state {
		font-weight: 700;
	}
	.ok {
		color: var(--ok);
	}
	.info {
		color: var(--accent);
	}
	.warn,
	.stale {
		color: var(--warn);
	}
	.bad {
		color: var(--danger);
	}
	.muted {
		color: var(--muted);
	}
</style>
