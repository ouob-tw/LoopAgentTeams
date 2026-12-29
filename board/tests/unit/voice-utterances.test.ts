// Which spoken sentence a hand-off belongs to, and what the board hands on by itself (#1119): the
// orders in which the voice's hand-off and the finished transcript arrive, and what a repeated
// sentence may run again. IDs and texts are shaped as in the real calls of 2026-12-27.
import { expect, test } from 'bun:test';
import { BACKSTOP_MS, UNSURE_MS, UtteranceBook } from '../../src/lib/server/voice-utterances.ts';

/** A book on its own clock, with the sentences it said to hand on and whether any may be lost. */
function setup() {
	let now = 1_000;
	const book = new UtteranceBook(() => now);
	const sent: string[] = [];
	let lost = 0;
	const check = () => {
		const due = book.due();
		if (due.send) sent.push(due.send.text);
		if (due.lost) lost++;
	};
	return {
		book,
		sent,
		lost: () => lost,
		wait(ms: number) {
			for (const end = now + ms; now < end; ) {
				now = Math.min(end, now + 50);
				check();
			}
		}
	};
}
/** A tool call of a turn that changes something: how many times it really ran. */
function doing(book: UtteranceBook) {
	const ran: string[] = [];
	const act = (turn: string, what: string) => book.once(turn, what, async () => (ran.push(what), `${what}#${ran.length}`));
	return { ran, act };
}

test('the hand-off comes before the transcript: nothing is sent again', () => {
	const { book, sent, wait } = setup();
	book.handoff('item_1', ['跟海報說先等一下']);
	book.link({ item: 'item_1', turn: 'turn_a' });
	book.link({ turn: 'turn_a', text: '跟海報說,先等一下' });
	book.heard(' 跟海報說,先等一下 ');
	wait(5_000);
	expect(sent).toEqual([]);
});

test('the hand-off comes shortly after the transcript: nothing is sent again', () => {
	const { book, sent, wait } = setup();
	book.heard('跟海報說先等一下');
	wait(BACKSTOP_MS / 2);
	book.handoff('item_1', ['跟海報說先等一下']);
	wait(5_000);
	expect(sent).toEqual([]);
});

test('no hand-off: the board hands the sentence on once, about a second after it', () => {
	const { book, sent, wait } = setup();
	book.heard('有幾題在等我');
	wait(BACKSTOP_MS - 100);
	expect(sent).toEqual([]);
	wait(200);
	expect(sent).toEqual(['有幾題在等我']);
	wait(10_000);
	expect(sent).toEqual(['有幾題在等我']);
});

test('a hand-off after the board handed it on, in other words: the same action does not run again', async () => {
	const { book, sent, wait } = setup();
	const { ran, act } = doing(book);
	book.heard('跟海報說先等一下');
	book.link({ turn: 'turn_a', text: '跟海報說先等一下' });
	wait(1_200);
	expect(sent).toHaveLength(1);
	book.started('codex_1', { utterance: 1 });
	expect(await act('codex_1', 'send:海報:先等一下')).toBe('send:海報:先等一下#1');
	book.handoff('item_1', ['告訴海報主控先等等']);
	book.link({ item: 'item_1', turn: 'turn_a' });
	book.started('codex_2', { handoff: 'item_1' });
	expect(await act('codex_2', 'send:海報:先等一下')).toBe('send:海報:先等一下#1');
	expect(ran).toHaveLength(1);
});

test('that late hand-off without any IDs does not run it again either', async () => {
	const { book, wait } = setup();
	const { ran, act } = doing(book);
	book.heard('跟海報說先等一下');
	wait(1_200);
	book.started('codex_1', { utterance: 1 });
	await act('codex_1', 'x');
	book.handoff('item_1', ['告訴海報主控先等等']);
	book.started('codex_2', { handoff: 'item_1' });
	await act('codex_2', 'x');
	expect(ran).toHaveLength(1);
});

test('one hand-off covers two sentences: neither is handed on again', () => {
	const { book, sent, wait } = setup();
	book.heard('跟海報說先等一下');
	wait(300);
	book.heard('商店那題選 A');
	book.handoff('item_1', ['跟海報說先等一下', '商店那題選 A']);
	wait(6_000);
	expect(sent).toEqual([]);
});

