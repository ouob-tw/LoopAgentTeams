<script lang="ts">
	// The preview board's mark across the top of every page (#1041), with the commit it was built from.
	import { preview, PREVIEW_MARK } from '#lib/board/preview.ts';
</script>

<div class="preview-band" role="status" data-covers="top" data-preview-band>
	<strong>{PREVIEW_MARK}</strong><span>{preview.commit}</span>
</div>

<style>
	/* Whatever sticks to the top or fills the screen keeps clear of the band by this much. */
	:global(:root:has([data-preview-band])) {
		--preview-h: max(1.9rem, calc(var(--min-font, 0px) * 1.6));
		/* All the bands at the top: a layer over the page starts below them. */
		--bands-h: var(--preview-h);
	}
	:global(:root:has([data-preview-band]):has(.page.testing)) {
		--bands-h: calc(1.9rem + var(--preview-h));
	}
	/* Under the test device's band. */
	:global(.page.testing) > .preview-band {
		top: 1.9rem;
	}
	.preview-band {
		position: sticky;
		top: 0;
		z-index: 40;
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.6rem;
		height: var(--preview-h, 1.9rem);
		background: var(--warn);
		color: var(--bg);
		font-size: max(1rem, var(--min-font, 0px));
		white-space: nowrap;
	}
	span {
		font-family: ui-monospace, monospace;
	}
</style>
