<script lang="ts">
	// One alias or fixed use of the 模型 settings: its model, picked from the menu or typed, saved with
	// ✓. While the board checks and saves it only this row is held, and nothing in it moves: the two
	// buttons and what stands in for them share one place. Refused, it shows the old model again and why.
	import { tick } from 'svelte';
	import Check from '@lucide/svelte/icons/check';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import Pencil from '@lucide/svelte/icons/pencil';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import X from '@lucide/svelte/icons/x';
	import { CLIENT_LABELS, refusalText, type ModelItem, type ModelRefusal } from '#lib/board/model-settings.ts';

	let {
		entry,
		options,
		locked,
		save
	}: {
		entry: ModelItem;
		/** The names the menu offers. */
		options: string[];
		/** Shown only: this device may not change it, or the file is broken. */
		locked: boolean;
		/** Save a model, null for the default; why not when it was refused. */
		save: (model: string | null) => Promise<ModelRefusal | null>;
	} = $props();

	/** The menu's last entry. No model name has a space. */
	const OTHER = 'other name';

	/** Picked or typed, not saved yet. */
	let draft = $state<string | null>(null);
	let typing = $state(false);
	let sending = $state<'check' | 'restore' | null>(null);
	let refused = $state<{ tried: string; why: ModelRefusal } | null>(null);
	let saved = $state(false);
	let row: HTMLElement;

	const id = $derived(`model-${entry.item.replace('.', '-')}`);
	const shown = $derived(draft ?? entry.model);
	const held = $derived(locked || sending !== null);
	const changed = $derived(draft !== null && draft.trim() !== '' && draft.trim() !== entry.model);
	const problem = $derived(refused && refusalText(refused.why));

	async function focus(selector: string) {
		await tick();
		row.querySelector<HTMLElement>(selector)?.focus();
	}

	function pick(select: HTMLSelectElement) {
		const { value } = select;
		// Until it is saved the menu keeps what the row shows.
		refused = null;
		saved = false;
		if (value === OTHER) {
			typing = true;
			draft = '';
			void focus('textarea');
		} else draft = value === entry.model ? null : value;
	}

	/** The arrows open a closed menu, as on a Mac, instead of picking from it unseen: past the last
	 *  model they would land in the text box. */
	function open(event: KeyboardEvent & { currentTarget: HTMLSelectElement }) {
		if (!/^(Arrow|Page|Home$|End$)/.test(event.key) || event.altKey) return;
		const select = event.currentTarget;
		try {
			if (select.matches(':open')) return;
			select.showPicker();
			event.preventDefault();
		} catch {
			// A browser that cannot tell or open it keeps its own way.
		}
	}

	function cancel() {
		draft = null;
		typing = false;
		void focus('select');
	}

	async function send(model: string | null) {
		if (held) return;
		sending = model === null || model === entry.default ? 'restore' : 'check';
		refused = null;
		saved = false;
		// The button pressed is gone while it is sent.
		void focus('.busy');
		const why = await save(model);
		refused = why && { tried: model ?? entry.default, why };
		saved = !why;
		const mine = row.contains(document.activeElement);
		sending = null;
		draft = null;
		typing = false;
		// A file found broken holds the menu: then to why.
		if (mine) await focus('select:not(:disabled), .problem');
	}

	function keys(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key === 'Enter') {
			event.preventDefault();
			if (changed) void send(draft!.trim());
		} else if (event.key === 'Escape') {
			// Not the dialog too.
			event.preventDefault();
			event.stopPropagation();
			cancel();
		}
	}
</script>

