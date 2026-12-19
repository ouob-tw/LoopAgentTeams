<script lang="ts">
	// The page of a conversation an automation run recorded, opened while its agent is neither on
	// Herdr nor in the 已關閉 section (#857): whose it is, the task and run it belongs to, and its
	// history, read-only. Nothing here sends to or works the agent.
	import { getContext } from 'svelte';
	import { lastSegment } from '#lib/board/agents.ts';
	import { clientName, timeFormat, TIME_ZONE } from '#lib/board/automation.ts';
	import { SESSION_ROLE_TEXT, type RecordedSession } from '#lib/board/run-sessions.ts';
	import { OPEN_TASK_CONTEXT } from './EventTaskLink.svelte';
	import StatusMark from './StatusMark.svelte';
	import Transcript from './Transcript.svelte';

	let { session }: { session: RecordedSession } = $props();

	const at = timeFormat(TIME_ZONE);
	const name = $derived(session.agentName ? `@${lastSegment(session.agentName)}` : SESSION_ROLE_TEXT[session.role]);
	const speaker = $derived({ id: session.sessionId, hcomName: session.agentName ?? SESSION_ROLE_TEXT[session.role], lastReportAt: null });
	const openTask = getContext<((id: string) => void) | undefined>(OPEN_TASK_CONTEXT);

	function goTask(event: MouseEvent) {
		// A click that asks for another tab or window stays the browser's.
		if (!openTask || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		openTask(session.taskId);
	}
</script>

<article class="profile" data-recorded-agent={session.sessionId}>
	<header>
		<span class="status"><StatusMark status="closed" decorative />唯讀紀錄</span>
		<h2 title={session.agentName ? `@${session.agentName}` : undefined}>{name}</h2>
		<span class="chip">{clientName(session.client)}</span>
		{#if session.agentName}<span class="tag">{SESSION_ROLE_TEXT[session.role]}</span>{/if}
	</header>
	<dl>
		<dt>自動化任務</dt>
		<dd><a class="task" href="?automation={encodeURIComponent(session.taskId)}" onclick={goTask}>{session.taskName}</a></dd>
		<dt>這次執行</dt>
		<dd><time datetime={new Date(session.startedAt).toISOString()}>{at.full(session.startedAt)}</time> 開始</dd>
		<dt>Session ID</dt>
		<dd class="mono">{session.sessionId}</dd>
	</dl>
</article>

<Transcript controller={speaker} folder={session.folder} feed="agent" />

<style>
	.profile {
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		padding: 0.7rem 0.9rem;
	}
	header {
		display: flex;
		flex-wrap: wrap;
		gap: 0.3rem 0.6rem;
		align-items: center;
	}
	.status {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		padding: 0.1rem 0.5rem;
		border: 1px solid var(--line);
		border-radius: var(--radius-pill);
		font-size: max(0.75rem, var(--min-font, 0px));
		white-space: nowrap;
	}
	h2 {
		margin: 0;
		font-size: max(1.05rem, var(--min-font, 0px));
		overflow-wrap: anywhere;
	}
	.chip {
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
		white-space: nowrap;
	}
	.tag {
		padding: 0 0.4rem;
		border: 1px solid var(--accent);
		border-radius: var(--radius-pill);
		color: var(--accent);
		font-size: max(0.7rem, var(--min-font, 0px));
		white-space: nowrap;
	}
	dl {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: 0.2rem 1rem;
		margin: 0.6rem 0 0;
		font-size: max(0.85rem, var(--min-font, 0px));
	}
	dt {
		color: var(--muted);
	}
	dd {
		margin: 0;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.mono {
		font-family: var(--mono);
	}
	.task {
		color: var(--accent);
	}
	@media (max-width: 760px) {
		.task {
			display: inline-flex;
			align-items: center;
			min-height: 44px;
			margin-block: -0.4rem;
		}
	}
</style>
