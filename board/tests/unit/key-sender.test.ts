// The 按鍵面板's sending on one page: order kept, presses during a request sent together next, and after
// a failure nothing sent until the 恢復畫面 for that request, whichever of it and the answer comes first.
import { expect, test } from 'bun:test';
import { KeySender, type KeysAnswer } from '../../src/lib/board/key-sender.ts';
import { MAX_INPUTS, type KeyInput, type ScreenUpdate } from '../../src/lib/board/screen.ts';

const screen = (recovered: string[] = [], text = 'same'): ScreenUpdate => ({ ok: true, text, recovered });

/** A sender whose requests wait until the test answers them; asking for a 恢復畫面 gets through
 *  unless `link.reachable` is set false. */
function harness({ retryMs }: { retryMs?: number } = {}) {
	const posts: { inputs: KeyInput[]; recovery: string; answer: (value: KeysAnswer) => void }[] = [];
	const failures: (string | null)[] = [];
	const asked: string[] = [];
	const link = { reachable: true };
	let next = 0;
	const sender = new KeySender({
		post: (inputs, recovery) => new Promise((answer) => posts.push({ inputs, recovery, answer })),
		askRecovery: async (recovery) => (asked.push(recovery), link.reachable),
		retryMs,
		failed: (reason) => void failures.push(reason),
		changed: () => {},
		newId: () => `r${++next}`
	});
	return { sender, posts, failures, asked, link };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('presses go in order; those made while a request is under way go together in the next', async () => {
	const { sender, posts } = harness();
	sender.press({ key: 'down' });
	sender.press({ key: 'down' });
	sender.press({ text: '1' });
	expect(posts.map((post) => post.inputs)).toEqual([[{ key: 'down' }]]);
	posts[0].answer({ kind: 'answered', ok: true, reason: null });
	await tick();
	expect(posts.map((post) => post.inputs)).toEqual([[{ key: 'down' }], [{ key: 'down' }, { text: '1' }]]);
});

test('a failure empties the queue and refuses presses until its 恢復畫面, even one with an unchanged screen', async () => {
	const { sender, posts, failures } = harness();
	sender.press({ key: 'up' });
	sender.press({ key: 'enter' });
	posts[0].answer({ kind: 'answered', ok: false, reason: 'Herdr 沒有送出' });
	await tick();
	expect(failures).toEqual(['Herdr 沒有送出']);
	// The queued Enter is dropped, never sent.
	expect(posts).toHaveLength(1);
	expect(sender.waiting).toBe(true);
	expect(sender.press({ key: 'esc' })).toBe(false);
	// A cached or other update does not count; nor does one for another request.
	sender.screen(screen());
	sender.screen(screen(['other']));
	expect(sender.waiting).toBe(true);
	// The 恢復畫面, the screen just as before.
	sender.screen(screen([posts[0].recovery]));
	expect(sender.waiting).toBe(false);
	expect(sender.press({ key: 'esc' })).toBe(true);
	expect(posts.at(-1)!.inputs).toEqual([{ key: 'esc' }]);
});

test('a 恢復畫面 that comes before the failed answer still lets sending go on', async () => {
	const { sender, posts } = harness();
	sender.press({ key: 'enter' });
	// The server pushed the 恢復畫面 before its answer reached the page.
	sender.screen(screen([posts[0].recovery]));
	posts[0].answer({ kind: 'answered', ok: false, reason: '逾時' });
	await tick();
	expect(sender.waiting).toBe(false);
});

test('a request whose answer never comes asks the server for its 恢復畫面 and waits for it', async () => {
	const { sender, posts, asked, failures } = harness();
	sender.press({ key: 'enter' });
	posts[0].answer({ kind: 'network' });
	await tick();
	expect(asked).toEqual([posts[0].recovery]);
	expect(failures).toEqual([null]);
	expect(sender.waiting).toBe(true);
	sender.screen(screen([posts[0].recovery]));
	expect(sender.waiting).toBe(false);
});

test('asking for the 恢復畫面 is tried again until the server takes it, and not after', async () => {
	const { sender, posts, asked, link } = harness({ retryMs: 20 });
	link.reachable = false;
	sender.press({ key: 'esc' });
	posts[0].answer({ kind: 'network' });
	await tick();
	expect(asked).toEqual([posts[0].recovery]);
	await new Promise((resolve) => setTimeout(resolve, 70));
	expect(asked.length).toBeGreaterThan(2);
	expect(sender.waiting).toBe(true);
	// The connection is back: the next try gets through and the asking stops; the wait goes on until
	// the 恢復畫面, and an ordinary screen meanwhile does not end it.
	link.reachable = true;
	await new Promise((resolve) => setTimeout(resolve, 40));
	const taken = asked.length;
	await new Promise((resolve) => setTimeout(resolve, 70));
	expect(asked).toHaveLength(taken);
	sender.screen(screen());
	expect(sender.waiting).toBe(true);
	sender.screen(screen([posts[0].recovery]));
	expect(sender.waiting).toBe(false);
	expect(posts).toHaveLength(1);
});

test('a failure while the recovery request of an earlier one is still under way is asked for too', async () => {
	const posts: { recovery: string; answer: (value: KeysAnswer) => void }[] = [];
	const asks: { recovery: string; answer: (taken: boolean) => void }[] = [];
	let next = 0;
	const sender = new KeySender({
		post: (_inputs, recovery) => new Promise((answer) => posts.push({ recovery, answer })),
		askRecovery: (recovery) => new Promise((answer) => asks.push({ recovery, answer })),
		failed: () => {},
		changed: () => {},
		newId: () => `r${++next}`
	});
	sender.press({ key: 'esc' });
	posts[0].answer({ kind: 'network' });
	await tick();
	expect(asks.map((ask) => ask.recovery)).toEqual(['r1']);
	// Its 恢復畫面 comes while the request for it has not answered yet; the next press fails too.
	sender.screen(screen(['r1']));
	sender.press({ key: 'enter' });
	posts[1].answer({ kind: 'network' });
	await tick();
	asks[0].answer(true);
	await tick();
	expect(asks.map((ask) => ask.recovery)).toEqual(['r1', 'r2']);
});

test('with crypto.randomUUID removed (a plain-http page) a press still goes out', async () => {
	const original = crypto.randomUUID;
	// @ts-expect-error a plain-http page has no randomUUID
	delete crypto.randomUUID;
	try {
		const posts: string[] = [];
		const sender = new KeySender({ post: async (_inputs, recovery) => (posts.push(recovery), { kind: 'answered', ok: true, reason: null }), askRecovery: async () => true, failed: () => {}, changed: () => {} });
		sender.press({ key: 'esc' });
		await tick();
		expect(posts).toHaveLength(1);
		expect(posts[0].length).toBeGreaterThan(10);
	} finally {
		crypto.randomUUID = original;
	}
});

test('an ID that cannot be made says so, and later presses are not stuck behind it', async () => {
	const failures: (string | null)[] = [];
	const posts: KeyInput[][] = [];
	let broken = true;
	const sender = new KeySender({
		post: async (inputs) => (posts.push(inputs), { kind: 'answered', ok: true, reason: null }),
		askRecovery: async () => true,
		failed: (reason) => void failures.push(reason),
		changed: () => {},
		newId: () => {
			if (broken) throw new Error('no ids');
			return 'r1';
		}
	});
	sender.press({ key: 'esc' });
	await tick();
	expect(failures).toHaveLength(1);
	expect(failures[0]).toContain('no ids');
	expect(posts).toEqual([]);
	broken = false;
	sender.press({ key: 'down' });
	await tick();
	expect(posts).toEqual([[{ key: 'down' }]]);
});

test('a request that throws is treated as unanswered and does not leave sending stuck', async () => {
	const failures: (string | null)[] = [];
	const asked: string[] = [];
	const sender = new KeySender({
		post: async () => {
			throw new Error('boom');
		},
		askRecovery: async (recovery) => (asked.push(recovery), true),
		failed: (reason) => void failures.push(reason),
		changed: () => {},
		newId: () => 'r1'
	});
	sender.press({ key: 'esc' });
	await tick();
	expect(failures).toEqual([null]);
	expect(asked).toEqual(['r1']);
	sender.screen({ ok: true, text: 'x', recovered: ['r1'] });
	expect(sender.waiting).toBe(false);
});

/** A sender whose second request, of four texts with one more queued behind it, gets this answer. */
async function unsentAfter(answer: KeysAnswer): Promise<KeyInput[]> {
	const posts: ((value: KeysAnswer) => void)[] = [];
	let unsent: KeyInput[] = [];
	const sender = new KeySender({
		post: () => new Promise((resolve) => posts.push(resolve)),
		askRecovery: async () => true,
		failed: (_reason, inputs) => (unsent = inputs),
		changed: () => {},
		newId: () => `r${posts.length}`
	});
	sender.press({ key: 'esc' });
	for (const text of ['a', 'b', 'c', 'd']) sender.press({ text });
	posts[0]({ kind: 'answered', ok: true, reason: null });
	await tick();
	sender.press({ text: 'queued' });
	posts[1](answer);
	await tick();
	expect(posts).toHaveLength(2);
	return unsent;
}

test('a failure hands back what is proven not typed and the queue behind it, in order, and sends none of it again', async () => {
	expect(await unsentAfter({ kind: 'answered', ok: false, reason: '逾時', notTyped: [{ text: 'c' }, { text: 'd' }] })).toEqual([{ text: 'c' }, { text: 'd' }, { text: 'queued' }]);
	expect(await unsentAfter({ kind: 'network', notTyped: [{ text: 'a' }] })).toEqual([{ text: 'a' }, { text: 'queued' }]);
	// Nothing proven: the whole request may have arrived, and only the queue behind it did not.
	expect(await unsentAfter({ kind: 'answered', ok: false, reason: '失敗' })).toEqual([{ text: 'queued' }]);
	expect(await unsentAfter({ kind: 'network' })).toEqual([{ text: 'queued' }]);
});

test('a queue of as many as the server takes still goes in one request', async () => {
	const { sender, posts } = harness();
	sender.press({ text: 'first' });
	const held: KeyInput[] = Array.from({ length: MAX_INPUTS }, () => ({ key: 'down' }));
	for (const input of held) sender.press(input);
	posts[0].answer({ kind: 'answered', ok: true, reason: null });
	await tick();
	expect(posts).toHaveLength(2);
	expect(posts[1].inputs).toEqual(held);
});

test('a long queue goes in requests no larger than the server takes, in order', async () => {
	const { sender, posts } = harness();
	sender.press({ text: 'first' });
	for (let press = 0; press <= MAX_INPUTS; press++) sender.press({ key: 'backspace' });
	posts[0].answer({ kind: 'answered', ok: true, reason: null });
	await tick();
	expect(posts[1].inputs).toHaveLength(MAX_INPUTS);
	posts[1].answer({ kind: 'answered', ok: true, reason: null });
	await tick();
	expect(posts[2].inputs).toEqual([{ key: 'backspace' }]);
});

test('the queue is taken back from the first input named on; what a request carries and what came before it goes', async () => {
	const { sender, posts } = harness();
	const typed: KeyInput[] = [{ text: 'a' }, { key: 'enter' }];
	for (const input of [{ key: 'esc' }, { key: 'up' }, typed[0], { key: 'down' }, typed[1]]) sender.press(input);
	expect(sender.withdraw((input) => typed.includes(input))).toEqual([{ text: 'a' }, { key: 'down' }, { key: 'enter' }]);
	expect(sender.withdraw((input) => typed.includes(input))).toEqual([]);
	posts[0].answer({ kind: 'answered', ok: true, reason: null });
	await tick();
	expect(posts.map((post) => post.inputs)).toEqual([[{ key: 'esc' }], [{ key: 'up' }]]);
});

test('what is taken back just before a request is not in it; the limit is told how the last one went', async () => {
	const posts: KeyInput[][] = [];
	const trips: (number | undefined)[] = [];
	let answer = () => {};
	let late = false;
	const sender: KeySender = new KeySender({
		post: (inputs) => new Promise((resolve) => (posts.push(inputs), (answer = () => resolve({ kind: 'answered', ok: true, reason: null })))),
		askRecovery: async () => true,
		failed: () => {},
		changed: () => {},
		newId: () => `r${posts.length}`,
		limit: (_queue, last) => (trips.push(last?.sent), 200),
		ready: () => void (late && sender.withdraw(() => true))
	});
	sender.press({ text: 'a' });
	sender.press({ key: 'backspace' });
	late = true;
	answer();
	await tick();
	expect(posts).toEqual([[{ text: 'a' }]]);
	late = false;
	sender.press({ text: 'b' });
	expect(posts).toEqual([[{ text: 'a' }], [{ text: 'b' }]]);
	expect(trips).toEqual([undefined, 1]);
});

test('a limit of its own makes a request shorter', async () => {
	const posts: KeyInput[][] = [];
	const answers: (() => void)[] = [];
	const sender = new KeySender({
		post: (inputs) => new Promise((resolve) => (posts.push(inputs), answers.push(() => resolve({ kind: 'answered', ok: true, reason: null })))),
		askRecovery: async () => true,
		failed: () => {},
		changed: () => {},
		newId: () => `r${posts.length}`,
		limit: () => 2
	});
	for (const text of ['a', 'b', 'c', 'd']) sender.press({ text });
	answers[0]();
	await tick();
	answers[1]();
	await tick();
	expect(posts).toEqual([[{ text: 'a' }], [{ text: 'b' }, { text: 'c' }], [{ text: 'd' }]]);
});

test("the limit is told how long typing took, or that the server did not say; only the queue's last input can be extended, never one a request carries", async () => {
	const posts: KeyInput[][] = [];
	const answers: ((typingMs?: number) => void)[] = [];
	const told: (number | null | undefined)[] = [];
	const sender = new KeySender({
		post: (inputs) => new Promise((resolve) => (posts.push(inputs), answers.push((typingMs) => resolve({ kind: 'answered', ok: true, reason: null, ...(typingMs !== undefined && { typingMs }) })))),
		askRecovery: async () => true,
		failed: () => {},
		changed: () => {},
		newId: () => `r${posts.length}`,
		limit: (_queue, last) => (told.push(last && last.typingMs), 200)
	});
	const add = (text: string) => sender.extend((last) => ('text' in last ? { text: last.text + text } : null));
	sender.press({ text: 'a' });
	expect(add('b')).toBe(false);
	sender.press({ text: 'b' });
	expect(add('c')).toBe(true);
	sender.press({ key: 'enter' });
	expect(add('d')).toBe(false);
	expect(sender.queued).toEqual([{ text: 'bc' }, { key: 'enter' }]);
	answers[0](12.5);
	await tick();
	sender.press({ text: 'e' });
	answers[1]();
	await tick();
	expect(posts).toEqual([[{ text: 'a' }], [{ text: 'bc' }, { key: 'enter' }], [{ text: 'e' }]]);
	expect(told).toEqual([null, 12.5, null]);
});
