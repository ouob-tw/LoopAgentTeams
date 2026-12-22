// When the board reads everything again by itself (ouob-tw/LoopAgentTeams-work#1025). A full read runs the
// helper for every controller and takes seconds, while busy controllers write their ledgers every few
// seconds: read at each write, one read would follow the other without end.

export interface ReadPace {
	/** Something the user waits for changed: read now. */
	prompt(): void;
	/** Something that can wait changed: read at once after a quiet time, else gathered with what
	 *  changes meanwhile into one read. */
	gather(): void;
	/** A read, whoever asked for it, begins: it brings in everything gathered so far. */
	began(): void;
	ended(): void;
	close(): void;
}

/** Automatic reads for gathered changes start at least `gapMs`, and twice the time the last read
 *  took, after the last automatic one. A read a user asked for does not put them off. */
export function createReadPace(gapMs: number, read: () => void, now: () => number = Date.now): ReadPace {
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** The next read to begin was asked for here. */
	let automatic = false;
	let lastAutomatic = -Infinity;
	let beganAt = 0;
	let running = false;
	let tookMs = 0;
	const dueAt = () => lastAutomatic + Math.max(gapMs, 2 * (running ? now() - beganAt : tookMs));
	const start = () => {
		automatic = true;
		read();
	};
	const arm = () => {
		timer = setTimeout(() => {
			timer = undefined;
			// The read under way may have taken longer than was known when this was set.
			if (dueAt() > now()) arm();
			else start();
		}, Math.max(0, dueAt() - now()));
	};
	const clear = () => {
		clearTimeout(timer);
		timer = undefined;
	};
	return {
		prompt: start,
		gather() {
			if (!timer) arm();
		},
		began() {
			clear();
			beganAt = now();
			running = true;
			if (automatic) lastAutomatic = beganAt;
			automatic = false;
		},
		ended() {
			running = false;
			tookMs = now() - beganAt;
		},
		close: clear
	};
}
