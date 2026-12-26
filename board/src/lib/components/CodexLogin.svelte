<script lang="ts">
	// The panel of the one Codex login under way or just ended (ouob-tw/LoopAgentTeams-work#1109), in
	// 「Codex 帳號設定」: in the row of the account logged in again, or by 「登入新帳號」. OpenAI sends the
	// browser to a page on the user's own device where nothing answers, so the panel says that page is
	// meant to fail and takes its address. Every end can be started again or cleared; when another
	// account signed in than the one asked for, a fresh login can add it as a new one (D224).
	import ExternalLink from '@lucide/svelte/icons/external-link';
	import { CALLBACK_ADDRESS, loginDoneText, loginFailedText } from '#lib/board/codex-login.ts';
	import type { CodexLoginState } from '#lib/board/codex-login.svelte.ts';
	import { clockText } from '#lib/board/quota.ts';

	let { state: codex, now, onNew }: { state: CodexLoginState; now: number; /** Starts a login for a new account, whose panel is elsewhere. */ onNew: () => void } = $props();

	const login = $derived(codex.login);
	let pasted = $state('');
	const id = $derived(login?.id);
	// Another login's address is of no use to this one. By the id alone: every poll brings a new view of
	// the same login, which must leave what is typed.
	$effect(() => {
		void id;
		pasted = '';
	});

	function submit(event: Event) {
		event.preventDefault();
		if (pasted.trim()) void codex.submit(pasted);
	}
</script>

{#snippet address()}
	<form onsubmit={submit}>
		<label for="codex-login-address">登入後出現打不開的頁面是正常的，請複製該頁的完整網址貼到這裡。</label>
		<textarea
			id="codex-login-address"
			rows="3"
			placeholder="{CALLBACK_ADDRESS}?code=…"
			autocomplete="off"
			autocapitalize="off"
			spellcheck="false"
			bind:value={pasted}
			aria-invalid={codex.problem ? 'true' : undefined}
			aria-describedby={codex.problem ? 'codex-login-problem' : undefined}
			onkeydown={(event) => {
				if (event.key === 'Enter' && !event.isComposing) submit(event);
			}}></textarea>
		{#if codex.problem}<p class="problem" id="codex-login-problem" role="alert">⚠ {codex.problem}</p>{/if}
		<div class="actions">
			<button type="submit" class="primary" disabled={codex.sending || !pasted.trim()}>完成登入</button>
			<button type="button" disabled={codex.sending} onclick={codex.cancel}>取消</button>
		</div>
	</form>
{/snippet}

{#if login}
	<div class="login" data-codex-login={login.phase} role="group" aria-label="登入 Codex 帳號" tabindex="-1">
		{#if !login.target}<p class="title">登入新帳號</p>{/if}
		{#if login.phase === 'waiting'}
			<ol>
				<li>
					<a class="go" href={login.url} target="_blank" rel="noopener noreferrer">開啟 OpenAI 登入<ExternalLink size="1em" aria-hidden="true" /></a>
				</li>
				<li>
					{@render address()}
				</li>
			</ol>
			<p class="until">請在 {clockText(login.expiresAt!, now)} 前完成</p>
		{:else if login.phase === 'done'}
			<p class="done" role="status"><span aria-hidden="true">✓</span> {loginDoneText(login.result!)}</p>
			<div class="actions"><button type="button" disabled={codex.sending} onclick={codex.cancel}>關閉</button></div>
		{:else if login.phase === 'failed'}
			<p class="failed" role="alert"><span aria-hidden="true">✕</span> {loginFailedText(login)}</p>
			{#if codex.problem}<p class="problem" role="alert">⚠ {codex.problem}</p>{/if}
			<div class="actions">
				<button type="button" class="primary" disabled={codex.sending} onclick={codex.restart}>{login.mismatch ? '重試' : '重新開始'}</button>
				{#if login.mismatch}<button type="button" disabled={codex.sending} onclick={() => onNew()}>當成新帳號登入</button>{/if}
				<button type="button" disabled={codex.sending} onclick={codex.cancel}>關閉</button>
			</div>
		{:else}
			<p class="busy" role="status"><span class="spinner" aria-hidden="true"></span>{login.phase === 'starting' ? '正在取得登入網址…' : '正在確認登入…'}</p>
			{#if login.phase === 'checking'}
				{#if login.note}<p class="problem" role="status">⚠ {login.note}</p>{/if}
				{#if login.again}
					{@render address()}
				{:else}
					{#if codex.problem}<p class="problem" role="alert">⚠ {codex.problem}</p>{/if}
					<div class="actions"><button type="button" disabled={codex.sending} onclick={codex.cancel}>取消</button></div>
				{/if}
			{/if}
		{/if}
	</div>
{/if}

<style>
	.login {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		min-width: 0;
		padding-top: 0.6rem;
		border-top: 1px solid var(--line);
		font-size: max(1rem, var(--min-font, 0px));
		line-height: 1.6;
		scroll-margin: 1rem;
	}
	.login:focus {
		outline: none;
	}
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.title {
		font-weight: 700;
	}
	ol {
		display: flex;
		flex-direction: column;
		gap: 0.8rem;
		margin: 0;
		padding-left: 1.4em;
	}
	li {
		min-width: 0;
	}
	form {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.go {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		min-height: 44px;
		padding: 0.3rem 0.8rem;
		border: 1px solid var(--accent);
		border-radius: var(--radius);
		color: var(--accent);
		font-weight: 700;
		text-decoration: none;
		vertical-align: middle;
	}
	textarea {
		box-sizing: border-box;
		width: 100%;
		min-width: 0;
		font-size: inherit;
		overflow-wrap: anywhere;
		resize: vertical;
	}
	textarea[aria-invalid='true'] {
		border-color: var(--warn);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	button {
		min-width: 44px;
		min-height: 44px;
		font-size: inherit;
	}
	.until {
		color: var(--muted);
	}
	.problem {
		color: var(--warn);
	}
	.failed {
		color: var(--danger);
	}
	.done {
		color: var(--ok);
	}
	.busy {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		color: var(--muted);
	}
	.spinner {
		box-sizing: border-box;
		flex: none;
		width: 1.1rem;
		height: 1.1rem;
		border: 2px solid currentColor;
		border-right-color: transparent;
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.spinner {
			animation: none;
		}
	}
</style>