test('the same sentence said twice runs twice, once for each', async () => {
	const { book, wait } = setup();
	const { ran, act } = doing(book);
	for (const [item, turn, codex] of [['item_1', 'turn_a', 'codex_1'], ['item_2', 'turn_b', 'codex_2']] as const) {
		book.heard('跟海報說先等一下');
		book.link({ turn, text: '跟海報說先等一下' });
		book.handoff(item, ['跟海報說先等一下']);
		book.link({ item, turn });
		book.started(codex, { handoff: item });
		await act(codex, 'x');
		await act(codex, 'x');
		wait(3_000);
	}
	expect(ran).toHaveLength(2);
});

test('small talk without a hand-off, then a sentence handed off before its transcript: that one runs once', async () => {
	const { book, sent, wait } = setup();
	const { ran, act } = doing(book);
	book.heard('今天天氣不錯');
	book.link({ turn: 'turn_a', text: '今天天氣不錯' });
	wait(700);
	book.handoff('item_2', ['跟主控說先等一下']);
	book.link({ item: 'item_2', turn: 'turn_b' });
	book.started('codex_1', { handoff: 'item_2' });
	await act('codex_1', 'x');
	wait(500);
	// The small talk is handed on (the backend skips it); the early hand-off was not taken for it.
	expect(sent).toEqual(['今天天氣不錯']);
	book.link({ turn: 'turn_b', text: '跟主控說先等一下' });
	book.heard('跟主控說先等一下');
	wait(6_000);
	expect(sent).toEqual(['今天天氣不錯']);
	expect(ran).toHaveLength(1);
});

test('the same without IDs: the later transcript settles it by its words', () => {
	const { book, sent, lost, wait } = setup();
	book.heard('今天天氣不錯');
	wait(700);
	book.handoff('item_2', ['跟主控說先等一下']);
	wait(700);
	expect(sent).toEqual([]);
	book.heard('跟主控說，先等一下。');
	wait(6_000);
	expect(sent).toEqual(['今天天氣不錯']);
	expect(lost()).toBe(0);
});

test('no IDs and other words with two sentences open: neither is handed on, and the user is asked to say it again once', () => {
	const { book, sent, lost, wait } = setup();
	book.heard('跟海報說先等一下');
	book.heard('商店那題選 A');
	book.handoff('item_1', ['處理一下剛才說的']);
	wait(UNSURE_MS + 3_000);
	expect(sent).toEqual([]);
	expect(lost()).toBe(1);
});

test('no IDs and other words with one sentence open: it is taken as that one, and nothing is lost', () => {
	const { book, sent, lost, wait } = setup();
	book.heard('跟海報說先等一下');
	book.handoff('item_1', ['告訴海報主控先等等']);
	wait(UNSURE_MS + 3_000);
	expect(sent).toEqual([]);
	expect(lost()).toBe(0);
});

test('a hand-off with the small talk before it, its transcript and ID later: the question runs once (real call of 2026-12-27)', async () => {
	const { book, sent, wait } = setup();
	const { ran, act } = doing(book);
	const [talk, question] = ['等一下,我要问另一个问题', 'LAT 看板现在有几题在等我'];
	book.heard(talk);
	book.link({ turn: 'turn_a', text: talk });
	wait(1_098);
	expect(sent).toEqual([talk]);
	book.started('codex_1', { utterance: 1 });
	wait(5_456 - 1_098);
	book.handoff('item_i', [talk, question]);
	book.started('codex_2', { handoff: 'item_i' });
	book.link({ item: 'item_i', turn: 'turn_b' });
	await act('codex_2', 'x');
	wait(197);
	book.heard(question);
	book.link({ turn: 'turn_b', text: question });
	wait(6_000);
	expect(sent).toEqual([talk]);
	// Even a turn for the question alone does not run it again.
	book.started('codex_3', { utterance: 2 });
	await act('codex_3', 'x');
	expect(ran).toHaveLength(1);
});

test('the same without any ID: the words settle it', async () => {
	const { book, sent, wait } = setup();
	book.heard('你好');
	wait(1_200);
	book.handoff('item_1', ['你好', '跟海報說先等一下']);
	wait(200);
	book.heard('跟海報說先等一下');
	wait(6_000);
	expect(sent).toEqual(['你好']);
});

