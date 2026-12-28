<script lang="ts">
	// A wave as high as the sound it is given: at level 0 its bars stay low and still. Nothing of its
	// own moves it.
	let {
		level,
		moving = false,
		bars = 4,
		label
	}: {
		/** 0 to 1. */
		level: number;
		/** Coloured as one that hears or speaks. */
		moving?: boolean;
		/** 3 where there is little room, else 4. */
		bars?: 3 | 4;
		/** For screen readers; without one the wave is only decoration. */
		label?: string;
	} = $props();

	/** How much of the level each bar takes. */
	const SHAPE = [0.65, 1, 0.8, 0.55];
	const heard = $derived(Math.min(1, Math.max(0, level)));
</script>

<span class="wave" class:moving role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
	{#each SHAPE.slice(0, bars) as share, index (index)}
		<i style:transform="scaleY({0.28 + 0.72 * heard * share})"></i>
	{/each}
</span>

<style>
	.wave {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: var(--wave-gap, 2px);
		height: var(--wave-height, 1em);
	}
	i {
		width: var(--wave-bar, 3px);
		height: 100%;
		border-radius: 2px;
		background: var(--wave, var(--muted));
		transition: transform 90ms linear;
	}
	.moving i {
		background: var(--wave, var(--accent));
	}
	@media (prefers-reduced-motion: reduce) {
		i {
			transition: none;
		}
	}
</style>
