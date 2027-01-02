// The queue a conversation shows, from two readings that never come together: the client's record and
// its screen. Times are in ms on a clock of the test's own.
import { expect, test } from 'bun:test';
import type { TranscriptItem } from '../../src/lib/board/transcript.ts';
import { emptyQueue, nextRelease, reconcileQueue, shownQueue, type QueueEvent, type QueueState } from '../../src/lib/board/queued-reconciler.ts';
import { parseQueuedMessages, type SteerClient } from '../../src/lib/board/queued-messages.ts';
import * as samples from '../fixtures/queued-messages.ts';

/** A conversation followed by hand: what is said and what the screen shows, at times given. */
function following(client: SteerClient, said: string[] = []) {
	let state: QueueState = emptyQueue(client);
	let now = 0;
	const items: TranscriptItem[] = [];
	const say = (...texts: string[]) => items.push(...texts.map((text, index) => ({ seq: items.length + index, kind: 'user' as const, time: null, text })));
	const on = (event: QueueEvent) => void (state = reconcileQueue(state, event, now));
	const page = (revision?: string) => on({ kind: 'page', page: { items: [...items], before: null, skipped: 0, ...(revision && { revision }) } });
	say(...said);
	page();
	return {
		at: (ms: number) => ((now = ms), on({ kind: 'time' })),
		on,
		say: (...texts: string[]) => (say(...texts), page()),
		page,
		/** The record as another one, shorter or rewritten. */
		rewrite: (texts: string[], revision?: string) => (items.splice(0), say(...texts), page(revision)),
		screen: (...texts: string[]) => on({ kind: 'screen', read: { texts }, generation: state.generation }),
		unread: () => on({ kind: 'screen', read: 'failed', generation: state.generation }),
		gone: () => on({ kind: 'screen', read: 'gone', generation: state.generation }),
		generation: () => state.generation,
		release: () => nextRelease(state),
		/** Each card's text, `…held` while it waits for the record. */
		cards: () => shownQueue(state).map((card) => card.text + (card.holding ? ' (held)' : '')),
		ids: () => shownQueue(state).map((card) => card.id),
		shown: () => shownQueue(state)
	};
}

test('a card keeps its ID while others come and go, and no ID is given twice', () => {
	const chat = following('codex');
	chat.screen('A', 'B');
	const [a, b] = chat.ids();
	expect(a).not.toBe(b);
	chat.screen('A', 'B', 'C');
	expect(chat.ids().slice(0, 2)).toEqual([a, b]);
	chat.say('A');
	chat.screen('B', 'C');
	expect(chat.ids()[0]).toBe(b);
	chat.say('B', 'C');
	chat.screen('A');
	expect(chat.cards()).toEqual(['A']);
	expect([a, b]).not.toContain(chat.ids()[0]);
});

test('the same message drawn anew by a resized pane or another hint is still the same card', () => {
	const codex = following('codex');
	codex.screen('one two three');
	const [id] = codex.ids();
	codex.screen('one two\nthree');
	expect([codex.ids(), codex.cards()]).toEqual([[id], ['one two\nthree']]);
	// Alone, the row is cut for the hint; with another below it, it shows more.
	const agy = following('agy');
	const row = (text: string) => text.slice(2).replace(' (alt+m to send immediately)', '');
	agy.screen(row(samples.AGY_FIRST_ALONE));
	const [first] = agy.ids();
	agy.screen(row(samples.AGY_FIRST), row(samples.AGY_SECOND));
	expect(agy.ids()[0]).toBe(first);
	expect(agy.cards()).toHaveLength(2);
});

test('the latest waiting card alone can be steered, and says what that sends', () => {
	const chat = following('claude');
	chat.screen('A', 'B');
	expect(chat.shown().map(({ steerable, steerScope }) => [steerable, steerScope])).toEqual([[false, 'all'], [true, 'all']]);
	chat.say('A');
	expect(chat.shown().map(({ steerable, steerScope }) => [steerable, steerScope])).toEqual([[true, 'single']]);
});

test('record first: the card goes with the page that has the message, and a screen read before that is not used', () => {
	const chat = following('claude', ['earlier']);
	chat.screen('A', 'B');
	const before = chat.generation();
	chat.say('A');
	expect(chat.cards()).toEqual(['B']);
	expect(chat.generation()).not.toBe(before);
	chat.on({ kind: 'screen', read: { texts: ['A', 'B'] }, generation: before });
	expect(chat.cards()).toEqual(['B']);
	chat.screen('B');
	expect(chat.cards()).toEqual(['B']);
});

