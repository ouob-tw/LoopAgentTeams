<script lang="ts">
	// The preview board's mark across the top of every page (#1041), with the commit it was built from.
	import { preview, PREVIEW_MARK } from '#lib/board/preview.ts';
</script>

<div class="preview-band" role="status" data-preview-band>
	<strong>{PREVIEW_MARK}</strong><span>{preview.commit}</span>
</div>

<style>
	.preview-band {
		position: sticky;
		top: 0;
		z-index: 40;
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.6rem;
		min-height: 1.9rem;
		background: var(--warn);
		color: var(--bg);
		font-size: max(1rem, var(--min-font, 0px));
		white-space: nowrap;
	}
	span {
		font-family: ui-monospace, monospace;
	}
</style>
