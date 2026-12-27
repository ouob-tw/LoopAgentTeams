<script lang="ts">
	// The 語音 tab: the conversation with the board's one voice assistant (Spec #1119), the same on
	// every controller's and agent's page. The page that began the call controls it; another shows
	// what is said and may begin a call of its own, which ends that one. Nothing here holds the call
	// (voice-call.svelte.ts does), so it goes on while the panel is hidden or drawn again.
	import CircleAlert from '@lucide/svelte/icons/circle-alert';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import { tick, untrack } from 'svelte';
	import { voiceCall } from '#lib/board/voice-call.svelte.ts';
	import VoiceWave from './VoiceWave.svelte';

	let { active }: { /** Its tab is the one shown. */ active: boolean } = $props();

	const lines = $derived(voiceCall.view.lines);
	const trouble = $derived(voiceCall.trouble);

	// The newest line in view, unless the user scrolled up to read.
	let end = $state<HTMLElement>();
	let following = true;
	$effect(() => {
		if (!end) return;
		const observer = new IntersectionObserver(([entry]) => (following = entry.isIntersecting), { rootMargin: '0px 0px 160px 0px' });
		observer.observe(end);
		return () => observer.disconnect();
	});
	$effect(() => {
		void lines;
		if (!active) return;
		untrack(() => {
			if (following && voiceCall.live) void tick().then(() => end?.scrollIntoView({ block: 'end' }));
		});
	});
</script>

<section class="voice" aria-label="語音助理">
	{#if lines.length}
		<div class="lines" role="log" aria-label="語音對話">
			{#each lines as line (line.id)}
				{#if line.kind === 'user' || line.kind === 'assistant'}
					<p class={line.kind}><span class="visually-hidden">{line.kind === 'user' ? '你：' : '助理：'}</span>{line.text}</p>
				{:else if line.kind === 'read'}
					<p class="look"><LoaderCircle size="1.1em" class="spin" aria-hidden="true" />{line.text}…</p>
				{:else}
					<p class="failed"><CircleAlert size="1.1em" aria-hidden="true" /><span>{line.kind === 'read-failed' ? `讀取失敗：${line.reason}` : line.text}</span></p>
				{/if}
			{/each}
		</div>
	{/if}

	{#if voiceCall.live}
		{#if trouble}
			<!-- Another device has the call now. -->
			<p class="failed taken" role="alert"><CircleAlert size="1.1em" aria-hidden="true" /><span>{trouble.reason}</span></p>
		{/if}
		<div class="controls" class:bare={!lines.length && !trouble} data-phase={voiceCall.view.phase}>
			<VoiceWave />
			<span class="status" role="status">{voiceCall.status}</span>
			{#if voiceCall.mine}
				<button type="button" data-action="mute" onclick={() => voiceCall.toggleMute()}>{voiceCall.muted ? '取消靜音' : '靜音'}</button>
				<button type="button" data-action="end" onclick={() => voiceCall.end()}>結束</button>
			{:else}
				<button type="button" class="primary" data-action="start" title="會結束另一台裝置上的通話" onclick={() => void voiceCall.start()}>開始說話</button>
			{/if}
		</div>
	{:else}
		<div class="controls idle" class:first={!lines.length}>
			{#if trouble}
				<p class="failed" role="alert"><CircleAlert size="1.1em" aria-hidden="true" /><span>{#if trouble.lost}<b>已斷線</b>　{/if}{trouble.reason}</span></p>
			{:else if !lines.length}
				<p>可以問進度、待答題，或某個主控在做什麼。</p>
			{/if}
			<button type="button" class="primary" data-action="start" onclick={() => void voiceCall.start()}>{trouble?.lost ? '重新連線' : '開始說話'}</button>
		</div>
	{/if}
	<div class="end" bind:this={end}></div>
</section>

<style>
	.voice {
		display: flex;
		flex-direction: column;
		padding-top: 0.6rem;
		font-size: max(1rem, var(--min-font, 0px));
		line-height: 1.6;
	}
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.lines {
		display: flex;
		flex-direction: column;
		gap: 0.7rem;
		padding-bottom: 0.8rem;
	}
	.lines > p {
		max-width: 88%;
	}
	.user {
		align-self: flex-end;
		padding: 0.4rem 0.7rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
	}
	.look,
	.failed {
		display: flex;
		align-items: flex-start;
		gap: 0.4rem;
	}
	.look {
		color: var(--muted);
	}
	.failed {
		color: var(--danger);
	}
	.taken {
		padding-bottom: 0.6rem;
	}
	.look :global(svg),
	.failed :global(svg) {
		flex: none;
		margin-top: 0.25em;
	}
	.look :global(.spin) {
		animation: turn 1s linear infinite;
	}
	@keyframes turn {
		to {
			transform: rotate(360deg);
		}
	}
	/* The call's row stays in view under a long conversation, above the command line. */
	.controls {
		position: sticky;
		bottom: 0;
		display: flex;
		align-items: center;
		gap: 0.6rem;
		padding: 0.5rem 0;
		border-top: 1px solid var(--line);
		background: var(--bg);
	}
	.controls.bare {
		border-top: 0;
	}
	.controls.idle {
		flex-wrap: wrap;
		justify-content: space-between;
	}
	.controls.first {
		position: static;
		flex-direction: column;
		justify-content: center;
		gap: 0.8rem;
		padding: 2rem 0;
		border-top: 0;
		text-align: center;
	}
	.controls.first .failed {
		text-align: left;
	}
	.status {
		flex: 1;
		min-width: 0;
		font-weight: 700;
	}
	button {
		flex: none;
		min-width: 44px;
		min-height: 44px;
	}
	.visually-hidden {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.end {
		height: 1px;
	}
	@media (max-width: 760px) {
		/* The page scrolls there, under the fixed command line. */
		.controls {
			bottom: var(--dock-h, 0px);
		}
		.end {
			scroll-margin-bottom: var(--dock-h, 0px);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.look :global(.spin) {
			animation: none;
		}
	}
</style>
