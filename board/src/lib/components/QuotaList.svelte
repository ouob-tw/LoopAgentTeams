<script lang="ts">
	// The 額度 tab: the Claude, the Codex and (on a host with agy) the Antigravity accounts one above the other, each group with when its
	// account in use was read, in yellow once that is too old. One card per account, the one in
	// use first and framed: its email and plan (and for Codex how CPA routes it now), then a line per
	// quota window with the percent left and when it resets; a Codex account whose latest usage read
	// failed keeps its last numbers with their time and says so. Nothing here switches the Claude
	// account or asks for new data; the server reads the sources by itself. Below them, the Codex
	// accounts' reset credits (CodexResets.svelte), and at the very bottom each Codex account's weight,
	// on/off and weekly reserve (CodexAccountSettings.svelte, #926, moved off the cards by #931). A Codex account CPA wants logged in
	// again has 重新登入 on its card, which opens the login in those settings (#1109).
	import {
		agoText,
		groupObservedAt,
		isStale,
		keptText,
		level,
		ordered,
		percentText,
		planView,
		remaining,
		resetText,
		STATE_TEXT,
		UNREADABLE_TEXT,
		updatedText,
		waiting,
		type QuotaAccount,
		type QuotaClient,
		type QuotaSnapshot,
		type QuotaStateKind
	} from '#lib/board/quota.ts';
	import { onMount, tick } from 'svelte';
	import { CodexLoginState, LOGIN_POLL_MS } from '#lib/board/codex-login.svelte.ts';
	import { preview } from '#lib/board/preview.ts';
	import CodexAccountSettings from './CodexAccountSettings.svelte';
	import CodexResets from './CodexResets.svelte';

	let { quota }: { quota: QuotaSnapshot | null } = $props();

	let now = $state(Date.now());
	// Ages and the warnings move on while nothing new comes in.
	$effect(() => {
		const timer = setInterval(() => (now = Date.now()), 30_000);
		return () => clearInterval(timer);
	});

	const codexLogin = new CodexLoginState();
	onMount(() => void codexLogin.load());
	$effect(() => {
		if (!codexLogin.open) return;
		const timer = setInterval(() => void codexLogin.load(), LOGIN_POLL_MS);
		return () => clearInterval(timer);
	});
	async function logIn(resetKey: string | null) {
		await codexLogin.start(resetKey);
		await tick();
		const panel = document.querySelector<HTMLElement>('[data-codex-login]');
		panel?.scrollIntoView({ block: 'center' });
		panel?.focus({ preventScroll: true });
	}

	/** A shape beside each state's word, so it does not rest on color alone. */
	const STATE_MARK: Record<QuotaStateKind, string> = { ready: '●', cooling: '◐', disabled: '⊘', unknown: '?' };

	const GROUPS: { client: QuotaClient; title: string }[] = [
		{ client: 'claude', title: 'Claude' },
		{ client: 'codex', title: 'Codex' },
		{ client: 'agy', title: 'Antigravity' }
	];
</script>

