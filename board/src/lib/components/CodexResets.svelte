<script lang="ts">
	import PreviewLock from './PreviewLock.svelte';
	import { preview } from '#lib/board/preview.ts';
	// The 額度 tab's Codex 重置次數 section, below the quota cards (ouob-tw/LoopAgentTeams-work#822):
	// one card per CPA Codex account with how many reset credits ChatGPT says are left and each
	// redeemable one's name and expiry on Taiwan's clock, soonest first. An account with credits has
	// 兌換: pressed, the card asks first, with the account's current usage and the credit to be used
	// (the soonest to expire); only 確定兌換 sends, and the result stays on the card. The numbers
	// come back with the next quota reading, which the server makes at once after a redeem.
	import {
		expiryText,
		percentText,
		redeemText,
		UNREADABLE_TEXT,
		waiting,
		type QuotaAccount,
		type QuotaGroup,
		type RedeemResult,
		type ResetCredit
	} from '#lib/board/quota.ts';

	let { group, now }: { group: QuotaGroup | undefined; now: number } = $props();

	/** The account asking to confirm, by its reset key, with the credit it offered when 兌換 was
	 *  pressed: that one stays on screen and is the one sent, whatever reads come in meanwhile. */
	let confirming = $state<{ key: string; credit: ResetCredit } | null>(null);
	/** Accounts whose redeem is on its way. */
	let sending = $state<Record<string, true>>({});
	/** The last redeem's result per account. */
	let results = $state<Record<string, RedeemResult>>({});

	async function redeem(resetKey: string, creditKey: string) {
		if (sending[resetKey]) return;
		confirming = null;
		sending[resetKey] = true;
		delete results[resetKey];
		try {
			const response = await fetch('/api/quota/redeem', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ resetKey, creditKey })
			});
			const body = response.ok ? ((await response.json()) as RedeemResult) : null;
			results[resetKey] = body && typeof body.code === 'string' ? body : { code: 'failed', reason: '看板沒有回應' };
		} catch {
			results[resetKey] = { code: 'failed', reason: '看板連不上' };
		} finally {
			delete sending[resetKey];
		}
	}

	/** 確定兌換: the credit the confirmation showed, read when pressed; a second press finds none. */
	function confirmRedeem() {
		if (confirming) void redeem(confirming.key, confirming.credit.key);
	}

	/** The account's current usage as the confirmation shows it: each window's percent left; when
	 *  the latest read failed, the last numbers said to be those. */
	function usageLine(account: QuotaAccount): string {
		const line = account.windows
			.filter((window) => window.used !== null && !waiting(window, now))
			.map((window) => `${window.label} 剩 ${percentText(window.used!)}`)
			.join('・');
		if (!account.unreadable) return line || UNREADABLE_TEXT;
		return line ? `${UNREADABLE_TEXT}（上次讀到：${line}）` : UNREADABLE_TEXT;
	}

	const RESULT_TONE: Record<RedeemResult['code'], 'ok' | 'warn' | 'danger'> = {
		reset: 'ok',
		nothing_to_reset: 'warn',
		no_credit: 'warn',
		already_redeemed: 'warn',
		busy: 'warn',
		gone: 'warn',
		changed: 'warn',
		failed: 'danger'
	};
	const RESULT_MARK = { ok: '✓', warn: '!', danger: '✕' } as const;
</script>

