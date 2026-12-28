// What this page hears of its own call, for the screen to draw: written by voice-call.svelte.ts.
/** A microphone being waited for: the browser is `asking` the user, or it cannot say (`unknown`). */
export type MicWait = 'asking' | 'unknown';

export const voiceFeed = $state({
	/** How loud the voice being heard is, 0 to 1; 0 while nobody speaks. */
	level: 0,
	/** Null when the microphone is not what the call waits for, or the user has nothing to do. */
	mic: null as MicWait | null
});
