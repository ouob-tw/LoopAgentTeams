<script lang="ts">
	// The command line's permission menu for an agent or controller.
	// The server reads Claude's screen, Codex's transcript and agy's status-line record.
	import { agentControl } from '#lib/board/agent-control.svelte.ts';
	import { AGENT_BUSY_REASON, AGENT_SWITCH_UNFINISHED_TEXT, restartActivityText } from '#lib/board/models.ts';
	import {
		AGY_MODE_LABEL,
		AGY_SKIP,
		AGY_SKIP_ON_NOTE,
		permissionKey,
		CLAUDE_MODE_LABEL,
		CODEX_MODE_LABEL,
		PERMISSION_HCOM_UNKNOWN_REASON,
		PERMISSION_NOT_LINKED_REASON,
		PERMISSION_NO_HOOKS_REASON,
		PERMISSION_PAUSED_REASON,
		type ClaudeScreenMode,
		type CodexMode
	} from '#lib/board/permissions.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import type { KnownAgent } from '#lib/board/types.ts';

	let { agent }: { agent: KnownAgent } = $props();

	const id = $derived(agent.id);
	const client = $derived(agent.client === 'claude' || agent.client === 'codex' || agent.client === 'agy' ? agent.client : null);
	const key = $derived(client ? permissionKey(client, id) : '');
	const status = $derived(agentControl.permission[key]);
	const sending = $derived(agentControl.permissionSending[key]);

	// Read again for another agent, and whenever its state or its switch moves on; not for each
	// board read that leaves them as they were.
	const watchedState = $derived(`${agent.inHerdr}|${agent.status}|${agent.switch?.state ?? ''}|${agent.agyTerminal ?? ''}|${agent.herdr.pane}`);
	$effect(() => {
		const selected = client;
		const session = id;
		if (!selected || !watchedState.startsWith('true') || (selected === 'agy' && sending)) return;
		const abort = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		async function read() {
			if (!selected || abort.signal.aborted) return;
			await agentControl.loadPermission(selected, session, abort.signal);
			if (selected === 'agy' && !abort.signal.aborted) timer = setTimeout(read, 2_000);
		}
		void read();
		return () => {
			abort.abort();
			clearTimeout(timer);
		};
	});

	const label = (mode: string | null | undefined) =>
		!mode ? null : client === 'agy' ? (AGY_MODE_LABEL[mode as keyof typeof AGY_MODE_LABEL] ?? mode) : client === 'claude' ? (CLAUDE_MODE_LABEL[mode as ClaudeScreenMode] ?? mode) : (CODEX_MODE_LABEL[mode as CodexMode] ?? mode);

	/** Why nothing can be picked now; null when the modes can. */
	const blocked = $derived.by((): string | null => {
		if (agent.restartActivity) return restartActivityText(agent.restartActivity);
		if (agent.switch) return AGENT_SWITCH_UNFINISHED_TEXT;
		if (!agent.inHerdr) return 'Herdr 的清單上已經沒有這個 Agent，不能切換權限';
		if (client === 'codex') {
			if (agent.hcom === 'none') return PERMISSION_NOT_LINKED_REASON;
			if (agent.hcom === 'paused') return agent.noHooks ? PERMISSION_NO_HOOKS_REASON : PERMISSION_PAUSED_REASON;
			if (agent.hcom === 'unknown') return PERMISSION_HCOM_UNKNOWN_REASON;
			if (agent.status !== 'idle') return AGENT_BUSY_REASON;
		}
		if (client === 'agy' && sending) return '切換中…';
		if (!status) return '讀取中…';
		if (status.blocked) return status.blocked;
		if (client !== 'codex' && status.reason) return status.reason;
		if (sending) return '切換中…';
		return null;
	});

	// An agy with its approvals off does not ask in any mode, so that is what is ticked, not the mode.
	const skips = $derived(client === 'agy' && status?.skip === true);
	const isOn = (mode: string) => (skips ? mode === AGY_SKIP : mode === status?.current);

	async function pick(mode: string) {
		if (!client || blocked || mode === status?.current || isOn(mode)) return;
		const { id: target, name } = agent;
		const result = await agentControl.switchPermission(client, target, mode);
		const done =
			mode === AGY_SKIP
				? result.restarted ? `已重新啟動 ${name}，現在是 bypass permissions。` : `${name} 已經是 bypass permissions。`
				: client === 'codex'
				? `已切換 ${name} 的權限，等它接回並跑完確認的一回合。`
				: result.restarted
					? `已重新啟動 ${name} 並加上 ${label(mode)}，等它接回。`
					: `已把 ${name} 切換為 ${label(mode)}。`;
		toasts.show(result.ok ? 'ok' : 'failed', result.ok ? `${done}${result.reason ?? ''}` : (result.reason ?? '切換失敗'));
	}
