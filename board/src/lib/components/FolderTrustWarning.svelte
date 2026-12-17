<script lang="ts">
	// An agent task whose client has not trusted its folder (#703, #775): the board trusts the folder
	// itself right before a run starts, so the client's own question never shows. Only when the
	// folder holds extra settings (hooks, MCP servers, pre-approved tools, ...) does the run wait
	// for the user's answer on the board page. Shown on the form once such a task is saved, and on
	// the task's page until the folder is trusted.
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import { clientName, type AgentClient } from '#lib/board/automation.ts';

	let { client, folder }: { client: AgentClient; folder: string } = $props();
	const name = $derived(clientName(client));
</script>

<section class="trust" role="alert" data-folder-untrusted={client}>
	<b><TriangleAlert size="1.1em" aria-hidden="true" />{name} 還沒信任這個資料夾，執行前看板會先處理</b>
	<p>執行時看板會替你信任 <span class="mono">{folder}</span>，再啟動 {name}。資料夾裡若有 hooks、MCP 伺服器等額外設定，會先在看板頁面問你，你按下「信任並啟動」才會跑；按「取消啟動」這次就不跑。</p>
</section>

<style>
	.trust {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
		padding: 0.5rem 0.8rem;
		border: 2px solid var(--warn);
		border-radius: var(--radius);
		background: var(--surface);
		line-height: 1.6;
		overflow-wrap: anywhere;
	}
	b {
		display: flex;
		align-items: flex-start;
		gap: 0.4rem;
	}
	b :global(svg) {
		flex: none;
		margin-top: 0.25em;
		color: var(--warn);
	}
	p {
		margin: 0;
	}
	.mono {
		font-family: var(--mono);
	}
</style>
