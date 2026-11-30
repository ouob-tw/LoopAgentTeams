// The installed app's last screen: the device's database missing, blocked, slow or left alone, and
// whether a kept screen is still there. No server and no browser: what the database keeps, a kill of
// the browser included, is in last-screen-page.test.ts, in a real one; navigation-engine.test.ts has
// when a screen is kept and shown again.
import { afterEach, expect, test } from 'bun:test';
import { nothingToShow, readLastScreen, sourcesRead, writeLastScreen } from '../../src/lib/board/last-screen.ts';
import type { AutomationTaskView } from '../../src/lib/board/automation.ts';
import type { Place, View } from '../../src/lib/board/navigation.ts';

const globals = globalThis as { window?: unknown; indexedDB?: unknown };
/** A page on this device: as the installed app or in a browser tab, with its database. */
function page(installed: boolean, database: () => unknown) {
	Object.defineProperty(globals, 'window', { configurable: true, value: { __latStandalone: installed } });
	Object.defineProperty(globals, 'indexedDB', { configurable: true, get: database });
}
afterEach(() => {
	delete globals.window;
	delete globals.indexedDB;
});

test('a browser tab neither reads nor writes it: the database is not even opened', async () => {
	let used = 0;
	page(false, () => void used++);
	expect(readLastScreen()).toBeNull();
	await writeLastScreen('?controller=c-2');
	expect(used).toBe(0);
});

test('without a database, or with one that fails, the last screen cannot be told and a write is let go', async () => {
	const blocked = () => {
		throw new Error('storage is blocked');
	};
	const failing = () => ({
		open() {
			const request: { error: Error; onerror?: () => void } = { error: new Error('broken') };
			queueMicrotask(() => request.onerror?.());
			return request;
		}
	});
	for (const database of [() => undefined, blocked, () => ({ open: blocked }), failing]) {
		page(true, database);
		expect(await readLastScreen()).toBeUndefined();
		expect(await writeLastScreen('?launch')).toBeUndefined();
	}
});

test('a database that does not answer is waited for only a moment', async () => {
	page(true, () => ({ open: () => ({}) }));
	const begun = performance.now();
	expect(await readLastScreen(50)).toBeUndefined();
	expect(performance.now() - begun).toBeLessThan(1_000);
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
