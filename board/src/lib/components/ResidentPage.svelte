<script lang="ts">
	// A resident agent in the content column (#1012): its state, pause／resume and restart, its
	// connections and service, what waits for the user, and its latest handlings. No chat content.
	import { onMount } from 'svelte';
	import { residentAct } from '#lib/board/resident-actions.ts';
	import { duration, RESIDENT_RESULTS, residentState, residentTime, STALE_MS, type ResidentAction, type ResidentResult, type ResidentsSnapshot, type ResidentView } from '#lib/board/residents.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import TestDenied from './TestDenied.svelte';

	let { view, timeZone, onchanged }: { view: ResidentView; timeZone: string; onchanged: (residents: ResidentsSnapshot) => void } = $props();

	let now = $state(Date.now());
	onMount(() => {
		const timer = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(timer);
	});
	const time = (iso: string) => residentTime(iso, timeZone, now);
	const main = $derived(residentState(view));
	const status = $derived(view.status);
	const testing = $derived(testDevice.view !== null);
	const stale = $derived(view.checkedAt !== null && now - Date.parse(view.checkedAt) > STALE_MS);
	const checkedAgo = $derived(view.statusAt ? `${duration(now - Date.parse(view.statusAt))}前檢查` : '');

	/** The action this page sent and waits for. */
	let sending = $state<ResidentAction | null>(null);
	let notice = $state<string | null>(null);
	const busy = $derived(sending ?? view.busy);

	async function act(action: ResidentAction) {
		sending = action;
		notice = null;
		const done = await residentAct(view.id, action);
		if (done.ok) onchanged(done.residents);
		else notice = done.reason;
		sending = null;
	}

	const RESULT_MARK: Record<ResidentResult, [string, string]> = {
		replied: ['✓', 'ok'],
		draft_pending: ['!', 'warn'],
		draft_sent: ['✓', 'ok'],
		draft_dropped: ['−', 'muted'],
		failed: ['✕', 'bad'],
		unknown: ['?', 'warn']
	};
	const resultText = (result: ResidentResult, draft: number | null) => (draft === null ? RESIDENT_RESULTS[result] : RESIDENT_RESULTS[result].replace('草稿', `草稿 ${draft} `));
</script>

<article class="resident" data-resident-page={view.id}>
	<h2>{view.name}</h2>
	<p class="state {main.tone}" data-state={main.kind}><span aria-hidden="true">{main.icon}</span> {main.label}</p>

	{#if view.broken}
		<p>{view.broken}</p>
		<p class="muted">在主機上重新登記或移除。</p>
	{:else}
		{#if view.readError}
			<p class="bad" data-read-error>{view.readError}。{view.statusAt ? `以下是 ${time(view.statusAt)} 最後成功讀到的內容。` : ''}</p>
		{/if}
		{#if stale && view.checkedAt}
			<p class="warn" data-stale>最後檢查 {time(view.checkedAt)}</p>
		{/if}
		{#if status?.needsYou.drafts.length}
			<p class="warn" data-needs="drafts">! 草稿 {status.needsYou.drafts.length} 則（{status.needsYou.drafts.slice(0, 20).join('、')}{status.needsYou.drafts.length > 20 ? '…' : ''}）請到聊天軟體同意</p>
		{/if}
		{#if status?.needsYou.gaveUp}
			<p class="warn" data-needs="gave-up">! 放棄重試 {status.needsYou.gaveUp} 次</p>
		{/if}

		<div class="buttons">
			{#if status?.paused}
				<button type="button" data-action="resume" disabled={busy !== null || testing} onclick={() => act('resume')}>▶ {busy === 'resume' ? '恢復中…' : '恢復'}</button>
			{/if}
			{#if status && !status.paused}
				<button type="button" data-action="pause" disabled={busy !== null || testing} onclick={() => act('pause')}>‖ {busy === 'pause' ? '暫停中…' : '暫停'}</button>
			{/if}
			<button type="button" data-action="restart" disabled={busy !== null || testing || view.serviceActive === null} onclick={() => act('restart')}
				>↻ {busy === 'restart' ? '啟動中…' : view.serviceActive === false ? '啟動' : '重新啟動'}</button
			>
		</div>
		<TestDenied />
		{#if notice}
			<p class="bad" role="alert">{notice}</p>
		{/if}

		<dl>
			{#if !view.readError}
				{#each status?.connections ?? [] as connection (connection.name)}
					<div class="row">
						<dt>{connection.name}</dt>
						<dd class={connection.ok ? 'ok' : 'bad'}>{connection.ok ? '✓ 正常' : `✕ 中斷（${connection.since ? `${time(connection.since)} 起` : '開始時間不明'}）`}</dd>
						<dd class="right">{checkedAgo}</dd>
					</div>
				{/each}
			{/if}
			<div class="row">
				<dt>Agent 服務</dt>
				<dd class={view.serviceActive === false ? 'bad' : view.serviceActive ? 'ok' : 'muted'}>{view.serviceActive === null ? '… 讀取中' : view.serviceActive ? '✓ 執行中' : '✕ 沒在跑'}</dd>
				<dd class="right">{status ? (status.model ?? '模型不明') : ''}</dd>
			</div>
			{#if status && (status.paused || status.waiting !== 0)}
				<div class="row">
					<dt>等候訊息</dt>
					<dd data-waiting>{status.waiting === null ? '數量不明' : `${status.waiting} 則`}</dd>
				</div>
			{/if}
		</dl>

		<h3>最近處理</h3>
		{#if !status?.recent.length}
			<p class="muted">{status ? '還沒有處理紀錄。' : '還沒讀到紀錄。'}</p>
		{:else}
			<ul>
				{#each status.recent as item, index (index)}
					{@const [icon, tone] = RESULT_MARK[item.result]}
					<li class="row">
						<time datetime={item.at}>{time(item.at)}</time>
						<span class={tone}><span aria-hidden="true">{icon}</span> {resultText(item.result, item.draft)}</span>
						<span class="right">{item.ms === null ? '耗時不明' : duration(item.ms)}</span>
						{#if item.failure}
							<details><summary>查看原因</summary><code>{item.failure}</code></details>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
</article>

<style>
	.resident {
		line-height: 1.6;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	h2 {
		margin: 0 0 0.2rem;
		font-size: 1.25rem;
	}
	h3 {
		margin: 1.2rem 0 0.3rem;
		font-size: 1rem;
	}
	p {
		margin: 0.2rem 0;
	}
	.state {
		font-weight: 700;
	}
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 0.6rem;
		margin: 0.8rem 0;
	}
	.buttons button {
		min-height: 44px;
		padding: 0.4rem 1rem;
	}
	dl,
	ul {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.9rem;
		padding: 0.5rem 0;
		border-top: 1px solid var(--line);
	}
	dt {
		font-weight: 700;
	}
	dd {
		margin: 0;
	}
	time {
		min-width: 3.2rem;
		font-variant-numeric: tabular-nums;
	}
	.right {
		margin-left: auto;
		color: var(--muted);
	}
	details {
		flex-basis: 100%;
	}
	summary {
		min-height: 44px;
		display: flex;
		align-items: center;
		justify-content: flex-end;
		color: var(--accent);
	}
	.ok {
		color: var(--ok);
	}
	.info {
		color: var(--accent);
	}
	.warn {
		color: var(--warn);
	}
	.bad {
		color: var(--danger);
	}
	.muted {
		color: var(--muted);
	}
	@media (max-width: 760px) {
		.resident {
			padding-inline: 13px;
		}
	}
</style>