test('record first: a screen drawn late does not bring the card back, nor hide the same words queued later', () => {
	const chat = following('claude');
	chat.screen('A');
	chat.say('A');
	chat.screen('A');
	expect(chat.cards()).toEqual([]);
	chat.screen();
	chat.screen('A');
	expect(chat.cards()).toEqual(['A']);
	// One that stays for longer is a message of its own.
	const stays = following('claude');
	stays.screen('A');
	stays.say('A');
	stays.screen('A');
	stays.at(6_000);
	stays.screen('A');
	expect(stays.cards()).toEqual(['A']);
});

test('the words of wrapped, cut and merged messages are matched with the record', () => {
	const { FIRST, SECOND } = samples;
	for (const client of ['claude', 'codex'] as const) {
		const chat = following(client);
		chat.screen(FIRST.join('\n'), SECOND.join('\n'));
		chat.say(FIRST.join(' '));
		expect(chat.cards()).toEqual([SECOND.join('\n')]);
		chat.say(SECOND.join('\n'));
		expect(chat.cards()).toEqual([]);
	}
	const cut = following('codex');
	cut.screen('one\ntwo\n…', 'other');
	cut.say('one\ntwo\nthree\nfour');
	expect(cut.cards()).toEqual(['other']);
	const merged = following('claude');
	merged.screen('A', 'B', 'C');
	merged.say('A\nB');
	expect(merged.cards()).toEqual(['C']);
});

test('the same words queued several times go one for each time they are said', () => {
	const chat = following('codex', ['go on']);
	chat.screen('go on', 'go on', 'go on');
	chat.say('go on');
	expect(chat.cards()).toEqual(['go on', 'go on']);
	// The screen still has all three, then catches up.
	chat.screen('go on', 'go on', 'go on');
	expect(chat.cards()).toEqual(['go on', 'go on']);
	chat.screen('go on', 'go on');
	expect(chat.cards()).toEqual(['go on', 'go on']);
	chat.say('go on', 'go on');
	expect(chat.cards()).toEqual([]);
});

test('of the same words, the one that left the screen goes before one that still waits', () => {
	const chat = following('codex');
	chat.screen('go on', 'go on');
	chat.screen('go on');
	expect(chat.cards()).toEqual(['go on', 'go on (held)']);
	chat.say('go on');
	expect(chat.cards()).toEqual(['go on']);
});

test('Antigravity: several messages sent as one input go together, and one below them stays', () => {
	const rows = [samples.AGY_FIRST.slice(2), 'ROW13_SECOND. Reply with SECOND_OK after t...'];
	const chat = following('agy', ['earlier']);
	chat.screen(...rows, 'third');
	chat.say(samples.AGY_MERGED);
	expect(chat.cards()).toEqual(['third']);
	// Their rows are drawn a little longer.
	chat.screen(...rows, 'third');
	expect(chat.cards()).toEqual(['third']);
	// Held ones too.
	const held = following('agy');
	held.screen(...rows);
	held.screen();
	expect(held.cards()).toEqual(rows.map((row) => `${row} (held)`));
	held.say(samples.AGY_MERGED);
	expect(held.cards()).toEqual([]);
});

test('Antigravity: rows still drawn after their merged input is in the record do not come back, whichever of them are left', () => {
	const read = (chat: ReturnType<typeof following>, screen: string, deliveredTexts: string[]) =>
		chat.screen(...parseQueuedMessages('agy', screen, { deliveredTexts }).items.map((item) => item.text));
	const both = samples.agyScreen([samples.AGY_FIRST, samples.AGY_SECOND]);
	// The second may have been queued too late to be seen before.
	for (const seen of [both, samples.agyScreen([samples.AGY_FIRST_ALONE])]) {
		const chat = following('agy');
		read(chat, seen, []);
		chat.at(100);
		chat.say(samples.AGY_MERGED);
		expect(chat.cards()).toEqual([]);
		// The record takes the first row away, and the one with the hint is left.
		for (const now of [110, 1_000]) {
			chat.at(now);
			read(chat, both, [samples.AGY_MERGED]);
			expect(chat.cards()).toEqual([]);
		}
		// One queued below them meanwhile is another message.
		read(chat, samples.agyScreen([samples.AGY_FIRST, samples.AGY_SECOND_SENT, '▸ third (alt+m to send immediately)']), [samples.AGY_MERGED]);
		expect(chat.cards()).toEqual(['third']);
	}
});

