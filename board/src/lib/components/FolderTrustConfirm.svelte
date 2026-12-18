<script lang="ts">
	// The folder-trust questions (#775) a page started, shown in place on that page (#941): the
	// new-controller page for a controller launch, a workspace's new-agent form for its plain agent,
	// an automation task's page for its runs. The folder holds settings the board will not trust on
	// its own (hooks, MCP servers, pre-approved tools, ...). 信任並啟動 saves the folder as trusted and
	// starts the agent; 取消啟動 leaves it untrusted and starts nothing. Nothing covers the page; the
	// launch times out on its own and the block then goes away. A test device sees the same, its
	// buttons off, with who can answer instead.
	import Lock from '@lucide/svelte/icons/lock';
	import ShieldAlert from '@lucide/svelte/icons/shield-alert';
	import { request } from '#lib/board/api.ts';
	import { clientName } from '#lib/board/automation.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import type { TrustAnswer, TrustConfirmation } from '#lib/board/trust-confirm.ts';

	let { waiting }: { waiting: TrustConfirmation[] } = $props();

	/** The question being sent, if any. */
	let busy = $state<string | null>(null);
	/** Questions answered here: their buttons stay off until the block goes away on the board's event. */
	let answered = $state<string[]>([]);
	let failure = $state<{ id: string; text: string } | null>(null);
	const testing = $derived(testDevice.view !== null);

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

{#each waiting as item (item.id)}
	{@const off = testing || busy === item.id || answered.includes(item.id)}
	<section class="confirm" aria-labelledby="trust-title-{item.id}" data-trust-confirm={item.id} data-client={item.client}>
		<h2 id="trust-title-{item.id}"><ShieldAlert size="1.1em" aria-hidden="true" />要先請你確認，才能啟動 {clientName(item.client)}</h2>
		<p>這個資料夾裡有額外的設定，{clientName(item.client)} 啟動時會照著做。確認前看板沒有信任它，也沒有啟動 Agent。</p>
		<p class="folder mono" data-folder>{item.folder}</p>
		<ul>
			{#each item.extras as extra}
				<li data-extra><b>{extra.kind}</b><span class="mono">{extra.shown ?? extra.file}</span></li>
			{/each}
		</ul>
		<p class="note">「信任並啟動」會把這個資料夾記為已信任再啟動。「取消啟動」不會信任它，也不會啟動。一直沒回應會當作取消。</p>
		{#if testing}
			<p class="test-denied" data-note="test-device"><Lock size="1em" aria-hidden="true" />測試裝置不能回答，請用你自己的裝置確認。</p>
		{/if}
		{#if failure && failure.id === item.id}<p class="failure" role="status">{failure.text}</p>{/if}
		<div class="actions">
			<button type="button" class="primary" disabled={off} onclick={() => answer(item, 'trust')}>信任並啟動</button>
			<button type="button" disabled={off} onclick={() => answer(item, 'cancel')}>取消啟動</button>
		</div>
	</section>
{/each}

<style>
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		box-sizing: border-box;
		min-width: 0;
		margin-bottom: 1rem;
		padding: 1rem;
		border: 2px solid var(--warn);
		border-radius: var(--radius);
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
	.test-denied {
		display: flex;
		align-items: center;
		gap: 0.35em;
		color: var(--warn);
		font-weight: 700;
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
</style>
