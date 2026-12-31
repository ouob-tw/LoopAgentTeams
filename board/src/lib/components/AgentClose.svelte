<script lang="ts">
	// An agent's close, asked for and then confirmed, and beside it the pause of its HCOM link (one
	// linked now) or its resume (one paused), done at once, with an icon that tells what a pause does.
	// One whose process has no hcom hooks gets neither: only a restart links it.
	// An agent with a switch left unfinished is pointed to the command line to continue or give it up.
	// A controller's information page closes its agent this way too.
	import { getContext, type Snippet } from 'svelte';
	import Info from '@lucide/svelte/icons/info';
	import { AGENT_ACTION_LABEL, AGENT_HCOM_UNKNOWN_REASON, AGENT_NO_HOOKS_TEXT, AGENT_PAUSE_POINTS, agentCloseConfirmText } from '#lib/board/agent-actions.ts';
	import { agentClosing, isPausedAgyFallback } from '#lib/board/agent-close.svelte.ts';
	import { agentControl, AGY_CONTROL_WAIT, type AgyControlWait } from '#lib/board/agent-control.svelte.ts';
	import { AGENT_SWITCH_UNFINISHED_TEXT, restartActivityText } from '#lib/board/models.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import type { KnownAgent } from '#lib/board/types.ts';
	import Lock from '@lucide/svelte/icons/lock';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { TEST_DEVICE_NOT_OWNED } from '#lib/board/test-device.ts';

	/** `before` is shown in the button row, left of the close. */
	let { agent, label = '關閉 Agent', before }: { agent: KnownAgent; label?: string; before?: Snippet } = $props();
	const wait = getContext<AgyControlWait>(AGY_CONTROL_WAIT);

	/** Agents whose close confirmation is open. */
	let confirming = $state<Record<string, boolean>>({});
	/** Agents with an action under way: no other is offered until it answers. */
	let busy = $state<Record<string, 'pause' | 'unpause' | 'relink' | undefined>>({});
	const locked = $derived(testDevice.locks(agent.id));
	// The same conditions as the agent list's menu; why not is said by the notes below.
	const closable = $derived(agentClosing.blocked(agent) === null);
	const closing = $derived(agentClosing.closing(agent.id));
	const pausedAgyFallback = $derived(isPausedAgyFallback(agent));

	const linkable = $derived(!agent.noHooks && (agent.hcom === 'linked' || agent.hcom === 'paused'));
	const agyRestart = $derived(agent.client === 'agy' && (agent.hcom === 'none' || agent.hcom === 'paused'));
	const pausePoints = $derived(agent.client === 'agy'
		? [...AGENT_PAUSE_POINTS.slice(0, 3), '原地恢復通訊。agy 自動用新名稱連上時，看板會更新名稱。']
		: AGENT_PAUSE_POINTS);
	// What a pause does shows after a tap on the icon, until a tap on it again or anywhere else; only
	// for the agent it was opened for.
	let infoFor = $state<string | null>(null);
	const pauseInfo = $derived(infoFor === agent.id && linkable);
	let infoButton = $state<HTMLButtonElement>();
	let infoList = $state<HTMLElement>();
	$effect(() => {
		if (!pauseInfo) return;
		const close = (event: Event) => {
			const target = event.target;
			if (!(target instanceof Node && (infoButton?.contains(target) || infoList?.contains(target)))) infoFor = null;
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key === 'Escape') infoFor = null;
		};
		document.addEventListener('pointerdown', close);
		document.addEventListener('keydown', escape);
		return () => {
			document.removeEventListener('pointerdown', close);
			document.removeEventListener('keydown', escape);
		};
	});

	async function close() {
		delete confirming[agent.id];
		await agentClosing.close(agent);
	}

	/** Restart it so it links. It leaves the list meanwhile, so the notice is what shows the result. */
	async function relink() {
		const { id, name, client } = agent;
		busy[id] = 'relink';
		const result = await agentControl.relink(id);
		delete busy[id];
		toasts.show(result.ok ? 'ok' : 'failed', result.ok ? `${name} 已重新啟動並接回 HCOM。` : client === 'agy' && result.unknown ? '重新啟動結果不明。請先到 Herdr 查看。' : (result.reason ?? '重新啟動失敗'));
	}

	/** Pause or resume its HCOM link; a resume answers once it is back, or the wait ran out. */
	async function link(action: 'pause' | 'unpause') {
		const { id, name, client } = agent;
		busy[id] = action;
		const signal = client === 'agy' && action === 'unpause' ? AbortSignal.timeout(wait?.unpause ?? 60_000) : undefined;
		const result = await (action === 'pause' ? agentControl.pause(id, signal) : agentControl.unpause(id, signal));
		delete busy[id];
		const done = action === 'pause' ? `已暫停 ${name} 的 HCOM 通訊。` : `${name} 已恢復 HCOM 通訊。`;
		const label = action === 'pause' ? '暫停' : '恢復';
		toasts.show(result.ok ? 'ok' : 'failed', result.ok ? `${done}${result.reason ?? ''}` : client === 'agy' && result.unknown ? `${label}通訊結果不明。請先到 Herdr 查看。` : (result.reason ?? `${label}通訊失敗`));
	}
