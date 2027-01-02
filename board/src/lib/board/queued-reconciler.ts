// The queue (列隊) a conversation shows, worked out from two readings that never come together: the
// client's record, where a message appears once it was sent, and its screen, where it stops waiting.
// Whichever comes first, a message is shown exactly once: its card goes in the same push that brings
// the message, or is held until then (ouob-tw/LoopAgentTeams-work#1171). No clock or reading of its own.
import { steerLabels, type QueuedMessage, type SteerClient } from './queued-messages.ts';
import type { TranscriptPage } from './transcript.ts';

/** How long a card that left the screen is held for its message to appear in the record. */
export const HANDOFF_HOLD_MS = 6_000;
/** The same once the board confirmed a 插隊: Claude was seen to write that one 3.7 s later. */
export const STEER_HANDOFF_HOLD_MS = 10_000;
/** This many screens in a row that cannot be read empty the queue. */
export const MAX_READ_FAILURES = 3;

/** One reading of the screen: the waiting messages, oldest first; `failed` when it could not be read
 *  this time; `gone` when the agent or its pane is no more. */
export type QueueRead = { texts: readonly string[] } | 'failed' | 'gone';

export type QueueEvent =
	/** The record's latest page. */
	| { kind: 'page'; page: TranscriptPage }
	/** A reading begun while the queue was at `generation`. */
	| { kind: 'screen'; read: QueueRead; generation: number }
	/** The board saw these leave the queue by 插隊, with these still `waiting` on the same screen. */
	| { kind: 'steered'; texts: readonly string[]; waiting: readonly string[] }
	/** The board took these out of the queue: cancelled, or edited and queued anew. */
	| { kind: 'dismissed'; texts: readonly string[] }
	/** Nothing but the time has changed. */
	| { kind: 'time' };

interface Card {
	id: string;
	/** As the screen last showed it. */
	text: string;
	/** When it goes even without its message; null while it waits on the screen. */
	heldUntil: number | null;
	/** When it last left the screen; null when it never did. */
	leftAt: number | null;
	/** The board confirmed the 插隊 that sent it: the same words on the screen, or sent by a
	 *  later one, are another message. */
	confirmed: boolean;
}

export interface QueueState {
	client: SteerClient;
	/** Oldest first. */
	cards: readonly Card[];
	nextId: number;
	/** Goes up when the cards change by anything but a screen: a reading begun before that is old. */
	generation: number;
	failures: number;
	/** Messages now in the record that the screen may still show as waiting for a moment. */
	lagging: readonly { text: string; until: number }[];
	/** Whether a page was read, so what a later one adds is new. */
	seeded: boolean;
	revision: string | undefined;
	/** The latest message the user sent, as the last page had it. */
	newest: { seq: number; text: string } | null;
}

export const emptyQueue = (client: SteerClient): QueueState => ({
	client,
	cards: [],
	nextId: 1,
	generation: 0,
	failures: 0,
	lagging: [],
	seeded: false,
	revision: undefined,
	newest: null
});

/** The cards to show, oldest first. */
export function shownQueue({ client, cards }: QueueState): QueuedMessage[] {
	const waiting = cards.filter((card) => card.heldUntil === null);
	// A held card keeps the button it had, which the page does not let be pressed.
	const last = cards.at(-1);
	return cards.map((card) => {
		const held = card.heldUntil !== null;
		const among = held ? cards : waiting;
		return { id: card.id, text: card.text, ...steerLabels(client, among.length, card === (held ? last : waiting.at(-1))), ...(held && { holding: true as const }) };
	});
}

/** When the next held card goes by itself; null when none is held. */
export function nextRelease({ cards }: QueueState): number | null {
	const times = cards.flatMap((card) => card.heldUntil ?? []);
	return times.length ? Math.min(...times) : null;
}

/** Whether `after` holds a card `before` did not: its message should be looked for in the record now. */
export const startedHolding = (before: QueueState, after: QueueState): boolean =>
	after.cards.some((card) => card.heldUntil !== null && !before.cards.some((old) => old.id === card.id && old.heldUntil !== null));

