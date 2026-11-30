// The installed app's last screen: what is kept on the device, and whether a kept screen is still
// there. No server and no browser; navigation-engine.test.ts has when it is kept and shown again,
// last-screen-page.test.ts the same in a real browser.
import { afterEach, expect, test } from 'bun:test';
import { nothingToShow, readLastScreen, sourcesRead, writeLastScreen } from '../../src/lib/board/last-screen.ts';
import type { AutomationTaskView } from '../../src/lib/board/automation.ts';
import type { Place, View } from '../../src/lib/board/navigation.ts';
import { LAST_SCREEN_KEY } from '../../src/lib/board/prefs.ts';

const globals = globalThis as { window?: unknown; localStorage?: unknown };
/** A page on this device: as the installed app or in a browser tab, with its storage. */
function page(installed: boolean, storage: () => unknown) {
	Object.defineProperty(globals, 'window', { configurable: true, value: { __latStandalone: installed } });
	Object.defineProperty(globals, 'localStorage', { configurable: true, get: storage });
}
function stored(initial: Record<string, string> = {}) {
	const values = new Map(Object.entries(initial));
	const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value) };
	return { values, storage: () => storage };
}
afterEach(() => {
	delete globals.window;
	delete globals.localStorage;
});

test('the app gets back what it wrote, the list on the inbox too', () => {
	const { storage } = stored();
	page(true, storage);
	expect(readLastScreen()).toBeNull();
	for (const search of ['?controller=c-1&tab=quota', '']) {
		writeLastScreen(search);
		expect(readLastScreen()).toBe(search);
	}
});

test('a browser tab neither reads nor writes it', () => {
	const { values, storage } = stored({ [LAST_SCREEN_KEY]: '/?controller=c-1' });
	page(false, storage);
	expect(readLastScreen()).toBeNull();
	writeLastScreen('?controller=c-2');
	expect(values.get(LAST_SCREEN_KEY)).toBe('/?controller=c-1');
});

test('anything else in the storage reads as nothing kept', () => {
	for (const value of ['', 'controller=c-1', '?controller=c-1', '//elsewhere.example/?item=x', '{"broken":']) {
		page(true, stored({ [LAST_SCREEN_KEY]: value }).storage);
		expect(readLastScreen()).toBeNull();
	}
});

test('without storage nothing is kept and nothing fails', () => {
	const blocked = () => {
		throw new Error('storage is blocked');
	};
	const full = () => ({ getItem: blocked, setItem: blocked });
	for (const storage of [blocked, full, () => undefined]) {
		page(true, storage);
		expect(() => writeLastScreen('?launch')).not.toThrow();
		expect(readLastScreen()).toBeNull();
	}
});

const task = (id: string, event = false) => ({ task: { id, ...(event ? { event: {} } : {}) }, ...(event ? { event: {} } : {}) }) as unknown as AutomationTaskView;

test('a task, its form and a red card are there only while the board has them', () => {
	const from = { tasks: [task('daily'), task('once', true)], alerts: [{ id: 'red' }] };
	const gone = (place: Place) => nothingToShow(place, place as View, from);
	expect(gone({ kind: 'automation', id: 'daily' })).toBe(false);
	expect(gone({ kind: 'automation', id: 'once' })).toBe(false);
	expect(gone({ kind: 'automation', id: 'deleted' })).toBe(true);
	expect(gone({ kind: 'automation-edit', id: null })).toBe(false);
	expect(gone({ kind: 'automation-edit', id: 'daily' })).toBe(false);
	expect(gone({ kind: 'automation-edit', id: 'deleted' })).toBe(true);
	// An event task cannot be changed: its form only says so.
	expect(gone({ kind: 'automation-edit', id: 'once' })).toBe(true);
	expect(gone({ kind: 'alert', id: 'red' })).toBe(false);
	expect(gone({ kind: 'alert', id: 'old' })).toBe(true);
});

test("another screen is gone when its view says it is missing, but an item may be in the archive", () => {
	const from = { tasks: [], alerts: [] };
	expect(nothingToShow({ kind: 'launch' }, { kind: 'launch' }, from)).toBe(false);
	expect(nothingToShow({ kind: 'controller', id: 'c' }, { kind: 'controller', id: 'c' }, from)).toBe(false);
	expect(nothingToShow({ kind: 'controller', id: 'c' }, { kind: 'missing', what: 'controller' }, from)).toBe(true);
	expect(nothingToShow({ kind: 'agent', id: 'a' }, { kind: 'missing', what: 'agent' }, from)).toBe(true);
	expect(nothingToShow({ kind: 'new-agent', workspace: 'w' }, { kind: 'missing', what: 'workspace' }, from)).toBe(true);
	expect(nothingToShow({ kind: 'item', key: 'i' }, { kind: 'missing', what: 'item' }, from)).toBe(false);
});

test('only a failed source of the screen itself makes its absence unsure', () => {
	const fine = { errors: [], controllers: [{ error: null }], broken: [] };
	const places: Record<string, Place> = {
		controller: { kind: 'controller', id: 'c' },
		agent: { kind: 'agent', id: 'a' },
		item: { kind: 'item', key: 'i' },
		agentItem: { kind: 'agent', id: 'a', item: 'i' },
		task: { kind: 'automation', id: 't' },
		form: { kind: 'automation-edit', id: 't' },
		alert: { kind: 'alert', id: 'r' }
	};
	const unsure = (from: Parameters<typeof sourcesRead>[1]) => Object.keys(places).filter((name) => !sourcesRead(places[name]!, from));
	expect(unsure(fine)).toEqual([]);
	expect(unsure({ ...fine, errors: ['Herdr 讀不到'] })).toEqual(['controller', 'agent', 'item', 'agentItem']);
	expect(unsure({ ...fine, controllers: [{ error: '題目檔讀不到' }] })).toEqual(['item', 'agentItem']);
	expect(unsure({ ...fine, broken: [{}] })).toEqual(['task', 'form']);
});
