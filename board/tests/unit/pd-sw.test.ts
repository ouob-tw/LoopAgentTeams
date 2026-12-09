// The board's service worker (static/pd-sw.js) run against a fake worker scope: a click on a pd
// notification closes it and brings the board tab to the front with a `pd-open` message; with no
// board tab it opens one at /; a 任務提案's push does the same with `proposals-open`. A notification
// about one item (`focus`) has the tab open that item, or opens the board at it (#875). Once active
// it claims the open tabs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { focusIn, focusSearch, type PushFocus } from '../../src/lib/board/push-focus.ts';

const SOURCE = readFileSync(join(import.meta.dir, '../../static/pd-sw.js'), 'utf8');

type Tab = { url: string; messages: unknown[]; focused: boolean; postMessage(data: unknown): void; focus(): Promise<Tab> };
const tab = (url: string): Tab => ({
	url,
	messages: [],
	focused: false,
	postMessage(data) {
		this.messages.push(data);
	},
	async focus() {
		this.focused = true;
		return this;
	}
});

/** Load the worker with `tabs` open and click a notification; what it did. */
async function click(tabs: Tab[], data?: { alert?: string; focus?: unknown }) {
	const { listeners, opened, asked } = load(tabs);
	let closed = false;
	let work: Promise<unknown> = Promise.resolve();
	listeners.get('notificationclick')!({ notification: { close: () => (closed = true), data }, waitUntil: (promise: Promise<unknown>) => (work = promise) });
	await work;
	return { closed, opened, asked };
}

/** The worker run against a fake scope with `tabs` open: its listeners and what it asked for. */
function load(tabs: Tab[]) {
	const listeners = new Map<string, (event: unknown) => void>();
	const opened: string[] = [];
	const asked: unknown[] = [];
	const shown: unknown[] = [];
	const scope = {
		registration: { showNotification: async (title: string, options: unknown) => void shown.push([title, options]) },
		addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
		skipWaiting: () => Promise.resolve(),
		clients: {
			matchAll: async (options: unknown) => (asked.push(options), tabs),
			openWindow: async (url: string) => (opened.push(url), null),
			claim: async () => void asked.push('claim')
		}
	};
	new Function('self', SOURCE)(scope);
	return { listeners, opened, asked, shown };
}

test('a click brings the board tab to the front and has it open the pd window', async () => {
	const login = tab('https://lat.example/login');
	const board = tab('https://lat.example/?view=herdr');
	const result = await click([login, board]);
	expect(result.closed).toBe(true);
	expect(result.asked).toEqual([{ type: 'window', includeUncontrolled: true }]);
	expect(board.focused).toBe(true);
	expect(board.messages).toEqual([{ type: 'pd-open' }]);
	expect(login.focused).toBe(false);
	expect(result.opened).toEqual([]);
});

test('with no board tab a click opens one', async () => {
	const result = await click([tab('https://lat.example/login')]);
	expect(result.closed).toBe(true);
	expect(result.opened).toEqual(['/']);
});

test("a 任務提案's push brings the board tab to the front with the proposal window, or opens the board", async () => {
	const board = tab('https://lat.example/');
	expect((await click([board], { alert: 'task-proposal-0123456789ab' })).opened).toEqual([]);
	expect(board.messages).toEqual([{ type: 'proposals-open' }]);
	expect((await click([], { alert: 'task-proposal-0123456789ab' })).opened).toEqual(['/']);
});

test('once active it takes over the open tabs, so the tab that registered it gets the click', async () => {
	const { listeners, asked } = load([]);
	let work: Promise<unknown> = Promise.resolve();
	listeners.get('activate')!({ waitUntil: (promise: Promise<unknown>) => (work = promise) });
	await work;
	expect(asked).toEqual(['claim']);
});

const ITEMS: PushFocus[] = [
	{ kind: 'task-proposal', id: '0123456789ab' },
	{ kind: 'pd', id: '2026-12-10T01:00:00Z#8' },
	{ kind: 'demo-share', id: 'issue-875-demo' }
];

test('a notification about one item has the board tab open it, or opens the board at it', async () => {
	for (const focus of ITEMS) {
		const board = tab('https://lat.example/?agent=s1');
		const here = await click([board], { alert: 'x', focus });
		expect([focus.kind, board.messages, board.focused, here.opened]).toEqual([focus.kind, [{ type: 'focus-item', focus }], true, []]);
		const fresh = await click([tab('https://lat.example/login')], { alert: 'x', focus });
		// The same address the page reads (src/lib/board/push-focus.ts).
		expect(fresh.opened).toEqual([`/${focusSearch(focus)}`]);
		expect(focusIn(new URL(fresh.opened[0], 'https://lat.example').searchParams)).toEqual(focus);
	}
	expect(focusSearch(ITEMS[2])).toContain('tab=inbox');
});

test('a focus that is not good is not followed: the notification does what it did before', async () => {
	for (const focus of [{ kind: 'unattended', id: 'x' }, { kind: 'pd', id: '' }, { kind: 'pd', id: 8 }, { kind: 'pd', id: 'x'.repeat(201) }, 'pd']) {
		const board = tab('https://lat.example/');
		await click([board], { focus });
		expect([focus, board.messages]).toEqual([focus, [{ type: 'pd-open' }]]);
	}
});

test('a push carrying an item keeps it on the notification it shows', async () => {
	const { listeners, shown } = load([]);
	const message = { title: 'pd 請求 #8（讀取）等你核准', body: 'Morari 助理請你處理這筆密碼庫請求', alert: 'pd-8', focus: ITEMS[1] };
	let work: Promise<unknown> = Promise.resolve();
	listeners.get('push')!({ data: { json: () => message }, waitUntil: (promise: Promise<unknown>) => (work = promise) });
	await work;
	expect(shown).toEqual([[message.title, { body: message.body, tag: 'alert-pd-8', data: { alert: 'pd-8', focus: ITEMS[1] } }]]);
});
