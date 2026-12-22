// The agents' boxes against a browser storage that is full or blocked, and another tab's changes
// (#1007): what the page holds is never lost to a copy that cannot be written.
import { beforeEach, expect, test } from 'bun:test';
import { AGENT_BOX_PREFIX, AGENT_DRAFTS_KEY } from '../../src/lib/board/prefs.ts';

/** localStorage as a browser has it, its entries properties of its own; writes or all of it can fail. */
let fails: 'none' | 'writes' | 'all' = 'none';
class FakeStorage {
	getItem(key: string): string | null {
		if (fails === 'all') throw new Error('SecurityError');
		return Object.hasOwn(this, key) ? (this as any)[key] : null;
	}
	setItem(key: string, value: string) {
		if (fails !== 'none') throw new Error('QuotaExceededError');
		(this as any)[key] = value;
	}
	removeItem(key: string) {
		if (fails === 'all') throw new Error('SecurityError');
		delete (this as any)[key];
	}
}
let heard: ((event: object) => void)[] = [];
const globals = globalThis as any;
globals.$state = (value: unknown) => value;
globals.$state.snapshot = structuredClone;
globals.document ??= { addEventListener() {}, removeEventListener() {} };
globals.addEventListener = (type: string, listener: (event: object) => void) => type === 'storage' && heard.push(listener);
globals.removeEventListener = () => {};
const { agentBoxes } = await import('../../src/lib/board/agent-boxes.svelte.ts');
const { attaching } = await import('../../src/lib/board/attaching.svelte.ts');
globals.fetch = async () => new Response(null, { status: 206 });
const Boxes = agentBoxes.constructor as new () => typeof agentBoxes;
const attempt = (id: string) => ({ id, text: '字', files: [] });
const saved = (id: string) => globals.localStorage[AGENT_BOX_PREFIX + id] as string | undefined;

beforeEach(() => {
	fails = 'none';
	heard = [];
	globals.localStorage = new FakeStorage();
});

test('upgraded with the storage full: the old drafts show and their map stays; with room they move and it goes', () => {
	const old = JSON.stringify({ a: '給 a', b: '給 b' });
	globals.localStorage.setItem(AGENT_DRAFTS_KEY, old);
	fails = 'writes';
	const full = new Boxes();
	full.open();
	expect(full.text).toEqual({ a: '給 a', b: '給 b' });
	expect(globals.localStorage.getItem(AGENT_DRAFTS_KEY)).toBe(old);
	fails = 'none';
	const room = new Boxes();
	room.open();
	expect(room.text).toEqual({ a: '給 a', b: '給 b' });
	expect(globals.localStorage.getItem(AGENT_DRAFTS_KEY)).toBeNull();
	expect(JSON.parse(saved('a')!)).toEqual({ text: '給 a' });
});

for (const mode of ['writes', 'all'] as const) {
	test(`storage failing (${mode}): text and a send stay through every later step`, () => {
		fails = mode;
		const boxes = new Boxes();
		boxes.open();
		boxes.write('a', '字');
		boxes.write('b', '別的');
		boxes.send('a', attempt('one'));
		boxes.write('b', '別的字');
		expect(boxes.text).toEqual({ a: '字', b: '別的字' });
		expect(boxes.pending.a?.id).toBe('one');
		boxes.settled('a');
		expect(boxes.text.a).toBe('字');
	});
}

test('a send the user was told of stays when its box is moved out, over a reload too; any other goes with it', () => {
	const boxes = new Boxes();
	boxes.open();
	for (const id of ['a', 'b']) {
		boxes.write(id, '字');
		boxes.send(id, attempt(id));
	}
	boxes.told('a');
	boxes.take('a');
	boxes.take('b');
	expect(boxes.text).toEqual({});
	expect(Object.keys(boxes.pending)).toEqual(['a']);
	expect(saved('b')).toBeUndefined();
	const again = new Boxes();
	again.open();
	expect(again.pending.a).toMatchObject({ id: 'a', told: true });
	expect(again.text).toEqual({});
	again.settled('a');
	expect(saved('a')).toBeUndefined();
});

test('a refused send leaves the earlier one followed; without one it is followed itself', () => {
	const boxes = new Boxes();
	boxes.open();
	boxes.refused('a', 'one', boxes.send('a', attempt('one')));
	expect(boxes.pending.a.id).toBe('one');
	boxes.refused('a', 'two', boxes.send('a', attempt('two')));
	expect(boxes.pending.a.id).toBe('one');
	expect(JSON.parse(saved('a')!).pending.id).toBe('one');
});

test("another tab's change is taken in only over what this tab has", () => {
	const boxes = new Boxes();
	boxes.open();
	boxes.write('a', '字');
	boxes.write('b', '別的');
	const event = (id: string, oldValue: string | null, newValue: string | null) => heard.forEach((listener) => listener({ key: AGENT_BOX_PREFIX + id, oldValue, newValue }));
	event('a', saved('a')!, null);
	event('b', '{"text":"更早的"}', null);
	event('c', null, '{"text":"那邊打的"}');
	expect(boxes.text).toEqual({ b: '別的', c: '那邊打的' });
});

test("another tab's change takes away only files it saw: one attached here and not sent stays", () => {
	const boxes = new Boxes();
	boxes.open();
	const file = (name: string) => ({ name, size: 1, path: `/tmp/up/${name}` });
	const event = (id: string, newValue: string | null) => heard.forEach((listener) => listener({ key: AGENT_BOX_PREFIX + id, oldValue: saved(id) ?? null, newValue }));
	const names = (id: string) => attaching.list(`agent:${id}`).map((one) => one.name);
	attaching.show('agent:runs', [file('here.png')], []);
	event('runs', '{"text":"那邊打的"}');
	expect(boxes.text.runs).toBe('那邊打的');
	expect(names('runs')).toEqual(['here.png']);
	// Sent to while closed, then cleared as delivered by the other tab.
	attaching.show('agent:was', [file('sent.png')], []);
	boxes.send('was', attempt('one'));
	event('was', null);
	expect(names('was')).toEqual([]);
	expect(boxes.pending.was).toBeUndefined();
});