</script>

{#snippet closeButton()}
	<button type="button" data-action="close" aria-busy={agent.client === 'agy' ? closing : undefined} disabled={!closable || !!busy[agent.id] || closing} onclick={() => (confirming[agent.id] = true)}>{agent.client === 'agy' && closing ? '關閉中…' : label}</button>
{/snippet}

{#snippet closeConfirmation(text: string)}
	<div class="confirm" role="group" aria-label="確認關閉">
		<p class="warn">{text}</p>
		<div class="actions">
			<button type="button" class="danger" data-action="confirm-close" disabled={!closable} onclick={close}>確認關閉</button>
			<button type="button" onclick={() => delete confirming[agent.id]}>取消</button>
		</div>
	</div>
{/snippet}

{#snippet lockedNote()}
	<p class="note locked" data-note="test-device"><Lock size="1em" aria-hidden="true" />{TEST_DEVICE_NOT_OWNED}</p>
{/snippet}

<section class="controls" aria-label="操作">
	{#if agent.restartActivity}
		<p role="status">{restartActivityText(agent.restartActivity)}</p>
	{:else if agent.pausedUnconfirmed}
		<p class="note">{agent.client === 'agy'
			? '通訊仍暫停。請到 Herdr 確認 agy 的程序，或等正在進行的操作完成後再查看。'
			: '通訊仍暫停。看板目前無法確認原程序是否已結束，請到 Herdr 查看。'}</p>
		{#if pausedAgyFallback && !agent.switch}
			{#if locked}{@render lockedNote()}{/if}
			{#if confirming[agent.id]}
				{@render closeConfirmation('確認 agy 已結束後，清除暫停紀錄並保留原本的 Herdr 窗格？')}
			{:else}
				<div class="actions">{@render closeButton()}</div>
			{/if}
		{/if}
	{:else if !agent.inHerdr}
		<p class="note">這個 Agent 已不在 Herdr 的清單上，因為模型切換未完成而保留在清單上；只能按下方輸入列模型旁的 ⚠ 繼續切換或放棄切換。</p>
	{:else if agent.switch}
		<p class="note">{AGENT_SWITCH_UNFINISHED_TEXT}：按下方輸入列模型旁的 ⚠ 處理。</p>
	{:else}
		{#if locked}
			{@render lockedNote()}
		{:else if !closable}
			<p class="note">{agent.client === 'agy' && agent.hcom === 'unknown' ? '無法確認 agy 的 HCOM 連線。請先到 Herdr 查看。' : AGENT_HCOM_UNKNOWN_REASON}</p>
		{/if}
		{#if agent.noHooks}
			<p class="note" data-note="no-hooks">{AGENT_NO_HOOKS_TEXT}</p>
		{/if}
		{#if confirming[agent.id]}
			{@render closeConfirmation(agentCloseConfirmText(agent))}
		{:else}
			{#if agent.client === 'agy' && agent.hcom === 'paused' && linkable}
				<p class="note">恢復通訊會使用 agy 的一個短回合，視權限模式而定，可能會在終端機詢問許可。重新啟動會接回同一段對話，無需模型回合。</p>
			{/if}
			<div class="actions">
				{@render before?.()}
				{@render closeButton()}
				{#if agent.noHooks || agyRestart || (agent.client === 'agy' && busy[agent.id] === 'relink')}
					<button type="button" data-action="relink" aria-busy={agent.client === 'agy' ? busy[agent.id] === 'relink' : undefined} disabled={(!agyRestart && !closable) || !!busy[agent.id] || closing || (agent.client === 'agy' && locked)} onclick={relink}>{busy[agent.id] === 'relink' && agent.client === 'agy' ? '重新啟動中…' : busy[agent.id] && agent.client !== 'agy' ? '處理中…' : AGENT_ACTION_LABEL.relink}</button>
				{/if}
				{#if linkable}
					{@const action = agent.hcom === 'linked' ? 'pause' : 'unpause'}
					<button type="button" data-action={action} aria-busy={agent.client === 'agy' ? (busy[agent.id] === 'pause' || busy[agent.id] === 'unpause') : undefined} disabled={!!busy[agent.id] || closing || locked} onclick={() => link(action)}
						>{busy[agent.id] && agent.client !== 'agy' ? '處理中…' : busy[agent.id] === 'pause' ? '正在暫停…' : busy[agent.id] === 'unpause' ? '正在恢復…' : action === 'pause' ? '暫停通訊' : '恢復通訊'}</button
					>
					<button
						type="button"
						class="info"
						aria-label="暫停通訊說明"
						aria-expanded={pauseInfo}
						aria-controls="pause-info-{agent.id}"
						bind:this={infoButton}
						onclick={() => (infoFor = pauseInfo ? null : agent.id)}
					>
						<Info size="1.1em" />
					</button>
				{/if}
			</div>
			{#if pauseInfo}
				<ul id="pause-info-{agent.id}" class="pause-info" bind:this={infoList}>
					{#each pausePoints as point (point)}<li>{point}</li>{/each}
				</ul>
			{/if}
		{/if}
	{/if}
</section>

<style>
	.controls {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
	}
	.locked {
		display: flex;
		align-items: center;
		gap: 0.35em;
	}
	.note {
		margin: 0;
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--warn);
	}
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
	}
	.warn {
		margin: 0;
		color: var(--warn);
		overflow-wrap: anywhere;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
	}
	.actions button[aria-busy='true'] {
		text-decoration: none;
	}
	/* The icon alone, its tap target as tall as the buttons beside it. */
	button.info {
		display: inline-flex;
		align-items: center;
		min-width: 44px;
		min-height: 44px;
		justify-content: center;
		padding-inline: 0.5em;
		background: none;
		border: none;
		color: var(--muted);
		cursor: help;
	}
	/* On a phone the row (無人模式, close, pause, the icon) has to stay on one line: tighter buttons. */
	@media (max-width: 480px) {
		.actions {
			gap: 0.3rem;
		}
		.actions > button:not(.info) {
			padding-inline: 0.55rem;
		}
		button.info {
			padding-inline: 0;
		}
	}
	.pause-info {
		margin: 0;
		padding: 0.4rem 0.6rem 0.4rem 1.6rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		font-size: max(0.85rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	button.danger {
		color: var(--danger);
		border-color: var(--danger);
	}

	:global(:root[data-theme='light']) .warn,
	:global(:root[data-theme='light']) .note {
		font-weight: 700;
	}
</style>
