<script module lang="ts">
	/** How a line opens the inbox item the user is to see to, by its key. */
	export const OPEN_ITEM_CONTEXT = 'open-item';
</script>

<script lang="ts">
	// The 語音 tab: the conversation with the board's one voice assistant (Spec #1119), the same on
	// every controller's and agent's page. The page that began the call controls it; another shows
	// what is said and may begin a call of its own, which ends that one. Nothing here holds the call
	// (voice-call.svelte.ts does), so it goes on while the panel is hidden or drawn again.
	import Check from '@lucide/svelte/icons/check';
	import CircleAlert from '@lucide/svelte/icons/circle-alert';
	import CircleHelp from '@lucide/svelte/icons/circle-question-mark';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import Mic from '@lucide/svelte/icons/mic';
	import MicOff from '@lucide/svelte/icons/mic-off';
	import MonitorSmartphone from '@lucide/svelte/icons/monitor-smartphone';
	import Search from '@lucide/svelte/icons/search';
	import Volume2 from '@lucide/svelte/icons/volume-2';
	import WifiOff from '@lucide/svelte/icons/wifi-off';
	import Wrench from '@lucide/svelte/icons/wrench';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import X from '@lucide/svelte/icons/x';
	import { getContext, tick, untrack } from 'svelte';
	import { VOICE_ACTION_TEXT, VOICE_PHASE_TEXT, VOICE_TAKEN_TEXT } from '#lib/board/voice-call.ts';
	import { voiceCall } from '#lib/board/voice-call.svelte.ts';
	import { voiceFeed } from '#lib/board/voice-feed.svelte.ts';
	import { voiceStage } from '#lib/board/voice-stage.svelte.ts';
	import VoiceWave from './VoiceWave.svelte';

	let { active }: { /** Its tab is the one shown. */ active: boolean } = $props();

	const lines = $derived(voiceCall.view.lines);
	const ACTION_ICON = { doing: LoaderCircle, done: Check, partly: TriangleAlert, failed: X, unknown: CircleHelp };
	const openItem = getContext<((key: string) => void) | undefined>(OPEN_ITEM_CONTEXT);
	const trouble = $derived(voiceCall.trouble);

	/** The call's row is on screen, and the conversation fills what is above it. */
	const staged = $derived(active && voiceCall.live);
	$effect(() => {
		if (active) return voiceStage.show();
	});

	/** A try to take another device's call over failed here. */
	const failed = $derived(!voiceCall.mine && trouble && trouble.reason !== VOICE_TAKEN_TEXT ? trouble : null);

	/** This page's call cannot be spoken to yet. */
	const loading = $derived(voiceCall.mine && voiceCall.status === VOICE_PHASE_TEXT.connecting);

	/** How the call stands: its row's word, what there is to know of it, colour and icon. */
	const row = $derived.by(() => {
		// What that call is doing is not heard here.
		if (!voiceCall.mine) return { state: 'elsewhere', title: '另一台裝置通話中', hint: '', Icon: MonitorSmartphone };
		const title = voiceCall.status;
		if (loading) return { state: 'connecting', title, hint: '', Icon: LoaderCircle };
		if (voiceCall.muted) return { state: 'muted', title, hint: '助理聽不到你', Icon: MicOff };
		const { phase } = voiceCall.view;
		if (phase === 'checking') return { state: phase, title, hint: lines.findLast((line) => line.kind === 'read')?.text ?? '', Icon: Search };
		if (phase === 'acting') return { state: phase, title, hint: lines.findLast((line) => line.state === 'doing')?.text ?? '', Icon: Wrench };
		if (phase === 'speaking') return { state: phase, title, hint: '開口就能打斷', Icon: Volume2 };
		return { state: 'listening', title, hint: '直接說就好', Icon: Mic };
	});

	// The newest line in view, unless the user scrolled up to read.
	let talk = $state<HTMLElement>();
	let following = true;
	function read() {
		if (talk) following = talk.scrollHeight - talk.scrollTop - talk.clientHeight < 40;
	}
	const toEnd = () => {
		if (following && talk) talk.scrollTop = talk.scrollHeight;
	};
	$effect(() => {
		void lines;
		void loading;
		if (staged) untrack(() => void tick().then(toEnd));
	});
	// The keyboard or a turned phone changes the height under the same words.
	$effect(() => {
		if (!talk) return;
		const observer = new ResizeObserver(toEnd);
		observer.observe(talk);
		return () => observer.disconnect();
	});
	$effect(() => {
		if (voiceCall.mine) following = true;
	});
	// Back to the ordinary page, at the end of a call: the newest line stays in view, once the
	// command line is back and measured.
	let section = $state<HTMLElement>();
	let wasStaged = false;
	$effect(() => {
		const left = wasStaged && !staged && untrack(() => active);
		wasStaged = staged;
		if (left && following) requestAnimationFrame(() => requestAnimationFrame(() => section?.scrollIntoView({ block: 'end' })));
	});
