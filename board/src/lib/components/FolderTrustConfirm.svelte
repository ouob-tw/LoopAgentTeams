<script lang="ts">
	// A folder-trust question the board raised before a launch (#775): the folder holds settings the
	// board will not trust on its own (hooks, MCP servers, pre-approved tools, ...). 信任並啟動 saves
	// the folder as trusted and starts the agent; 取消啟動 leaves the folder untrusted and starts
	// nothing. A sheet from the bottom on a phone, a centred card on a wide screen; it stays until
	// answered (the launch times out on its own and the card then goes away).
	import ShieldAlert from '@lucide/svelte/icons/shield-alert';
	import { request } from '#lib/board/api.ts';
	import { clientName } from '#lib/board/automation.ts';
	import type { TrustAnswer, TrustConfirmation } from '#lib/board/trust-confirm.ts';

	let { waiting }: { waiting: TrustConfirmation[] } = $props();

	/** The question answered here and the failure to tell, if any. */
	let busy = $state<string | null>(null);
	/** Questions answered here: their buttons stay off until the card goes away on the board's event. */
	let answered = $state<string[]>([]);
	let failure = $state<{ id: string; text: string } | null>(null);
	// One at a time, the oldest first; the count says how many more wait.
	const current = $derived(waiting[0] ?? null);

	async function answer(item: TrustConfirmation, choice: TrustAnswer) {
		busy = item.id;
		failure = null;
		const result = await request('/api/folder-trust', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: item.id, answer: choice }) });
		busy = null;
		if (result.ok || result.unpaired) {
			answered = [...answered, item.id];
			return;
		}
		failure = { id: item.id, text: result.kind === 'network' ? '看板沒有回應，請確認連線後再試一次。' : result.status === 404 ? '這個詢問已經結束（已回答，或等太久被取消）。' : '送出失敗，請再試一次。' };
	}
</script>

{#if current}
	<div class="backdrop">
		<div class="confirm" role="alertdialog" aria-labelledby="trust-title" data-trust-confirm={current.id} data-client={current.client}>
			<h2 id="trust-title"><ShieldAlert size="1.1em" aria-hidden="true" />要先請你確認，才能啟動 {clientName(current.client)}</h2>
			<p>
				這個資料夾裡有額外的設定，{clientName(current.client)} 啟動時會照著做。確認前看板沒有信任它，也沒有啟動 Agent。
			</p>
			<p class="folder mono" data-folder>{current.folder}</p>
			<ul>
				{#each current.extras as extra}
					<li data-extra><b>{extra.kind}</b><span class="mono">{extra.shown ?? extra.file}</span></li>
				{/each}
			</ul>
			<p class="note">「信任並啟動」會把這個資料夾記為已信任再啟動。「取消啟動」不會信任它，也不會啟動。一直沒回應會當作取消。</p>
			{#if waiting.length > 1}<p class="note" data-more>還有 {waiting.length - 1} 個資料夾在等你確認。</p>{/if}
			{#if failure && failure.id === current.id}<p class="failure" role="status">{failure.text}</p>{/if}
			<div class="actions">
				<button type="button" class="primary" disabled={busy === current.id || answered.includes(current.id)} onclick={() => answer(current, 'trust')}>信任並啟動</button>
				<button type="button" disabled={busy === current.id || answered.includes(current.id)} onclick={() => answer(current, 'cancel')}>取消啟動</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.backdrop {
		position: fixed;
		inset: 0;
		z-index: 60;
		display: flex;
		align-items: flex-end;
		justify-content: center;
		background: color-mix(in srgb, var(--bg) 60%, transparent);
	}
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		box-sizing: border-box;
		width: 100%;
		max-height: 90dvh;
		overflow-y: auto;
		padding: 1rem;
		border: 2px solid var(--warn);
		border-radius: var(--radius) var(--radius) 0 0;
		background: var(--surface);
		color: var(--text);
		line-height: 1.6;
		overflow-wrap: anywhere;
	}
	h2 {
		display: flex;
		align-items: flex-start;
		gap: 0.4rem;
		margin: 0;
		font-size: 1rem;
	}
	h2 :global(svg) {
		flex: none;
		margin-top: 0.25em;
		color: var(--warn);
	}
	p {
		margin: 0;
	}
	ul {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	li {
		display: flex;
		flex-direction: column;
		padding-top: 0.4rem;
		border-top: 1px solid var(--line);
	}
	.mono {
		font-family: var(--mono);
	}
	.note {
		color: var(--muted);
	}
	.failure {
		color: var(--danger);
		font-weight: 700;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.actions button {
		flex: 1 1 10rem;
		min-height: 48px;
	}
	.actions button.primary {
		font-weight: 700;
	}
	@media (min-width: 761px) {
		.backdrop {
			align-items: center;
		}
		.confirm {
			width: min(36rem, calc(100vw - 2rem));
			border-radius: var(--radius);
		}
	}
</style>
