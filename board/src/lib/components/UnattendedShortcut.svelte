<script lang="ts">
	// The 無人模式 button of a controller page's button row, left of the close: it says which mode
	// the controller is in. In manual with the form free to open, a tap opens the 開啟無人模式 form
	// (UnattendedDrawer) at once, since the menu would hold only that one button; otherwise a tap
	// opens the command line's 無人模式 menu (UnattendedMenu) under it.
	import { tick } from 'svelte';
	import Bot from '@lucide/svelte/icons/bot';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import { testDevice } from '#lib/board/test-device.svelte.ts';
	import { unattendedUi } from '#lib/board/unattended-ui.svelte.ts';
	import type { UnattendedView } from '#lib/board/unattended.ts';
	import UnattendedMenu from './UnattendedMenu.svelte';

	let { controllerId, view }: { controllerId: string; view: UnattendedView } = $props();

	let open = $state(false);
	let wrap = $state<HTMLElement>();
	let toggle = $state<HTMLButtonElement>();
	/** On while it holds a grant or waits for the controller's goal. */
	const on = $derived(view.state === 'active' || view.state === 'pending-goal');
	const updating = $derived(unattendedUi.updating[controllerId] === true);
	const label = $derived(updating ? '更新中' : on ? '無人' : '手動');
	/** The tap opens the form itself: the same test as the menu's 開啟無人模式… being enabled. */
	const direct = $derived(view.state === 'none' && testDevice.view === null && !updating);
	/** This button opened the form, so focus comes back here when it closes. */
	let launched = false;

	function press() {
		if (!direct) {
			open = !open;
			return;
		}
		open = false;
		launched = true;
		unattendedUi.form = { controllerId, editing: false };
	}
	$effect(() => {
		// The form is read first, so the effect runs again when it closes.
		if (unattendedUi.form?.controllerId === controllerId || !launched) return;
		launched = false;
		void tick().then(() => toggle?.focus({ preventScroll: true }));
	});
	$effect(() => {
		if (!open) return;
		const away = (event: Event) => {
			if (!(event.target instanceof Node && wrap?.contains(event.target))) open = false;
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key === 'Escape') open = false;
		};
		document.addEventListener('pointerdown', away);
		document.addEventListener('keydown', escape);
		return () => {
			document.removeEventListener('pointerdown', away);
			document.removeEventListener('keydown', escape);
		};
	});
</script>

{#if view.state !== 'unknown'}
	<div class="shortcut" bind:this={wrap}>
		<button
			type="button"
			class="toggle"
			class:on
			data-action="unattended"
			bind:this={toggle}
			aria-haspopup={direct ? 'dialog' : undefined}
			aria-expanded={direct ? undefined : open}
			aria-controls={open ? `unattended-shortcut-${controllerId}` : undefined}
			onclick={press}
			aria-label="無人模式：{label}"
			title="無人模式：{label}"
		>
			{#if updating}<span class="spinning" aria-hidden="true"><LoaderCircle size="1.1em" /></span>{:else}<Bot size="1.1em" aria-hidden="true" />{/if}
			<!-- The widest word sits under the shown one, so the button keeps its width when 更新中 comes and goes. -->
			<span class="state"><span aria-hidden="true" class="sizer">更新中</span><span>{label}</span></span>
		</button>
		{#if open}
			<div class="popup" id="unattended-shortcut-{controllerId}">
				<UnattendedMenu {controllerId} {view} ondone={() => (open = false)} />
			</div>
		{/if}
	</div>
{/if}

<style>
	.shortcut {
		position: relative;
	}
	/* A finger's width on a phone (ui-baseline). */
	.toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.35em;
		min-height: 44px;
	}
	@media (max-width: 480px) {
		.toggle {
			padding-inline: 0.55rem;
		}
	}
	.state {
		display: inline-grid;
		font-weight: 700;
	}
	.state > span {
		grid-area: 1 / 1;
	}
	.sizer {
		visibility: hidden;
	}
	.spinning {
		display: inline-flex;
	}
	.spinning :global(svg) {
		animation: spin 1s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.spinning :global(svg) {
			animation: none;
		}
	}
	.toggle.on {
		background: var(--selected-bg);
		border-color: var(--selected-bg);
		color: var(--selected-text);
	}
	.popup {
		position: absolute;
		left: 0;
		top: calc(100% + 0.3rem);
		z-index: 40;
		width: min(26rem, calc(100vw - 2rem));
		padding: 0.8rem 0.9rem;
		background: var(--surface);
		border: 2px solid var(--text);
		border-radius: var(--radius);
		box-shadow: 0 4px 16px rgb(0 0 0 / 0.35);
	}
</style>