{#snippet card(account: QuotaAccount, client: QuotaClient, groupAt: number | null)}
	{@const plan = planView(account.plan, now)}
	<!-- An account's own age only when it is not the one the group's header shows. -->
	{@const ownAge = !account.current && account.observedAt !== null && account.observedAt !== groupAt}
	<li class="card" class:current={account.current}>
		<p class="who">
			{#if account.current}<span class="badge">使用中</span>{/if}
			<span class="email" title={account.email}>{account.email}</span>
			{#if plan}<span class="plan" class:recorded={plan.recorded} title={plan.title}>{plan.text}</span>{/if}
			{#if account.state}
				<span class="state {account.state.kind}">
					<span class="mark" aria-hidden="true">{STATE_MARK[account.state.kind]}</span><span>{STATE_TEXT[account.state.kind]}{account.state.note ? `・${account.state.note}` : ''}</span>
				</span>
			{/if}
		</p>
		{#if account.signIn && account.resetKey}
			<button type="button" class="primary sign-in" disabled={!quota?.codex.ok || preview.on || codexLogin.open || codexLogin.sending} onclick={() => logIn(account.resetKey!)}>重新登入</button>
		{:else if client === 'agy'}
			<p class="age">Antigravity 帳號無法在看板切換</p>
		{/if}
		{#if ownAge || (account.unreadable && account.windows.length)}
			<p class="age" class:stale={ownAge && isStale(account.observedAt, now, client)}>
				{#if ownAge}<span>{agoText(account.observedAt!, now)}更新</span>{/if}
				{#if account.unreadable && account.windows.length}<span class="unreadable">⚠ {UNREADABLE_TEXT}</span>{/if}
			</p>
		{/if}
		{#if account.windows.length}
			<ul class="windows">
				{#each account.windows as window, index (index)}
					{@const old = waiting(window, now)}
					<li class="window" class:old>
						<span class="label">{window.label}</span>
						{#if window.used === null}
							<span class="none">沒有紀錄</span>
						{:else}
							<span class={['percent', !old && level(remaining(window.used))]}>{percentText(window.used)}</span>
							<span class="reset">{old ? '等待新資料' : window.resetsAt === null ? '' : resetText(window.resetsAt, now)}</span>
						{/if}
					</li>
				{/each}
			</ul>
		{:else if account.unreadable}
			<p class="none unreadable">⚠ {UNREADABLE_TEXT}</p>
		{:else}
			<p class="none">{account.note ?? '沒有紀錄'}</p>
		{/if}
	</li>
{/snippet}

<div class="quota">
	{#each GROUPS.filter(({ client }) => client !== 'agy' || quota?.agy) as { client, title } (client)}
		{@const group = quota?.[client]}
		<section class="group" data-client={client}>
			<header>
				<h2>{title}</h2>
				{#if group?.ok}
					{@const at = groupObservedAt(group.accounts)}
					<span class="updated" class:stale={isStale(at, now, client)}>
						{updatedText(at, now)}
					</span>
				{:else if group?.accounts?.length}
					<!-- Kept from the last good read: never current, so always in the warning color. -->
					<span class="updated stale">{keptText(groupObservedAt(group.accounts), now)}</span>
				{/if}
			</header>
			{#if !quota}
				<p class="none">讀取中…</p>
			{:else if !group?.ok && group?.accounts?.length}
				{@const groupAt = groupObservedAt(group.accounts)}
				<p class="failed">{group.reason}，以下是上次讀到的資料</p>
				<ul class="cards">
					{#each ordered(group.accounts) as account, index (account.resetKey ?? index)}
						{@render card(account, client, groupAt)}
					{/each}
				</ul>
			{:else if !group?.ok}
				<p class="failed">讀不出額度：{group?.reason}</p>
			{:else if !group.accounts.length}
				<p class="none">沒有帳號</p>
			{:else}
				{@const groupAt = groupObservedAt(group.accounts)}
				<ul class="cards">
					{#each ordered(group.accounts) as account, index (account.resetKey ?? index)}
						{@render card(account, client, groupAt)}
					{/each}
				</ul>
			{/if}
		</section>
	{/each}
	<CodexResets group={quota?.codex} {now} />
	<CodexAccountSettings group={quota?.codex} {now} login={codexLogin} onLogin={logIn} />
</div>

<style>
	.quota {
		display: flex;
		flex-direction: column;
		gap: 1.1rem;
		min-width: 0;
	}
	.group {
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
		min-width: 0;
	}
	header {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.2rem 0.6rem;
	}
	h2 {
		margin: 0;
		font-size: max(0.95rem, var(--min-font, 0px));
	}
	.updated,
	.age {
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.updated.stale,
	.age.stale {
		color: var(--warn);
	}
	.cards,
	.windows {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
	}
	.cards {
		gap: 0.45rem;
	}
	/* The cards' window lines share their columns, so the percents line up whatever the reset reads. */
	.windows {
		display: grid;
		grid-template-columns: minmax(3.5em, auto) auto 1fr;
		gap: 0.3rem 0.5rem;
	}
	.card {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		min-width: 0;
		padding: 0.55rem 0.65rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
	}
	.card.current {
		border: 2px solid var(--accent);
	}
	.who {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.2rem 0.5rem;
		margin: 0;
		min-width: 0;
	}
	.badge {
		padding: 0 0.4rem;
		border-radius: var(--radius-pill);
		background: var(--accent);
		color: var(--bg);
		font-size: max(0.7rem, var(--min-font, 0px));
		font-weight: 600;
	}
	/* One line: an email too long for the card is cut with an ellipsis (its full text in the title). */
	.email {
		min-width: 0;
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 600;
	}
	.plan {
		font-size: max(0.8rem, var(--min-font, 0px));
	}
	.state {
		display: inline-flex;
		align-items: baseline;
		gap: 0.2rem;
		font-size: max(0.8rem, var(--min-font, 0px));
		white-space: nowrap;
	}
	.state.ready {
		color: var(--ok);
	}
	.state.cooling {
		color: var(--warn);
	}
	.state.disabled,
	.state.unknown {
		color: var(--muted);
	}
	.sign-in {
		align-self: flex-start;
		min-height: 44px;
		font-size: max(1rem, var(--min-font, 0px));
	}
	.age {
		display: flex;
		flex-wrap: wrap;
		gap: 0.2rem 0.6rem;
	}
	.unreadable,
	.none.unreadable {
		color: var(--warn);
	}
	.plan.recorded {
		color: var(--muted);
		opacity: 0.75;
		cursor: help;
	}
	.age,
	.none,
	.failed {
		margin: 0;
	}
	.none {
		color: var(--muted);
		font-size: max(0.8rem, var(--min-font, 0px));
	}
	.failed {
		color: var(--danger);
		overflow-wrap: anywhere;
	}
	/* Label, percent and reset on one line. */
	.window {
		display: grid;
		grid-column: 1 / -1;
		grid-template-columns: subgrid;
		align-items: center;
		font-size: max(0.8rem, var(--min-font, 0px));
	}
	.label {
		max-width: 10em;
		overflow-wrap: anywhere;
		color: var(--muted);
	}
	.percent {
		white-space: nowrap;
		font-variant-numeric: tabular-nums;
	}
	.percent.warn {
		color: var(--warn);
	}
	.percent.danger {
		color: var(--danger);
	}
	.window .none {
		grid-column: 2 / 4;
	}
	.reset {
		color: var(--muted);
		font-size: max(0.75rem, var(--min-font, 0px));
		white-space: nowrap;
	}
	.window.old .percent {
		opacity: 0.5;
	}
	.window.old .reset {
		color: var(--warn);
	}
</style>
