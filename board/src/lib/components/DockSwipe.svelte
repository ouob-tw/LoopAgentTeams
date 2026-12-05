<script lang="ts">
	// The phone's dock while a 終端分頁 is open: the command line and the 按鍵面板 side by side, the
	// panel to its right, and a swipe sideways moves between them. Left shows the keys, right the command
	// line again; the panel follows the finger one to one, and lets go to the nearer one, or to the
	// one the finger was heading for when it was quick (`swipe.ts` has the numbers). Typing is left
	// alone: a drag that starts in the box while it has the focus and the on-screen keyboard is up is the
	// text's, and any other swipe is the dock's, whatever the box holds. The panel takes the command
	// line's place and height, so the screen is not covered; at large text sizes the dock grows to hold
	// the keys while they show. The keys never bring up the on-screen keyboard: showing them takes the
	// focus from the box. Were the keyboard up, the keys take its place too, the dock's top staying
	// where it was, and the line coming back brings back the focus and the keyboard. While 直打 is on a
	// drag in its box is the dock's too; its note is at the top of the keys, as the box says it itself,
	// and over both while it is paused. Otherwise this only passes the command line through.
	import { onMount, untrack, type Snippet } from 'svelte';
	import ArrowBigUp from '@lucide/svelte/icons/arrow-big-up';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import { screenView } from '#lib/board/screen-view.svelte.ts';
	import { KEY_PANEL, shiftInput } from '#lib/board/screen.ts';
	import { SWIPE, settledPane, swipeDirection, swipeProgress, type Pane } from '#lib/board/swipe.ts';
	import type { KeyInput } from '#lib/board/screen.ts';
	import DirectNote from './DirectNote.svelte';

	/** How long after a swipe a click is taken for its end. */
	const CLICK_AFTER_SWIPE_MS = 50;
	/** How long the keys' room waits for the keyboard to come back up, once the line shows again. */
	const ROOM_WAIT_MS = 1000;

	let {
		children,
		keyboardUp,
		keyboard = 0,
		held = $bindable(0),
		screenShort = () => 0
	}: {
		children: Snippet;
		keyboardUp: boolean;
		keyboard?: number;
		/** How much taller than the line the dock is while it holds the keyboard's place: the page ends
		 *  that much higher than the line alone would make it, less what the keyboard covers again. */
		held?: number;
		/** How far the screen above reaches under the dock, kept at its least height while the keyboard is up. */
		screenShort?: () => number;
	} = $props();

	/** How far the panels reached up from the screen's bottom, the on-screen keyboard's height with
	 *  them, when the keys took the keyboard's place; 0 when it was down. While it goes down, and comes
	 *  back up for the line, they stay as tall as reaches there: their top stays where it was, and so
	 *  does what shows of the screen. */
	let room = $state(0);
	const roomLeft = $derived(room > 0 ? Math.max(0, room - keyboard) : 0);
	/** The keyboard's height then, less what the screen took back: `held`. */
	let roomGain = 0;
	$effect(() => {
		held = room > 0 ? roomGain : 0;
	});
	/** The keyboard's height then: once it is that tall again, the line is as tall as it was. */
	let roomKeyboard = 0;
	let track = $state<HTMLElement>();
	/** The box that had the focus with the keyboard up when the keys took their place. */
	let typedIn: HTMLElement | null = null;
	let roomTimer: ReturnType<typeof setTimeout> | undefined;
	function endRoom() {
		clearTimeout(roomTimer);
		roomTimer = undefined;
		room = 0;
	}
	// Back on the line, the room goes once the keyboard covers it again, or it never comes.
	$effect(() => {
		if (room > 0 && showing === 'bar' && keyboard >= roomKeyboard - 1) untrack(endRoom);
	});
	// Turned sideways, or otherwise as wide no more: what it held is for another layout.
	let heldWidth = 0;
	function resized() {
		if (window.innerWidth !== heldWidth) endRoom();
	}
	$effect(() => {
		if (room > 0) heldWidth = untrack(() => window.innerWidth);
	});
	/** The keys take the line's place: the focus leaves the box, and the keyboard with it. */
	function toKeys() {
		const at = document.activeElement;
		const inBox = at instanceof HTMLTextAreaElement && !!root?.contains(at);
		const typing = keyboardUp && inBox;
		// Back on the line a moment ago, the keyboard still on its way up: the room it had stays.
		const waiting = roomTimer !== undefined;
		clearTimeout(roomTimer);
		roomTimer = undefined;
		// Only where the dock sits on the keyboard (a phone's layout) is there room it leaves.
		const onKeyboard = !!root && root.getBoundingClientRect().bottom <= window.innerHeight - keyboard + 1;
		// The room the screen needed and did not have is the screen's again: its last lines show.
		const short = typing && onKeyboard ? Math.min(keyboard, screenShort()) : 0;
		if (typing && onKeyboard && track && room === 0 && short < keyboard) {
			room = keyboard + track.offsetHeight - short;
			roomKeyboard = keyboard;
			roomGain = keyboard - short;
		} else if (!typing && !waiting) room = 0;
		typedIn = typing || (waiting && inBox) ? (at as HTMLTextAreaElement) : null;
		if (at instanceof HTMLElement && root?.contains(at)) at.blur();
	}
	/** The line again: the box that was typed in has the focus back, with the keyboard. */
	function toBar() {
		const box = typedIn;
		typedIn = null;
		// At once, in the touch that brought the line back, which a phone needs to bring up its keyboard;
		// the line is no longer inert by then, ahead of the page's own update.
		if (box?.isConnected) {
			const pane = box.closest('[inert]');
			// What the page's own update sets it to as well, a moment later: the two never disagree.
			if (pane instanceof HTMLElement && root?.contains(pane)) pane.inert = false;
			box.focus({ preventScroll: true });
		}
		if (room === 0) return;
		clearTimeout(roomTimer);
		roomTimer = setTimeout(endRoom, ROOM_WAIT_MS);
	}

	/** A touch device with a 終端分頁 open; the layout's phone width is the page's own business. */
	const active = $derived(screenView.agentId !== null && screenView.phone);
	let showing = $state<Pane>('bar');
	$effect(() => {
		if (active) return;
		showing = 'bar';
		gesture = null;
		dragging = null;
		untrack(endRoom);
		typedIn = null;
	});

	let root = $state<HTMLElement>();
	type Gesture = { id: number; x: number; y: number; from: Pane; mode: 'pending' | 'drag'; samples: { time: number; x: number }[]; dx: number };
	let gesture: Gesture | null = null;
	/** How far across it is while a finger drags; null at rest. */
	let dragging = $state<number | null>(null);
	let suppressClick = false;
	const progress = $derived(dragging ?? (showing === 'keys' ? 1 : 0));
	/** The keys take more room than the line where they need it, from the moment they come into view;
	 *  with the on-screen keyboard up, only once they have taken its place, so the dock's top stays. */
	const keysSeen = $derived(progress > 0 && (!keyboardUp || showing === 'keys'));

	function pressed(event: PointerEvent) {
		// A second finger does not start another swipe over one that is moving the panel.
		if (!active || !root || event.button > 0 || gesture?.mode === 'drag') return;
		suppressClick = false;
		// With the command line put away there is only its round button.
		if (root.querySelector('.reopen')) return;
		const target = event.target as Element;
		const typing = !directTyping.on && keyboardUp && target.closest('textarea, input') && document.activeElement === target;
		if (typing) return;
		gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, from: showing, mode: 'pending', samples: [{ time: event.timeStamp, x: event.clientX }], dx: 0 };
	}
	function moved(event: PointerEvent) {
		if (!gesture || event.pointerId !== gesture.id || !root) return;
		const dx = event.clientX - gesture.x;
		const dy = event.clientY - gesture.y;
		if (gesture.mode === 'pending') {
			const kind = swipeDirection(dx, dy);
			if (kind === 'vertical') {
				gesture = null;
				return;
			}
			if (kind === null) return;
			gesture.mode = 'drag';
			root.setPointerCapture(event.pointerId);
		}
		gesture.dx = dx;
		gesture.samples.push({ time: event.timeStamp, x: event.clientX });
		gesture.samples = gesture.samples.filter((sample) => event.timeStamp - sample.time <= SWIPE.flingWindowMs);
		dragging = swipeProgress(gesture.from, dx, root.clientWidth);
	}
	/** Px per ms over the last moments before letting go; left is negative. */
	function speedOf(samples: Gesture['samples']): number {
		const first = samples[0];
		const last = samples[samples.length - 1];
		if (!first || !last || last.time === first.time) return 0;
		return (last.x - first.x) / (last.time - first.time);
	}
	function released(event: PointerEvent) {
		if (!gesture || event.pointerId !== gesture.id || !root) return;
		const done = gesture;
		gesture = null;
		if (done.mode !== 'drag') return;
		// The click that ends the swipe, which comes at once, is not a press; a touch after it is.
		suppressClick = true;
		setTimeout(() => (suppressClick = false), CLICK_AFTER_SWIPE_MS);
		const next = event.type === 'pointercancel' ? done.from : settledPane(done.from, done.dx, root.clientWidth, speedOf(done.samples));
		dragging = null;
		const from = showing;
		showing = next;
		if (next === 'keys' && from === 'bar') toKeys();
		else if (next === 'bar' && from === 'keys') toBar();
	}
	/** Back from the 按鍵面板 to the command line. */
	export function showBar() {
		if (showing === 'bar') return;
		showing = 'bar';
		toBar();
	}
	/** The click that ends a swipe is not a press on whatever the finger ended on. Nor, with 直打 on or
	 *  paused, as the on-screen keyboard may be up beside the keys, is one on a key just after a notice
	 *  was closed: what a key does cannot be taken back. */
	function click(event: MouseEvent) {
		const missed = directTyping.on && toasts.tooSoon(event) && !!(event.target as Element).closest('.keys-pane button');
		if (!suppressClick && !missed) return;
		event.stopPropagation();
		event.preventDefault();
	}

	const blocked = $derived(screenView.blocked);
	onMount(() => directTyping.restore());
	// 直打 ends with the 終端分頁 or agent it was turned on for, and pauses when keys cannot be sent.
	$effect(() => {
		if (directTyping.agentId === null) return;
		// What these change must not run this again.
		if (!directTyping.on) untrack(() => directTyping.stop());
		else if (blocked !== null) untrack(() => directTyping.pause());
	});
	/** A press never takes the focus: the on-screen keyboard stays as it is. */
	const keep = (event: Event) => event.preventDefault();
	/** Shift is lit: the next key goes as its Shift pair, then it is off again. */
	let shift = $state(false);
	// It never outlives what it was lit for: this agent's panel, shown, with keys that can be sent.
	$effect(() => {
		void [screenView.agentId, active, showing, blocked];
		shift = false;
	});
	function press(input: KeyInput) {
		const sent = shift ? shiftInput(input) : input;
		// A key without a Shift pair is disabled while Shift is lit: never sent as a plain one.
		if (!sent) return;
		shift = false;
		screenView.press(sent);
	}