</script>

<section class="voice" bind:this={section} class:staged aria-label="語音助理">
	<div class="talk" bind:this={talk} onscroll={read}>
		{#if loading}
			<div class="loading">
				{#if voiceFeed.mic}
					<Mic size="3rem" aria-hidden="true" />
					<p role="status">{voiceFeed.mic === 'asking' ? '請按「允許」使用麥克風' : '等待麥克風，如有詢問請按「允許」'}</p>
				{:else}
					<LoaderCircle size="3rem" class="spin" aria-hidden="true" />
					<p>正在接通語音</p>
				{/if}
			</div>
		{:else if lines.length}
			<div class="lines" role="log" aria-label="語音對話">
				{#each lines as line (line.id)}
					{#if line.kind === 'user' || line.kind === 'assistant'}
						<p class={line.kind}><span class="visually-hidden">{line.kind === 'user' ? '你：' : '助理：'}</span>{line.text}</p>
					{:else if line.kind === 'read'}
						<p class="look"><LoaderCircle size="1.1em" class="spin" aria-hidden="true" />{line.text}…</p>
					{:else if line.kind === 'action' && line.state}
						{@const Icon = ACTION_ICON[line.state]}
						<div class="action" data-state={line.state}>
							<p class="what"><Icon size="1.1em" class={line.state === 'doing' ? 'spin' : ''} aria-hidden="true" /><span><b>{VOICE_ACTION_TEXT[line.state]}</b>　{line.text}</span></p>
							{#if line.content}<p>{line.content}</p>{/if}
							{#if line.reason}<p class="why">{line.reason}</p>{/if}
							{#if line.item && openItem}<button type="button" data-action="answer" onclick={() => openItem(line.item!)}>去回答</button>{/if}
						</div>
					{:else}
						<p class="failed"><CircleAlert size="1.1em" aria-hidden="true" /><span>{line.kind === 'read-failed' ? `讀取失敗：${line.reason}` : line.text}</span></p>
					{/if}
				{/each}
			</div>
		{/if}
	</div>

	{#if voiceCall.live}
		{@const Icon = row.Icon}
		{#if failed}
			<p class="failed notice" role="alert"><CircleAlert size="1.3em" aria-hidden="true" /><span>{failed.reason}</span></p>
		{/if}
		<div class="bar" data-state={row.state} data-phase={voiceCall.view.phase}>
			{#if voiceCall.mine}<VoiceWave plain />{/if}
			<div class="st">
				<Icon size="1.4rem" class={row.state === 'connecting' ? 'spin' : ''} aria-hidden="true" />
				<div class="words">
					<span class="status" role="status">{row.title}</span>
					{#if row.hint}<small>{row.hint}</small>{/if}
				</div>
			</div>
			{#if voiceCall.mine}
				<button type="button" class="round" data-action="mute" aria-label={voiceCall.muted ? '取消靜音' : '靜音'} title={voiceCall.muted ? '取消靜音' : '靜音'} onclick={() => voiceCall.toggleMute()}>
					{#if voiceCall.muted}<MicOff size="1.5rem" aria-hidden="true" />{:else}<Mic size="1.5rem" aria-hidden="true" />{/if}
				</button>
				<button type="button" class="round end" data-action="end" aria-label="結束通話" title="結束通話" onclick={() => voiceCall.end()}><X size="1.6rem" aria-hidden="true" /></button>
			{:else}
				<button type="button" class="primary" data-action="start" title="會結束另一台裝置上的通話" onclick={() => void voiceCall.start()}>{failed ? '重試' : '接過來'}</button>
			{/if}
		</div>
	{:else}
		<div class="idle" class:first={!lines.length}>
			{#if trouble}
				<p class="failed" role="alert">
					{#if trouble.lost}<WifiOff size="1.3em" aria-hidden="true" />{:else}<CircleAlert size="1.3em" aria-hidden="true" />{/if}
					<span>{#if trouble.lost}<b>已斷線</b>　{/if}{trouble.reason}</span>
				</p>
			{:else if !lines.length}
				<p>可以問進度、回答待答題，或交代主控做事。</p>
			{/if}
			<button type="button" class="primary" data-action="start" onclick={() => void voiceCall.start()}>{trouble?.lost ? '重新連線' : trouble ? '重試' : '開始說話'}</button>
		</div>
	{/if}
</section>

<style>
	.voice {
		display: flex;
		flex-direction: column;
		padding-top: 0.6rem;
		font-size: max(1rem, var(--min-font, 0px));
		line-height: 1.6;
		/* Scrolled to its end it stays clear of a phone's fixed command line. */
		scroll-margin-bottom: var(--dock-h, 0px);
	}
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.talk:empty {
		display: none;
	}
	.staged .talk:empty {
		display: flex;
	}
	.lines {
		display: flex;
		flex-direction: column;
		gap: 0.7rem;
		padding-bottom: 0.8rem;
	}
	.lines > * {
		max-width: 88%;
	}
	.user {
		align-self: flex-end;
		padding: 0.4rem 0.7rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
	}
	/* What was done: its state as a word and an icon, the bar in the same colour. */
	.action {
		--state: var(--muted);
		padding-left: 0.7rem;
		border-left: 3px solid var(--state);
	}
	.action[data-state='done'] {
		--state: var(--ok);
	}
	.action[data-state='partly'],
	.action[data-state='unknown'] {
		--state: var(--warn);
	}
	.action[data-state='failed'] {
		--state: var(--danger);
	}
	.action p {
		white-space: pre-line;
	}
	.what b,
	.what :global(svg) {
		color: var(--state);
	}
	.why {
		color: var(--muted);
	}
	.action button {
		margin-top: 0.3rem;
	}
	.look,
	.what,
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
	.notice {
		flex: none;
		padding-bottom: 0.6rem;
	}
	.look :global(svg),
	.what :global(svg),
	.failed :global(svg) {
		flex: none;
		margin-top: 0.25em;
	}
	.look :global(.spin),
	.what :global(.spin) {
		animation: turn 1s linear infinite;
	}
	@keyframes turn {
		to {
			transform: rotate(360deg);
		}
	}
	/* A call on the tab: the conversation takes the height and only it scrolls, the call's row under it. */
	.voice.staged {
		flex: 1;
		min-height: 0;
		padding-top: 0;
	}
	.staged .talk {
		display: flex;
		flex: 1;
		flex-direction: column;
		min-height: 0;
		overflow-y: auto;
		padding-top: 0.6rem;
	}
	/* From the bottom up while there is little to show. */
	.staged .talk > * {
		margin-top: auto;
	}
	.loading {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.8rem;
		margin-bottom: auto;
		padding: 1rem 0;
		font-weight: 700;
		text-align: center;
	}
	.loading :global(.spin),
	.bar :global(.spin) {
		animation: turn 1s linear infinite;
	}
	.bar {
		--state: var(--accent);
		display: flex;
		flex: none;
		align-items: center;
		gap: 0.75rem;
		padding: 0.75rem 0.2rem calc(0.75rem + env(safe-area-inset-bottom, 0px));
		border-top: 1px solid var(--line);
		background: var(--bg);
		--wave: var(--state);
		--wave-height: 28px;
		--wave-bar: 5px;
		--wave-gap: 4px;
	}
	.bar[data-state='connecting'],
	.bar[data-state='muted'],
	.bar[data-state='elsewhere'] {
		--state: var(--muted);
	}
	.bar[data-state='checking'] {
		--state: var(--warn);
	}
	.bar[data-state='acting'] {
		--state: var(--proxy);
	}
	.bar[data-state='speaking'] {
		--state: var(--ok);
	}
	.st {
		display: flex;
		flex: 1;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
		color: var(--state);
	}
	.st > :global(svg) {
		flex: none;
	}
	.words {
		display: flex;
		flex-direction: column;
		min-width: 0;
		line-height: 1.4;
	}
	.status {
		font-weight: 700;
		overflow-wrap: anywhere;
	}
	.words small {
		overflow: hidden;
		color: var(--muted);
		font-size: max(1rem, var(--min-font, 0px));
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.round {
		display: grid;
		place-items: center;
		width: 52px;
		height: 52px;
		padding: 0;
		border-radius: 50%;
	}
	.round.end {
		border-color: var(--danger);
		background: var(--danger);
		color: var(--bg);
	}
	button {
		flex: none;
		min-width: 44px;
		min-height: 44px;
	}
	.idle {
		position: sticky;
		bottom: 0;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.6rem;
		padding: 0.5rem 0;
		border-top: 1px solid var(--line);
		background: var(--bg);
	}
	.idle.first {
		position: static;
		flex-direction: column;
		justify-content: center;
		gap: 0.8rem;
		padding: 2rem 0;
		border-top: 0;
		text-align: center;
	}
	.idle.first .failed {
		text-align: left;
	}
	.visually-hidden {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	@media (max-width: 760px) {
		/* The page scrolls there, under the fixed command line. */
		.idle:not(.first) {
			bottom: var(--dock-h, 0px);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.look :global(.spin),
		.what :global(.spin),
		.loading :global(.spin),
		.bar :global(.spin) {
			animation: none;
		}
	}
</style>
