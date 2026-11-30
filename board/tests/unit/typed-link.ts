// 直打 over a made-up connection, in made-up time (nothing waits): the page's real sender and pace.
// The two ways of a request, the time Herdr takes, the page's timers and the server, with its rule
// to stop once typing takes long, are made up here.
import { KeySender, type KeysAnswer } from '../../src/lib/board/key-sender.ts';
import { notTyped } from '../../src/lib/board/keys-answer.ts';
import type { KeyInput, KeyResult } from '../../src/lib/board/screen.ts';
import { hasLate, hasStalled, joinTyped, LATE_MS, STALL_MS, STOP_MS, typedLimit, type Moment } from '../../src/lib/board/typed-pace.ts';

const PAGE_AT = 5_000_000;
const WALL_AT = 1_700_000_000_000.4;
/** What counts as late here: this long after its press. The code has no such limit. */
const LATE_START_MS = { backspace: 1_000, other: 3_000 };

/** `panel` is a press of the 按鍵面板's, which a pause does not refuse. */
export type Kind = 'backspace' | 'enter' | 'text' | 'panel';
export interface Press {
	at: number;
	kind: Kind;
}
export interface Link {
	/** A request's two ways together, for one leaving at `now`. */
	trip: (now: number) => number;
	/** The share of them that is the way there, for each. */
	there: () => number;
	/** How long Herdr takes for an input started at `now`. */
	each: (now: number) => number;
}
export interface Started {
	/** The presses that are this input, by their place in the list. */
	ids: number[];
	kind: Kind;
	/** When the first of them was made, and when Herdr was given it. */
	at: number;
	start: number;
}

export async function run(presses: Press[], link: Link) {
	let now = 0;
	const events: { at: number; n: number; go: () => void }[] = [];
	let n = 0;
	const on = (at: number, go: () => void) => {
		// In order of time, then of when each was put in.
		let place = events.length;
		while (place && events[place - 1].at > at) place--;
		events.splice(place, 0, { at, n: n++, go });
	};
	const page = () => PAGE_AT + now;
	/** Both clocks run alike; the wall clock has whole milliseconds. */
	const moment = (): Moment => ({ page: page(), wall: Math.floor(WALL_AT + now) });
	const typed = new WeakMap<KeyInput, Moment>();
	/** Each press's own mark, which joining keeps: a text's is its character. */
	const ids = new WeakMap<KeyInput, number>();
	const idsOf = (input: KeyInput) => ('text' in input ? [...input.text].map((mark) => mark.codePointAt(0)! - 0x4e00) : [ids.get(input)!]);
	const started: Started[] = [];
	/** Back with the user: named, or text in the box. */
	const back: number[] = [];
	let most = 0;
	let paused: { at: number; why: 'late' | 'stalled' | 'failed' } | null = null;
	const pause = (why: 'late' | 'stalled' | 'failed', inputs: KeyInput[]) => {
		paused ??= { at: now, why };
		back.push(...inputs.flatMap(idsOf));
	};
	const check = () => {
		// As the page: each timer looks, and only the first pause takes the queue back.
		const at = moment();
		const stalled = hasStalled(sender.pending, typed, at);
		if (stalled || hasLate(sender.queued, typed, at)) pause(stalled ? 'stalled' : 'late', paused ? [] : sender.withdraw());
	};
	const sender: KeySender = new KeySender({
		newId: () => 'id',
		limit: (_, last) => typedLimit(last),
		ready: check,
		post: (inputs) =>
			new Promise<KeysAnswer>((resolve) => {
				most = Math.max(most, inputs.length);
				const trip = link.trip(now);
				const there = trip * link.there();
				on(now + there, () => {
					const begun = now;
					const results: KeyResult[] = inputs.map(() => 'skipped');
					let typingMs: number | undefined;
					let next = 0;
					const step = () => {
						const slow = next > 0 && next < inputs.length && now - begun >= STOP_MS;
						if (next === inputs.length || slow) {
							return on(now + trip - there, () => {
								resolve({ kind: 'answered', ok: !slow, reason: slow ? 'slow' : null, typingMs, notTyped: notTyped(inputs, 200, { results }) });
							});
						}
						const input = inputs[next];
						const marks = idsOf(input);
						started.push({ ids: marks, kind: presses[marks[0]].kind, at: presses[marks[0]].at, start: now });
						on(now + link.each(now), () => {
							results[next++] = 'sent';
							typingMs = now - begun;
							step();
						});
					};
					step();
				});
			}),
		askRecovery: async () => true,
		failed: (_, unsent) => pause('failed', unsent),
		changed: () => {}
	});
	const real = Object.getOwnPropertyDescriptor(performance, 'now');
	Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: page });
	try {
		for (const [id, { at, kind }] of presses.entries()) {
			on(at, () => {
				if (kind === 'panel') {
					const press: KeyInput = { key: 'up' };
					ids.set(press, id);
					if (!sender.press(press)) back.push(id);
					return;
				}
				if (paused) return void back.push(id);
				const input: KeyInput = kind === 'text' ? { text: String.fromCodePoint(0x4e00 + id) } : { key: kind };
				if (sender.extend((last) => joinTyped(last, input, typed))) return;
				ids.set(input, id);
				typed.set(input, moment());
				if (kind === 'backspace') on(now + LATE_MS + 1, check);
				on(now + STALL_MS + 1, check);
				sender.press(input);
			});
		}
		for (;;) {
			const event = events.shift();
			if (!event) break;
			now = event.at;
			event.go();
			// What waits for a promise goes on.
			for (let turn = 0; turn < 12; turn++) await null;
		}
	} finally {
		if (real) Object.defineProperty(performance, 'now', real);
		else delete (performance as { now?: unknown }).now;
	}
	const typedIn = started.flatMap((one) => one.ids);
	const end = presses.at(-1)!.at;
	return {
		paused: paused as { at: number; why: string } | null,
		started,
		/** The most inputs in one request. */
		most,
		/** How long after the last press the last input was started. */
		after: Math.max(0, ...started.map((one) => one.start - end)),
		/** Typed, and started late. */
		late: started.filter((one) => one.kind !== 'panel' && one.start - one.at > (one.kind === 'backspace' ? LATE_START_MS.backspace : LATE_START_MS.other) + 1e-6),
		/** Every press went in once and in order, or came back once. */
		whole: typedIn.every((id, index) => !index || typedIn[index - 1] < id) && [...typedIn, ...back].sort((a, b) => a - b).join() === presses.map((_, id) => id).join()
	};
}

/** A held Backspace. */
export const hold = (ms: number, every = 52): Press[] => Array.from({ length: Math.floor(ms / every) + 1 }, (_, n) => ({ at: n * every, kind: 'backspace' }));
/** Letters `gap` ms apart, one of them a Backspace instead. */
export const letters = (gap: number, count: number): Press[] => Array.from({ length: count }, (_, n) => ({ at: n * gap, kind: n === count >> 1 ? 'backspace' : 'text' }));
export const steady = (trip: number, each: number, there = 0.5): Link => ({ trip: () => trip, there: () => there, each: () => each });
