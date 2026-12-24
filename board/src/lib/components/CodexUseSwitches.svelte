<script lang="ts">
	// The two Codex switches at the top of 「Codex 帳號設定」 (ouob-tw/LoopAgentTeams-work#1073): whether
	// new worker agents and new advisor votes may use Codex, for every account alike. Kept in a host
	// file, so they work when CPA cannot be read. A switch that could not be saved goes back to what
	// it was, with why.
	import { onMount } from 'svelte';
	import { request } from '#lib/board/api.ts';
	import { CODEX_USE_KEYS, CODEX_USE_LABELS, type CodexUse } from '#lib/board/codex-use.ts';
	import PreviewLock from './PreviewLock.svelte';

	const PATH = '/api/quota/codex-use';

	let saved = $state.raw<CodexUse | null>(null);
	let sending = $state<{ key: keyof CodexUse; on: boolean } | null>(null);
	let problem = $state<string | null>(null);
	let loading = $state(false);

	const why = (body: unknown): string => {
		const { reason } = (body ?? {}) as { reason?: unknown };
		return typeof reason === 'string' ? reason : '沒有收到看板的回應';
	};

	async function load() {
		loading = true;
		const answer = await request<CodexUse>(PATH);
		if (answer.ok) saved = answer.value;
		problem = answer.ok ? null : `無法讀取開關：${why(answer.body)}`;
		loading = false;
	}
	onMount(load);

	async function toggle(key: keyof CodexUse) {
		if (!saved || sending) return;
		const on = !saved[key];
		sending = { key, on };
		problem = null;
		const answer = await request<CodexUse>(PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [key]: on }) });
		if (answer.ok) saved = answer.value;
		else problem = `「${CODEX_USE_LABELS[key]}」儲存失敗：${why(answer.body)}`;
		sending = null;
	}
</script>

<div class="use" data-codex-use>
	<PreviewLock>
		<div class="switches" role="group" aria-label="可使用 Codex">
			<span class="caption" aria-hidden="true">可使用 Codex</span>
			{#each CODEX_USE_KEYS as key (key)}
				{@const sent = sending?.key === key}
				{@const on = sent ? sending!.on : saved?.[key]}
				<button
					type="button"
					class="switch"
					class:on
					role="switch"
					data-use={key}
					aria-label={CODEX_USE_LABELS[key]}
					aria-checked={on ?? false}
					aria-busy={sent}
					disabled={!saved || (!!sending && !sent)}
					onclick={() => toggle(key)}
				>
					<span class="name">{CODEX_USE_LABELS[key]}</span>
					<span class="track" aria-hidden="true"><span class="knob" class:spinner={sent}></span></span>
					<span class="word" aria-hidden="true">{on === undefined ? '…' : on ? '開' : '關'}</span>
				</button>
			{/each}
		</div>
	</PreviewLock>
	{#if problem}
		<p class="problem" role="alert">✕ {problem}</p>
		{#if !saved}<button type="button" class="retry" disabled={loading} onclick={load}>重試</button>{/if}
	{/if}
</div>

<style>
	.use {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.35rem;
		min-width: 0;
		padding: 0.2rem 0.65rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
		font-size: max(1rem, var(--min-font, 0px));
	}
	/* PreviewLock's fieldset and the row inside take the panel's width. */
	.use > :global(*) {
		align-self: stretch;
	}
	.switches {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0 1.5rem;
	}
	/* On its own line, so the two switches share the next one. */
	.caption {
		flex-basis: 100%;
		padding-top: 0.35rem;
		color: var(--muted);
	}
	button {
		min-height: 44px;
		border-radius: var(--radius);
		font-size: inherit;
	}
	.switch {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0;
		border: 0;
		background: none;
		color: var(--text);
		cursor: pointer;
	}
	.name,
	.word {
		white-space: nowrap;
	}
	/* On is a filled track with the knob on the right, off an outline with the knob on the left, each
	   with its word: told apart without colour. */
	.track {
		box-sizing: border-box;
		position: relative;
		flex: none;
		width: 2.8rem;
		height: 1.6rem;
		border: 2px solid var(--muted);
		border-radius: var(--radius-pill);
	}
	.knob {
		box-sizing: border-box;
		position: absolute;
		top: calc(50% - 0.5rem);
		left: 0.2rem;
		width: 1rem;
		height: 1rem;
		border-radius: 50%;
		background: var(--muted);
	}
	.on .track {
		border-color: var(--ok);
		background: var(--ok);
	}
	.on .knob {
		left: auto;
		right: 0.2rem;
		background: var(--surface);
	}
	.word {
		color: var(--muted);
	}
	.on .word {
		color: var(--ok);
	}
	.switch[aria-busy='true'] {
		cursor: progress;
	}
	.switches .switch:disabled {
		border: 0;
		text-decoration: none;
	}
	.knob.spinner {
		border: 2px solid var(--muted);
		border-right-color: transparent;
		background: none;
		animation: spin 0.8s linear infinite;
	}
	.on .knob.spinner {
		border-color: var(--surface);
		border-right-color: transparent;
		background: none;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	/* Without motion the open ring stays, still unlike the plain knob. */
	@media (prefers-reduced-motion: reduce) {
		.spinner {
			animation: none;
		}
	}
	.problem {
		margin: 0;
		color: var(--danger);
		overflow-wrap: anywhere;
	}
</style>
