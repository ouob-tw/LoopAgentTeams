<script lang="ts">
	// What 直打 did not send, once it ended, over the command line and the 按鍵面板: only on the page of
	// the agent it was typed for, and it goes into the box only by the user's press. Other pages have
	// one line that leads there; text of an agent with no page left opens from that line. Nothing here
	// moves what is below it, and its buttons do nothing just after it appeared or changed under a finger.
	import { directTyping } from '#lib/board/direct-typing.svelte.ts';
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
		onadd: (text: string) => void;
		/** As for the command line: no room for now. */
		away: boolean;
	} = $props();

	/** How long its buttons do nothing after the area appears, or shows another's or other text or keys. */
	const SETTLE_MS = 600;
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
	const shown = $derived(
		opened !== null && ids.includes(opened) && !pageOf(opened) ? opened : pageId !== undefined && ids.includes(pageId) ? pageId : undefined
	);
	const others = $derived(ids.filter((id) => id !== shown && id !== pageId));
	const unsent = $derived(shown === undefined ? undefined : directTyping.kept[shown]);
	const add = $derived(!unsent?.text ? null : shown === pageId ? adding(unsent.text) : { reason: '它的頁面已經不在，只能複製' });
	const why = $derived(!add ? null : 'reason' in add ? add.reason : add.names ? `會在開頭加上 ${add.names}` : null);

	let since = 0;
	$effect.pre(() => {
		// `unsent` is another object whenever its text or keys change.
		void [shown, hidden, unsent];
		since = performance.now();
	});
	const settling = () => performance.now() - since < SETTLE_MS;
	function discard() {
		if (shown !== undefined && !settling()) directTyping.drop(shown);
	}
	function put() {
		if (shown === undefined || !unsent || !add || 'reason' in add || settling()) return;
		const { text } = unsent;
		directTyping.drop(shown);
		onadd(text);
	}
	function go(event: MouseEvent, open: () => void) {
		// A click that asks for another tab or window stays the browser's.
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		open();
	}
</script>

{#snippet lead(name: string, what: string)}<span class="name">{name}</span> <span class="what">{what} ›</span>{/snippet}

<!-- Always there, so that it is read out when it changes; never the text itself. -->
<p class="said" role="status">{hidden ? '' : unsent ? '直打有沒送出的內容' : ''}</p>
{#if !hidden && ids.length}
	<div class="kept">
		{#if others.length}
			{@const first = others[0]}
			{@const page = pageOf(first)}
			{@const what = `${others.length > 1 ? `等 ${others.length} 個 Agent ` : ''}還有直打沒送出的字`}
			{#if page}
				<a class="elsewhere" href={page.href} onclick={(event) => go(event, page.open)}>{@render lead(nameOf(first), what)}</a>
			{:else}
				<button type="button" class="elsewhere" onclick={() => (opened = first)}>{@render lead(nameOf(first), what)}</button>
			{/if}
		{/if}
		{#if unsent}
			<section aria-labelledby="direct-kept-title">
				<p id="direct-kept-title" class="title">直打沒送出{shown === pageId ? '' : `：${nameOf(shown!)}`}</p>
				{#if unsent.text}
					<!-- It scrolls, so the keyboard must reach it. -->
					<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
					<div class="text" role="group" aria-label="沒送出的字" tabindex="0">{unsent.text}</div>
				{/if}
				{#if unsent.keys.length}<p class="keys">沒送出的按鍵：{countsText(countKeys(unsent.keys))}</p>{/if}
				<div class="end">
					{#if why}<p id="direct-kept-why" class="why">{why}</p>{/if}
					<!-- 丟掉 is at the far side of the send button and 加到輸入框. -->
					<div class="buttons">
						<button type="button" class="discard" onclick={discard}>丟掉</button>
						{#if add}
							<button type="button" class="add" disabled={'reason' in add} aria-describedby={why ? 'direct-kept-why' : undefined} onclick={put}>加到輸入框</button>
						{/if}
					</div>
				</div>
			</section>
		{/if}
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
	/* Three lines, then it scrolls. */
	.text {
		max-height: calc(3 * 1.6em + 0.6rem);
		padding: 0.3rem 0.6rem;
		overflow-y: auto;
		overscroll-behavior: contain;
		border-left: 3px solid var(--warn);
		background: var(--bg);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		user-select: text;
		-webkit-user-select: text;
	}
	/* The reason and the buttons stay in sight, and where they are, however much is over them. */
	.end {
		position: sticky;
		bottom: 0;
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
