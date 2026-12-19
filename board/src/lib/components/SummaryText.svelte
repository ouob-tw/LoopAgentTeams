<script lang="ts">
	// A report summary: text, with its Markdown links to web addresses as links in a new tab,
	// and the ticket numbers of the project in `folder`, when given.
	import { issueTrackers } from '#lib/board/issue-trackers.svelte.ts';
	import { summaryParts } from '#lib/board/summary-links.ts';

	let { text, folder = null }: { text: string; folder?: string | null } = $props();
	$effect(() => void issueTrackers.load(folder));
</script>

{#each summaryParts(text, issueTrackers.get(folder)) as part, index (index)}{#if part.href}<a href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a>{:else}{part.text}{/if}{/each}

<style>
	a {
		color: var(--accent);
		text-decoration: underline;
	}
</style>