/** The queue after this event, at `now` in ms. */
export function reconcileQueue(before: QueueState, event: QueueEvent, now: number): QueueState {
	const cards = before.cards.filter((card) => card.heldUntil === null || card.heldUntil > now);
	const state = cards.length === before.cards.length ? before : { ...before, cards };
	switch (event.kind) {
		case 'page':
			return withPage(state, event.page, now);
		case 'screen':
			return event.generation === state.generation ? withScreen(state, event.read, now) : state;
		case 'steered': {
			// Its record may have been read first and its card be gone: the ones that still wait are not it.
			const sent = found(state, event.texts, event.waiting);
			return { ...state, generation: state.generation + 1, cards: cards.map((card) => (sent.has(card) ? { ...card, heldUntil: now + STEER_HANDOFF_HOLD_MS, leftAt: card.heldUntil === null ? now : card.leftAt, confirmed: true } : card)) };
		}
		case 'dismissed': {
			const taken = found(state, event.texts);
			return { ...state, generation: state.generation + 1, cards: cards.filter((card) => !taken.has(card)) };
		}
		case 'time':
			return state;
	}
}

/** Record first: each message new in the page takes its cards along. */
function withPage(state: QueueState, page: TranscriptPage, now: number): QueueState {
	const said = page.items.flatMap((item) => (item.kind === 'user' ? [{ seq: item.seq, text: item.text }] : []));
	const newest = said.at(-1) ?? null;
	const { revision } = page;
	if (state.newest && rewound(state.newest, state.revision, page)) {
		// With no record to read, the next one's messages were all said before.
		return { ...emptyQueue(state.client), nextId: state.nextId, generation: state.generation + 1, seeded: page.items.length > 0, revision, newest };
	}
	const seen = { ...state, seeded: true, revision, newest: newest ?? state.newest };
	const since = state.newest?.seq ?? -1;
	const fresh = state.seeded ? said.filter((message) => message.seq > since) : [];
	if (!fresh.length) return seen;
	let cards = state.cards;
	const lagging = [...state.lagging];
	for (const { text } of fresh) {
		const sent = deliveredBy(state.client, cards, text);
		cards = cards.filter((card) => !sent.has(card));
		// The screen was seen without it already: the same words there now are another message.
		if (![...sent].some((card) => card.leftAt !== null)) lagging.push({ text, until: now + HANDOFF_HOLD_MS });
	}
	return { ...seen, cards, lagging, generation: state.generation + 1 };
}

/** Whether the page no longer has the user's latest message where it was. */
function rewound(newest: { seq: number; text: string }, revision: string | undefined, { items, revision: now }: TranscriptPage): boolean {
	if (now !== revision || (items.at(-1)?.seq ?? -1) < newest.seq) return true;
	// More was added since than one page holds.
	if (items[0].seq > newest.seq) return false;
	return !items.some((item) => item.seq === newest.seq && item.kind === 'user' && item.text === newest.text);
}

/** Screen first: a card no longer there is held, one there again waits, and a new one comes last. */
function withScreen(state: QueueState, read: QueueRead, now: number): QueueState {
	if (read === 'failed') {
		const failures = state.failures + 1;
		return failures < MAX_READ_FAILURES ? { ...state, failures } : { ...state, failures, cards: [], lagging: [] };
	}
	if (read === 'gone') return { ...state, failures: 0, cards: [], lagging: [] };

	const places = placesOf(state.client, state.cards, read.texts);
	let unknown = read.texts.flatMap((text, index) => (places[index] === null ? [{ text, index }] : []));
	const lagging = state.lagging.filter(({ text, until }) => {
		if (until <= now) return false;
		const late = laggingRows(state.client, unknown, text);
		unknown = unknown.filter((row) => !late.has(row));
		return late.size > 0;
	});
	const added = new Set(unknown.map((row) => row.index));

	const cards: Card[] = [];
	let { nextId } = state;
	let at = 0;
	const holdUpTo = (end: number) => {
		for (; at < end; at++) cards.push(state.cards[at].heldUntil === null ? { ...state.cards[at], heldUntil: now + HANDOFF_HOLD_MS, leftAt: now } : state.cards[at]);
	};
	read.texts.forEach((text, index) => {
		const place = places[index];
		if (place !== null) {
			holdUpTo(place);
			cards.push({ ...state.cards[at++], text, heldUntil: null });
		} else if (added.has(index)) {
			holdUpTo(places.slice(index).find((later) => later !== null) ?? state.cards.length);
			cards.push({ id: `q${nextId++}`, text, heldUntil: null, leftAt: null, confirmed: false });
		}
	});
	holdUpTo(state.cards.length);
	return { ...state, failures: 0, cards, nextId, lagging };
}

/** Which card each row of the screen is, in order; null for one that has none. One the board saw sent
 *  is no row's any more. */
function placesOf(client: SteerClient, cards: readonly Card[], texts: readonly string[]): (number | null)[] {
	let from = 0;
	return texts.map((text) => {
		const exact = cards.findIndex((card, index) => index >= from && !card.confirmed && card.text === text);
		const place = exact >= 0 ? exact : cards.findIndex((card, index) => index >= from && !card.confirmed && sameMessage(client, card.text, text));
		if (place < 0) return null;
		from = place + 1;
		return place;
	});
}

