<script lang="ts">
	// The phone's dock while a 終端分頁 is open: the command line, and under it the 按鍵面板 while the 按鍵
	// button on the line's second row has it shown. The keys show where the on-screen keyboard is, and only one of the two
	// is ever there: whatever brings the keyboard up puts the keys away. They
	// never bring it up, as showing them takes the focus from the box, and were it up, they take its place,
	// the line staying where it was. Were it down, the dock grows upward by the keys. Where they do not all
	// fit they scroll. The button again, or a tap in the box, gives the line back: the box that was typed in
	// has the focus back, and the keyboard with it. While 直打 is paused its note is over both.
	// Otherwise this only passes the command line through.
	import { onMount, untrack, type Snippet } from 'svelte';
	import ArrowBigUp from '@lucide/svelte/icons/arrow-big-up';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import { keyPanel } from '#lib/board/key-panel.svelte.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import { screenView } from '#lib/board/screen-view.svelte.ts';
	import { KEY_PANEL, shiftInput } from '#lib/board/screen.ts';
	import type { KeyInput } from '#lib/board/screen.ts';
	import DirectNote from './DirectNote.svelte';

	/** How long the keyboard's room waits for the keyboard to come back up, once the line is typed in again. */
	const ROOM_WAIT_MS = 1000;
	/** The least the keys keep with the keyboard down, where the screen above needs the room: two rows. */
	const FREE_LEAST_PX = 120;
	/** A focus this soon after a finger or pointer went down on that box is the tap's. */
	const TAP_FOCUS_MS = 1000;

	let {
		children,
		keyboardShown,
		keyboard = 0,
		held = $bindable(0),
		screenShort = () => 0
	}: {
		children: Snippet;
		keyboardShown: boolean;
		keyboard?: number;
		/** How much taller than the line the dock is while it holds the keyboard's place: the page ends
		 *  that much higher than the line alone would make it, less what the keyboard covers again. */
		held?: number;
		/** How far the screen above reaches under the dock, kept at its least height while the keyboard is up. */
		screenShort?: () => number;
	} = $props();

	/** How much room under the line the keys have taken from the on-screen keyboard: its height then, less
	 *  what the screen took back; 0 when it was down. While it goes down, and comes back up for the line, the
	 *  room under the line is what it does not cover of that: the line's top stays where it was, and so
	 *  does what shows of the screen. */
	/** A touch device with a 終端分頁 open; the layout's phone width is the page's own business. */
	const active = $derived(screenView.agentId !== null && screenView.phone);
	const shown = $derived(active && keyPanel.shown);
	let room = $state(0);
	const roomLeft = $derived(room > 0 ? Math.max(0, room - keyboard) : 0);
	$effect(() => {
		held = room;
	});
	/** The keyboard's height then: once it is that tall again, the line is where it was. */
	let roomKeyboard = 0;
	/** The box that had the focus with the keyboard up when the keys took its place. */
	let typedIn: HTMLElement | null = null;
	let roomTimer: ReturnType<typeof setTimeout> | undefined;
	function endRoom() {
		clearTimeout(roomTimer);
		roomTimer = undefined;
		room = 0;
	}
	// Back on the line, the room goes once the keyboard covers it again, or it never comes.
	$effect(() => {
		if (room > 0 && !keyPanel.shown && keyboard >= roomKeyboard - 1) untrack(endRoom);
	});
	// Turned sideways, or otherwise as wide no more: what it held is for another layout.
	let heldWidth = 0;
	function resized() {
		if (window.innerWidth !== heldWidth) endRoom();
	}
	$effect(() => {
		if (room > 0) heldWidth = untrack(() => window.innerWidth);
	});
	/** Whether the focus in this element may have the on-screen keyboard up. */
	const types = (at: Element | null) => at instanceof HTMLTextAreaElement || at instanceof HTMLInputElement || (at instanceof HTMLElement && at.isContentEditable);
	/** The keys show: the focus leaves the box, and the keyboard with it. */
	function toKeys() {
		const at = document.activeElement;
		const inBox = at instanceof HTMLTextAreaElement && !!root?.contains(at);
		const typing = keyboardShown && inBox;
		// Back on the line a moment ago, the keyboard still on its way up: the room it had stays.
		const waiting = roomTimer !== undefined;
		clearTimeout(roomTimer);
		roomTimer = undefined;
		// Only where the dock sits on the keyboard (a phone's layout) is there room it leaves.
		const onKeyboard = !!root && root.getBoundingClientRect().bottom <= window.innerHeight - keyboard + 1;
		// The room the screen needed and did not have is the screen's again: its last lines show.
		const short = typing && onKeyboard ? Math.min(keyboard, screenShort()) : 0;
		if (typing && onKeyboard && room === 0 && short < keyboard) {
			room = keyboard - short;
			roomKeyboard = keyboard;
		} else if (!typing && !waiting) room = 0;
		typedIn = typing || (waiting && inBox) ? (at as HTMLTextAreaElement) : null;
		keyPanel.shown = true;
		if (!(at instanceof HTMLElement) || !(root?.contains(at) || types(at))) return;
		// 直打's box: a word still being composed there was chosen, and 直打 goes on.
		if (directTyping.on && at.classList.contains('direct-box')) directTyping.leaveForKeys(at);
		else at.blur();
	}
	/** The line again: the box that was typed in has the focus back, with the keyboard. */
	function toBar() {
		const box = typedIn;
		typedIn = null;
		keyPanel.shown = false;
		directTyping.backFromKeys();
		// At once, in the touch that brought the line back, which a phone needs to bring up its keyboard.
		if (box?.isConnected) box.focus({ preventScroll: true });
		waitForKeyboard();
	}
	/** Keeping the room until the keyboard is up again, or for a moment. */
	function waitForKeyboard() {
		if (room === 0) return;
		clearTimeout(roomTimer);
		roomTimer = setTimeout(endRoom, ROOM_WAIT_MS);
	}
	/** The box of the line a finger or pointer last went down on, and when. */
	let tapped: { box: EventTarget | null; at: number } = { box: null, at: 0 };
	function down(event: PointerEvent) {
		tapped = { box: event.target instanceof HTMLTextAreaElement ? event.target : null, at: event.timeStamp };
	}
	/** The keyboard is up, or coming: the keys give it its place. */
	function giveWay() {
		directTyping.backFromKeys();
		typedIn = null;
		keyPanel.shown = false;
		waitForKeyboard();
	}
	/** A box of the line focused while the keys show, by a tap in it or by the 直打 switch: the keyboard
	 *  comes up for it. A focus the page gives it itself (a voice transcript, a chosen skill) brings none
	 *  up on a phone, and leaves the keys. */
	function focused(event: FocusEvent) {
		// 直打's box moving the focus out and back by itself, as it may while the keys take it, is neither.
		if (directTyping.rereading || !keyPanel.shown || !(event.target instanceof HTMLTextAreaElement) || !line?.contains(event.target)) return;
		const taps = tapped.box === event.target && event.timeStamp - tapped.at <= TAP_FOCUS_MS;
		if (taps || keyboardShown || event.target.classList.contains('direct-box')) giveWay();
	}
	// However else the keyboard comes up while the keys show. Only its coming up: while the keys take its
	// place it is still up for a moment, and one still on its way up then has no box to type in.
	let keyboardWas = false;
	$effect(() => {
		const up = keyboardShown;
		const came = up && !keyboardWas;
		keyboardWas = up;
		if (came) untrack(() => keyPanel.shown && types(document.activeElement) && giveWay());
	});
	/** With the keyboard down the keys take room from the screen above: where that leaves it shorter than
	 *  its least height, its last lines would go under the dock, so the keys give that room back and
	 *  scroll. The least the keys keep is two rows. */
	let freeCap = $state<number | null>(null);
	let area = $state<HTMLElement>();
	$effect(() => {
		if (!shown || room > 0 || !area) {
			freeCap = null;
			return;
		}
		const keys = area;
		const fit = () => {
			const short = screenShort();
			if (short > 0) freeCap = Math.max(FREE_LEAST_PX, keys.offsetHeight - short);
		};
		// Once the page has made room for the taller dock, which it measures a frame later, and again a
		// little later for a slow phone; turned, or as wide no more, it is measured afresh. (Watching the
		// screen's column for a size change instead loops with the page's own watch on the dock's height.)
		let frame = requestAnimationFrame(() => (frame = requestAnimationFrame(fit)));
		const timers = [setTimeout(fit, 150), setTimeout(fit, 500)];
		let width = window.innerWidth;
		const turned = () => {
			if (window.innerWidth === width) return;
			width = window.innerWidth;
			freeCap = null;
			timers.push(setTimeout(fit, 150));
		};
		window.addEventListener('resize', turned);
		return () => {
			cancelAnimationFrame(frame);
			timers.forEach(clearTimeout);
			window.removeEventListener('resize', turned);
		};
	});
	/** How tall the keys' place under the line is: the page's notices end that much higher, above the line. */
	let areaHeight = $state(0);
	$effect(() => {
		const px = shown || room > 0 ? areaHeight : 0;
		document.documentElement.style.setProperty('--dock-keys', `${px}px`);
		return () => document.documentElement.style.removeProperty('--dock-keys');
	});
	/** Put away along with the line: nothing gets the focus. */
	function close() {
		typedIn = null;
		keyPanel.shown = false;
		endRoom();
	}


	$effect(() => {
		if (active) {
			keyPanel.toggle = () => (keyPanel.shown ? toBar() : toKeys());
			keyPanel.close = close;
			return;
		}
		keyPanel.toggle = null;
		keyPanel.close = null;
		untrack(close);
	});

	let root = $state<HTMLElement>();
	let line = $state<HTMLElement>();
	/** Back from the 按鍵面板 to the command line. */
	export function showBar() {
		if (keyPanel.shown) toBar();
	}
	/** With 直打 on or paused, as the on-screen keyboard may be up beside the keys, a press on a key just
	 *  after a notice was closed is not one: what a key does cannot be taken back. */
	function click(event: MouseEvent) {
		const missed = directTyping.on && toasts.tooSoon(event) && !!(event.target as Element).closest('.keys-pane button');
		if (!missed) return;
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
		void [screenView.agentId, active, keyPanel.shown, blocked];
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

{#snippet key(label: string, input: KeyInput, extra = '', grow: number | null = null, name: string | undefined = undefined)}
	{@const unpaired = shift && shiftInput(input) === null}
	<button type="button" class="key {extra}" aria-label={name} style:flex-grow={grow} disabled={blocked !== null || unpaired} title={blocked ?? (unpaired ? '沒有 Shift 組合' : undefined)} onpointerdown={keep} onclick={() => press(input)}>{label}</button>
{/snippet}

<svelte:window onpagehide={() => directTyping.leave()} onresize={resized} />
<div bind:this={root} class="dock-keys" class:active role="presentation" onclickcapture={click} onfocusin={focused} onpointerdowncapture={down}>
	{#if active}<DirectNote />{/if}
	<div class="bar-pane" bind:this={line}>
		{@render children()}
	</div>
	{#if active && (shown || room > 0)}
		<!-- Where the on-screen keyboard was: the keys while they show, and the room they kept for a
		     moment after, while the keyboard comes back up. -->
		<div bind:this={area} bind:offsetHeight={areaHeight} class="keys-area" class:free={room === 0} style:height={room > 0 ? `${roomLeft}px` : null} style:max-height={room === 0 && freeCap !== null ? `${freeCap}px` : null}>
			{#if shown}
				<div class="keys-pane" role="group" aria-label="按鍵面板">
					<div class="rows">
						{#each KEY_PANEL.rows as row, index (index)}
							<div class="row">
								{#each row as entry (entry.label)}
									{@render key(entry.label, entry.input, '', entry.grow, entry.name)}
								{/each}
							</div>
						{/each}
					</div>
					<div class="cross">
						<button type="button" class="key shift" aria-label="Shift" aria-pressed={shift} disabled={blocked !== null} title={blocked ?? 'Shift'} onpointerdown={keep} onclick={() => (shift = !shift)}>
							<ArrowBigUp size="1.4em" fill={shift ? 'currentColor' : 'none'} aria-hidden="true" />
						</button>
						{@render key('↑', KEY_PANEL.arrows.up, 'up')}
						{@render key(KEY_PANEL.corner.label, KEY_PANEL.corner.input, 'corner')}
						{@render key('←', KEY_PANEL.arrows.left, 'arrow-left')}
						{@render key('↓', KEY_PANEL.arrows.down, 'down')}
						{@render key('→', KEY_PANEL.arrows.right, 'right')}
					</div>
				</div>
			{/if}
		</div>
	{/if}
</div>

<style>
	.dock-keys {
		position: relative;
	}
	.dock-keys:not(.active) .bar-pane {
		display: contents;
	}
	.dock-keys.active {
		display: flex;
		flex-direction: column;
	}
	.dock-keys.active .bar-pane {
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		min-width: 0;
	}
	/* Like the dock around it on a phone, only what shows takes touches: its row lets the page through. */
	@media (max-width: 760px) {
		.dock-keys.active,
		.dock-keys.active .bar-pane {
			pointer-events: none;
		}
	}
	/* Measured in the keys' own text size, which grows with 整體大小 and 最小字體. */
	.keys-area {
		display: flex;
		flex-direction: column;
		flex: none;
		min-height: 0;
		container-type: inline-size;
		font-size: max(0.95rem, var(--min-font, 0px));
		background: var(--surface);
		overflow: hidden;
		pointer-events: auto;
	}
	/* With the keyboard down there is no place of its to take: the dock grows by the keys, never past
	   half the screen, nor past what leaves the screen its least height (set from the script). */
	.keys-area.free {
		max-height: 50dvh;
	}
	.keys-pane {
		--key-h: max(2.2rem, 1.6em, 52px);
		display: flex;
		flex: 1;
		flex-direction: column;
		gap: 0.4rem;
		min-height: 0;
		box-sizing: border-box;
		/* As the command line's own padding: the keys line up with its box. */
		padding: 0.5rem 0.6rem calc(0.5rem + env(safe-area-inset-bottom, 0px));
		border-top: 1px solid var(--line);
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.rows {
		display: flex;
		flex: none;
		flex-direction: column;
		gap: 0.4rem;
		min-width: 0;
	}
	.row {
		display: flex;
		flex: none;
		gap: 0.4rem;
		height: var(--key-h);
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
	.key:active:not(:disabled) {
		background: color-mix(in srgb, var(--accent) 25%, var(--bg));
		border-color: var(--accent);
	}
	/* A touch on a disabled key is the panel's, so the keys scroll from it in every browser. */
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
		grid-template-columns: repeat(3, 1fr);
		grid-template-rows: repeat(2, var(--key-h));
		gap: 0.4rem;
	}
	.up {
		grid-column: 2;
		grid-row: 1;
	}
	.corner {
		grid-column: 3;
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
	/* Wide enough for its text size to hold all the keys side by side, each 44px or more (a tablet, or a
	   phone on its side): the cross beside the rows. Alt+M and ⌫ stand one over the other at the end of
	   the two rows, so the keys are no taller: a phone on its side has no height for a third row. */
	@container (min-width: 35em) {
		.keys-pane {
			flex-direction: row;
			align-items: flex-start;
		}
		.rows {
			display: grid;
			flex: 1;
			grid-template-columns: minmax(0, 1fr) 4.5em;
		}
		.row:nth-child(3) {
			grid-column: 2;
			grid-row: 1 / span 2;
			flex-direction: column;
			height: auto;
		}
		.cross {
			grid-template-columns: repeat(3, 2.75rem);
		}
	}
</style>
