<script lang="ts">
	// An alert's 打開這次的 Agent 看對話 (#857): the run's task-agent conversation, which opens whether
	// or not the agent is still on Herdr. A run with none keeps the button, turned off, with why.
	let {
		sessionId,
		reason,
		onopenagent
	}: {
		/** The run's task-agent session; undefined when it has none. */
		sessionId: string | undefined;
		/** Why there is none, in one sentence. */
		reason: string;
		onopenagent: (sessionId: string) => void;
	} = $props();

	const id = $props.id();
</script>

{#if sessionId}
	<a class="agent-link" data-agent-link={sessionId} href={`?agent=${encodeURIComponent(sessionId)}`} onclick={(event) => (event.preventDefault(), onopenagent(sessionId))}>打開這次的 Agent 看對話 ›</a>
{:else}
	<div class="none" data-agent-link="none">
		<button type="button" class="agent-link" disabled aria-describedby="{id}-why">打開這次的 Agent 看對話</button>
		<p id="{id}-why" class="why">{reason}</p>
	</div>
{/if}

<style>
	.agent-link {
		align-self: flex-start;
		min-height: 44px;
		display: inline-flex;
		align-items: center;
		color: var(--accent);
		font-weight: 700;
	}
	.none {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		min-width: 0;
	}
	button.agent-link {
		padding: 0;
		border: 0;
		background: none;
		font: inherit;
		font-weight: 700;
	}
	button.agent-link:disabled {
		color: var(--muted);
		cursor: not-allowed;
	}
	/* The light theme frames a disabled button (app.css): room for the label inside the frame. */
	:global(:root[data-theme='light']) button.agent-link:disabled {
		padding: 0 0.6rem;
	}
	.why {
		margin: 0;
		color: var(--muted);
		overflow-wrap: anywhere;
	}
</style>
