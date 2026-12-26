<script lang="ts">
	// 「Codex 帳號設定」 at the bottom of the 額度 tab (ouob-tw/LoopAgentTeams-work#931, layout D88):
	// one row per Codex account with its weight, on/off and weekly reserve (CodexAccountControls.svelte),
	// apart from the cards, which show usage only. A row says when the reserve rule holds the account
	// off (保留中), when it was turned on by hand under its reserve (本週例外), and why the rule did
	// nothing when it could not judge or CPA refused its change. Usable while the group is read live;
	// when CPA cannot be read the section stays, with why: the last accounts read (CPA refusing the
	// key) with their controls shut, or the reason alone. The two switches above them
	// (CodexUseSwitches.svelte, #1073) do not need CPA. Each row can log its account in again, and
	// 「登入新帳號」 below them adds one; the login's panel (CodexLogin.svelte, #1109) opens in place.
	import type { QuotaAccount, QuotaGroup } from '#lib/board/quota.ts';
	import { preview } from '#lib/board/preview.ts';
	import type { CodexLoginState } from '#lib/board/codex-login.svelte.ts';
	import CodexLogin from './CodexLogin.svelte';
	import PreviewLock from './PreviewLock.svelte';
	import CodexAccountControls from './CodexAccountControls.svelte';
	import CodexUseSwitches from './CodexUseSwitches.svelte';

	let { group, now, login, onLogin }: { group: QuotaGroup | undefined; now: number; login: CodexLoginState; onLogin: (resetKey: string | null) => void } = $props();

	const accounts = $derived((group?.accounts ?? []).filter((account) => account.resetKey));
	const live = $derived(!!group?.ok);
	const loginKey = $derived(login.login?.target?.resetKey);
	/** The panel's row; by 「登入新帳號」 for a new account, or one no longer listed. */
	const loginInRow = $derived(accounts.some((account) => account.resetKey === loginKey));
	const shut = $derived(!live || preview.on || login.open || login.sending);
	const othersOn = (account: QuotaAccount) => accounts.some((other) => other !== account && other.state?.kind !== 'disabled');
</script>

<section class="group" data-codex-settings>
	<header>
		<h2>Codex 帳號設定</h2>
	</header>
	<!-- Kept on this host, not in CPA: shown and usable whatever the accounts' reading says. -->
	<CodexUseSwitches />
	{#if group}
		<p class="hint" id="codex-reserve-hint">保留：每週額度剩這個 % 以下就停用，重置後自動恢復；留空不保留。</p>
		{#if !group.ok}
			<p class="failed" role="status">⚠ 讀不到 CPA（{group.reason}），現在不能調整{accounts.length ? '；以下是上次讀到的設定' : ''}</p>
		{:else if !accounts.length}
			<p class="none">沒有可調整的帳號</p>
		{/if}
		{#if accounts.length}
		<ul class="rows">
			{#each accounts as account (account.resetKey)}
				<li class="row">
					<p class="who">
						<span class="email" title={account.email}>{account.email}</span>
						{#if account.reserve?.held}
							<span class="tag held">⊘ 保留中</span>
						{:else if account.reserve?.exception}
							<span class="tag exception" title="保留中被手動打開，每週額度重置前不再自動停用">本週例外</span>
						{/if}
						{#if loginKey !== account.resetKey}
							<button type="button" class="again" class:primary={account.signIn} data-login-again disabled={shut} onclick={() => onLogin(account.resetKey!)}>重新登入</button>
						{/if}
					</p>
					<CodexAccountControls {account} {live} {now} othersOn={othersOn(account)} />
					{#if account.reserve?.problem}
						<p class="reserve-problem">⚠ {account.reserve.problem}</p>
					{/if}
					{#if loginKey === account.resetKey}<CodexLogin state={login} {now} onNew={() => onLogin(null)} />{/if}
				</li>
			{/each}
		</ul>
		{/if}
		{#if login.login && !loginInRow}
			<div class="row"><CodexLogin state={login} {now} onNew={() => onLogin(null)} /></div>
		{:else}
			<div class="new">
				<button type="button" data-login-new disabled={shut} onclick={() => onLogin(null)}>登入新帳號</button>
				<PreviewLock />
			</div>
		{/if}
		{#if login.problem && !login.login}<p class="failed" role="alert">⚠ {login.problem}</p>{/if}
	{/if}
</section>

<style>
	/* Set apart from the usage above it, as the reset credits are. */
	.group {
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
		min-width: 0;
		padding-top: 0.8rem;
		border-top: 1px solid var(--line);
	}
	header {
		display: flex;
		align-items: baseline;
	}
	h2 {
		margin: 0;
		font-size: max(0.95rem, var(--min-font, 0px));
	}
	.hint,
	.none,
	.failed {
		margin: 0;
		font-size: max(1rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	.hint,
	.none {
		color: var(--muted);
	}
	.failed {
		color: var(--warn);
	}
	.rows {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
	}
	.row {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		min-width: 0;
		padding: 0.55rem 0.65rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
	}
	.who {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.2rem 0.5rem;
		margin: 0;
		min-width: 0;
	}
	/* One line: an email too long for the row is cut with an ellipsis (its full text in the title). */
	.email {
		min-width: 0;
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 600;
	}
	/* At the row's right, or on a line of its own when the email leaves no room. */
	.again {
		margin-left: auto;
	}
	.again,
	.new button {
		min-height: 44px;
		font-size: max(1rem, var(--min-font, 0px));
		white-space: nowrap;
	}
	/* The row's own frame is enough around the panel. */
	.row > :global(.login:only-child) {
		padding-top: 0;
		border-top: 0;
	}
	.tag {
		font-size: max(1rem, var(--min-font, 0px));
		white-space: nowrap;
	}
	.held {
		color: var(--warn);
	}
	.exception {
		color: var(--muted);
		cursor: help;
	}
	.reserve-problem {
		margin: 0;
		color: var(--warn);
		font-size: max(1rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
</style>