<section class="resets" aria-labelledby="codex-resets-title">
	<header><h2 id="codex-resets-title">Codex 重置次數</h2></header>
	{#if !group}
		<p class="none">讀取中…</p>
	{:else if !group.ok}
		<p class="failed">讀不出重置次數：{group.reason}</p>
	{:else if !group.accounts.length}
		<p class="none">沒有帳號</p>
	{:else}
		<ul class="cards">
			{#each group.accounts as account, index (account.resetKey ?? index)}
				{@const resets = account.resets}
				{@const key = account.resetKey}
				{@const result = key ? results[key] : undefined}
				{@const busy = key ? !!sending[key] : false}
				{@const canRedeem = !!key && resets?.ok === true && resets.count > 0 && resets.credits.length > 0}
				<li class="card" data-reset-account={account.email}>
					<div class="head">
						<span class="email" title={account.email}>{account.email}</span>
						{#if resets?.ok || canRedeem}
							<span class="tail">
								{#if resets?.ok}
									<span class="count" class:zero={resets.count === 0}><b>{resets.count}</b> 次</span>
								{/if}
								{#if canRedeem}
									<button type="button" class="redeem" disabled={busy || preview.on || confirming?.key === key} onclick={() => resets?.ok && (confirming = { key: key!, credit: resets.credits[0] })}>{busy ? '兌換中…' : '兌換'}</button>
									<PreviewLock />
								{/if}
							</span>
						{/if}
					</div>
					{#if !resets}
						<p class="none">讀取中…</p>
					{:else if !resets.ok}
						<p class="none unreadable">⚠ {resets.reason}</p>
					{:else if resets.count === 0 || !resets.credits.length}
						<p class="none">沒有可用的重置次數</p>
					{:else}
						<ol class="credits">
							{#each resets.credits as credit, at (at)}
								<li class="credit" class:next={at === 0}>
									<span class="title" title={credit.title ?? undefined}>{credit.title ?? '重置'}</span>
									<span class="expiry">{expiryText(credit.expiresAt, now)}</span>
								</li>
							{/each}
						</ol>
					{/if}
					{#if canRedeem && confirming?.key === key}
						{@const credit = confirming?.credit}
						<div class="confirm" role="group" aria-label="確認兌換">
							<p class="warning">用掉一次重置，這個帳號的 5 小時與每週額度會歸零，無法復原。</p>
							<dl>
								<dt>目前用量</dt>
								<dd>{usageLine(account)}</dd>
								<dt>會用掉</dt>
								<dd>{credit?.title ?? '重置'}<span class="nowrap">（{expiryText(credit?.expiresAt ?? null, now)}）</span></dd>
							</dl>
							<div class="actions">
								<button type="button" class="primary" onclick={confirmRedeem}>確定兌換</button>
								<button type="button" onclick={() => (confirming = null)}>取消</button>
							</div>
						</div>
					{/if}
					{#if result}
						{@const tone = RESULT_TONE[result.code]}
						<p class="result {tone}" role="status"><span aria-hidden="true">{RESULT_MARK[tone]}</span> {redeemText(result)}</p>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</section>

<style>
	.resets {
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
		font-size: max(1rem, var(--min-font, 0px));
	}
	.cards,
	.credits {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
	}
	.cards {
		gap: 0.45rem;
	}
	.credits {
		gap: 0.2rem;
	}
	.card {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		min-width: 0;
		padding: 0.55rem 0.65rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
	}
	/* Email, count and the button on one line while they fit; when they do not, the count and the
	   button move together to the line below the email. */
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.2rem 0.5rem;
		min-width: 0;
	}
	/* One line: an email too long for the card is cut with an ellipsis (its full text in the title). */
	.email {
		flex: 1 1 auto;
		min-width: 0;
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 700;
	}
	.tail {
		flex: none;
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	.count {
		flex: none;
		white-space: nowrap;
		font-variant-numeric: tabular-nums;
		font-size: max(1rem, var(--min-font, 0px));
	}
	.count b {
		font-size: max(1.1rem, var(--min-font, 0px));
		color: var(--ok);
	}
	.count.zero b {
		color: var(--muted);
	}
	button {
		min-height: 44px;
		min-width: 44px;
		border-radius: var(--radius);
		font-size: max(1rem, var(--min-font, 0px));
	}
	.redeem {
		flex: none;
	}
	.credit {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 0 0.6rem;
		padding: 0.15rem 0;
		font-size: max(1rem, var(--min-font, 0px));
	}
	.title {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		max-width: 100%;
	}
	.credit:not(.next) .title {
		color: var(--muted);
	}
	.expiry {
		white-space: nowrap;
		color: var(--muted);
		font-variant-numeric: tabular-nums;
	}
	.credit.next .expiry {
		color: inherit;
	}
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		padding: 0.5rem 0.6rem;
		border: 1px solid var(--warn);
		border-radius: var(--radius);
	}
	.warning {
		margin: 0;
		color: var(--warn);
		font-size: max(1rem, var(--min-font, 0px));
	}
	dl {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: 0.2rem 0.6rem;
		margin: 0;
		font-size: max(1rem, var(--min-font, 0px));
	}
	dt {
		color: var(--muted);
		white-space: nowrap;
	}
	dd {
		margin: 0;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.nowrap {
		white-space: nowrap;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.none,
	.failed,
	.result {
		margin: 0;
	}
	.none {
		color: var(--muted);
		font-size: max(1rem, var(--min-font, 0px));
	}
	.none.unreadable {
		color: var(--warn);
	}
	.failed {
		color: var(--danger);
		overflow-wrap: anywhere;
	}
	.result {
		font-size: max(1rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	.result.ok {
		color: var(--ok);
	}
	.result.warn {
		color: var(--warn);
	}
	.result.danger {
		color: var(--danger);
	}
</style>
