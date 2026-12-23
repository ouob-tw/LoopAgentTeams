<script lang="ts">
	import { onMount } from 'svelte';
	import '../app.css';
	import LeavePrompt from '#lib/components/LeavePrompt.svelte';
	import PreviewBand from '#lib/components/PreviewBand.svelte';
	import { preview } from '#lib/board/preview.ts';
	import { page } from '$app/state';

	let { data, children } = $props();
	// Before any child reads it, on the server and in the page alike; a server is one board or the other.
	// svelte-ignore state_referenced_locally
	preview.on = data.preview !== null;
	// svelte-ignore state_referenced_locally
	preview.commit = data.preview?.commit ?? '';
	// For tests: the page has started and takes taps (the server-drawn page before this ignores them).
	onMount(() => (document.body.dataset.hydrated = ''));
</script>

<!-- The board's own page fills the window and places the mark inside it. -->
{#if data.preview && page.route.id !== '/'}<PreviewBand />{/if}
{@render children()}
<LeavePrompt />
