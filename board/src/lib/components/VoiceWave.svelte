<script lang="ts">
	// The wave of a call with the voice assistant, beside the 語音 tab's name on every page while a
	// call is on and in the call's own row. It rises with the voice heard: the user's or the
	// assistant's, and not at all while muted or while the board is read or worked on.
	import { voiceCall } from '#lib/board/voice-call.svelte.ts';
	import { voiceFeed } from '#lib/board/voice-feed.svelte.ts';
	import LevelWave from './LevelWave.svelte';

	let { plain = false }: { /** Decoration beside words that say the same. */ plain?: boolean } = $props();

	const level = $derived(voiceCall.moving && (voiceCall.view.phase === 'listening' || voiceCall.view.phase === 'speaking') ? voiceFeed.level : 0);
</script>

{#if voiceCall.live}
	<LevelWave {level} bars={plain ? 4 : 3} moving={voiceCall.moving} label={plain ? undefined : '通話中'} />
{/if}