test('screen first: the card is held for 6 s, goes with its record within that, and by itself after', () => {
	const chat = following('claude');
	chat.screen('A', 'B');
	const ids = chat.ids();
	chat.at(1_000);
	chat.screen('B');
	expect(chat.cards()).toEqual(['A (held)', 'B']);
	expect(chat.ids()).toEqual(ids);
	expect(chat.release()).toBe(7_000);
	chat.at(6_999);
	chat.screen('B');
	expect(chat.cards()).toEqual(['A (held)', 'B']);
	chat.at(7_000);
	expect([chat.cards(), chat.release()]).toEqual([['B'], null]);

	const in_time = following('claude');
	in_time.screen('A');
	in_time.screen();
	in_time.at(5_999);
	in_time.say('A');
	expect(in_time.cards()).toEqual([]);
});

test('a held card seen on the screen again waits as before, under its ID', () => {
	const chat = following('claude');
	chat.screen('A');
	const ids = chat.ids();
	chat.screen();
	chat.screen('A');
	expect([chat.cards(), chat.ids(), chat.release()]).toEqual([['A'], ids, null]);
});

test('once 插隊 is confirmed its cards are held for 10 s from then, whether the screen was read before or not', () => {
	for (const seen of [true, false]) {
		const chat = following('claude');
		chat.screen('A', 'B');
		if (seen) chat.screen();
		chat.at(500);
		const before = chat.generation();
		chat.on({ kind: 'steered', texts: ['A', 'B'], waiting: [] });
		expect(chat.cards()).toEqual(['A (held)', 'B (held)']);
		// A screen from before the key was pressed.
		chat.on({ kind: 'screen', read: { texts: ['A', 'B'] }, generation: before });
		chat.screen();
		chat.at(10_499);
		expect(chat.cards()).toEqual(['A (held)', 'B (held)']);
		chat.at(10_500);
		expect(chat.cards()).toEqual([]);
	}
	// Codex sends the latest only, here in the words of another that waits.
	const codex = following('codex');
	codex.screen('A', 'B', 'A');
	codex.on({ kind: 'steered', texts: ['A'], waiting: ['A', 'B'] });
	expect(codex.cards()).toEqual(['A', 'B', 'A (held)']);
});

test('the same words sent by 插隊 twice are held for 10 s each, and the first record leaves the longer hold', () => {
	const chat = following('codex');
	chat.screen('go', 'go');
	chat.at(100);
	chat.on({ kind: 'steered', texts: ['go'], waiting: ['go'] });
	chat.at(110);
	chat.screen('go');
	expect(chat.cards()).toEqual(['go', 'go (held)']);
	chat.at(1_000);
	chat.on({ kind: 'steered', texts: ['go'], waiting: [] });
	chat.at(1_010);
	chat.screen();
	chat.at(8_000);
	expect(chat.cards()).toEqual(['go (held)', 'go (held)']);
	chat.say('go');
	expect([chat.cards(), chat.release()]).toEqual([['go (held)'], 11_000]);
	chat.at(10_999);
	expect(chat.cards()).toEqual(['go (held)']);
	chat.say('go');
	expect(chat.cards()).toEqual([]);
});

test('the same words queued anew while the first 插隊 still waits for its record are a card of their own', () => {
	const chat = following('codex');
	chat.at(10);
	chat.screen('go');
	const [first] = chat.ids();
	chat.at(100);
	chat.on({ kind: 'steered', texts: ['go'], waiting: [] });
	chat.screen();
	chat.at(2_000);
	chat.screen('go');
	expect(chat.cards()).toEqual(['go (held)', 'go']);
	const second = chat.ids()[1];
	expect([chat.ids()[0], second !== first]).toEqual([first, true]);
	chat.at(2_500);
	chat.on({ kind: 'steered', texts: ['go'], waiting: [] });
	chat.screen();
	chat.at(8_100);
	chat.say('go');
	expect([chat.cards(), chat.ids(), chat.release()]).toEqual([['go (held)'], [second], 12_500]);
	chat.at(10_500);
	chat.say('go');
	expect(chat.cards()).toEqual([]);
});

