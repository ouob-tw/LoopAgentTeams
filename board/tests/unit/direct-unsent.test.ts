// 直打's unsent text across the reload to the login screen: read once, for a few minutes, never
// after a logout or by a test login.
import { expect, test } from 'bun:test';
import { dropUnsent, loggingOut, LOGOUT_KEY, saveUnsent, takeUnsent, UNSENT_KEY, UNSENT_LIFE_MS, watchUnsent, type Storages } from '../../src/lib/board/direct-unsent.ts';

const KEPT = { 's-a': { text: 'secret', keys: [{ key: 'enter' }] } };
const OPENED = 1_000;
const AT = 5_000;

function storages() {
	const make = () => {
		const items = new Map<string, string>();
		return { items, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
	};
	const [session, local] = [make(), make()];
	return { session, local, both: { session: () => session, local: () => local } as Storages };
}

test('it is read once, and gone after the read', () => {
	const { session, local, both } = storages();
	saveUnsent(KEPT, OPENED, both, AT);
	expect(local.items.size).toBe(0);
	expect(takeUnsent(false, both, AT + 1)).toEqual(KEPT);
	expect(session.items.size).toBe(0);
	expect(takeUnsent(false, both, AT + 2)).toEqual({});
	saveUnsent({}, OPENED, both, AT);
	expect(session.items.size).toBe(0);
});

test('too old, unreadable, or read by a test login: not given, and deleted', () => {
	const { session, both } = storages();
	const deleted = (testLogin: boolean, now: number) => {
		expect(takeUnsent(testLogin, both, now)).toEqual({});
		expect(session.items.size).toBe(0);
	};
	saveUnsent(KEPT, OPENED, both, AT);
	deleted(false, AT + UNSENT_LIFE_MS);
	saveUnsent(KEPT, OPENED, both, AT);
	deleted(true, AT + 1);
	for (const broken of ['{', 'null', '{"at":5000}', '{"at":5000,"kept":{"s-a":"secret"}}']) {
		session.setItem(UNSENT_KEY, broken);
		deleted(false, AT + 1);
	}
});

test('a logout deletes it, in another tab makes it unreadable, and keeps a page open by then from writing it', () => {
	const { session, local, both } = storages();
	saveUnsent(KEPT, OPENED, both, AT);
	loggingOut(both, AT + 1);
	expect(session.items.size).toBe(0);
	expect([...local.items]).toEqual([[LOGOUT_KEY, String(AT + 1)]]);
	saveUnsent(KEPT, OPENED, both, AT + 2);
	expect(session.items.size).toBe(0);
	// Written down before another tab logged out.
	saveUnsent(KEPT, AT + 2, both, AT + 3);
	local.setItem(LOGOUT_KEY, String(AT + 4));
	expect(takeUnsent(false, both, AT + 5)).toEqual({});
	// A page opened after the logout may write it again.
	saveUnsent(KEPT, AT + 5, both, AT + 6);
	expect(session.items.size).toBe(1);
	dropUnsent(both);
	expect(session.items.size).toBe(0);
});

/** A page's timers and storage events, moved on by the test. */
function page() {
	const timers: { run: () => void; ms: number }[] = [];
	const listeners: ((event: { key: string | null }) => void)[] = [];
	const win = { setTimeout: (run: () => void, ms: number) => timers.push({ run, ms }), addEventListener: (_: string, listener: (event: { key: string | null }) => void) => listeners.push(listener) };
	return { win: win as unknown as Window, timers, storage: (key: string | null) => listeners.forEach((listener) => listener({ key })) };
}

test('a page deletes it when its time is over, however long it stays open', () => {
	const { session, both } = storages();
	saveUnsent(KEPT, OPENED, both, AT);
	let now = AT + 1_000;
	const { win, timers } = page();
	watchUnsent(win, both, () => now);
	expect(session.items.size).toBe(1);
	expect(timers.map((timer) => timer.ms)).toEqual([UNSENT_LIFE_MS - 1_000]);
	now = AT + UNSENT_LIFE_MS;
	timers[0].run();
	expect(session.items.size).toBe(0);
	// One already too old goes at once.
	saveUnsent(KEPT, OPENED, both, AT);
	watchUnsent(page().win, both, () => now);
	expect(session.items.size).toBe(0);
});

test('a logout in another tab deletes it at once; another storage event does not', () => {
	const { session, both } = storages();
	saveUnsent(KEPT, OPENED, both, AT);
	const { win, storage } = page();
	watchUnsent(win, both, () => AT + 1);
	storage('something-else');
	expect(session.items.size).toBe(1);
	storage(LOGOUT_KEY);
	expect(session.items.size).toBe(0);
});
