<script lang="ts">
	// The 終端分頁: the last lines of the agent's Herdr pane with its colours, secrets masked by the
	// server, followed as it changes while the tab is shown and not at all otherwise. The box has no
	// frame, rounding or margin of its own: it bleeds out over the page's padding, so the screen lies
	// flat from the tab strip to the command line and edge to edge, with half a character's room
	// either side of the text. Its bottom line stays at the box's bottom, and
	// lines too long for it, or more than fit, slide inside it. An update leaves it where it was slid to.
	// In the light theme the box takes the board's white background and the Herdr light theme's text and basic colours, with
	// no filter, and colours a program names itself (256, true colour) as it sent them. The text can be
	// selected and copied.
	// Keys go through the 按鍵面板 on a phone (DockKeys), under the command line where the keyboard was; why keys
	// cannot go now shows above the screen; nothing does while all is well.
	// On a computer a click on the screen starts direct operation: a thin line shows along the top and
	// the 終端 tab takes the accent colour (the page reads `screenView.direct`), and keys
	// pressed go into the pane (`pressInput`), Esc too, until a click elsewhere takes the focus away.
	// The focus goes to a text box, so an input method composes in it. It shows only while one does,
	// at the screen's bottom left (Herdr does not tell where the terminal's cursor is), and the input
	// method places its own window by it. Only the text the composition ends with is sent, and only to
	// the agent it began for; leaving in the middle ends it too. A click that leaves text selected ends direct operation instead, so the text can be copied.
	import { page } from '$app/state';
	import Lock from '@lucide/svelte/icons/lock';
	import { TEST_DEVICE_NOT_OWNED } from '#lib/board/test-device.ts';
	import { screenView } from '#lib/board/screen-view.svelte.ts';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { BASIC, KEY_UNSUPPORTED_TEXT, KEYS_UNSURE_TEXT, pressInput, screenLines, trimmedLines, type ScreenUpdate } from '#lib/board/screen.ts';
	import { toasts } from '#lib/board/toasts.svelte.ts';

	let {
		agentId,
		active,
		unavailable = null
	}: {
		/** The agent whose pane is shown. */
		agentId: string;
		/** Whether the tab is shown: the screen is followed only then. */
		active: boolean;
		/** Why there is no screen to show at all, as a closed agent's tab says; null when there is one. */
		unavailable?: string | null;
	} = $props();

	/** How soon a stream the browser gave up on is opened again. */
	const RETRY_MS = 3_000;
	/** The agent whose screen is followed, null while none is. A value: the parent's props are read
	 *  again with every list the board reads, and the same agent must not open its stream again,
	 *  which would leave the page without a screen for a moment. */
	const following = $derived(active && !unavailable ? agentId : null);
	$effect(() => {
		const id = following;
		if (id === null) return;
		screenView.open(id);
		// EventSource connects again by itself after a drop, and the server sends the latest screen
		// then. One the browser gave up on (the server answered with an error) is opened again here.
		let source: EventSource;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const connect = () => {
			source = new EventSource(`/api/agents/screen/events?session=${encodeURIComponent(id)}`);
			source.addEventListener('screen', (event) => screenView.received(id, JSON.parse((event as MessageEvent).data) as ScreenUpdate));
			source.addEventListener('error', () => {
				if (source.readyState !== EventSource.CLOSED) return;
				screenView.received(id, { ok: false, reason: '和看板伺服器的連線中斷，稍後自動重連', recovered: [] });
				retry = setTimeout(connect, RETRY_MS);
			});
		};
		connect();
		return () => {
			clearTimeout(retry);
			source.close();
			screenView.close(id);
		};
	});

	const update = $derived(screenView.agentId === agentId ? screenView.update : null);
	/** The last screen read, kept while a read fails so the user still sees it. */
	let kept = $state.raw<{ agentId: string; text: string } | null>(null);
	$effect(() => {
		if (update?.ok) kept = { agentId, text: update.text };
	});
	const shownText = $derived(kept?.agentId === agentId ? kept.text : null);
	const lines = $derived(shownText === null ? [] : trimmedLines(screenLines(shownText)));

	// The screen's colours by theme, as `light-dark(light, dark)` so a change of theme shows at once: the dark
	// theme's own, and in the light theme the Herdr light theme's (the server reads it from Herdr's
	// settings). `--ansi-N` are the basic colours the runs name.
	const colours = $derived.by(() => {
		const light = (page.data as { screenTheme: { background: string; foreground: string; basic: string[] } }).screenTheme;
		// light-dark() takes the light colour first.
		const pair = (dark: string, bright: string) => `light-dark(${bright}, ${dark})`;
		return [`--screen-bg:${pair('#0b0c0e', light.background)}`, `--screen-fg:${pair('#d4d4d4', light.foreground)}`, ...BASIC.map((dark, index) => `--ansi-${index}:${pair(dark, light.basic[index])}`)].join(';');
	});

	let scroller = $state<HTMLElement>();
	let pre = $state<HTMLElement>();
	/** Whether a finger or the mouse is sliding the box now. */
	let sliding = false;
	// A narrower update would pull a box slid sideways back to the left: it keeps the width it is at
	// until slid back. While a slide goes on it keeps the whole width, so the slide is not cut short;
	// once it ends, only as far as it was slid to.
	function keepWidth() {
		if (!scroller || !pre) return;
		pre.style.minWidth = sliding ? `${pre.offsetWidth}px` : scroller.scrollLeft > 0 ? `${scroller.scrollLeft + scroller.clientWidth}px` : '';
	}
	$effect.pre(() => {
		void lines;
		keepWidth();
	});
	function slideEnded() {
		if (!sliding) return;
		sliding = false;
		keepWidth();
	}
	/** Whether keys pressed now go into the pane: on a computer, the text box took the focus,
	 *  and it stays in the box (a click inside moves it to the box for a moment). */
	let direct = $state(false);
	$effect(() => {
		screenView.direct = direct && active;
		return () => (screenView.direct = false);
	});
	let box = $state<HTMLElement>();
	let catcher = $state<HTMLTextAreaElement>();
	const directable = $derived(!screenView.phone && !testDevice.locks(agentId));

	function enter() {
		if (!directable) return;
		// Focusing the text box would drop text the click left selected.
		if (getSelection()?.isCollapsed ?? true) catcher?.focus({ preventScroll: true });
		else direct = false;
	}
	function keydown(event: KeyboardEvent) {
		if (!direct || event.isComposing || event.keyCode === 229) return;
		const input = pressInput(event);
		if (input === null) return;
		event.preventDefault();
		if (input === 'unsupported') toasts.show('info', KEY_UNSUPPORTED_TEXT);
		else screenView.press(input);
	}

	/** Whether an input method is composing in the text box, which then shows. */
	let composing = $state(false);
	/** The agent the composition under way began for; null while none is, or once it is given up. */
	let composingFor: string | null = null;
	function compositionStarted() {
		composing = true;
		composingFor = screenView.agentId;
	}
	function composed(event: CompositionEvent) {
		const own = composingFor !== null && composingFor === screenView.agentId;
		composing = false;
		composingFor = null;
		if (event.data && own) screenView.press({ text: event.data });
		if (catcher) catcher.value = '';
	}
	// A composition still under way when another agent or tab shows, or the text box goes away, is
	// given up before the blur ends it, so its text does not go to the agent shown now. A click that
	// changes them takes the focus first: that end goes to the composition's own agent.
	$effect(() => {
		const [agent, operable] = [following, directable];
		if (composingFor === null || (composingFor === agent && operable)) return;
		composingFor = null;
		composing = false;
		catcher?.blur();
	});

	// A press on the screen's own scroll bars would move the focus to the box, which ends a composition.
	// Without that it still slides the screen. Only bars that take room are known from the text; other
	// presses are left as they are.
	function scrollBarPressed(event: MouseEvent) {
		if (!composing || !scroller || event.target !== scroller) return;
		const { left, top } = scroller.getBoundingClientRect();
		if (event.clientX - left >= scroller.clientWidth || event.clientY - top >= scroller.clientHeight) event.preventDefault();
	}

	const status = $derived(screenView.agentId !== agentId ? null : screenView.waiting ? 'waiting' : !update ? 'loading' : update.ok ? 'live' : 'failed');
