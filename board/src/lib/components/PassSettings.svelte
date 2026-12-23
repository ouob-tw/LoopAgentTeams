<script lang="ts">
	// 通行證 in the settings dialog's 帳號與分享: every pass the board gives, one row each. They stay
	// separate passes: each is made, replaced and disabled in its own row (MorariPassSettings.svelte).
	import MorariPassSettings from './MorariPassSettings.svelte';

	let morari = $state() as MorariPassSettings;
	let line = $state() as MorariPassSettings;

	/** Read every pass's state again; called when the dialog opens. */
	export const load = () => Promise.all([morari.load(), line.load()]);
</script>

<section class="passes" aria-label="通行證">
	<h4>通行證</h4>
	<div class="rows">
		<MorariPassSettings bind:this={morari} kind="morari" />
		<MorariPassSettings bind:this={line} kind="line" />
	</div>
</section>

<style>
	h4 {
		margin: 0 0 0.35rem;
		font-size: max(0.8rem, var(--min-font, 0px));
		color: var(--muted);
	}
	/* One frame, the rows parted by a line. */
	.rows {
		border: 1px solid var(--line);
		border-radius: var(--radius);
	}
	.rows > :global(* + *) {
		border-top: 1px solid var(--line);
	}
	@media (max-width: 600px) {
		h4 {
			margin-bottom: 0.15rem;
		}
	}
</style>
