// A notification click from the service worker (static/pd-sw.js) to the page's listeners, through the
// script in src/app.html that keeps what comes before they listen (#973): each of the four messages is
// handled exactly once, whether it came before the page started or after. The delivery by Chrome
// itself is tests/browser/notify-click-early.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { onWorkerMessages, type WorkerMessage, type WorkerMessageType } from '../../src/lib/board/worker-messages.ts';

const read = (path: string) => readFileSync(join(import.meta.dir, '../..', path), 'utf8');
const early = [...read('src/app.html').matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]).filter((script) => script.includes('latEarlyMessages'));

const CLICKS: { data: object; message: WorkerMessage }[] = [
	{ data: { focus: { kind: 'pd', id: 'start-1#8' } }, message: { type: 'focus-item', focus: { kind: 'pd', id: 'start-1#8' } } },
	{ data: { alert: 'a1' }, message: { type: 'alert-open', alert: 'a1' } },
	{ data: { alert: 'task-proposal-0123456789ab' }, message: { type: 'proposals-open' } },
	{ data: {}, message: { type: 'pd-open' } }
];
const TYPES = CLICKS.map(({ message }) => message.type);

const globals = globalThis as unknown as Record<string, unknown>;
const saved = { window: globals.window, navigator: globals.navigator };
afterEach(() => void Object.assign(globals, saved));

/** A page that has read its HTML, and the worker clicking notifications into it. */
function page() {
	const container = Object.assign(new EventTarget(), { startMessages() {} });
	globals.window = {};
	Object.defineProperty(globals, 'navigator', { configurable: true, writable: true, value: { serviceWorker: container } });
	expect(early).toHaveLength(1);
	new Function(early[0])();
	const listeners = new Map<string, (event: unknown) => void>();
	const tab = { url: 'https://lat.example/', postMessage: (data: unknown) => container.dispatchEvent(new MessageEvent('message', { data })), focus: async () => {} };
	new Function('self', read('static/pd-sw.js'))({
		addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
		clients: { matchAll: async () => [tab] }
	});
	return async (data: object) => {
		let work: Promise<unknown> = Promise.resolve();
		listeners.get('notificationclick')!({ notification: { close() {}, data }, waitUntil: (promise: Promise<unknown>) => (work = promise) });
		await work;
	};
}

test.each(CLICKS)('$message.type: a click before the page listens is handled once it does, one time', async ({ data, message }) => {
	const click = page();
	await click(data);
	const got: WorkerMessage[] = [];
	const listen = (types: WorkerMessageType[]) => onWorkerMessages(types, (each) => got.push(each));
	// Another listener leaves it for its own.
	listen(TYPES.filter((type) => type !== message.type));
	expect(got).toEqual([]);
	const stop = listen([message.type]);
	expect(got).toEqual([message]);
	// A live click is not kept as well: a listener that comes back does not get it again.
	await click(data);
	expect(got).toEqual([message, message]);
	stop();
	listen([message.type]);
	expect(got).toEqual([message, message]);
});

test('without service workers there is nothing to hear, and nothing breaks', () => {
	Object.defineProperty(globals, 'navigator', { configurable: true, writable: true, value: {} });
	globals.window = {};
	new Function(early[0])();
	expect(() => onWorkerMessages(TYPES, () => {})()).not.toThrow();
});