</script>

{#if unavailable}
	<p class="empty">{unavailable}</p>
{:else}
	<div class="screen-panel" data-status={status}>
		{#if testDevice.locks(agentId)}
			<p class="state locked" role="status" data-note="test-device"><Lock size="1em" aria-hidden="true" />{TEST_DEVICE_NOT_OWNED}</p>
		{:else if status === 'waiting' || status === 'failed'}
			<p class="state" role="status">
				{#if status === 'waiting'}
					{KEYS_UNSURE_TEXT}；重新讀到畫面後才能再按{#if update && !update.ok}。重新讀畫面失敗：{update.reason}{/if}
				{:else if update && !update.ok}
					{update.reason}
				{/if}
			</p>
		{/if}
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
		<div
			class="box"
			class:direct
			style={colours}
			bind:this={box}
			tabindex={directable ? -1 : undefined}
			onclick={enter}
			onkeydown={keydown}
			onfocusin={(event) => {
				if (event.target === catcher) direct = directable;
			}}
			onfocusout={(event) => (direct = directable && !!box && box.contains(event.relatedTarget as Node | null))}
		>
			{#if directable}
				<textarea
					class="catcher"
					class:composing
					bind:this={catcher}
					aria-label="直接操作"
					autocomplete="off"
					autocapitalize="off"
					spellcheck="false"
					onblur={() => (composing = false)}
					oncompositionstart={compositionStarted}
					oncompositionupdate={() => (composing = true)}
					oncompositionend={composed}
					oninput={(event) => {
						if (!(event instanceof InputEvent && event.isComposing)) event.currentTarget.value = '';
					}}
					onpaste={(event) => event.preventDefault()}
				></textarea>
			{/if}
			<div
				class="scroller"
				bind:this={scroller}
				onmousedown={scrollBarPressed}
				ontouchstart={() => (sliding = true)}
				ontouchend={(event) => {
					// Another finger still down slides on.
					if (!event.touches.length) slideEnded();
				}}
				ontouchcancel={slideEnded}
				onpointerdown={(event) => {
					// The mouse may be let go outside the box, dragging its scroll bar.
					if (event.pointerType !== 'mouse') return;
					sliding = true;
					addEventListener('pointerup', slideEnded, { once: true });
				}}
			>
				{#if shownText !== null}
					<pre bind:this={pre}>{#each lines as line, row (row)}{#each line as run, index (index)}<span style={run.style || null}>{run.text}</span>{/each}{'\n'}{/each}</pre>
				{:else if status === 'loading'}
					<p class="loading">讀取畫面中…</p>
				{/if}
			</div>
		</div>
	</div>
{/if}

<style>
	.screen-panel {
		display: flex;
		flex: 1;
		flex-direction: column;
		gap: 0.35rem;
		min-width: 0;
		min-height: 0;
		/* Over the page's padding, which the page names (`--edge-x`, `--edge-top`; without them, no bleed): the screen touches the strip above and both edges. */
		margin: calc(-1 * var(--edge-top, 0px)) calc(-1 * var(--edge-x, 0px)) 0;
	}
	.state.locked {
		display: flex;
		align-items: center;
		gap: 0.35em;
	}
	.state {
		margin: 0;
		color: var(--warn);
		font-size: max(0.8rem, var(--min-font, 0px));
	}
	.box {
		position: relative;
		flex: 1;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
	}
	/* Drawn over the screen, so the line takes no room and the text does not move. */
	.box.direct::after {
		position: absolute;
		inset: 0 0 auto;
		height: 2px;
		background: var(--accent);
		content: '';
		pointer-events: none;
	}
	.box:focus {
		outline: none;
	}
	/* The terminal's own colours, dark inside whatever the theme: see the file's comment. Reversed, so the
	   bottom line stays at the bottom however tall the box, and where it was slid up to holds as lines
	   change. Sliding it does not go on to the page. */
	.scroller {
		display: flex;
		flex-direction: column-reverse;
		align-items: flex-start;
		height: 100%;
		overflow: auto;
		overscroll-behavior: contain;
		scrollbar-width: thin;
		background: var(--screen-bg);
		color: var(--screen-fg);
	}
	/* Takes the keys, out of sight and taking no room. */
	.catcher {
		position: absolute;
		bottom: 0;
		left: 0;
		width: 1px;
		height: 1px;
		padding: 0;
		border: 0;
		opacity: 0;
		resize: none;
		overflow: hidden;
		pointer-events: none;
	}
	/* Over the screen, as wide as its text up to the screen's width, then on more lines. Clicks go to
	   the screen under it. */
	.catcher.composing {
		box-sizing: border-box;
		width: auto;
		max-width: 100%;
		height: auto;
		max-height: 100%;
		padding: 0.2rem 0.5ch;
		border: 1px solid var(--accent);
		opacity: 1;
		overflow: auto;
		overflow-wrap: anywhere;
		/* The light theme's colours in both themes: Chrome marks the text yellow when the input method
		   names no colour of its own, and light text cannot be read on it. */
		color-scheme: light;
		background: var(--screen-bg);
		color: var(--screen-fg);
		/* Small phonetic marks need more size than the screen's smallest text. */
		font-size: max(16px, var(--screen-font, 16px));
		line-height: 1.4;
		field-sizing: content;
	}
	.catcher:focus {
		outline: none;
	}
	@supports not (field-sizing: content) {
		.catcher.composing {
			width: 100%;
			height: 5lh;
		}
	}
	/* Latin monospace fonts first: under the page's zh-Hant, the generic monospace may be a CJK font
	   that draws box lines and arrows twice as wide, which breaks the terminal's columns. */
	.catcher,
	pre {
		font-family: ui-monospace, 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', 'Noto Sans Mono', 'Roboto Mono', 'Droid Sans Mono', monospace;
	}
	/* Between close and loose: rows apart enough to read, box lines broken by small gaps only. */
	pre {
		flex: none;
		margin: 0;
		padding: 0.4rem 0.5ch;
		font-size: var(--screen-font, 16px);
		line-height: 1.35;
		white-space: pre;
		width: max-content;
		min-width: 100%;
		user-select: text;
	}
	/* Between the screen's own text and background, whichever theme. */
	.loading {
		margin: 0.4rem 0.5ch;
		color: color-mix(in srgb, var(--screen-fg) 60%, var(--screen-bg));
	}
	.empty {
		margin: 0.6rem 0;
		color: var(--muted);
	}
</style>
