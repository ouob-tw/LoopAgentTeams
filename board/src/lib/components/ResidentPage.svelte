<script lang="ts">
	import PreviewLock from './PreviewLock.svelte';
	// A resident agent in the content column (#1012): its state, pause／resume and restart, its
	// connections and service, what waits for the user, and its latest handlings. One that lists its
	// conversations (#1034) shows them as an ordinary agent's page does, all of that folded into one
	// line above; what is said to it goes through ResidentLine.svelte.
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import { onMount, untrack } from 'svelte';
	import type { ResidentConversation } from '#lib/board/resident-chats.ts';
	import { residentTalk } from '#lib/board/resident-talk.svelte.ts';
	import { residentAct } from '#lib/board/resident-actions.ts';
	import { duration, RESIDENT_RESULTS, residentState, residentTime, STALE_MS, type ResidentAction, type ResidentResult, type ResidentsSnapshot, type ResidentView } from '#lib/board/residents.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import ResidentPermissions from './ResidentPermissions.svelte';
	import TestDenied from './TestDenied.svelte';
	import Transcript from './Transcript.svelte';
	import TranslateToggle from './TranslateToggle.svelte';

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

	const talks = $derived(view.chats && !view.broken);
	const permits = $derived(view.permissions && !view.broken);
	let details = $state(false);
	/** Closed again it is gone: opened, it reads anew (#1068). */
	let permissions = $state(false);
	const id = $derived(view.id);
	$effect(() => {
		const followed = talks ? id : null;
		return followed === null ? undefined : untrack(() => residentTalk.follow(followed));
	});
	const conversations = $derived(residentTalk.chats?.conversations ?? null);
	const shown = $derived(residentTalk.shown);
	const problem = $derived(residentTalk.unreachable ? '沒有收到看板的回應' : (residentTalk.chats?.readError ?? null));
	const option = ({ name, own, waiting, lastUsedAt }: ResidentConversation) =>
		[own ? '你的對話' : name, waiting ? `${waiting} 則等候` : '', !own && lastUsedAt ? time(lastUsedAt) : ''].filter(Boolean).join('・');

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

{#snippet state()}
	<p class="state {main.tone}" data-state={main.kind}><span aria-hidden="true">{main.icon}</span> {main.label}</p>
{/snippet}

{#snippet permissionsToggle()}
	{#if permits}
		<button type="button" class="more" data-permissions-toggle aria-expanded={permissions} onclick={() => (permissions = !permissions)}>
			權限<span class="chevron" class:open={permissions}><ChevronDown size="1em" /></span>
		</button>
	{/if}
{/snippet}

{#snippet body()}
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
			<p class="warn" data-needs="drafts">! 草稿 {status.needsYou.drafts.length} 則（{status.needsYou.drafts.slice(0, 20).join('、')}{status.needsYou.drafts.length > 20 ? '…' : ''}）{view.chats && view.sends ? '' : '請到聊天軟體同意'}</p>
		{/if}
		{#if status?.needsYou.gaveUp}
			<p class="warn" data-needs="gave-up">! 放棄重試 {status.needsYou.gaveUp} 次</p>
		{/if}

		<PreviewLock>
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
		</PreviewLock>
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
{/snippet}

{#if talks}
	<article class="resident compact" data-resident-page={view.id}>
		<header>
			<h2>{view.name}</h2>
			{@render state()}
			<div class="toggles">
				{@render permissionsToggle()}
				<button type="button" class="more" data-details aria-expanded={details} onclick={() => (details = !details)}>
					狀態與操作<span class="chevron" class:open={details}><ChevronDown size="1em" /></span>
				</button>
			</div>
		</header>
		{#if permits && permissions}<ResidentPermissions {id} />{/if}
		{#if details}{@render body()}{/if}
	</article>
	<div class="switcher">
		{#if conversations && conversations.length > 1}
			<select aria-label="對話" data-conversations value={shown?.own ? '' : shown?.id} onchange={(event) => (residentTalk.picked = event.currentTarget.value || null)}>
				{#each conversations as each (each.own ? '' : each.id)}
					<option value={each.own ? '' : each.id}>{option(each)}</option>
				{/each}
			</select>
		{/if}
		<TranslateToggle />
	</div>
	{#if problem}
		<p class="bad" role="status" data-chats-error>✕ 對話清單無法更新：{problem}</p>
	{/if}
	{#if shown}
		<Transcript
			controller={{ id: shown.id ?? '', hcomName: view.name, lastReportAt: null }}
			feed={`resident:${view.id}`}
			notices={shown.own ? [...shown.notices, ...residentTalk.box(id).looked] : shown.notices}
			onnotice={(newest) => (residentTalk.seen = shown?.own ? newest : null) /* also called as the conversation goes: none is shown then */}
			onarrived={(ids) => residentTalk.box(id).arrived(ids)}
			speakers={{ user: shown.own ? null : shown.name, agent: view.name }}
		/>
	{:else if !problem}
		<p class="muted" role="status">讀取中…</p>
	{/if}
{:else}
	<article class="resident" data-resident-page={view.id}>
		<h2>{view.name}</h2>
		{@render state()}
		{@render permissionsToggle()}
		{#if permits && permissions}<ResidentPermissions {id} />{/if}
		{@render body()}
	</article>
{/if}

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
	/* With a conversation below: one line in a card, as on an ordinary agent's page. */
	.compact {
		padding: 0.3rem 0.9rem;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
	}
	header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0 0.8rem;
	}
	header h2 {
		margin: 0;
		font-size: max(1.05rem, var(--min-font, 0px));
	}
	.toggles {
		display: flex;
		gap: 1.2rem;
		margin-left: auto;
	}
	.more {
		display: inline-flex;
		align-items: center;
		gap: 0.2rem;
		min-height: 44px;
		padding: 0;
		border: 0;
		background: none;
		color: var(--accent);
		white-space: nowrap;
	}
	.chevron {
		display: inline-flex;
		transition: transform 0.15s;
	}
	.chevron.open {
		transform: rotate(180deg);
	}
	@media (prefers-reduced-motion: reduce) {
		.chevron {
			transition: none;
		}
	}
	.switcher {
		display: flex;
		justify-content: flex-end;
		gap: 0.3rem;
	}
	.switcher select {
		flex: 1;
		min-width: 0;
		min-height: 44px;
		text-overflow: ellipsis;
	}
	@media (max-width: 760px) {
		.resident {
			padding-inline: 13px;
		}
	}
</style>
