<script lang="ts">
	// 「我說過的話」: what the user said in the whole conversation, newest first. It never shows on its own: a
	// mouse over the upright bar at the window's right edge (a dot on it for each thing said, 44 to 110px
	// tall), or a finger's press on it, brings it up flush right beside the bar's handle, over nothing but the
	// page; it goes away when the mouse leaves it, or on a pick or a touch outside. The grip at the right end
	// of the list's title row drags the bar and the list together up and down the edge, from the moment it is
	// pressed, the list hanging from where it is. It stays open while it is dragged, unless another finger
	// touches the bar or outside the list, or Enter or Space is pressed on the bar: that closes it and ends
	// the drag. Where it was let go is kept in this browser. A pick is handed to the conversation, which
	// scrolls to it, loading earlier parts first when it is not there yet.
	import { createRequest } from '#lib/board/api.ts';
	import type { MyMessage, MyMessagesUpdate } from '#lib/board/my-messages.ts';
	import { transcriptUrl, type TranscriptFeed } from '#lib/board/earlier.ts';
	import { LINE_RELAY_NAME } from '#lib/board/answers.ts';
	import Bot from '@lucide/svelte/icons/bot';
	import GripVertical from '@lucide/svelte/icons/grip-vertical';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import { untrack } from 'svelte';
	import { on } from 'svelte/events';

	let {
		feed,
		id,
		version,
		revision,
		jumping,
		failure,
		onpick,
		onretry
	}: {
		feed: TranscriptFeed;
		/** Whose conversation: a controller's ID, or an agent's session. */
		id: string;
		/** Changes whenever the conversation got something new, so the list is read again. */
		version: number;
		/** A rewind replaces the branch even when its item count stays the same. */
		revision?: string;
		/** The `seq` being looked for in earlier parts, if any. */
		jumping: number | null;
		/** Why the earlier parts could not be loaded while looking; null when they could. */
		failure: string | null;
		onpick: (seq: number) => void;
		onretry: () => void;
	} = $props();

	/** How soon the list asks again while the server is still reading the older part. */
	const MORE_MS = 600;
	/** The strip at the window's right edge that keeps the open list open, in px. */
	const EDGE = 8;
	/** The width of the handle, the part of the bar that shows, which the open list leaves free, in px. */
	const HANDLE = 12;
	/** How far the mouse may wander during a click on the bar before it is not a click, in px. */
	const WANDER = 10;
	/** One dot per message, this far apart, in px; the bar is this tall at most and at least, and has this much room above and below its dots. */
	const PITCH = 8;
	const BAR_MAX = 110;
	const BAR_MIN = 44;
	const BAR_PAD = 7;
	/** How many dots fit on the tallest bar: a count this big needs no more reading while the list is closed. */
	const FIT = Math.floor((BAR_MAX - 2 * BAR_PAD) / PITCH);
	/** The least height, in px, the list keeps while it hangs from the grip; the grip goes no lower than that leaves room for. */
	const LIST_MIN = 192;
	const BAR_KEY = 'lat-board-my-messages-bar';
	/** How far around the open list the mouse may stray without closing it, in px. */
	const MARGIN = 24;
	let open = $state(false);
	/** The width of the scrollbar at the window's right edge, which the open list leaves free, in px. */
	let gap = $state(0);
	let aside = $state<HTMLElement>();

	/** Where the bar's centre is, as a part of the window's height: 0 the top, 1 the bottom. */
	function stored(): number {
		try {
			const saved = localStorage.getItem(BAR_KEY);
			const value = Number(saved);
			if (saved?.trim() && Number.isFinite(value) && value >= 0 && value <= 1) return value;
		} catch {
			// Storage not available: the middle.
		}
		return 0.5;
	}
	let place = $state(stored());
	let dragging = $state(false);
	let bar = $state<HTMLElement>();
	/** The mouse is over the bar. Not `:hover`, which a finger's tap can leave on. */
	let hovered = $state(false);
	/** The bar's height in px, `--bar-h` in the style. */
	let barH = $state(0);

	/** How many conversations' last dot counts this browser keeps; the one longest unseen goes first. */
	const KEEP = 200;
	const COUNTS_KEY = 'lat-board-my-messages-counts';
	const countKey = (forId: string) => `${feed}:${forId}`;
	function counts(): [string, number][] {
		try {
			const saved: unknown = JSON.parse(localStorage.getItem(COUNTS_KEY) ?? '[]');
			if (Array.isArray(saved)) return saved.filter((entry): entry is [string, number] => Array.isArray(entry) && typeof entry[0] === 'string' && Number.isInteger(entry[1]) && entry[1] >= 0);
		} catch {
			// Storage not available or not readable: nothing remembered.
		}
		return [];
	}
	/** The dot count the server last gave for this conversation in this browser, or null when it never did. */
	function recall(forId: string): number | null {
		return counts().find(([key]) => key === countKey(forId))?.[1] ?? null;
	}
	function remember(forId: string, count: number) {
		try {
			const kept = counts().filter(([key]) => key !== countKey(forId));
			kept.push([countKey(forId), count]);
			localStorage.setItem(COUNTS_KEY, JSON.stringify(kept.slice(-KEEP)));
		} catch {
			// Not kept: the next load waits for the server as before.
		}
	}

	let messages = $state<MyMessage[] | null>(null);
	let problem = $state<string | null>(null);
	/** What the bar shows until the server answers: the count remembered for this conversation. */
	let recalled = $state<number | null>(untrack(() => recall(id)));
	const dotsH = $derived(Math.min(messages?.length ?? recalled ?? 0, FIT) * PITCH);
	const height = $derived(Math.min(BAR_MAX, Math.max(BAR_MIN, dotsH + 2 * BAR_PAD)));
	let reads = 0;
	const request = createRequest();

	/** What the last read left out: the older parts, which only an open list needs. */
	let partial = false;
	/** The conversation changed while a closed list skipped reading it, or the conversation read last is not the one shown. */
	let behind = false;
	let readAt = -1;
	async function read(forId: string) {
		const mine = ++reads;
		const forRevision = revision;
		// Closed, only as much of the newest part is read as it takes to fill the bar: it needs a count, not all of it.
		const path = transcriptUrl(feed, forId, 'mine') + (open ? '' : `&newest=${FIT}`);
		const result = await request<MyMessagesUpdate>(path);
		if (mine !== reads) return;
		if (result.ok && result.value.ok && result.value.revision !== forRevision) {
			// An older pagination job may still answer while it discovers the replacement branch.
			// Keep its withdrawn text out, including while the bar is closed, and try at our normal cadence.
			await new Promise((resolve) => setTimeout(resolve, MORE_MS));
			if (mine === reads) void read(forId);
			return;
		}
		// A read that failed is asked again when the list is next opened.
		if (!result.ok || !result.value.ok) behind = true;
		if (!result.ok) {
			if (!result.unpaired) problem = '沒有收到看板伺服器的回應。';
		} else if (result.value.ok) {
			messages = result.value.messages;
			remember(forId, messages.length);
			problem = null;
			partial = !result.value.complete;
			// The older part of a long conversation is still being read: asked again shortly, while the list is open.
			if (!result.value.complete && open) {
				await new Promise((resolve) => setTimeout(resolve, MORE_MS));
				if (mine === reads && open) void read(forId);
			}
		} else problem = result.value.reason;
	}

	// The scrollbar is known before the list opens, so the bar sits left of it: asked at the start, on a
	// resize and after each change of the conversation (which may be what made it scroll).
	function measure() {
		gap = scrollbar();
	}
	$effect(() => {
		void version;
		const timer = setTimeout(measure, 100);
		return () => clearTimeout(timer);
	});

	let readFor: string | undefined;
	let readRevision: string | undefined;
	// Read on load, shown or not (the bar's dots count the messages), and again after each change of the
	// conversation, a moment later so a burst is one read. Closed, only enough of the newest part is read, and not
	// at all once the count fills the bar (it only grows); opened, the rest is read.
	$effect(() => {
		const forId = id;
		const now = version;
		const branch = revision;
		const shown = open;
		// Not tracked: the read itself sets them.
		const state = untrack(() => {
			if (readFor !== forId || readRevision !== branch) {
				readFor = forId;
				readRevision = branch;
				reads++;
				readAt = -1;
				recalled = recall(forId);
				messages = null;
				problem = null;
				partial = false;
				behind = false;
			}
			return { none: messages === null, full: messages !== null && messages.length >= FIT };
		});
		const urgent = state.none || (shown && (partial || behind));
		// Opened with nothing new since the last read of all of it: nothing to ask.
		if (shown && !urgent && now === readAt) return;
		// Closed and the bar already full: the count only grows.
		if (!shown && state.full) {
			behind = behind || now !== readAt;
			return;
		}
		const timer = setTimeout(() => {
			readAt = now;
			behind = false;
			void read(forId);
		}, urgent ? 0 : 300);
		return () => clearTimeout(timer);
	});
	$effect(() => () => void reads++);

	// Where the mouse opened the list, until it moves: a row that comes to lie under it there (the bar gets
	// shorter when it was drawn for more messages than there are) is one the user did not choose (#754).
	let still: { x: number; y: number } | null = null;
	/** The latest press on a row was the mouse's, still where it opened the list: it picks and focuses nothing. */
	let unchosen = false;
	function rowDown(event: PointerEvent) {
		unchosen = event.pointerType === 'mouse' && event.clientX === still?.x && event.clientY === still.y;
	}
	function pick(seq: number) {
		open = false;
		onpick(seq);
	}
	function keys(event: KeyboardEvent) {
		// Not while the grip is held: the drag would end in the middle.
		if (event.key === 'Escape' && !grab) open = false;
	}
	// Open at the very edge; once open, stay open while the mouse is within the list plus a margin
	// (the list touches the edge or the scrollbar, so there is no gap to fall through; over the scrollbar is inside too): nothing flickers.
	/** How wide the scrollbar is at the window's right edge, in the middle of its height: the page's or the scrolling area's under it. */
	function scrollbar(): number {
		// Not the bar or the list, which sit there too.
		let element: Element | null = document.elementsFromPoint(innerWidth - 1, innerHeight / 2).find((hit) => !hit.closest('.bar, .mine')) ?? null;
		while (element && element !== document.documentElement) {
			const width = (element as HTMLElement).offsetWidth - element.clientWidth;
			// A column that keeps its scrollbar's place (scrollbar-gutter) has the track whether it scrolls or not.
			if (width > 4 && (element.scrollHeight > element.clientHeight || getComputedStyle(element).scrollbarGutter.startsWith('stable'))) return width;
			element = element.parentElement;
		}
		// The page's own scrollbar is not counted: the bar is fixed, so it already sits left of it.
		return 0;
	}
	function moved(event: PointerEvent) {
		if (event.pointerType === 'mouse' && (event.clientX !== still?.x || event.clientY !== still.y)) still = null;
		if (event.pointerType !== 'mouse' || !open || dragging) return;
		// The whole scrollbar and the handle's column count as the edge, not only its outer EDGE px.
		if (event.clientX >= innerWidth - EDGE || event.clientX >= innerWidth - gap - HANDLE || !aside) return;
		const box = aside.getBoundingClientRect();
		if (event.clientX < box.left - MARGIN || event.clientY < box.top - MARGIN || event.clientY > box.bottom + MARGIN) open = false;
	}
	function toggle() {
		measure();
		still = null;
		open = !open;
	}
	// The bar: the mouse over it opens the list. A finger toggles the list the moment it is down, when the
	// browser gives the press to the bar or the bar is what is on top under it: the browser gives a wide
	// touch to a button or link beside the bar too. How far it moves, how long it stays and whether it is
	// cancelled do not matter, as the user asked (no protection against accidental touches,
	// ouob-tw/LoopAgentTeams-work#789).
	/** The touches on the bar that the browser gave to something else, by identifier, each with what takes its
	 *  touchend's listener away; those no longer down go at the next touch. */
	const strays = new Map<number, () => void>();
	const onBar = (touch: Touch) => touch.target === bar || strays.has(touch.identifier);
	/** Every touch that begins, the bar's or not. Passive, so it holds up no scrolling. */
	function touched(event: TouchEvent) {
		const begun = [...event.changedTouches];
		const before = [...event.touches].filter((touch) => !begun.some(({ identifier }) => identifier === touch.identifier));
		// In this order: the strays no longer down go first, as an identifier is used again. Then what began is
		// marked, before the return below, or the touchend of a second touch on the bar would not be cancelled.
		for (const [id, forget] of strays) {
			if (before.some((touch) => touch.identifier === id)) continue;
			forget();
			strays.delete(id);
		}
		for (const touch of begun) {
			if (touch.target !== bar && bar && document.elementFromPoint(touch.clientX, touch.clientY) === bar) strays.set(touch.identifier, quiet(touch));
		}
		// The same for the presses on the bar (a long press is stopped below).
		for (const [id] of pressing) if (!before.some((touch) => touch.identifier === id)) release(id);
		for (const touch of begun) if (onBar(touch)) hold(touch);
		// A wide contact can be two touch points: one press, so only the first on the bar toggles. Begun
		// together on two things, they come as an event for each: the first one's event toggles.
		const presses = begun.filter(onBar);
		if (before.some(onBar)) return;
		if (presses.length) {
			if (presses[0].target === event.target) toggle();
		} else if (open && !aside?.contains(event.target as Node)) open = false;
	}
	// Nothing more comes of a finger's press: no click (one landed on a row and picked it, #747). The bar's own
	// touchstart is cancelled, so the browser draws no highlight there. Its touchend is cancelled too (in the
	// markup): a touch from outside the bar's box, which the browser gives to the bar, has a touchstart that
	// cannot be cancelled. A stray has only its touchend cancelled. What a long press would do is stopped below.
	$effect(() => {
		// Not `ontouchstart`, which Svelte makes passive: it could not be cancelled. Cancelling one that cannot
		// be makes the browser log an error.
		if (bar) return on(bar, 'touchstart', (event) => event.cancelable && event.preventDefault(), { passive: false });
	});
	/** Cancels the touchend of a stray, so that no click follows; what it returns stops that. On its own target and
	 *  not on the window, which a touchend does not reach when its target was removed during the touch: the
	 *  click then landed on a row of the list just opened. */
	function quiet({ identifier, target }: Touch): () => void {
		return on(target as HTMLElement, 'touchend', (event) => {
			if (event.cancelable && [...event.changedTouches].some((touch) => touch.identifier === identifier)) event.preventDefault();
		}, { passive: false });
	}
	$effect(() => () => strays.forEach((forget) => forget()));
	// A long press looks again at what is under the finger once the list has toggled: a row just opened got
	// focus and a menu, and the text under a list just closed was selected (seen on Android's Chrome, #789). So
	// while a press on the bar is down (`pressing`), a selection starting anywhere and a touch menu are
	// cancelled, and so is that press's pointerdown, after which the browser focuses nothing. It ends with the
	// press. Until then another finger cannot start a selection or get a touch menu either; its taps, scrolling
	// and drags work. A mouse or pen press ends the protection, so a mouse can still select. An end that never
	// comes is cleared by the next touch, a mouse or pen press, a key, or the page being hidden or left.
	/** The touches of presses on the bar still down, each with what takes its end's listeners away. */
	const pressing = new Map<number, () => void>();
	function release(id?: number) {
		for (const [key, stop] of pressing) {
			if (id !== undefined && key !== id) continue;
			stop();
			pressing.delete(key);
		}
	}
	/** Ends with that touch's touchend or touchcancel, on its own target: a removed target's do not reach the window. */
	function hold({ identifier, target }: Touch) {
		const end = (event: TouchEvent) => {
			if ([...event.changedTouches].some((touch) => touch.identifier === identifier)) release(identifier);
		};
		const stops = [on(target as HTMLElement, 'touchend', end), on(target as HTMLElement, 'touchcancel', end)];
		pressing.set(identifier, () => stops.forEach((stop) => stop()));
	}
	/** A finger's pointerdown on the bar, or one the browser will give to the bar (a stray, as in `touched`). It
	 *  comes before the touchstart, so the press is not marked yet. */
	function pressDown(event: PointerEvent) {
		if (event.pointerType !== 'touch') return release();
		if (bar && (event.target === bar || document.elementFromPoint(event.clientX, event.clientY) === bar)) event.preventDefault();
	}
	$effect(() => {
		const stops = [
			on(window, 'pointerdown', pressDown, { capture: true }),
			on(window, 'selectstart', (event) => pressing.size && event.preventDefault(), { capture: true }),
			on(window, 'keydown', () => release(), { capture: true }),
			on(document, 'visibilitychange', () => release()),
			on(window, 'pagehide', () => release())
		];
		return () => {
			stops.forEach((stop) => stop());
			release();
		};
	});
	function menu(event: MouseEvent) {
		if ((strays.size || pressing.size) && event instanceof PointerEvent && event.pointerType === 'touch') event.preventDefault();
	}
	let press: { x: number; y: number; wasOpen: boolean } | null = null;
	function enter(event: PointerEvent) {
		if (event.pointerType === 'mouse') hovered = true;
		// A button held is a drag, of the scrollbar for one: it never brings the list up.
		if (event.pointerType !== 'mouse' || event.buttons !== 0 || dragging || open) return;
		measure();
		still = { x: event.clientX, y: event.clientY };
		open = true;
	}
	function down(event: PointerEvent) {
		if (event.button !== 0 || event.pointerType !== 'mouse') return;
		press = { x: event.clientX, y: event.clientY, wasOpen: open };
	}
	function up(event: PointerEvent) {
		const start = press;
		press = null;
		if (!start || event.type !== 'pointerup' || Math.hypot(event.clientX - start.x, event.clientY - start.y) > WANDER) return;
		// The mouse, already over the bar, only brings the list up when it is closed.
		if (!start.wasOpen) {
			measure();
			still = { x: event.clientX, y: event.clientY };
			open = true;
		}
	}

	// The grip in the list's title row: pressed, it drags the bar and the list at once, and the grip
	// stays under the pointer. From the press the list hangs from where it is (its top edge in px, no
	// longer a part of the bar's height), as tall as the room below it allows, scrolling inside, down to
	// LIST_MIN; it stays so until it is closed, so letting go moves nothing. The bar moves as far as the
	// pointer does.
	let held = $state(false);
	let anchor = $state(0);
	$effect(() => {
		if (open) return;
		held = false;
		// Closed during a drag, by another finger or the keyboard: the grip is gone and cannot end it.
		endDrag();
	});
	let grab: { id: number; y: number; anchor: number; place: number; room: number } | null = null;
	function gripDown(event: PointerEvent) {
		if (event.button !== 0 || grab) return;
		const box = aside?.getBoundingClientRect();
		anchor = box?.top ?? 0;
		held = true;
		// A short list may go to the window's bottom; a tall one keeps LIST_MIN of itself in view.
		grab = { id: event.pointerId, y: event.clientY, anchor, place, room: Math.min(LIST_MIN, box?.height ?? LIST_MIN) };
		dragging = true;
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	}
	function gripMove(event: PointerEvent) {
		if (!grab || event.pointerId !== grab.id) return;
		const moved = event.clientY - grab.y;
		anchor = Math.min(Math.max(0, innerHeight - grab.room), Math.max(0, grab.anchor + moved));
		// The bar stays inside the window, by its own height, as it is drawn.
		place = Math.min(1 - barH / 2 / innerHeight, Math.max(barH / 2 / innerHeight, grab.place + moved / innerHeight));
	}
	function gripUp(event: PointerEvent) {
		if (grab && event.pointerId === grab.id) endDrag();
	}
	function endDrag() {
		if (!grab) return;
		grab = null;
		dragging = false;
		try {
			// Untracked: the effect above ends a drag too, and is not run again as the bar moves.
			localStorage.setItem(BAR_KEY, String(untrack(() => place)));
		} catch {
			// Not kept; the bar stays where it was let go until the page is closed.
		}
	}
