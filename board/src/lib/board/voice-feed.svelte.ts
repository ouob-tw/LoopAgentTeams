// What this page hears of its own call, for the screen to draw: written by voice-call.svelte.ts.
export const voiceFeed = $state({
	/** How loud the voice being heard is, 0 to 1; 0 while nobody speaks. */
	level: 0,
	/** The browser is asking the user to allow the microphone. */
	askingMic: false
});
