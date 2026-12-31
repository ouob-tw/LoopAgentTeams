<script lang="ts">
	// Ending a site lock in two presses: the first shows what is about to go, the second sends it as it
	// was shown, so a lock renewed meanwhile is refused and not lost. It stays mounted without an `end`,
	// to say how the last one went.
	import type { PreauthEditor } from '#lib/board/preauth-editor.svelte.ts';
	import type { LockEnd } from '#lib/board/preauth.ts';

	/** `end`: what a press would do now; null when there is nothing to end. */
	let { editor, end }: { editor: PreauthEditor; end: LockEnd | null } = $props();

	/** As it was when first pressed. */
	let asked = $state.raw<LockEnd | null>(null);
	let sending = $state(false);
	let outcome = $state.raw<{ text: string; ok: boolean; reread: boolean } | null>(null);
	let reading = $state(false);

	async function send() {
		if (!asked || sending) return;
		const { done, unknown } = asked;
		sending = true;
		const result = await editor.changeLock(asked.change);
		sending = false;
		asked = null;
		if (result.state === 'done') outcome = { text: done, ok: true, reread: false };
		else if (result.state === 'refused') outcome = { text: result.reason, ok: false, reread: result.reread };
		else outcome = { text: unknown, ok: false, reread: true };
	}

	async function reread() {
		reading = true;
		if (await editor.opened()) outcome = null;
		reading = false;
	}
</script>

{#if asked}
	<div class="ask" role="group" aria-label={asked.label}>
		{#each asked.what as line}<p>{line}</p>{/each}
		<div class="buttons">
			<button class="go" disabled={sending} aria-busy={sending} onclick={send}>{sending ? asked.doing : asked.confirm}</button>
			<button disabled={sending} onclick={() => (asked = null)}>取消</button>
		</div>
	</div>
{:else if end}
	<button
		class="open"
		onclick={() => {
			outcome = null;
			asked = end;
		}}>{end.label}</button
	>
{/if}
{#if outcome && !(outcome.ok && end)}
	<div class="outcome" class:ok={outcome.ok}>
		<p role={outcome.ok ? 'status' : 'alert'}>{outcome.text}</p>
		{#if outcome.reread}<button disabled={reading} onclick={reread}>重新讀取狀態</button>{/if}
	</div>
{/if}

<style>
	button {
		min-height: 44px;
		font-size: max(1rem, var(--min-font, 0px));
	}
	.open {
		flex: none;
	}
	p {
		margin: 0;
		line-height: 1.6;
		overflow-wrap: anywhere;
	}
	.ask,
	.outcome {
		display: flex;
		flex-basis: 100%;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.4rem;
		min-width: 0;
	}
	.ask {
		padding-left: 0.75rem;
		border-left: 3px solid var(--warn);
	}
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.go {
		border-color: var(--danger);
		color: var(--danger);
		font-weight: 700;
	}
	.outcome {
		color: var(--warn);
	}
	.outcome.ok {
		color: var(--ok);
	}
	.outcome button {
		color: var(--text);
	}
</style>