/** The card of each of these messages the board acted on, but for those it sent before: one that left
 *  the screen before one that did not, and the later of two, as Codex gives up its latest. None when
 *  there are no more such cards than messages still `waiting`. */
function found({ client, cards }: QueueState, texts: readonly string[], waiting: readonly string[] = []): Set<Card> {
	const taken = new Set<Card>();
	for (const text of texts.toReversed()) {
		const fits = cards.filter((card) => !taken.has(card) && !card.confirmed && sameMessage(client, card.text, text));
		if (fits.length <= waiting.filter((other) => sameMessage(client, other, text)).length) continue;
		const card = fits.findLast((one) => one.heldUntil !== null) ?? fits.at(-1);
		if (card) taken.add(card);
	}
	return taken;
}

// Where a terminal breaks a line, and whether a space went with it, cannot be told.
const squash = (text: string): string => text.replace(/\s+/gu, '');

/** A message as shown, with whether the client cut its end off. */
function shownAs(client: SteerClient, text: string): { start: string; cut: boolean } {
	const mark = client === 'agy' ? '...' : client === 'codex' ? '\n…' : null;
	const cut = mark !== null && text.endsWith(mark);
	return { start: squash(cut ? text.slice(0, -mark.length) : text), cut };
}

/** Whether two showings are of one message, drawn at another width or cut elsewhere. */
function sameMessage(client: SteerClient, a: string, b: string): boolean {
	const [one, other] = [shownAs(client, a), shownAs(client, b)];
	const begins = (cut: typeof one, whole: string) => cut.cut && cut.start !== '' && whole.startsWith(cut.start);
	return one.start === other.start || begins(one, other.start) || begins(other, one.start);
}

/** Whether a message shown so is this squashed text, or begins it where its end was cut off. */
function isText(client: SteerClient, shown: string, text: string): boolean {
	const { start, cut } = shownAs(client, shown);
	return start !== '' && (cut ? text.startsWith(start) : text === start);
}

const linesOf = (said: string): string[] => said.split('\n').map(squash).filter(Boolean);

/** The rows still drawn of what was sent as this one input. Antigravity's are told one by one: the
 *  first of them may be gone already, as the record takes all but the one with the hint away. */
function laggingRows<T extends { text: string }>(client: SteerClient, rows: readonly T[], said: string): Set<T> {
	if (client !== 'agy') return deliveredBy(client, rows, said);
	const lines = linesOf(said);
	let line = 0;
	return new Set(
		rows.filter((row) => {
			const at = lines.findIndex((text, index) => index >= line && isText(client, row.text, text));
			if (at >= 0) line = at + 1;
			return at >= 0;
		})
	);
}

/** Those of the `waiting` messages, oldest first, that the client sent as this one input. */
function deliveredBy<T extends { text: string } & Partial<Card>>(client: SteerClient, waiting: readonly T[], said: string): Set<T> {
	// Of the same words, one that left the screen was sent; of several, the one that left
	// first, or at the same time the one known to be sent. Never by how long each is held: a 插隊 yet to
	// be confirmed is held for less than one from before it.
	const left = ({ heldUntil = null, leftAt }: Partial<Card>) => (heldUntil === null ? Infinity : leftAt!);
	const earlier = (a: T, b: T) => (left(a) === left(b) ? Number(b.confirmed ?? false) - Number(a.confirmed ?? false) : left(a) - left(b));
	const order = [...waiting.keys()].sort((a, b) => earlier(waiting[a], waiting[b]) || a - b);

	if (client === 'agy') {
		// It shows a message's first line only, and may send all that wait as one input.
		const lines = linesOf(said);
		const first = order.find((index) => lines.length > 0 && isText(client, waiting[index].text, lines[0]));
		if (first === undefined) return new Set();
		const sent = new Set([waiting[first]]);
		let line = 1;
		for (const next of waiting.slice(first + 1)) {
			const at = lines.findIndex((text, index) => index >= line && isText(client, next.text, text));
			if (at < 0) break;
			sent.add(next);
			line = at + 1;
		}
		return sent;
	}

	const whole = squash(said);
	const one = order.find((index) => isText(client, waiting[index].text, whole));
	if (one !== undefined) return new Set([waiting[one]]);
	for (const first of waiting.keys()) {
		let joined = '';
		for (let end = first; end < waiting.length && whole.startsWith(joined); end++) {
			joined += squash(waiting[end].text);
			if (joined !== '' && joined === whole) return new Set(waiting.slice(first, end + 1));
		}
	}
	return new Set();
}
