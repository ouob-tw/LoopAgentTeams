<script lang="ts">
	// The wave of a call with the voice assistant, beside the 語音 tab's name on every page while a
	// call is on and in the call's own row: it moves while the call hears or speaks.
	import { voiceCall } from '#lib/board/voice-call.svelte.ts';
</script>

{#if voiceCall.live}
	<span class="wave" class:moving={voiceCall.moving} role="img" aria-label="通話中"><i></i><i></i><i></i></span>
{/if}

<style>
	.wave {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 2px;
		height: 1em;
	}
	i {
		width: 3px;
		height: 100%;
		border-radius: 2px;
		background: var(--muted);
		transform: scaleY(0.3);
	}
	.moving i {
		background: var(--accent);
		animation: wave 0.9s infinite ease-in-out alternate;
	}
	.moving i:nth-child(2) {
		animation-delay: 0.2s;
	}
	.moving i:nth-child(3) {
		animation-delay: 0.45s;
	}
	@keyframes wave {
		to {
			transform: scaleY(1);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.moving i {
			animation: none;
			transform: scaleY(0.8);
		}
	}
</style>
