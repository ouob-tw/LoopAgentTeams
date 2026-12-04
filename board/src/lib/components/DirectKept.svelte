<script lang="ts">
	// What 直打 did not send, once it ended, over the command line and the 按鍵面板: only on the page of
	// the agent it was typed for, and it goes into the box only by the user's press. Other pages have
	// a line for each that leads there; text of an agent with no page left opens from its line, beside
	// the page's own. It grows upwards: the send button stays, but a long draft's box is lower on a
	// phone meanwhile (+page.svelte). Its buttons do nothing just after it appeared or changed under
	// a finger.
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronUp from '@lucide/svelte/icons/chevron-up';
	import { tick } from 'svelte';
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';
	import { countKeys, countsText } from '#lib/board/screen.ts';

	let {
		pageId,
		pageOf,
		adding,
		onadd,
		away
	}: {
		/** Whose page is open, when it can be typed for. */
		pageId: string | undefined;
		/** An agent's page: its name, address and the way there; null when none is left. */
		pageOf: (id: string) => { name: string; href: string; open: () => void } | null;
		/** What adding this text to the box would make of it, or why it cannot be added. */
		adding: (text: string) => { names: string | null } | { reason: string };
		/** Adds it; false when it cannot be. */
		onadd: (text: string) => boolean;
		/** As for the command line: no room for now. */
		away: boolean;
	} = $props();

	/** How long its buttons do nothing after the area appears, shows another's or other text or keys,
	 *  or after one of them moved other than by its own scroll. */
	const SETTLE_MS = 600;
	/** However long they go on moving, they work again after this. */
	const SETTLE_MOST_MS = 3_000;
	const GONE = '已經不在的 Agent';

	const ids = $derived(Object.keys(directTyping.kept));
	const hidden = $derived(away || directTyping.agentId !== null);
	/** Opened here, as it has no page left. */
	let opened = $state<string | null>(null);
	$effect.pre(() => {
		void pageId;
		opened = null;
	});
	const nameOf = (id: string) => directTyping.names[id] ?? GONE;
	// Kept by name too, for when its page is gone, and for the prompt on leaving.
	$effect(() => {
		for (const id of ids) {
			const name = pageOf(id)?.name;
			if (name && directTyping.names[id] !== name) directTyping.names[id] = name;
		}
	});
	/** Whose text shows: one opened here, then the page's own, the nearer to the command line. */
	const shown = $derived(ids.filter((id) => id === pageId || (id === opened && !pageOf(id))).sort((a, b) => Number(a === pageId) - Number(b === pageId)));
	/** As one value, which is the same when the page's data is read again. */
	const shownIds = $derived(shown.join('\n'));
	const others = $derived(ids.filter((id) => id !== pageId && !shown.includes(id)));
	const addOf = (id: string) => {
		const text = directTyping.kept[id]?.text;
		return !text ? null : id === pageId ? adding(text) : { reason: '它的頁面已經不在，只能複製' };
	};
	const whyOf = (add: ReturnType<typeof addOf>) => (!add ? null : 'reason' in add ? add.reason : add.names ? `會在開頭加上 ${add.names}` : null);

	let since = 0;
	/** When the present wait began, however often it was started again. */
	let first = 0;
	function wait() {
		const now = performance.now();
		if (now - since >= SETTLE_MS) first = now;
		since = now;
	}
	$effect.pre(() => {
		// What is kept for an agent is another object whenever its text or keys change.
		void [hidden, ...(shownIds ? shownIds.split('\n').map((id) => directTyping.kept[id]) : [])];
		wait();
	});
	const settling = () => {
		const now = performance.now();
		return now - since < SETTLE_MS && now - first < SETTLE_MOST_MS;
	};
	let list = $state<HTMLElement>();
	let height = $state(0);
	let endHeight = $state(0);
	let all = $state(0);
	let scrolled = $state(0);
	/** One text's reason and buttons stay in sight, unless that leaves too little of it to see. */
	const pinned = $derived(shown.length === 1 && height >= 2.5 * endHeight);
	/** How much is out of sight each way. */
	const above = $derived(scrolled > 1);
	const below = $derived(all - height - scrolled > 1);
	function measure() {
		if (!list) return;
		all = list.scrollHeight;
		scrolled = list.scrollTop;
	}
	/** Where its buttons were last, and the sizes that only a move other than a scroll changes. */
	let places = '';
	let sizes = '';
	function look() {
		if (!list) return;
		const size = `${list.clientHeight} ${list.scrollHeight}`;
		const place = [...list.querySelectorAll('button')].map((button) => {
			const { left, top } = button.getBoundingClientRect();
			return `${Math.round(left)} ${Math.round(top)}`;
		}).join();
		return { size, place };
	}
	function moved() {
		const now = look();
		if (!now) return;
		if (now.place !== places) wait();
		({ place: places, size: sizes } = now);
	}
	function scroll() {
		measure();
		const now = look();
		// The user's own scroll; one that comes of another size is a move like any other.
		if (now && now.size === sizes) places = now.place;
		else moved();
	}
	// Whatever of it grows, shrinks, comes or goes.
	$effect(() => {
		if (!list) return;
		void [shownIds, others.length, pinned, height];
		const observer = new ResizeObserver(() => {
			measure();
			moved();
		});
		for (const part of list.children) observer.observe(part);
		// What is below it in the dock, and the on-screen keyboard, move it as a whole.
		const dock = list.closest('.dock');
		if (dock) observer.observe(dock);
		// Once the page has taken the new height over.
		const later = () => void tick().then(moved);
		const viewport = window.visualViewport;
		viewport?.addEventListener('resize', later);
		viewport?.addEventListener('scroll', later);
		measure();
		return () => {
			observer.disconnect();
			viewport?.removeEventListener('resize', later);
			viewport?.removeEventListener('scroll', later);
		};
	});
	function discard(id: string) {
		if (!settling()) directTyping.drop(id);
	}
	function put(id: string) {
		if (id === pageId && !settling() && onadd(directTyping.kept[id].text)) directTyping.drop(id);
	}
	/** A click on a button or a link, in whatever way the link would open, just after a notice was closed
	 *  is not meant for it. The buttons' own wait is another. */
	function click(event: MouseEvent) {
		if (!toasts.tooSoon(event) || !(event.target as Element).closest('button, a')) return;
		event.stopPropagation();
		event.preventDefault();
	}
	function go(event: MouseEvent, open: () => void) {
		// A click that asks for another tab or window stays the browser's.
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		open();
	}