</script>

<svelte:window onkeydown={keys} onpointermove={moved} onresize={measure} ontouchstart={touched} oncontextmenu={menu} />

<div
	class="bar"
	bind:this={bar}
	bind:offsetHeight={barH}
	role="button"
	tabindex="0"
	aria-label="我說過的話"
	onkeydown={(event) => {
		if (event.key !== 'Enter' && event.key !== ' ') return;
		event.preventDefault();
		toggle();
	}}
	class:dragging
	class:hovered
	style:right="{gap}px"
	style:--bar-h="{height}px"
	style:--dots-h="{dotsH}px"
	style:top="clamp(var(--bar-h) / 2, {place * 100}%, 100% - var(--bar-h) / 2)"
	data-block="my-messages-bar"
	onpointerenter={enter}
	onpointerleave={() => (hovered = false)}
	onpointerdown={down}
	onpointerup={up}
	onpointercancel={up}
	ontouchend={(event) => event.cancelable && event.preventDefault() /* See the touchstart above. */}
	onclick={(event) => {
		// A pen that comes without touch events; with them there is no click, as its touchstart or touchend is cancelled.
		if (event instanceof PointerEvent && event.pointerType === 'pen') toggle();
	}}
	onmousedown={(event) => event.preventDefault()}
	oncontextmenu={(event) => event.preventDefault()}
