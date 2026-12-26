<script lang="ts">
	import { awayText } from '#lib/board/event-tasks.ts';
	// The folded roster of the wide layout: one status mark per controller. A mark opens its
	// controller and leaves the roster folded; the grip unfolds it. Hovering a
	// mark, or pressing and holding it on a touch screen, explains it.
	import { lastSegment } from '#lib/board/agents.ts';
	import PanelLeftOpen from '@lucide/svelte/icons/panel-left-open';
	import Pause from '@lucide/svelte/icons/pause';
	import type { Snippet } from 'svelte';
	import { splitRoster } from '#lib/board/roster.ts';
	import { Explainer } from '#lib/board/explain.svelte.ts';
	import { STATUS_LABEL, type Controller } from '#lib/board/types.ts';
	import { unseenCount } from '#lib/board/delegated.ts';
	import ControllerExplain from './ControllerExplain.svelte';
	import EndedRoster from './EndedRoster.svelte';
	import ExplainTip from './ExplainTip.svelte';
	import StatusMark from './StatusMark.svelte';
	import LaunchMark from './LaunchMark.svelte';
	import LaunchMenu from './LaunchMenu.svelte';
	import { onMount } from 'svelte';
	import { dismissedLaunches } from '#lib/board/launch-cards.svelte.ts';
	import { folderName } from '#lib/board/folder-search.ts';
	import { LAUNCH_STATE_TEXT, type LaunchCard } from '#lib/board/launch.ts';
	import { TRUST_WAIT_TAG } from '#lib/board/trust-confirm.ts';

	let {
		controllers,
		launching = [],
		trusting = new Set(),
		currentId,
		onopen,
		onlaunch,
		onexpand,
		tools
	}: {
		controllers: Controller[];
		/** Controllers launched and not bound yet: a mark each above the others, opening the launched agent's page, or the new-controller page while it cannot be found. */
		launching?: LaunchCard[];
		/** Launches waiting for a folder-trust answer (#941): their marks are framed yellow. */
		trusting?: Set<string>;
		currentId: string | null;
		onopen: (id: string) => void;
		onlaunch: (launch: LaunchCard) => void;
		onexpand: () => void;
		/** Controls shown at the foot of the rail; using them does not unfold the roster. */
		tools: Snippet;
	} = $props();

	const explainer = new Explainer<string>((id) => onopen(id), { hoverable: true });
	const explained = $derived(controllers.find((controller) => controller.id === explainer.tip?.key));
	/** Runs of one status with a short line between them; idle and closed ones older than a day are one mark
	 *  that opens their list. */
	const parts = $derived(splitRoster(controllers, Date.now()));

	/** Each controller's 代決 N, counted once per snapshot. */
	const delegated = $derived(new Map(controllers.map((controller) => [controller.id, unseenCount(controller)])));

	const launches = $derived(dismissedLaunches.shown(launching));
	/** The launch whose right-click menu is open, and where. */
	let menu = $state<{ id: string; x: number; y: number } | null>(null);
	/** That launch while it is still shown and over; gone with it, the menu closes. */
	const menuLaunch = $derived(menu && launches.find((launch) => launch.id === menu?.id && launch.state !== 'starting'));
	onMount(() => dismissedLaunches.load());
	const launchLabel = (launch: LaunchCard) =>
		`${folderName(launch.scope ?? launch.folder)}${launch.hcomName ? ` @${lastSegment(launch.hcomName)}` : ''}：${trusting.has(launch.id) ? TRUST_WAIT_TAG : LAUNCH_STATE_TEXT[launch.state]}`;

	const label = (controller: Controller) =>
		`${controller.project} @${lastSegment(controller.hcomName)}：${STATUS_LABEL[controller.status]}` +
		(controller.eventWait ? `，${awayText(controller.eventWait.taskName)}` : controller.paused ? '，暫停通訊' : '') +
		(controller.pendingCount ? `，待決 ${controller.pendingCount} 題` : '') +
		(delegated.get(controller.id) ? `，代決 ${delegated.get(controller.id)} 項` : '');
</script>

