<script lang="ts">
	// The settings dialog's 模型 category (ouob-tw/LoopAgentTeams-work#1079): the model of each alias and
	// fixed use, changed here for the host's next dispatch, and the order each kind of work tries them
	// in, which only the file changes. A broken file, a test device or the preview board: shown only.
	import { request } from '#lib/board/api.ts';
	import { joinSteps, TASK_LABELS, type ModelChange, type ModelRefusal, type ModelSettings, type RouteKind } from '#lib/board/model-settings.ts';
	import { preview } from '#lib/board/preview.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import ModelRow from './ModelRow.svelte';
	import PreviewLock from './PreviewLock.svelte';

	const PATH = '/api/model-settings';
	const KINDS: { kind: RouteKind; label: string }[] = [
		{ kind: 'general', label: '一般' },
		{ kind: 'claude', label: '只用 Claude' },
		{ kind: 'codex', label: '只用 Codex' }
	];

	let settings = $state.raw<ModelSettings | null>(null);
	let failure = $state<string | null>(null);
	let loading = $state(false);
	let kind = $state<RouteKind>('general');

	const broken = $derived(!!settings?.problems.length);
	const locked = $derived(broken || preview.on || testDevice.view !== null);
	const routes = $derived(
		(settings?.routes ?? []).flatMap(({ task, kinds }) => {
			// The Claude advisor's seat is never Codex's.
			const route = kind === 'codex' && task.startsWith('advisor-claude') ? undefined : kinds[kind];
			const label = TASK_LABELS[task] ?? task;
			const rows = route ? [{ key: task, task, label, route }] : [];
			// Another order for when the first model of the usual one is not to be had.
			if (kind === 'general' && route && kinds.unavailable) rows.push({ key: `${task} unavailable`, task, label: `${label}（${route.steps[0]?.alias} 無法使用時）`, route: kinds.unavailable });
			return rows;
		})
	);

	export async function load() {
		loading = true;
		const answer = await request<ModelSettings>(PATH);
		loading = false;
		if (answer.ok) {
			settings = answer.value;
			failure = null;
			return;
		}
		const reason = answer.kind === 'http' ? (answer.body as { reason?: unknown } | null)?.reason : null;
		failure = typeof reason === 'string' ? reason : '沒有收到看板的回應';
	}

	async function save(item: string, model: string | null): Promise<ModelRefusal | null> {
		const change: ModelChange = { item, model, version: settings!.version };
		const answer = await request<ModelSettings>(PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change) });
		if (answer.ok) {
			settings = answer.value;
			failure = null;
			return null;
		}
		const refusal = (answer.kind === 'http' ? answer.body : null) as Partial<ModelRefusal> | null;
		// What the file says now, whatever kept this from being saved.
		await load();
		if (typeof refusal?.code !== 'string' || typeof refusal.message !== 'string') return { code: 'failed', message: '沒有收到看板的回應' };
		// Changed into a file with a mistake: trying again would not help.
		if (refusal.code === 'conflict' && broken) return { code: 'broken', message: refusal.message };
		return refusal as ModelRefusal;
	}
</script>

{#snippet rows(title: string, section: 'models' | 'uses')}
	<section aria-label={title}>
		<h3>{title}</h3>
		<ul>
			{#each settings![section] as entry (entry.item)}
				<ModelRow {entry} options={settings!.options[entry.client] ?? []} {locked} save={(model) => save(entry.item, model)} />
			{/each}
		</ul>
	</section>
{/snippet}

<div class="models" data-models>
	<PreviewLock />
	{#if failure}
		<div class="notice" role="alert">
			<p>✕ 無法讀取模型設定：{failure}</p>
			<button type="button" disabled={loading} onclick={load}>重試</button>
		</div>
	{/if}
	{#if settings}
		{#if broken}
			<div class="notice" role="alert" data-broken>
				<p><strong>設定檔有錯，修正後才能修改。</strong>目前使用{settings.instead === 'copy' ? '上一份正確的設定' : '預設值'}。</p>
				<ul>
					{#each settings.problems as { line, message }, index (index)}
						<li>{line !== null && !message.startsWith('第') ? `第 ${line} 行 ` : ''}{message}</li>
					{/each}
				</ul>
				<p class="path">{settings.path}</p>
				<button type="button" disabled={loading} onclick={load}>重新讀取</button>
			</div>
		{/if}
		{#each settings.notices as notice (notice)}<p class="warn">{notice}</p>{/each}

		{@render rows('代號', 'models')}
		{@render rows('固定用途', 'uses')}

		<section aria-label="工作類別" data-routes>
			<h3>工作類別</h3>
			<p class="path">順序請在 {settings.path} 修改。</p>
			<div class="kinds" role="group" aria-label="可用的客戶端">
				{#each KINDS as one (one.kind)}
					<button type="button" aria-pressed={kind === one.kind} onclick={() => (kind = one.kind)}>{one.label}</button>
				{/each}
			</div>
			<ul>
				{#each routes as { key, task, label, route } (key)}
					<li class="route" data-route={key}>
						<div class="head">
							<span class="name">{label}</span>
							<span class="id">{task}</span>
							<span class="mark" class:changed={route.overridden}>{route.overridden ? '已改過' : '預設'}</span>
						</div>
						<ol>
							{#each joinSteps(route.steps) as step, index (index)}
								<li><span class="alias">{step.alias}</span> {step.efforts.join('、')}</li>
							{/each}
						</ol>
					</li>
				{/each}
			</ul>
		</section>
	{:else if !failure}
		<p class="path">讀取中……</p>
	{/if}
</div>

<style>
	.models {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
		font-size: max(1rem, var(--min-font, 0px));
	}
	h3 {
		margin: 0 0 0.35rem;
		font-size: max(1.1rem, var(--min-font, 0px));
	}
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	section > ul {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.path,
	.id {
		color: var(--muted);
	}
	.notice {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		align-items: flex-start;
		padding: 0.6rem 0.75rem;
		border: 2px solid var(--danger);
		border-radius: var(--radius);
	}
	.notice ul {
		margin: 0;
		padding-left: 1.2em;
		color: var(--danger);
		overflow-wrap: anywhere;
	}
	.notice button {
		min-height: max(44px, 2.75rem);
	}
	.warn {
		color: var(--warn);
	}
	.kinds {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
		margin: 0.5rem 0;
	}
	.kinds button {
		/* Wraps when larger text needs it. */
		flex: 1 0 auto;
		min-height: max(44px, 2.75rem);
		padding-inline: 0.4rem;
		white-space: nowrap;
	}
	.route {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		padding: 0.6rem 0;
		border-top: 1px solid var(--line);
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.5rem;
		align-items: center;
	}
	.name,
	.alias {
		font-weight: 700;
	}
	.id {
		overflow-wrap: anywhere;
	}
	.mark {
		margin-left: auto;
		padding: 0 0.6em;
		color: var(--muted);
	}
	.mark.changed {
		border-radius: var(--radius-pill);
		background: var(--selected-bg);
		color: var(--selected-text);
		font-weight: 700;
	}
	ol {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.5rem;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	ol li:not(:last-child)::after {
		content: '→';
		margin-left: 0.5rem;
		color: var(--muted);
	}
</style>
