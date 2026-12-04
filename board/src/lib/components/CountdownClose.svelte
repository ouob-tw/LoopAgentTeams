<script lang="ts">
	// The close button of a notice that closes by itself: a ring that shrinks as its time runs out,
	// around the × and the seconds left. It only shows the time; the notice's owner closes it. The
	// ring and the number are hidden from screen readers, so a live region says nothing each second.
	import X from '@lucide/svelte/icons/x';
	import { CLOSE_MS } from '#lib/board/countdown.ts';

	/** `until`: when it closes, on performance.now()'s clock. */
	let { until, label = '關閉', onclick }: { until: number; label?: string; onclick: (event: MouseEvent) => void } = $props();

	const remaining = () => Math.max(0, until - performance.now());
	/** The ring starts as far along as the time already gone, as when a folded window shows it again. */
	const gone = $derived(Math.max(0, CLOSE_MS - (until - performance.now())));
	let left = $state(0);
	$effect.pre(() => {
		let timer: ReturnType<typeof setTimeout>;
		const count = () => {
			const ms = remaining();
			// 1 is the last number: at 0 the notice goes.
			left = Math.max(1, Math.ceil(ms / 1000));
			// To where the number next changes.
			if (ms > 1000) timer = setTimeout(count, ms - (left - 1) * 1000);
		};
		count();
		return () => clearTimeout(timer);
	});
</script>

<button type="button" class="countdown" aria-label={label} title={label} {onclick}>
	<svg viewBox="0 0 48 48" aria-hidden="true">
		<circle class="track" cx="24" cy="24" r="22" />
		<circle class="ring" cx="24" cy="24" r="22" pathLength="1" style:animation-duration="{CLOSE_MS}ms" style:animation-delay="-{gone}ms" />
	</svg>
	<X size="0.8em" aria-hidden="true" />
	<span class="seconds" aria-hidden="true">{left}</span>
</button>

<style>
	button {
		position: relative;
		flex: none;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		width: 3em;
		height: 3em;
		padding: 0;
		border: 0;
		border-radius: 50%;
		background: none;
		color: var(--muted);
		font-size: max(1rem, var(--min-font, 0px));
		line-height: 1;
		cursor: pointer;
	}
	button:hover {
		color: var(--text);
		background: color-mix(in srgb, var(--text) 8%, transparent);
	}
	svg {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		transform: rotate(-90deg);
		fill: none;
		stroke-width: 3;
		pointer-events: none;
	}
	.track {
		stroke: color-mix(in srgb, var(--text) 15%, transparent);
	}
	.ring {
		stroke: var(--accent);
		stroke-dasharray: 1;
		animation: shrink linear forwards;
	}
	@keyframes shrink {
		to {
			stroke-dashoffset: 1;
		}
	}
	/* A step a second instead of a moving ring. */
	@media (prefers-reduced-motion: reduce) {
		.ring {
			animation-timing-function: steps(5, end);
		}
	}
	.seconds {
		color: var(--text);
		font-weight: 700;
		font-variant-numeric: tabular-nums;
	}
</style>
