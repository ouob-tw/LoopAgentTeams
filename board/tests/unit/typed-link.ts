// 直打 over a made-up connection, in made-up time (nothing waits): the page's real sender, pace and
// clock, and the server's real rule for what it starts. Only the two ways of a request, the time
// Herdr takes and the page's timers are made up here. The two clocks are far apart, and neither
// side can tell how far.
import { KeySender, type KeysAnswer } from '../../src/lib/board/key-sender.ts';
import { notTyped } from '../../src/lib/board/keys-answer.ts';
import type { KeyInput, KeyResult, TypingLimits } from '../../src/lib/board/screen.ts';
import { ServerClock } from '../../src/lib/board/server-clock.ts';
import { hasLate, hasStalled, joinTyped, LATE_MS, STALL_MS, START_MS, STOP_MS, typedLimit, typingLimits } from '../../src/lib/board/typed-pace.ts';
import { heldBack } from '../../src/lib/server/typing-limits.ts';

const PAGE_AT = 5_000_000;
const SERVER_AT = 70_000;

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
export interface Options {
	/** Whether the page has asked for the clock, and has its answer, before the first press. */
	asked?: boolean;
	/** Without the server's clock and the times by it, as before them: to compare. */
	untimed?: boolean;
}
export interface Started {
	/** The presses that are this input, by their place in the list. */
	ids: number[];
	kind: Kind;
	/** When the first of them was made, and when Herdr was given it. */
	at: number;
	start: number;
	/** Whether it had a time to be started until. */
	timed: boolean;
}

export async function run(presses: Press[], link: Link, { asked = true, untimed = false }: Options = {}) {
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
	const clock = new ServerClock();
	const typed = new WeakMap<KeyInput, number>();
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
		const stalled = hasStalled(sender.pending, typed, page());
		if (stalled || hasLate(sender.queued, typed, page())) pause(stalled ? 'stalled' : 'late', paused ? [] : sender.withdraw());
	};
	const sender: KeySender = new KeySender({
		newId: () => 'id',
		limit: (_, last) => typedLimit(last, untimed || clock.known),
		ready: check,
		post: (inputs) =>
			new Promise<KeysAnswer>((resolve) => {
				const sent = page();
				most = Math.max(most, inputs.length);
				const until: TypingLimits | null = untimed ? null : typingLimits(inputs, typed, clock, sent);
				const trip = link.trip(now);
				const there = trip * link.there();
				on(now + there, () => {
					const arrived = SERVER_AT + now;
					const begun = now;
					const results: KeyResult[] = inputs.map(() => 'skipped');
					let typingMs: number | undefined;
					let next = 0;
					const step = () => {
						const held = next < inputs.length ? heldBack(next, now - begun, SERVER_AT + now, { stopAfterMs: STOP_MS, until }, 'this start') : null;
						if (next === inputs.length || held) {
							const times = { id: 'this start', arrived, answered: SERVER_AT + now };
							return on(now + trip - there, () => {
								if (!untimed) clock.learn(times, sent, page());
								resolve({ kind: 'answered', ok: !held, reason: held, typingMs, notTyped: notTyped(inputs, 200, { results }) });
							});
						}
						const input = inputs[next];
						const marks = idsOf(input);
						started.push({ ids: marks, kind: presses[marks[0]].kind, at: presses[marks[0]].at, start: now, timed: until !== null });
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
		if (asked && !untimed) {
			const trip = link.trip(0);
			const answered = SERVER_AT - trip * (1 - link.there());
			clock.learn({ id: 'this start', arrived: answered, answered }, PAGE_AT - trip, PAGE_AT);
		}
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
				typed.set(input, page());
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
		/** Started after its time, though it had one. */
		overdue: started.filter((one) => one.kind !== 'panel' && (one.timed || untimed) && one.start - one.at > (one.kind === 'backspace' ? START_MS.backspace : START_MS.other) + 1e-6),
		/** Every press went in once and in order, or came back once. */
		whole: typedIn.every((id, index) => !index || typedIn[index - 1] < id) && [...typedIn, ...back].sort((a, b) => a - b).join() === presses.map((_, id) => id).join()
	};
}

/** A held Backspace. */
export const hold = (ms: number, every = 52): Press[] => Array.from({ length: Math.floor(ms / every) + 1 }, (_, n) => ({ at: n * every, kind: 'backspace' }));
/** Letters `gap` ms apart, one of them a Backspace instead. */
export const letters = (gap: number, count: number): Press[] => Array.from({ length: count }, (_, n) => ({ at: n * gap, kind: n === count >> 1 ? 'backspace' : 'text' }));
export const steady = (trip: number, each: number, there = 0.5): Link => ({ trip: () => trip, there: () => there, each: () => each });