<div class="rail">
	<button class="grip" onclick={onexpand} aria-label="展開主控名冊" title="展開主控名冊"><PanelLeftOpen size="1.1em" /></button>
	{#each launches as launch (launch.id)}
		<button
			class="entry"
			class:trusting={trusting.has(launch.id)}
			data-launch={launch.id}
			data-trust-wait={trusting.has(launch.id) ? '' : undefined}
			aria-label={launchLabel(launch)}
			title={launch.state === 'starting' ? launchLabel(launch) : `${launchLabel(launch)}（按右鍵可關閉）`}
			onclick={() => onlaunch(launch)}
			oncontextmenu={(event) => {
				// One that is over (failed, overdue, uncertain) gets a menu whose 關閉 removes it, as its
				// card's corner button does; not on a touch screen's long press, which explains the other marks here.
				if (launch.state === 'starting' || ('pointerType' in event && event.pointerType === 'touch')) return;
				event.preventDefault();
				// Opened from the keyboard: by the mark, not where the pointer happens to be.
				const box = event.currentTarget.getBoundingClientRect();
				menu =
					event.clientX === 0 && event.clientY === 0
						? { id: launch.id, x: box.right + 4, y: box.top }
						: { id: launch.id, x: event.clientX, y: event.clientY };
			}}
		>
			<LaunchMark state={launch.state} />
		</button>
	{/each}
	{#if launches.length && (parts.groups.length || parts.older.length)}<hr class="sep" />{/if}
	{#each parts.groups as group, index (group[0].id)}
		{#if index > 0}<hr class="sep" />{/if}
		{#each group as controller (controller.id)}
			<button
				class="entry"
				class:current={controller.id === currentId}
				data-controller={controller.hcomName}
				aria-label={label(controller)}
				aria-describedby={explainer.tip?.key === controller.id ? 'rail-tip' : undefined}
				onclick={(event) => explainer.click(event, controller.id)}
				onpointerenter={(event) => explainer.hover(event, controller.id)}
				onpointerleave={explainer.leave}
				onpointerdown={(event) => explainer.down(event, controller.id)}
				onpointerup={explainer.release}
				onpointercancel={explainer.release}
				onfocus={(event) => explainer.focus(event, controller.id)}
				onblur={explainer.dismiss}
				oncontextmenu={(event) => event.preventDefault()}
			>
				<StatusMark status={controller.status} decorative />
				{#if controller.paused}
					<span class="paused"><Pause size="100%" viewBox="4 2 16 20" fill="currentColor" aria-hidden="true" /></span>
				{/if}
				{#if controller.pendingCount}
					<span class="count">{controller.pendingCount}</span>
				{/if}
				{#if delegated.get(controller.id)}
					<span class="delegated" title="代決">{delegated.get(controller.id)}</span>
				{/if}
			</button>
		{/each}
	{/each}
	{#if parts.older.length}
		{#if parts.groups.length}<hr class="sep" />{/if}
		<EndedRoster ended={parts.older} {currentId} {onopen} rail />
	{/if}
	<div class="tools" data-covers="bottom">{@render tools()}</div>
</div>

{#if menu && menuLaunch}
	<LaunchMenu x={menu.x} y={menu.y} onpick={() => dismissedLaunches.dismiss(menuLaunch.id)} onclose={() => (menu = null)} />
{/if}

{#if explainer.tip && explained}
	<ExplainTip id="rail-tip" place={explainer.tip} {explainer}>
		<ControllerExplain controller={explained} />
	</ExplainTip>
{/if}

<style>
	.rail {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.45rem;
		flex: 1;
		padding: 0.8rem 0 0;
		background: var(--surface);
		/* Touch highlights the outermost pointer ancestor, which is the whole rail, not the pressed mark. */
		-webkit-tap-highlight-color: transparent;
	}
	/* Framed and sized like the tools at the foot of the rail. */
	.grip {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: none;
		box-sizing: border-box;
		width: 2em;
		height: 2em;
		padding: 0;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--text);
	}
	.entry {
		--mark-size: 1.05rem;
		display: grid;
		justify-items: center;
		gap: 0.2rem;
		/* Narrower when a vertical scrollbar takes part of the rail. */
		width: min(2.25rem, 100%);
		padding: 0.35rem 0;
		background: none;
		border-color: transparent;
		/* A long press explains the mark; it must not select text or open the browser's own menu. */
		user-select: none;
		-webkit-user-select: none;
		-webkit-touch-callout: none;
		touch-action: manipulation;
	}
	.entry:hover {
		border-color: var(--line);
	}
	.entry.current {
		border-color: var(--accent);
	}
	/* Waiting for the user's folder-trust answer (#941). */
	.entry.trusting {
		border: 2px solid var(--warn);
	}
	/* Reaches half the rail's gap (and the border) above and below, so neighbouring marks touch,
	   and sideways to the edges of the rail (which clips it), so the pointer is over a mark, and
	   its hover and long-press explanation, between and beside them. */
	.entry {
		position: relative;
	}
	.entry::after {
		content: '';
		position: absolute;
		inset: calc(-0.225rem - 1px) -1rem;
	}
	/* Across the line between two runs, up to where the mark above reaches. */
	.sep + .entry::after {
		top: calc(-0.875rem - 2px);
	}
	.sep {
		flex: none;
		width: 1.4rem;
		margin: 0.1rem 0;
		border: 0;
		border-top: 1px solid color-mix(in srgb, var(--text) 20%, var(--bg));
	}
	/* HcomBadge's Pause on the mark's bottom right corner, clear of the counts below and the
	   current frame at the side: the box is the two bars and a thin backing, and on a mark
	   narrowed by a scrollbar it stops at the frame's fixed pixels. */
	.paused {
		position: absolute;
		top: calc(0.35rem + var(--mark-size) * 0.51);
		left: min(50% + var(--mark-size) * 0.18, 100% - var(--mark-size) * 0.52 - 2px);
		display: flex;
		width: calc(var(--mark-size) * 0.52);
		height: calc(var(--mark-size) * 0.62);
		padding: calc(var(--mark-size) * 0.06);
		background: var(--surface);
		color: var(--warn);
	}
	.count {
		padding: 0 0.35rem;
		border-radius: var(--radius-pill);
		background: var(--status-waiting);
		color: var(--bg);
		font-family: var(--mono);
		font-size: max(0.7rem, var(--min-font, 0px));
		font-weight: 700;
		line-height: 1.3;
	}
	/* 代決 N, outlined and dashed beside the filled count of questions waiting. */
	.delegated {
		padding: 0 0.35rem;
		border: 1px dashed var(--proxy);
		border-radius: var(--radius-pill);
		color: var(--proxy);
		font-family: var(--mono);
		font-size: max(0.7rem, var(--min-font, 0px));
		font-weight: 700;
		line-height: 1.3;
	}
	/* Always at the foot of the window, the marks scrolling above them however many there are. */
	.tools {
		position: sticky;
		bottom: 0;
		display: flex;
		flex-direction: column;
		align-self: stretch;
		align-items: center;
		gap: 0.35rem;
		margin-top: auto;
		padding: 0.6rem 0 0.8rem;
		background: var(--surface);
		cursor: default;
	}

	:global(:root[data-theme='light']) .entry.current {
		border-color: var(--text);
		outline: 2px solid var(--text);
		outline-offset: -3px;
	}
</style>
