<script lang="ts">
	import { preview, PREVIEW_NOTE } from '#lib/board/preview.ts';
	// The message box under a resident agent's conversation (#1034), in the place of the command line:
	// what is sent goes to the owner's own conversation. In another person's conversation, or where
	// nothing may be sent, a short reason stands in its place.
	import ArrowUp from '@lucide/svelte/icons/arrow-up';
	import Lock from '@lucide/svelte/icons/lock';
	import { enterMakesNewline } from '#lib/board/messaging.svelte.ts';
	import { residentTalk } from '#lib/board/resident-talk.svelte.ts';
	import type { ResidentView } from '#lib/board/residents.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { TEST_DEVICE_DENIED } from '#lib/board/test-device.ts';
	import MessageBox from './MessageBox.svelte';
	import SendButton from './SendButton.svelte';

	let { view, away }: { view: ResidentView; /** Out of the way of what is typed elsewhere. */ away: boolean } = $props();

	const box = $derived(residentTalk.box(view.id));
	const shown = $derived(residentTalk.shown);
	const blocked = $derived(!view.sends ? '此 Agent 不接受從看板傳話' : shown && !shown.own ? '他人的對話只能查看，傳話請切回你的對話' : testDevice.view ? TEST_DEVICE_DENIED : preview.on ? PREVIEW_NOTE : null);
	let sendWidth = $state(0);
</script>

{#snippet sendIcon()}<ArrowUp size="1.2em" />{/snippet}

<form
	class="line"
	class:away
	data-resident-line={view.id}
	onsubmit={(event) => {
		event.preventDefault();
		void box.send();
	}}
>
	{#if blocked}
		<p class="blocked" data-blocked><Lock size="1em" aria-hidden="true" />{blocked}</p>
	{:else}
		{#if box.note}
			<p class={box.note.failed ? 'failed' : 'held'} role={box.note.failed ? 'alert' : 'status'} data-note={box.note.failed ? 'failed' : 'held'}><span aria-hidden="true">{box.note.failed ? '✕' : '‖'}</span> {box.note.text}</p>
		{/if}
		<div class="box" style:--send-w="{sendWidth}px">
			<MessageBox
				bind:value={() => box.text, (value) => box.write(value)}
				label="傳話給 {view.name}"
				placeholder="傳話給 {view.name}・{enterMakesNewline.current ? 'Enter 換行・按鈕送出' : 'Enter 送出・Shift+Enter 換行'}"
				onsend={() => void box.send()}
			/>
			<span class="send-slot" bind:clientWidth={sendWidth}>
				<SendButton class="send" label="送出" icon={sendIcon} sending={box.sending} sent={box.sent} disabled={!box.text.trim()} />
			</span>
		</div>
	{/if}
</form>

<style>
	.line {
		--line-h: calc(1.5 * max(1rem, var(--min-font, 0px)) + 1rem + 2px);
		padding: 0.6rem 1rem;
		background: var(--surface);
		border-top: 1px solid var(--line);
	}
	.line.away {
		display: none;
	}
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.failed,
	.held {
		margin-bottom: 0.4rem;
	}
	.failed {
		color: var(--danger);
	}
	.held {
		color: var(--warn);
	}
	/* As tall as the box it stands for, so switching conversations moves nothing. */
	.blocked {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		min-height: var(--line-h);
		color: var(--muted);
	}
	.blocked > :global(svg) {
		flex: none;
	}
	/* The send button sits in the box at its right end, as in the command line. */
	.box {
		position: relative;
	}
	.box :global(textarea) {
		padding-right: calc(var(--send-w, 0px) + 0.6rem + 4px);
	}
	.send-slot {
		position: absolute;
		top: calc(var(--line-h) / 2);
		right: 4px;
		transform: translateY(-50%);
	}
	.box :global(.send.square) {
		width: calc(var(--line-h) - 8px);
		height: calc(var(--line-h) - 8px);
		border-radius: calc(var(--radius) - 2px);
	}
	@media (max-width: 760px) {
		.line {
			padding: 0.5rem 0.6rem calc(0.5rem + env(safe-area-inset-bottom, 0px));
			pointer-events: auto;
		}
		/* As large as a finger needs. */
		.box :global(textarea) {
			min-height: 44px;
		}
		.line {
			--line-h: max(44px, calc(1.5 * max(1rem, var(--min-font, 0px)) + 1rem + 2px));
		}
		.box :global(.send.square) {
			width: 44px;
			height: 44px;
		}
		.send-slot {
			right: 0;
		}
	}
</style>