<li bind:this={row} data-model-item={entry.item} aria-busy={sending !== null}>
	<div class="head">
		<span class="name" id={`${id}-name`}>{entry.label}</span>
		{#if !entry.label.includes(CLIENT_LABELS[entry.client] ?? entry.client)}<span class="client">{CLIENT_LABELS[entry.client] ?? entry.client}</span>{/if}
		{#if entry.fixedBy}
			<span class="mark">環境變數</span>
		{:else if entry.overridden}
			<span class="mark changed"><Pencil size="0.9em" aria-hidden="true" />已改過</span>
		{:else}
			<span class="mark">預設</span>
		{/if}
	</div>
	{#if entry.fixedBy}
		<p>{entry.fixedBy.model}<br /><span class="client">由 {entry.fixedBy.name} 指定</span></p>
	{:else}
		<div class="line">
			{#if typing}
				<textarea
					rows="1"
					maxlength="200"
					autocomplete="off"
					autocapitalize="off"
					spellcheck="false"
					aria-labelledby={`${id}-name`}
					placeholder="模型名稱"
					readonly={sending !== null}
					bind:value={draft}
					onkeydown={keys}
				></textarea>
			{:else}
				<!-- The menu lies unseen over its own text: a closed one would cut a long name off. -->
				<div class="pick" class:held={held} class:draft={draft !== null}>
					<span class="value" aria-hidden="true">{shown}</span>
					<ChevronDown size="1em" aria-hidden="true" />
					<select
						aria-labelledby={`${id}-name`}
						aria-describedby={problem ? `${id}-problem` : undefined}
						disabled={held}
						value={shown}
						onkeydown={open}
						onchange={(event) => pick(event.currentTarget)}
					>
						{#each options as name (name)}
							<option value={name}>{name}{name === entry.default ? '（預設）' : ''}</option>
						{/each}
						<option value={OTHER}>輸入其他名稱……</option>
					</select>
				</div>
			{/if}
			<div class="actions">
				{#if sending}
					<span class="busy" role="status" tabindex="-1"><span class="spinner" aria-hidden="true"></span>{sending === 'check' ? '確認中' : '還原中'}</span>
				{:else if draft !== null}
					<button type="button" class="icon save" data-save aria-label={`儲存 ${entry.label}`} title="儲存" disabled={!changed || locked} onclick={() => send(draft!.trim())}><Check size="1.25em" aria-hidden="true" /></button>
					<button type="button" class="icon" data-cancel aria-label={`取消變更 ${entry.label}`} title="取消" onclick={cancel}><X size="1.25em" aria-hidden="true" /></button>
				{:else if entry.overridden}
					<button type="button" class="icon" data-restore aria-label={`還原 ${entry.label} 為預設（${entry.default}）`} title={`還原為預設（${entry.default}）`} disabled={locked} onclick={() => send(null)}><RotateCcw size="1.15em" aria-hidden="true" /></button>
				{/if}
			</div>
		</div>
	{/if}
	{#if problem}
		<div class="problem" role="alert" tabindex="-1" id={`${id}-problem`}>
			<p>✕ {refused!.tried}<br />{problem.text}</p>
			{#if problem.detail}<details><summary>詳細原因</summary><p>{problem.detail}</p></details>{/if}
		</div>
	{/if}
	<span class="spoken" role="status">{saved ? `${entry.label} 已儲存` : ''}</span>
</li>

<style>
	li {
		position: relative;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		padding: 0.6rem 0;
		border-top: 1px solid var(--line);
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.5rem;
		align-items: center;
	}
	.name {
		font-weight: 700;
	}
	.client {
		color: var(--muted);
	}
	.mark {
		display: inline-flex;
		gap: 0.3em;
		align-items: center;
		margin-left: auto;
		padding: 0 0.6em;
		color: var(--muted);
	}
	.mark.changed {
		border-radius: var(--radius-pill);
		background: var(--selected-bg);
		color: var(--selected-text);
		font-weight: 700;
	}
	.line {
		display: flex;
		gap: 0.4rem;
		align-items: center;
	}
	.pick {
		position: relative;
		display: flex;
		flex: 1;
		gap: 0.5rem;
		align-items: center;
		min-width: 0;
		min-height: max(44px, 2.75rem);
		padding: 0.35rem 0.6rem;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--bg);
	}
	.pick:focus-within {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
	.pick.draft {
		border-color: var(--accent);
	}
	.pick.held {
		border-color: var(--muted);
		border-style: dashed;
		color: var(--muted);
	}
	.pick :global(svg) {
		flex: none;
	}
	.value {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	/* Said again: the light theme draws a disabled select. */
	.pick select,
	.pick select:disabled {
		position: absolute;
		inset: -1px;
		width: calc(100% + 2px);
		height: calc(100% + 2px);
		opacity: 0;
	}
	textarea {
		flex: 1;
		min-width: 0;
		min-height: max(44px, 2.75rem);
		resize: none;
		field-sizing: content;
		line-height: 1.5;
		overflow-wrap: anywhere;
	}
	textarea[readonly] {
		border-color: var(--muted);
		border-style: dashed;
		color: var(--muted);
	}
	/* As wide with two buttons, one, none or 確認中, so the name beside it never wraps anew. */
	.actions {
		display: flex;
		flex: none;
		gap: 0.25rem;
		justify-content: flex-end;
		width: max(92px, 5.75rem, 5.6 * var(--min-font, 0px));
	}
	.icon {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: max(44px, 2.75rem);
		height: max(44px, 2.75rem);
		padding: 0;
		border-color: transparent;
		background: none;
	}
	.icon:hover:not(:disabled) {
		border-color: var(--line);
	}
	/* The light theme frames a disabled button. */
	.actions .icon:disabled {
		border-color: transparent;
	}
	.save:not(:disabled) {
		background: var(--selected-bg);
		color: var(--selected-text);
	}
	.busy {
		display: inline-flex;
		gap: 0.4em;
		align-items: center;
		min-height: max(44px, 2.75rem);
		white-space: nowrap;
	}
	.busy:focus {
		outline: none;
	}
	.spinner {
		flex: none;
		width: 1em;
		height: 1em;
		border: 2px solid var(--accent);
		border-right-color: transparent;
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	/* Without motion the open ring and the word beside it stay. */
	@media (prefers-reduced-motion: reduce) {
		.spinner {
			animation: none;
		}
	}
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.problem {
		color: var(--danger);
	}
	.problem details {
		color: var(--muted);
	}
	summary {
		display: flex;
		align-items: center;
		min-height: max(44px, 2.75rem);
		cursor: pointer;
	}
	summary::before {
		content: '▸';
		margin-right: 0.4em;
	}
	details[open] > summary::before {
		content: '▾';
	}
	.spoken {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
</style>