test('the first record takes the card that left first, also when a later one is held for less until its 插隊 is confirmed', () => {
	const chat = following('codex');
	chat.at(10);
	chat.screen('go');
	chat.at(100);
	chat.on({ kind: 'steered', texts: ['go'], waiting: [] });
	chat.at(110);
	chat.screen();
	chat.at(2_000);
	chat.screen('go');
	const second = chat.ids()[1];
	// A screen read before the board has confirmed the second.
	chat.at(2_400);
	chat.screen();
	expect(chat.cards()).toEqual(['go (held)', 'go (held)']);
	chat.at(2_450);
	chat.say('go');
	expect(chat.ids()).toEqual([second]);
	chat.at(2_500);
	chat.on({ kind: 'steered', texts: ['go'], waiting: [] });
	chat.at(2_550);
	chat.screen();
	expect(chat.release()).toBe(12_500);
	chat.at(10_499);
	expect(chat.cards()).toEqual(['go (held)']);
	chat.at(10_500);
	chat.say('go');
	expect(chat.cards()).toEqual([]);
});

test('of two seen to leave at once, the first record takes the one whose 插隊 is confirmed', () => {
	const chat = following('codex');
	chat.screen('go', 'go');
	chat.at(100);
	chat.screen();
	chat.on({ kind: 'steered', texts: ['go'], waiting: ['go'] });
	chat.at(200);
	chat.say('go');
	chat.at(300);
	chat.on({ kind: 'steered', texts: ['go'], waiting: [] });
	expect([chat.cards(), chat.release()]).toEqual([['go (held)'], 10_300]);
});

test('a 插隊 confirmed after its record was read leaves the same words still waiting alone', () => {
	const chat = following('codex');
	chat.screen('go', 'go');
	chat.say('go');
	chat.on({ kind: 'steered', texts: ['go'], waiting: ['go'] });
	chat.screen('go');
	expect(chat.cards()).toEqual(['go']);
});

test('a message cancelled or edited from the board goes at once, held or not', () => {
	for (const seen of [true, false]) {
		const chat = following('codex');
		chat.screen('A', 'B');
		const before = chat.generation();
		if (seen) chat.screen('A');
		chat.on({ kind: 'dismissed', texts: ['B'] });
		expect(chat.cards()).toEqual(['A']);
		chat.on({ kind: 'screen', read: { texts: ['A', 'B'] }, generation: before });
		expect(chat.cards()).toEqual(['A']);
		chat.screen('A', 'B edited');
		expect(chat.cards()).toEqual(['A', 'B edited']);
	}
});

test('two screens in a row that cannot be read change nothing; the third empties the queue', () => {
	const chat = following('claude');
	chat.screen('A');
	chat.unread();
	chat.unread();
	expect(chat.cards()).toEqual(['A']);
	// One that can be read starts the count again.
	chat.screen('A');
	chat.unread();
	chat.unread();
	expect(chat.cards()).toEqual(['A']);
	chat.unread();
	expect(chat.cards()).toEqual([]);
	chat.screen('A');
	expect(chat.cards()).toEqual(['A']);
});

test('no pane or no agent any more empties the queue at once', () => {
	const chat = following('claude');
	chat.screen('A', 'B');
	chat.screen('B');
	chat.gone();
	expect([chat.cards(), chat.release()]).toEqual([[], null]);
});

test('a conversation rewound or replaced starts over, and its old messages count as said before', () => {
	const rewinds: [string, string[], string | undefined][] = [
		['shorter', ['one'], 'r1'],
		['rewritten', ['one', 'another', 'A'], 'r1'],
		['another branch', ['one', 'two', 'A'], 'r2'],
		['no record', [], undefined]
	];
	for (const [why, texts, revision] of rewinds) {
		const chat = following('codex');
		chat.rewrite(['one', 'two'], 'r1');
		chat.screen('A', 'B');
		chat.screen('B');
		const before = chat.generation();
		chat.rewrite(texts, revision);
		expect([why, chat.cards(), chat.release()]).toEqual([why, [], null]);
		expect(chat.generation()).not.toBe(before);
		chat.screen('A');
		expect([why, chat.cards()]).toEqual([why, ['A']]);
	}
	// A record found again after being gone: what it holds was said before.
	const back = following('codex');
	back.rewrite(['one', 'A'], 'r1');
	back.rewrite([]);
	back.screen('A');
	back.rewrite(['one', 'A'], 'r1');
	expect(back.cards()).toEqual(['A']);
});

test('a page that only adds replies, or starts later than the last message, is no rewind', () => {
	const chat = following('claude', ['one', 'two']);
	chat.screen('A');
	chat.page();
	expect(chat.cards()).toEqual(['A']);
	chat.on({ kind: 'page', page: { items: [{ seq: 80, kind: 'assistant', time: null, text: 'x' }, { seq: 81, kind: 'user', time: null, text: 'A' }], before: 80, skipped: 0 } });
	expect(chat.cards()).toEqual([]);
});
