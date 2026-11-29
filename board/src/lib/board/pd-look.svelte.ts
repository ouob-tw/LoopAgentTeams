// A step the user asked to see in a conversation: a pd request in its caller's (the pd window's
// 查看對話), or a task proposal in its proposer's (the 任務提案 window). The page opens the
// conversation, whose transcript finds the step, scrolls to it and marks it, then lets it go.
import type { PdLook } from './transcript.ts';

class PdLooking {
	target = $state<PdLook | null>(null);

	look(target: PdLook) {
		this.target = { ...target };
	}

	done() {
		this.target = null;
	}
}

export const pdLooking = new PdLooking();