</script>

{#snippet lead(name: string, what: string)}<span class="name">{name}</span> <span class="what">{what} ›</span>{/snippet}

<!-- Always there, so that it is read out when it changes; never the text itself. As a status, but
     without the role: it is on every page, ahead of what a page says as one. -->
<p class="said" aria-live="polite" aria-atomic="true">{hidden || !shown.length ? '' : '直打有沒送出的內容'}</p>
{#if !hidden && ids.length}
	<div class="kept-frame">
		<div class="kept" class:pinned bind:this={list} bind:clientHeight={height} onscroll={scroll} onclickcapture={click}>
			{#each others as id (id)}
				{@const page = pageOf(id)}
				{#if page}
					<a class="elsewhere" href={page.href} onclick={(event) => go(event, page.open)}>{@render lead(nameOf(id), '還有直打沒送出的字')}</a>
				{:else}
					<button type="button" class="elsewhere" onclick={() => (opened = id)}>{@render lead(nameOf(id), '還有直打沒送出的字')}</button>
				{/if}
			{/each}
			{#each shown as id, index (id)}
				{@const unsent = directTyping.kept[id] ?? { text: '', keys: [] }}
				{@const add = addOf(id)}
				{@const why = whyOf(add)}
				<section aria-labelledby="direct-kept-title-{index}">
					<p id="direct-kept-title-{index}" class="title">直打沒送出{id === pageId ? '' : `：${nameOf(id)}`}</p>
					{#if unsent.text}
						<!-- It scrolls, so the keyboard must reach it. -->
						<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
						<div class="text" role="group" aria-label="沒送出的字" tabindex="0">{unsent.text}</div>
					{/if}
					{#if unsent.keys.length}<p class="keys">沒送出的按鍵：{countsText(countKeys(unsent.keys))}</p>{/if}
					<div class="end" bind:clientHeight={endHeight}>
						{#if why}<p id="direct-kept-why-{index}" class="why">{why}</p>{/if}
						<!-- 丟掉 is at the far side of the send button and 加到輸入框. -->
						<div class="buttons">
							<button type="button" class="discard" onclick={() => discard(id)}>丟掉</button>
							{#if add}
								<button type="button" class="add" disabled={'reason' in add} aria-describedby={why ? `direct-kept-why-${index}` : undefined} onclick={() => put(id)}>加到輸入框</button>
							{/if}
						</div>
					</div>
				</section>
			{/each}
		</div>
		<!-- It scrolls on its own; this only shows that there is more. -->
		{#if above}<div class="more above" aria-hidden="true"><ChevronUp size="1em" /></div>{/if}
		{#if below}<div class="more below" style:bottom="{pinned ? endHeight : 0}px" aria-hidden="true"><ChevronDown size="1em" /></div>{/if}
	</div>
{/if}

<style>
	.said {
		position: absolute;
		width: 1px;
		height: 1px;
		margin: 0;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.kept-frame {
		position: relative;
		display: flex;
		flex-direction: column;
		min-height: 0;
	}
	.more {
		position: absolute;
		right: 0;
		left: 0;
		display: flex;
		justify-content: center;
		color: var(--muted);
		font-size: max(1rem, 16px, var(--min-font, 0px));
		line-height: 1;
		pointer-events: none;
	}
	/* A line too, as a fade alone is hardly seen on an e-reader. */
	.more.above {
		top: 0;
		border-top: 2px solid var(--muted);
		background: linear-gradient(var(--surface) 40%, transparent);
	}
	.more.below {
		border-bottom: 2px solid var(--muted);
		background: linear-gradient(transparent, var(--surface) 60%);
	}
	.kept {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		/* Where there is no room for all of it, it scrolls; a phone's dock says how tall it may be. */
		box-sizing: border-box;
		min-height: 0;
		max-height: 45dvh;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 0.5rem 1rem 0;
		border-top: 1px solid var(--line);
		background: var(--surface);
		font-size: max(1rem, 16px, var(--min-font, 0px));
		line-height: 1.6;
		pointer-events: auto;
	}
	section {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		min-width: 0;
	}
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.title {
		font-weight: 700;
	}
	.why {
		color: var(--muted);
	}
	/* Three lines, then it scrolls, and at its end what it is in does: it may be all that a finger can
	   start on. */
	.text {
		max-height: calc(3 * 1.6em + 0.6rem);
		padding: 0.3rem 0.6rem;
		overflow-y: auto;
		border-left: 3px solid var(--warn);
		background: var(--bg);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		user-select: text;
		-webkit-user-select: text;
	}
	.pinned .end {
		position: sticky;
		bottom: 0;
	}
	.end {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		margin-top: -0.4rem;
		padding: 0.4rem 0 0.5rem;
		background: var(--surface);
	}
	.elsewhere,
	section {
		flex: none;
	}
	.buttons {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
	}
	button,
	.elsewhere {
		min-width: 44px;
		min-height: 44px;
		font-size: inherit;
	}
	.elsewhere {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		padding: 0;
		border: 0;
		background: none;
		color: var(--accent);
		text-align: start;
	}
	.elsewhere:last-child {
		margin-bottom: 0.5rem;
	}
	.elsewhere .what {
		flex: none;
		max-width: 100%;
	}
	/* A long name is cut, never what is said of it. */
	.elsewhere .name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.discard {
		color: var(--danger);
	}
	@media (max-width: 760px) {
		.kept {
			max-height: none;
			padding: 0.5rem 0.6rem 0;
		}
	}
</style>