></div>

<aside class="mine" bind:this={aside} class:open style:right="{gap + HANDLE}px" style:top={held ? `max(var(--bands-h, 0px), ${anchor}px)` : `calc(var(--bands-h, 0px) * ${1 - place} + ${place * 100}%)`} style:transform={held ? 'none' : `translateY(-${place * 100}%)`} style:max-height={held ? `max(${LIST_MIN}px, calc(100dvh - max(var(--bands-h, 0px), ${anchor}px)))` : null} aria-label="我說過的話" data-block="my-messages">
	{#if open}
	<div class="head">
		<h3>我說過的話</h3>
		<button
			type="button"
			class="grip"
			class:dragging
			aria-label="拖動來移動長條"
			onpointerdown={gripDown}
			onpointermove={gripMove}
			onpointerup={gripUp}
			onpointercancel={gripUp}
			onlostpointercapture={gripUp}
			tabindex={-1}
			onmousedown={(event) => event.preventDefault()}
			oncontextmenu={(event) => event.preventDefault()}
		><GripVertical size="1.5em" aria-hidden="true" /></button>
	</div>
	{#if jumping !== null}
		<p class="status" role="status">
			{#if failure}
				更早的紀錄載入失敗：{failure}
				<button type="button" class="retry" onclick={onretry}>重試</button>
			{:else}
				<span class="spinning" aria-hidden="true"><LoaderCircle size="1em" /></span>載入中…
			{/if}
		</p>
	{/if}
	{#if messages === null}
		<p class="status" role="status">
			{#if problem}
				讀不到：{problem}
				<button type="button" class="retry" onclick={() => void read(id)}>重試</button>
			{:else}
				<span class="spinning" aria-hidden="true"><LoaderCircle size="1em" /></span>讀取中…
			{/if}
		</p>
	{:else if !messages.length}
		<p class="status">還沒說過話。</p>
	{:else}
		{#if problem && !(jumping !== null && failure)}
			<p class="status">
				更新失敗：{problem}
				<button type="button" class="retry" onclick={() => void read(id)}>重試</button>
			</p>
		{/if}
		<ul>
			{#each messages as message (message.seq)}
				<li>
					<button
						type="button"
						class:pending={jumping === message.seq}
						data-seq={message.seq}
						onpointerdown={rowDown}
						onmousedown={(event) => {
							if (unchosen) event.preventDefault();
						}}
						onclick={(event) => {
							// A click from the keyboard has no press behind it (`detail` is 0).
							if (!unchosen || !event.detail) pick(message.seq);
						}}
					>
						<span class="line">{#if message.via === 'line'}<span class="relayed"><Bot size="1.1em" aria-hidden="true" />{LINE_RELAY_NAME}</span>{/if}{message.line}</span>
					</button>
				</li>
			{/each}
		</ul>
	{/if}
	{/if}
</aside>
{#if !open && jumping !== null}
	<!-- The list is closed by the pick: where the jump is, and why it stopped, shows at the edge. -->
	<p class="chip" role="status" style:--edge="{gap}px">
		{#if failure}
			更早的紀錄載入失敗：{failure}
			<button type="button" class="retry" onclick={onretry}>重試</button>
		{:else}
			<span class="spinning" aria-hidden="true"><LoaderCircle size="1em" /></span>載入中…
		{/if}
	</p>
{/if}

<style>
	/* The long upright bar at the window's right edge, like a scrollbar: the only place that brings
	   the list up. --bar-w by --bar-h, taller than wide, flush with the right edge; where a finger is
	   the pointer it is 30px wide, drawn as the same 12px handle at its right. */
	.bar {
		--bar-w: 12px;
		--bar-h: 110px;
		--dots-h: 0px;
		position: fixed;
		z-index: 41;
		width: var(--bar-w);
		height: var(--bar-h);
		transform: translateY(-50%);
		cursor: pointer;
		user-select: none;
		-webkit-user-select: none;
		-webkit-touch-callout: none;
		touch-action: none;
		-webkit-tap-highlight-color: transparent;
	}
	/* The handle: 12px wide, rounded on the left; its dots are one for each message. */
	.bar::after {
		content: '';
		position: absolute;
		inset: 0 0 0 auto;
		width: 12px;
		box-sizing: border-box;
		border: 1px solid var(--line);
		border-right: 0;
		border-radius: 6px 0 0 6px;
		background-color: var(--surface);
	}
	/* One dot per message, centred on the handle. */
	.bar::before {
		content: '';
		position: absolute;
		z-index: 1;
		right: 0;
		width: 12px;
		top: calc((var(--bar-h) - var(--dots-h)) / 2);
		height: var(--dots-h);
		background-image: radial-gradient(circle, var(--muted) 1.4px, transparent 1.6px);
		background-size: 12px 8px;
	}
	.bar.hovered::after,
	.bar.dragging::after {
		border-color: var(--accent);
	}
	/* Where a finger is the pointer the hit area is 30px wide, open or closed: the user asked for it to be
	   larger than the 22px of #652 (40px was tried first), with the handle's look and the conversation's width kept and no
	   protection against accidental touches (ouob-tw/LoopAgentTeams-work#789). It lies over the
	   conversation and over the open list's right 18px, whose presses and scrolling are the bar's there;
	   it stays under the 44px touch minimum so that it covers no more of them. */
	@media (pointer: coarse) {
		.bar {
			--bar-w: 30px;
		}
	}
	/* Flush right beside the bar's handle, as tall as its rows need and no taller than the window, lined up
	   with the bar's height (the top edge at the window's top when the bar is, the bottom edge at
	   the bottom when it is); no overlay, no animation. Shown only while open. */
	.mine {
		position: fixed;
		z-index: 40;
		display: none;
		flex-direction: column;
		width: min(20rem, calc(100vw - 5rem));
		max-height: calc(100dvh - var(--bands-h, 0px));
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius) 0 0 var(--radius);
		box-shadow: 0 8px 28px rgb(0 0 0 / 0.18);
		overflow: hidden;
		font-weight: 400;
		line-height: 1.7;
	}
	.mine.open {
		display: flex;
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		border-bottom: 1px solid var(--line);
	}
	/* The grip keeps clear of the 30px bar, which covers the title row's end when they are level. The gap between
	   them is larger than their boxes need: a touch whose point is on the grip can be given to the bar, which
	   then closes the list (#789). */
	/* A long press in that gap, the row's own empty space, is given to the grip and then selected text (#789).
	   Where a finger is the pointer the row selects nothing; the title's text still can be selected. */
	@media (pointer: coarse) {
		.head {
			padding-right: 26px;
			user-select: none;
			-webkit-user-select: none;
			-webkit-touch-callout: none;
		}
	}
	h3 {
		margin: 0;
		padding: 0.6rem 0.9rem;
		font-size: max(1rem, var(--min-font, 0px));
		font-weight: 700;
	}
	/* Room for the title on one line beside the moved grip, at 360px and the largest overall size. */
	@media (pointer: coarse) {
		h3 {
			padding-right: 0;
			padding-left: 0.5rem;
			user-select: text;
			-webkit-user-select: text;
		}
	}
	/* The drag handle at the title row's right end: a 44px hit area, a grab hand, a finger drags it too. */
	.grip {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: none;
		width: 2.75rem;
		height: 2.75rem;
		padding: 0;
		border: 0;
		background: transparent;
		color: var(--muted);
		cursor: grab;
		user-select: none;
		-webkit-user-select: none;
		-webkit-touch-callout: none;
		touch-action: none;
	}
	/* Square where a finger is the pointer, its focus outline too. With the rounded corners, a drag that started
	   at a corner did not move the bar in most sizes tested (#789). A computer's outline stays as it is. */
	@media (pointer: coarse) {
		.grip {
			border-radius: 0;
		}
	}
	.grip:hover,
	.grip.dragging {
		color: var(--accent);
	}
	.grip.dragging {
		cursor: grabbing;
	}
	.retry {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 2.75rem;
		padding: 0 0.8rem;
		margin-left: 0.4rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
		color: var(--text);
		font: inherit;
		cursor: pointer;
	}
	.status {
		margin: 0;
		padding: 0.5rem 0.9rem;
		font-size: max(0.9rem, var(--min-font, 0px));
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	ul {
		margin: 0;
		padding: 0.4rem;
		list-style: none;
		overflow-y: auto;
		overscroll-behavior: contain;
		min-height: 0;
	}
	li {
		/* A thousand rows cost nothing until they are on screen. */
		content-visibility: auto;
		contain-intrinsic-size: auto 2.75rem;
	}
	li button {
		display: block;
		width: 100%;
		min-height: 2.75rem;
		padding: 0.5rem 0.6rem;
		border: 0;
		border-radius: var(--radius);
		background: transparent;
		color: var(--text);
		font: inherit;
		font-size: max(1rem, var(--min-font, 0px));
		text-align: left;
		cursor: pointer;
	}
	li button:focus-visible,
	li button.pending {
		background: color-mix(in srgb, var(--text) 10%, var(--surface));
	}
	/* Not where the main pointer is a finger: a long press leaves the row it ended on :hover, grey (#789). */
	@media (hover: hover) {
		li button:hover {
			background: color-mix(in srgb, var(--text) 10%, var(--surface));
		}
	}
	.line {
		display: block;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	/* Who sent it, when not the user: ahead of the text, so a long line does not cut it off. */
	.relayed {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		margin-right: 0.5rem;
		font-weight: 700;
		vertical-align: bottom;
	}
	.spinning {
		display: inline-flex;
		vertical-align: middle;
		margin-right: 0.3rem;
		animation: turn 1s linear infinite;
	}
	@keyframes turn {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.spinning {
			animation: none;
		}
	}
	/* While a pick is loading earlier parts, only this note stays at the edge, centred like the list: no toast or bar at the top or bottom covers it. */
	.chip {
		position: fixed;
		right: calc(var(--edge) + 12px);
		top: 50%;
		transform: translateY(-50%);
		z-index: 40;
		max-width: calc(100vw - 4rem);
		margin: 0;
		padding: 0.5rem 0.9rem;
		border: 1px solid var(--line);
		border-radius: var(--radius) 0 0 var(--radius);
		background: var(--surface);
		font-size: max(0.9rem, var(--min-font, 0px));
		line-height: 1.7;
		overflow-wrap: anywhere;
	}
	/* Where a finger is the pointer it keeps the place it had beside the old 22px bar (#652). */
	@media (pointer: coarse) {
		.chip {
			right: calc(var(--edge) + 1.375rem);
		}
	}
</style>
