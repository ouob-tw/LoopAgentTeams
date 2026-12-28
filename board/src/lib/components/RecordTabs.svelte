<script lang="ts" generics="T extends string">
	// A page's records, one tab at a time: the tab strip, then a panel for each tab. All panels stay
	// mounted, so a conversation keeps its place and its live feed. Tabs and panels are identified by
	// their IDs alone, as one strip is on the screen at a time.
	import type { Snippet } from 'svelte';
	import TranslateToggle from './TranslateToggle.svelte';
	import VoiceWave from './VoiceWave.svelte';

	let {
		tabs,
		tab = $bindable(),
		ariaLabel,
		panel,
		translateTab
	}: {
		/** In order; a count is shown after the label unless it is null. */
		tabs: readonly { id: T; label: string; count: number | null }[];
		/** The tab shown. */
		tab: T;
		/** What the strip lists, for screen readers. */
		ariaLabel: string;
		/** A tab's panel content. */
		panel: Snippet<[T]>;
		/** The tab that holds a conversation: the translation button sits at the strip's end while it is shown. */
		translateTab: T;
	} = $props();

	function tabKeys(event: KeyboardEvent) {
		const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
		if (!step) return;
		event.preventDefault();
		const at = tabs.findIndex((entry) => entry.id === tab);
		tab = tabs[(at + step + tabs.length) % tabs.length].id;
		(event.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-tab="${tab}"]`)?.focus();
	}

	// The open tab in view in its strip, however it was opened: a click, an arrow key or the page.
	// A count that arrives later widens the tabs: the open tab is brought back into view then only
	// if it was whole in view just before, so a strip the user has slid elsewhere stays there.
	let strip = $state<HTMLElement>();
	/** The tab last brought into view, and whether it was whole in view before the counts changed. */
	let revealed: string | undefined;
	let wasWhole = false;
	const open = () => strip?.querySelector<HTMLElement>(`[data-tab="${tab}"]`);
	function whole(button: HTMLElement) {
		const shown = strip!.getBoundingClientRect();
		const at = button.getBoundingClientRect();
		return at.left >= shown.left - 1 && at.right <= shown.right + 1;
	}
	$effect.pre(() => {
		void tabs.map((entry) => entry.count);
		const button = open();
		wasWhole = !!button && whole(button);
	});
	$effect(() => {
		void tabs.map((entry) => entry.count);
		const button = open();
		if (!strip || !button || (tab === revealed && !wasWhole)) return;
		revealed = tab;
		const shown = strip.getBoundingClientRect();
		const at = button.getBoundingClientRect();
		if (at.left < shown.left) strip.scrollLeft -= shown.left - at.left;
		else if (at.right > shown.right) strip.scrollLeft += at.right - shown.right;
	});
</script>

<!-- svelte-ignore a11y_interactive_supports_focus -->
<div class="tabbar">
	<div class="tabs" bind:this={strip} role="tablist" aria-label={ariaLabel} onkeydown={tabKeys}>
		{#each tabs as entry (entry.id)}
			<button
				type="button"
				role="tab"
				id="tab-{entry.id}"
				data-tab={entry.id}
				aria-selected={tab === entry.id}
				aria-controls="panel-{entry.id}"
				tabindex={tab === entry.id ? 0 : -1}
				onclick={() => (tab = entry.id)}
			>
				{entry.label}{#if entry.id === 'voice'}<VoiceWave />{/if}{#if entry.count !== null}<small>{entry.count}</small>{/if}
			</button>
		{/each}
	</div>
	{#if tab === translateTab}<TranslateToggle />{/if}
</div>

{#each tabs as entry (entry.id)}
	<div class="tabpanel" role="tabpanel" id="panel-{entry.id}" aria-labelledby="tab-{entry.id}" hidden={tab !== entry.id}>
		{@render panel(entry.id)}
	</div>
{/each}

<style>
	.tabbar {
		display: flex;
		border-bottom: 1px solid var(--line);
	}
	/* Tabs that do not fit scroll sideways inside the strip; the page itself never does. The strip,
	   not each tab, reaches over the line, so its scrolling does not cut the open tab's underline. */
	.tabs {
		display: flex;
		flex: 1;
		min-width: 0;
		gap: 0.1rem;
		margin-bottom: -1px;
		overflow-x: auto;
		scrollbar-width: thin;
	}
	.tabs button {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 0.35rem;
		white-space: nowrap;
		/* Narrow enough that a controller's eight tabs fit the content column of a 1280px window, a call's wave too. */
		padding: 0.4rem 0.2rem;
		border: 0;
		border-bottom: 2px solid transparent;
		border-radius: 0;
		background: none;
		font-size: max(0.85rem, var(--min-font, 0px));
		color: var(--muted);
	}
	.tabs button[aria-selected='true'] {
		border-bottom-color: var(--accent);
		color: var(--text);
		font-weight: 600;
	}
	.tabs small {
		padding: 0 0.4rem;
		border-radius: var(--radius-pill);
		background: color-mix(in srgb, var(--text) 10%, var(--bg));
		font-size: max(0.7rem, var(--min-font, 0px));
		font-weight: 400;
	}
	.tabpanel {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}
	.tabpanel[hidden] {
		display: none;
	}

	/* Light theme: the open tab is underlined in the text colour. */
	:global(:root[data-theme='light']) .tabs button[aria-selected='true'] {
		border-bottom-color: var(--text);
	}

	/* A phone: the tabs share the width, none narrower than its label and count. */
	@media (max-width: 760px) {
		.tabs button {
			flex: 1 0 0;
			min-width: max-content;
			justify-content: center;
			padding: 0.5rem 0.3rem;
		}
	}
	/* A call's wave may push a phone's strip past its width: it still scrolls, with no scrollbar to
	   lie over the open tab's mark. */
	@media (max-width: 760px) {
		.tabs:has(:global(.wave)) {
			scrollbar-width: none;
		}
	}
</style>