</script>

{#if client}
	<section class="permission" class:agy={client === 'agy'} aria-label="權限">
		<h3>權限{#if status?.reason && client === 'codex' && !blocked}<small>（{status.reason}）</small>{/if}</h3>
		{#if client === 'agy' && status && typeof status.skip !== 'boolean'}<p class="note">無法判斷是否為 bypass permissions</p>{/if}
		{#if client === 'agy' && status?.current && !status.modes.some((mode) => mode.id === status.current)}<p class="note">目前模式：{label(status.current)}</p>{/if}
		<div class="modes">
			{#each status?.modes ?? [] as mode (mode.id)}
				<button
					type="button"
					data-mode={mode.id}
					aria-current={isOn(mode.id)}
					aria-disabled={!!blocked || !!mode.reason}
					title={mode.reason ?? mode.restart ?? mode.label}
					onclick={() => !mode.reason && pick(mode.id)}
				>
					{mode.label}{#if mode.reason}<small>不能選</small>{:else if mode.restart}<small>會重開</small>{:else if skips && mode.id === status?.current}<small>目前模式</small>{/if}
				</button>
			{/each}
		</div>
		{#if blocked}<p class="note blocked" role={client === 'agy' ? 'status' : undefined}>{blocked}</p>
		{:else if status?.lastSwitch}<p class="note" role="status">{status.lastSwitch}</p>{/if}
		{#if skips}<p class="note">{AGY_SKIP_ON_NOTE}</p>{/if}
		{#each status?.modes.filter((mode) => mode.reason || mode.restart) ?? [] as mode (mode.id)}
			<p class="note">{mode.reason ?? mode.restart}</p>
		{/each}
	</section>
{/if}

<style>
	.permission {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		width: 100%;
	}
	h3 {
		margin: 0;
		font-size: max(0.8rem, var(--min-font, 0px));
		font-weight: normal;
		color: var(--muted);
	}
	.modes {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
	}
	.modes button {
		display: flex;
		gap: 0.5rem;
		align-items: baseline;
		padding: 0.4rem 0.6rem;
		font-size: max(0.85rem, var(--min-font, 0px));
		text-align: left;
	}
	.agy .modes button {
		min-height: 44px;
		font-size: max(1rem, var(--min-font, 0px));
	}
	.agy h3, .agy .note {
		font-size: max(1rem, var(--min-font, 0px));
	}
	.modes button[aria-current='true'] {
		border: 2px solid var(--text);
		font-weight: 700;
	}
	.modes button[aria-current='true']::before {
		content: '✓';
	}
	.modes small {
		margin-left: auto;
		font-size: max(0.75rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.modes button[aria-disabled='true'] {
		opacity: var(--disabled-opacity);
		cursor: not-allowed;
	}
	/* Without translucency a mode that cannot be picked is grey and struck through, like a disabled
	   button there; the current one stays readable. */
	:root[data-theme='light'] .modes button[aria-disabled='true']:not([aria-current='true']) {
		color: var(--muted);
		text-decoration: line-through;
	}
	.note {
		margin: 0;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.note.blocked {
		color: var(--text);
	}
</style>
