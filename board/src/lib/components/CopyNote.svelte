<script lang="ts">
	// What an asking message says above its tag line, on the copy of a question's card shown until its
	// conversation is read: the row Transcript has in the card itself, so the options under it do not
	// move as one is being picked when the card takes the copy's place.
	import { copyNote } from '#lib/board/copy-note.svelte.ts';
	import { renderMarkdown } from '#lib/board/markdown.ts';

	let { note, tracker }: { note: string; tracker: Parameters<typeof renderMarkdown>[1] } = $props();
</script>

<div class="asking-note">
	<button class="fold" aria-expanded={copyNote.open} onclick={() => (copyNote.open = !copyNote.open)}>主控的說明 {copyNote.open ? '▾' : '▸'}</button>
	{#if copyNote.open}
		<div class="note-body"><div class="text md">{@html renderMarkdown(note, tracker)}</div></div>
	{/if}
</div>

<style>
	/* As in Transcript. */
	.asking-note {
		margin: 0 0 0.7rem;
	}
	.note-body {
		margin-top: 0.3rem;
		padding-left: 0.6rem;
		border-left: 2px solid var(--line);
	}
	.text {
		overflow-wrap: anywhere;
	}
	.fold {
		padding: 0.1rem 0;
		border: 0;
		background: none;
		color: var(--muted);
		font: inherit;
		font-size: max(0.8rem, var(--min-font, 0px));
		text-align: left;
		cursor: pointer;
	}
</style>
