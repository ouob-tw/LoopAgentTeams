// Whether the 語音 tab is what the user is looking at while a call is on (#1136). The page then puts
// the command line and the controller's cards out of the way, as the call's row takes their place.
import { untrack } from 'svelte';
import { voiceCall } from './voice-call.svelte.ts';

/** What waits for the user on the page whose conversation is shown, and the way to it. */
export interface Waiting {
	text: string;
	open: () => void;
}

class VoiceStage {
	/** Told by VoiceHead.svelte, for a phone's header row. */
	waiting = $state.raw<Waiting | null>(null);
	#shown = $state(0);
	get on(): boolean {
		return this.#shown > 0 && voiceCall.live;
	}
	/** A 語音 tab is shown until the returned function is called. */
	show(): () => void {
		untrack(() => this.#shown++);
		return () => untrack(() => this.#shown--);
	}
}

export const voiceStage = new VoiceStage();
