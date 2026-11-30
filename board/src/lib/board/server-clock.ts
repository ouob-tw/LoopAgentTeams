// The server's clock as this page can tell it, so that 直打 can say until when an input may be
// started. How far it is ahead of the page's is known only between two bounds: the server's answer
// cannot come before it left (the lower), nor a request arrive before it was sent (the upper). The
// lower is used, whatever the two ways take, so a time given by it is never too late; it is too
// early by the shortest way back seen.
import type { ServerTimes } from './screen.ts';

/** How fast two clocks may drift apart, in ms a ms: several times what a time service corrects. */
const DRIFT = 0.001;

export class ServerClock {
	#id: string | null = null;
	#ahead = 0;
	/** When that was told. */
	#at = 0;

	/** A request left at `sent` and its answer, saying `times`, was here at `got`, by the page's clock. */
	learn(times: unknown, sent: number, got: number): void {
		const { id, arrived, answered } = (times ?? {}) as Partial<ServerTimes>;
		if (typeof id !== 'string' || !id || !Number.isFinite(arrived) || !Number.isFinite(answered)) return;
		const least = answered! - got;
		const most = arrived! - sent;
		const known = this.#id === id ? this.#now(got) : null;
		// One that no longer fits (the server's clock stood still, say) is worth nothing.
		this.#ahead = known === null || known > most ? least : Math.max(known, least);
		this.#id = id;
		this.#at = got;
	}

	get known(): boolean {
		return this.#id !== null;
	}

	/** A moment by the page's clock, as the server's clock ID and time at the latest; null while not known. */
	at(moment: number, now: number): { clock: string; time: number } | null {
		return this.#id === null ? null : { clock: this.#id, time: moment + this.#now(now) };
	}

	#now(now: number): number {
		return this.#ahead - Math.max(0, now - this.#at) * DRIFT;
	}
}