for (const ids of [true, false])
	test(`a repeat handed over with the first one as context, ${ids ? 'with' : 'without'} IDs: it runs again, once`, async () => {
		const { book, sent, wait } = setup();
		const { ran, act } = doing(book);
		const text = '跟海報說先等一下';
		book.heard(text);
		if (ids) book.link({ turn: 'turn_a', text });
		wait(1_200);
		book.started('codex_1', { utterance: 1 });
		await act('codex_1', 'x');
		book.handoff('item_2', [text, text]);
		if (ids) book.link({ item: 'item_2', turn: 'turn_b' });
		book.started('codex_2', { handoff: 'item_2' });
		// Before its transcript: that it is another sentence is known from the two in the hand-off.
		await act('codex_2', 'x');
		await act('codex_2', 'x');
		wait(200);
		book.heard(text);
		if (ids) book.link({ turn: 'turn_b', text });
		await act('codex_2', 'x');
		wait(6_000);
		expect(sent).toEqual([text]);
		expect(ran).toHaveLength(2);
	});

test('a later sentence handed over with an earlier one as context does not run the earlier one again', async () => {
	const { book, wait } = setup();
	const { ran, act } = doing(book);
	book.heard('跟海報說先等一下');
	wait(1_200);
	book.started('codex_1', { utterance: 1 });
	await act('codex_1', 'x');
	book.heard('好了嗎');
	book.handoff('item_2', ['跟海報說先等一下', '好了嗎']);
	book.started('codex_2', { handoff: 'item_2' });
	await act('codex_2', 'x');
	expect(ran).toHaveLength(1);
});

test('an ID that shows the words were another sentence\'s corrects it: the one left out is not handed on, and the user is asked', () => {
	const { book, sent, lost, wait } = setup();
	const text = '跟海報說先等一下';
	book.heard(text);
	book.link({ turn: 'turn_a', text });
	book.handoff('item_2', [text]);
	book.link({ item: 'item_2', turn: 'turn_b' });
	book.heard(text);
	book.link({ turn: 'turn_b', text });
	wait(3_000);
	expect(sent).toEqual([]);
	expect(lost()).toBe(1);
	// Said once more after that, it goes as any other.
	book.heard(text);
	wait(3_000);
	expect(sent).toEqual([text]);
});

test('two sentences in one hand-off, the second in other words and its own ID missing: the first is not handed on again', async () => {
	const { book, sent, lost, wait } = setup();
	const { ran, act } = doing(book);
	book.heard('海報做到哪了');
	book.link({ turn: 'turn_a', text: '海報做到哪了' });
	wait(450);
	book.heard('還有幾題沒答');
	book.handoff('item_1', ['海報做到哪了', '還有幾題未答']);
	book.link({ item: 'item_1', turn: 'turn_b' });
	book.started('codex_1', { handoff: 'item_1' });
	await act('codex_1', 'x');
	wait(6_000);
	expect(sent).toEqual([]);
	expect(lost()).toBe(0);
	expect(ran).toHaveLength(1);
});

test('a question asked again after a late hand-off of another sentence is handed on: that hand-off had the first one', () => {
	const { book, sent, wait } = setup();
	book.heard('有幾題在等我');
	book.link({ turn: 'turn_a', text: '有幾題在等我' });
	book.link({ item: 'item_a', turn: 'turn_a' });
	book.handoff('item_a', ['有幾題在等我']);
	wait(4_000);
	book.heard('海報做到哪了');
	book.link({ turn: 'turn_b', text: '海報做到哪了' });
	wait(1_000);
	expect(sent).toEqual(['海報做到哪了']);
	wait(1_100);
	book.heard('有幾題在等我');
	book.link({ turn: 'turn_c', text: '有幾題在等我' });
	wait(900);
	book.link({ item: 'item_b', turn: 'turn_b' });
	book.handoff('item_b', ['有幾題在等我', '海報做到哪了']);
	wait(6_000);
	expect(sent).toEqual(['海報做到哪了', '有幾題在等我']);
});

