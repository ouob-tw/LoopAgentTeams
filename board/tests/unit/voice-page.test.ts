// The page of each sentence when reading it is slow or never ends (ouob-tw/LoopAgentTeams-work#1139);
// the rest is tested through the board, in server/voice-page.test.ts.
import { expect, test } from 'bun:test';
import { mock } from 'node:test';
import { OpenPage } from '../../src/lib/server/voice-page.ts';

function reader() {
	const given: any[] = [];
	const host = { busy: false, delay: 0, texts: ['舊的'] };
	const page = new OpenPage({
		now: () => performance.now(),
		busy: () => host.busy,
		tellVoice: () => {},
		give: async (output) => void given.push(JSON.parse(output)),
		board: async (_method, path) => {
			if (path === '/api/board') return { status: 200, body: { controllers: [], offRoster: [], agents: [], errors: [], closed: { agents: [] } } };
			const items = host.texts.map((text) => ({ kind: 'assistant', time: null, text }));
			await Bun.sleep(host.delay);
			return { status: 200, body: { ok: true, page: { items, before: null } } };
		}
	});
	return { page, host, given };
}

test.each(['taken', 'idle'] as const)('%s cancels a pending unclear page', (event) => {
	const { page, host, given } = reader();
	const sentence = { turn: 't1', text: '他說什麼' };
	mock.timers.enable({ apis: ['setTimeout'] });
	try {
		page.begun(sentence.turn, { id: null });
		page.taken(sentence);
		host.busy = true;
		page.speaks(); // A delta for the sentence the backend has already taken.
		if (event === 'taken') page.taken(sentence);
		else page.idle();
		host.busy = false;
		mock.timers.tick(500);
		expect(given).toHaveLength(1);
	} finally {
		mock.timers.reset();
	}
});

test('speech without a browser begun still gives an unclear page after 500 ms', () => {
	const { page, given } = reader();
	mock.timers.enable({ apis: ['setTimeout'] });
	try {
		page.begun('t1', { id: null });
		page.taken({ turn: 't1', text: '他說什麼' });
		page.idle();
		page.speaks();
		page.taken({ turn: null, text: '叫他停' });
		mock.timers.tick(499);
		expect(given).toHaveLength(1);
		mock.timers.tick(1);
		expect(given).toHaveLength(2);
		expect(given[1]).toMatchObject({ page: null, unclear: true });
	} finally {
		mock.timers.reset();
	}
});

test('while a page is read slowly, what was read before is marked as maybe behind, then the new is given', async () => {
	const { page, host, given } = reader();
	page.begun('t1', { id: 'A' });
	await Bun.sleep(50);
	page.taken({ turn: 't1', text: '他說什麼' });
	page.idle();
	await Bun.sleep(50);
	Object.assign(host, { delay: 600, texts: ['舊的', '新的'] });
	page.begun('t2', { id: 'A' });
	await Bun.sleep(50);
	host.busy = true;
	page.taken({ turn: 't2', text: '現在呢' });
	expect(given.at(-1)).toMatchObject({ about: '使用者說的「現在呢」', page: { id: 'A' }, may_be_behind: expect.any(String) });
	await Bun.sleep(700);
	expect(given.at(-1).new_messages).toEqual([{ from: 'agent', time: null, text: '新的' }]);
	expect(given.at(-1).may_be_behind).toBeUndefined();
});

test('a read that never ends is given up, and the page read again for the next sentence', async () => {
	const { page, host, given } = reader();
	host.delay = 60_000;
	page.begun('t1', { id: 'A' });
	await Bun.sleep(500);
	expect(given).toHaveLength(1);
	expect(given[0]).toMatchObject({ page: { id: 'A' }, messages_unread: expect.stringContaining('還在讀') });
	host.delay = 0;
	page.taken({ turn: 't1', text: '他說什麼' });
	await Bun.sleep(4_900);
	page.begun('t2', { id: 'A' });
	await Bun.sleep(100);
	expect(given.at(-1).messages).toEqual([{ from: 'agent', time: null, text: '舊的' }]);
}, 10_000);