</script>

{#snippet key(label: string, input: KeyInput, extra = '')}
	{@const unpaired = shift && shiftInput(input) === null}
	<button type="button" class="key {extra}" disabled={blocked !== null || unpaired} title={blocked ?? (unpaired ? '沒有 Shift 組合' : undefined)} onpointerdown={keep} onclick={() => press(input)}>{label}</button>
{/snippet}

<svelte:window onpagehide={() => directTyping.leave()} onresize={resized} />
<div
	bind:this={root}
	class="swipe"
	class:active
	class:keyboard-up={keyboardUp && !directTyping.on}
	class:dragging={dragging !== null}
	class:keys-seen={keysSeen}
	class:roomy={room > 0}
	class:keys-shown={progress >= 0.5}
	style:--across={progress}
	style:--room="{roomLeft}px"
	role="presentation"
	onpointerdown={pressed}
	onpointermove={moved}
	onpointerup={released}
	onpointercancel={released}
	onclickcapture={click}
>
	{#if active}<DirectNote place="over" />{/if}
	<div class="track" bind:this={track}>
		<div class="pane bar-pane" inert={active && showing === 'keys'}>
			{@render children()}
		</div>
		{#if active}
			<div class="pane keys-side">
				<DirectNote place="keys" />
				<div class="keys-pane" role="group" aria-label="按鍵面板" inert={showing === 'bar'}>
					<div class="rows">
						{#each KEY_PANEL.rows as row, index (index)}
							<div class="row">
								{#each row as entry (entry.label)}
									{@render key(entry.label, entry.input, entry.size ?? '')}
								{/each}
							</div>
						{/each}
					</div>
					<div class="cross">
						<button type="button" class="key shift" aria-label="Shift" aria-pressed={shift} disabled={blocked !== null} title={blocked ?? 'Shift'} onpointerdown={keep} onclick={() => (shift = !shift)}>
							<ArrowBigUp size="1.4em" fill={shift ? 'currentColor' : 'none'} aria-hidden="true" />
						</button>
						{@render key('↑', KEY_PANEL.arrows.up, 'up')}
						{@render key('←', KEY_PANEL.arrows.left, 'arrow-left')}
						{@render key('↓', KEY_PANEL.arrows.down, 'down')}
						{@render key('→', KEY_PANEL.arrows.right, 'right')}
					</div>
				</div>
			</div>
		{/if}
	</div>
	{#if active}
		<div class="dots" aria-hidden="true"><i class:on={progress < 0.5}></i><i class:on={progress >= 0.5}></i></div>
	{/if}
</div>

<style>
	.swipe {
		position: relative;
	}
	.swipe:not(.active) .track,
	.swipe:not(.active) .pane {
		display: contents;
	}
	/* The panels sit side by side, each as wide as the dock; only the dock's own width shows. A menu of the
	   command line opens upward out of it, so only the sides are cut. */
	.swipe.active {
		overflow-x: clip;
		touch-action: pan-y;
	}
	/* A box with text scrolls, so it does not take the dock's touch-action: without its own, the browser
	   takes a sideways drag in it for panning and cancels the swipe. While it is typed in, its drags are its own. */
	.swipe.active :global(textarea) {
		touch-action: pan-y;
	}
	.swipe.active.keyboard-up :global(textarea:focus) {
		touch-action: auto;
	}
	.swipe.active .track {
		display: flex;
		width: 200%;
		align-items: stretch;
		transform: translateX(calc(var(--across, 0) * -50%));
		transition: transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.swipe.dragging .track {
		transition: none;
	}
	/* Where the on-screen keyboard was, while the keys have taken its place. */
	.swipe.active .track {
		min-height: var(--room, 0px);
	}
	.swipe.active .pane {
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		flex: none;
		width: 50%;
		min-width: 0;
	}
	/* Measured in the keys' own text size, which grows with 整體大小 and 最小字體. */
	.swipe.active .keys-side {
		container-type: inline-size;
		font-size: max(0.95rem, var(--min-font, 0px));
	}
	.keys-pane {
		display: flex;
		flex: 1;
		/* What its keys would take never decides its height: they fill the command line's, down to the
		   least below. */
		contain: size;
		--key-h: max(2.2rem, 1.6em);
		/* Two rows of keys at their least, however short the line is (the wide layout's is one row): the dock
		   grows to hold them rather than cutting the second row off. */
		min-height: calc(2 * var(--key-h) + 0.4rem + 1rem + 1px + env(safe-area-inset-bottom, 0px));
		gap: 0.4rem;
		box-sizing: border-box;
		/* As the command line's own padding: the row of keys sits where the line's box does. */
		padding: 0.5rem 0.6rem calc(0.5rem + env(safe-area-inset-bottom, 0px));
		background: var(--surface);
		border-top: 1px solid var(--line);
		pointer-events: auto;
	}
	/* Like the dock around it on a phone, only what shows takes touches: its row lets the page through. */
	@media (max-width: 760px) {
		.swipe.active,
		.swipe.active .bar-pane {
			pointer-events: none;
		}
	}
	.rows {
		display: flex;
		flex: 1;
		flex-direction: column;
		gap: 0.4rem;
		min-width: 0;
	}
	.row {
		display: flex;
		flex: 1;
		gap: 0.4rem;
		min-height: var(--key-h);
	}
	.key {
		flex: 1 1 0;
		min-width: 0;
		padding: 0 0.15rem;
		border: 1px solid var(--line);
		border-radius: 0.6rem;
		background: var(--bg);
		color: var(--text);
		font-size: inherit;
		white-space: nowrap;
		touch-action: pan-y;
		user-select: none;
		-webkit-user-select: none;
	}
	.key.wide {
		flex-grow: 1.6;
	}
	.key.narrow {
		flex-grow: 0.8;
	}
	.key:active:not(:disabled) {
		background: color-mix(in srgb, var(--accent) 25%, var(--bg));
		border-color: var(--accent);
	}
	/* A touch on a disabled key is the panel's, so a swipe can start on it in every browser. */
	.key:disabled {
		opacity: 0.4;
		pointer-events: none;
	}
	.shift {
		display: flex;
		grid-column: 1;
		grid-row: 1;
		align-items: center;
		justify-content: center;
	}
	/* Lit: the whole key filled and its arrow solid, not outlined. */
	.shift[aria-pressed='true'] {
		background: var(--text);
		border-color: var(--text);
		color: var(--bg);
	}
	.cross {
		display: grid;
		flex: none;
		grid-template-columns: repeat(3, 2.75rem);
		grid-template-rows: repeat(2, minmax(var(--key-h), 1fr));
		gap: 0.4rem;
	}
	.up {
		grid-column: 2;
		grid-row: 1;
	}
	.arrow-left {
		grid-column: 1;
		grid-row: 2;
	}
	.down {
		grid-column: 2;
		grid-row: 2;
	}
	.right {
		grid-column: 3;
		grid-row: 2;
	}
	/* Too narrow for its text size to hold all the keys side by side: the cross goes under the rows, as wide
	   as they are. The dock grows for that only while keys show, so the line has no gap above it. */
	@container (max-width: 23.5em) {
		.keys-pane {
			--key-h: max(2.2rem, 1.6em, 44px);
			flex-direction: column;
			min-height: 0;
			transition: min-height 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
		}
		.keys-seen .keys-pane {
			min-height: calc(4 * var(--key-h) + 3 * 0.4rem + 1rem + 1px + env(safe-area-inset-bottom, 0px));
		}
		.cross {
			flex: 1;
			grid-template-columns: repeat(3, 1fr);
		}
	}
	/* 直打's note at the top of the keys takes room only while they show: the command line, which says
	   it in its box, stays as low as it is when 直打 is off. */
	.keys-side :global(.direct-note.keys) {
		max-height: 0;
		padding-block: 0;
		overflow: hidden;
		/* Nor is it read out while it is put away. */
		visibility: hidden;
		transition:
			max-height 0.22s cubic-bezier(0.2, 0.8, 0.2, 1),
			padding 0.22s cubic-bezier(0.2, 0.8, 0.2, 1),
			visibility 0.22s;
	}
	.keys-seen .keys-side :global(.direct-note.keys) {
		max-height: 12em;
		padding-block: 0.6rem 0.25rem;
		visibility: visible;
		transition:
			max-height 0.22s cubic-bezier(0.2, 0.8, 0.2, 1),
			padding 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	/* In the keyboard's place there is room for all the keys one above the other, a little larger than
	   usual and no more: what is left stays empty under them. */
	.swipe.roomy .keys-pane {
		--key-h: max(2.2rem, 1.6em, 52px);
		flex-direction: column;
		/* The room alone sets the height: while the keyboard is still going down, keys that do not fit
		   yet reach down behind it, rather than push the dock's top up. */
		min-height: 0;
	}
	.roomy .rows,
	.roomy .row {
		flex: none;
	}
	.roomy .row {
		height: var(--key-h);
	}
	.roomy .cross {
		grid-template-columns: repeat(3, 1fr);
		grid-template-rows: repeat(2, var(--key-h));
	}
	/* Two small dots on the dock's top edge, the lit one the panel that shows. */
	.dots {
		position: absolute;
		top: 2px;
		left: 0;
		right: 0;
		z-index: 1;
		display: flex;
		justify-content: center;
		gap: 0.4rem;
		pointer-events: none;
	}
	.dots i {
		width: 5px;
		height: 5px;
		border-radius: 50%;
		background: var(--muted);
		opacity: 0.45;
		transition: opacity 0.15s;
	}
	.dots i.on {
		background: var(--text);
		opacity: 1;
	}
	/* On 直打's note, as its text is: the paused one over both, or the keys' own while they show. */
	.swipe:has(:global(.direct-note.over)) .dots i,
	.swipe.keys-shown:has(:global(.direct-note.keys)) .dots i {
		background: var(--bg);
	}
</style>