test('a repeat whose two hand-offs run in backend turns of their own, the first in other words: twice in all, not three times (seed 34, round 1842)', () => {
	for (const transcriptAfter of [100, 600, 1_100]) {
		const { book, sent, wait } = setup();
		const { ran, act } = doing(book);
		book.heard('跟海報說先等一下');
		wait(1_100);
		expect(sent).toHaveLength(1);
		book.started('own_1', { utterance: 1 });
		void act('own_1', 'send');
		wait(1_900);
		book.handoff('item_a', ['換句話說']);
		book.link({ item: 'item_a', turn: 'turn_1' });
		book.started('codex_a', { handoff: 'item_a' });
		wait(600);
		book.handoff('item_b', ['跟海報說先等一下']);
		book.started('codex_b', { handoff: 'item_b' });
		wait(200);
		void act('codex_a', 'send');
		wait(transcriptAfter);
		book.heard('跟海報說先等一下');
		book.link({ item: 'item_b', turn: 'turn_2' });
		book.link({ turn: 'turn_2', text: '跟海報說先等一下' });
		void act('codex_b', 'send');
		wait(5_000);
		expect(ran.length).toBeLessThanOrEqual(2);
		expect(sent).toHaveLength(1);
	}
});

test('an action not run again says whether another sentence may have been left undone', async () => {
	const { book, wait } = setup();
	const { act } = doing(book);
	const told: boolean[] = [];
	const again = (turn: string) => book.once(turn, 'send', async () => 'x', (unsure) => told.push(unsure));
	book.heard('跟海報說先等一下');
	book.link({ turn: 'turn_a', text: '跟海報說先等一下' });
	wait(1_200);
	book.started('own_1', { utterance: 1 });
	void act('own_1', 'send');
	// The same sentence, known by its IDs: nothing is left undone.
	book.handoff('item_1', ['告訴海報等等']);
	book.link({ item: 'item_1', turn: 'turn_a' });
	book.started('codex_1', { handoff: 'item_1' });
	await again('codex_1');
	expect(told).toEqual([false]);
	// Another sentence that asks for the same thing in other words, with the first as what came before.
	book.heard('再跟他說一次');
	book.link({ turn: 'turn_b', text: '再跟他說一次' });
	book.handoff('item_2', ['跟海報說先等一下', '再跟他說一次']);
	book.link({ item: 'item_2', turn: 'turn_b' });
	book.started('codex_2', { handoff: 'item_2' });
	await again('codex_2');
	expect(told).toEqual([false, true]);
});

test('any order, wording and loss: no sentence a hand-off carried is handed on after it, none has its action run twice, none is left out untold', () => {
	// Fixed seeds, the same cases each time: one whole run, and single rounds that once went wrong.
	for (const [seed, only] of [[1120, null], [14, 1054], [22, 1227], [22, 2303], [32, 372], [34, 1842]] as const) tryOrders(seed, only);
}, 20_000);
function tryOrders(first: number, only: number | null): void {
	let seed = first;
	const random = () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const upTo = (most: number) => Math.floor(random() * most);
	const TEXTS = ['跟海報說先等一下', '商店那題選 A', '有幾題在等我'];
	for (let round = 0; round < (only === null ? 2_500 : only + 1); round++) {
		let now = 1_000;
		const book = new UtteranceBook(() => now);
		const events: { at: number; what: string; run(): void }[] = [];
		const on = (at: number, what: string, run: () => void) => events.push({ at, what, run });
		const trace: string[] = [];
		const runs = new Map<string, number>();
		const act = (turn: string, text: string) => void book.once(turn, text, async () => runs.set(text, (runs.get(text) ?? 0) + 1));
		const said = Array.from({ length: 2 + upTo(3) }, () => TEXTS[upTo(TEXTS.length)]);
		/** The number the book gives each sentence, in the order of the transcripts. */
		const carried = new Set<number>();
		const sent = new Set<number>();
		const heardAt: number[] = [];
		let lostAt = -1;
		const wrong: string[] = [];
		const lossy = random() < 0.7;
		let end = 1_000;
		let from = 0;
		let before = 0;
		let acted = 0;
		for (const [i, text] of said.entries()) {
			// The voice waits for a pause, so two sentences are never finished at once.
			end += 1_500 + upTo(3_000);
			const heard = end + upTo(300);
			on(heard, `heard ${i + 1} ${text}`, () => {
				book.heard(text);
				heardAt.push(now);
			});
			if (!lossy || random() < 0.7) on(heard + upTo(400) - 200, `turn ${i + 1}`, () => book.link({ turn: `turn_${i}`, text }));
			if (random() < 0.4) continue;
			// Everything since the last hand-off, at times with that one's own sentence again.
			const first = Math.max(0, from - (random() < 0.3 ? 1 : 0));
			const bundle = said.slice(first, i + 1);
			from = i + 1;
			// Hand-offs come in their order.
			const at = (before = Math.max(before + 50, random() < 0.7 ? end - 200 + upTo(300) : heard + upTo(4_000)));
			const words = lossy && random() < 0.4 ? [...bundle.slice(0, -1), `換句話說${i}`] : bundle;
			on(at, `handoff ${i + 1} ${words}`, () => {
				book.handoff(`item_${i}`, words);
				book.started(`codex_${i}`, { handoff: `item_${i}` });
				for (let n = first; n <= i; n++) carried.add(n + 1);
			});
			if (!lossy || random() < 0.7) on(at + upTo(400) - 200, `item ${i + 1}`, () => book.link({ item: `item_${i}`, turn: `turn_${i}` }));
			// The backend may act on all it was told; it runs one turn at a time.
			acted = Math.max(acted + 50, at + 500 + upTo(1_500));
			on(acted, `act ${i + 1}`, () => bundle.forEach((entry) => act(`codex_${i}`, entry)));
		}
		if (only !== null && round !== only) continue;
		events.sort((a, b) => a.at - b.at);
		for (const last = events.at(-1)!.at + 9_000; now < last; now += 50) {
			while (events.length && events[0].at <= now) {
				const event = events.shift()!;
				trace.push(`${now} ${event.what}`);
				event.run();
			}
			const { send, lost } = book.due();
			if (lost) lostAt = now;
			if (!send) continue;
			sent.add(send.n);
			trace.push(`${now} send ${send.n}`);
			if (carried.has(send.n)) wrong.push(`sentence ${send.n} handed on again`);
			book.started(`own_${send.n}`, { utterance: send.n });
			act(`own_${send.n}`, send.text);
		}
		for (const [i, at] of heardAt.entries()) if (!sent.has(i + 1) && !carried.has(i + 1) && lostAt < at) wrong.push(`sentence ${i + 1} left out untold`);
		for (const [text, count] of runs) if (count > said.filter((entry) => entry === text).length) wrong.push(`${text} ran ${count} times`);
		if (wrong.length) throw new Error(`seed ${first}, round ${round}: ${wrong.join('; ')}\n${trace.join('\n')}`);
	}
}

test('a call that broke off is not run again by the same sentence', async () => {
	const { book } = setup();
	book.heard('跟海報說先等一下');
	book.started('codex_1', { utterance: 1 });
	await expect(book.once('codex_1', 'x', async () => { throw new Error('down'); })).rejects.toThrow('down');
	// What a thrown call did is not known: its first outcome stands.
	await expect(book.once('codex_1', 'x', async () => 'ran')).rejects.toThrow('down');
});

test('a finished turn the page never told of does not shift the ones after it', () => {
	const { book, sent, wait } = setup();
	book.heard('今天天氣不錯');
	book.heard('商店那題選 A');
	book.link({ turn: 'turn_b', text: '商店那題選 A' });
	book.handoff('item_1', ['處理商店的題目']);
	book.link({ item: 'item_1', turn: 'turn_b' });
	wait(6_000);
	expect(sent).toEqual(['今天天氣不錯']);
});

test('nothing but punctuation is no sentence', () => {
	const { book, sent, wait } = setup();
	book.heard(' 。 ');
	wait(5_000);
	expect(sent).toEqual([]);
});

test('a change nothing did before is made, also when the transcript of its sentence is long in coming', async () => {
	let now = 0;
	const book = new UtteranceBook(() => now);
	book.handoff('i1', ['叫他停']);
	book.started('turn-1', { handoff: 'i1' });
	now = 10_000;
	book.due();
	expect(await book.once('turn-1', 'stop', async () => 'done')).toBe('done');
	// Only once for that sentence.
	expect(await book.once('turn-1', 'stop', async () => 'again')).toBe('done');
});
