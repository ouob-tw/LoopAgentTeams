// A notification clicked while the board tab has loaded but its scripts have not run yet (#973): the
// message its service worker sends waits in the page, and the item opens once the page has started,
// one time only. The message comes from the real worker (static/pd-sw.js, over DevTools), as Chrome
// delivers it: one dispatched in the page would miss the gap. The page is kept in that gap by
// holding its scripts back, so the test does not depend on how fast the host is.
// Not the real thing: DevTools cannot click a system notification, so the worker's own
// `notificationclick` listener gets an event made in the worker, with the notification Chrome keeps.
// Such an event may not extend its life, so the test takes `waitUntil`'s promise, and `focus()` is
// refused without a user's click.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { sleep, until, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, Tab, type Browser } from '../browser.ts';
import { commandTask, parsed, submit, withAgents } from '../task-proposal-fixture.ts';
import type { AlertsSnapshot } from '../../src/lib/board/alerts.ts';

let fixture: Fixture | undefined;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let alert = '';

const pdRequest = (id: number, item: string) => ({
	id, daemon: 'start-1', waiting: 2, remaining: 800, caller: 'claude', item, item_id: `item-${id}`,
	fields: ['password'], argv: ['gh', 'api', 'user'], cwd: '/home/u/work'
});
/** pd's state, once the board has read it. */
async function setPd(state: { pending: ReturnType<typeof pdRequest>[]; vault?: 'unavailable' }) {
	writeFileSync(join(fixture!.dir, 'pd.json'), JSON.stringify(state));
	const watch = fixture!.watch(cookie);
	await until(() => watch.pds.find((pd) => pd.ok && pd.requests.length === state.pending.length && pd.vault === state.vault), 10_000, 'the board to read pd');
	watch.close();
}

beforeAll(async () => {
	const started = await withAgents([{ name: 'ctrl', client: 'claude' }], { env: { LAT_BOARD_PD_SECONDS: '0.3' } }, (board) => (fixture = board));
	const board = started.board;
	expect(parsed(await submit(board, started.agents[0], commandTask(started.agents[0].folder, { name: '每日備份' })))).toMatchObject({ ok: true, status: 'pending' });
	cookie = await board.login();
	const send = (path: string, body?: object) =>
		board.fetch(path, { method: 'POST', cookie, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const work = join(board.dir, 'work');
	mkdirSync(work, { recursive: true });
	const created = await send('/api/automation', {
		name: '每月寄帳單提醒', schedule: { type: 'monthly', fromDay: 1, toDay: 1 }, time: '09:00', limitMinutes: 30, kind: 'command',
		command: { command: 'exit 3', folder: work, checks: [] }, review: { enabled: false, checklist: [] }
	});
	expect(created.status).toBe(201);
	const task = await created.json();
	await send(`/api/automation/${task.id}/run`);
	for (let i = 0; i < 100 && !alert; i++) {
		await sleep(100);
		const { alerts } = (await (await board.fetch('/api/alerts', { cookie })).json()) as AlertsSnapshot;
		alert = alerts.find((card) => card.taskId === task.id)?.id ?? '';
	}
	expect(alert).not.toBe('');

	browser = await launchChrome();
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: board.url });
	await tab.send('Browser.grantPermissions', { origin: board.url, permissions: ['notifications'] });
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
	// Scripts kept from an earlier load are not asked for again, so they could not be held.
	await tab.send('Network.setCacheDisabled', { cacheDisabled: true });
	// The first visit registers the worker.
	await tab.navigate(board.url);
	await tab.until(`navigator.serviceWorker.ready.then((registration) => registration.active.state === 'activated')`, 'the service worker active');
}, 60_000);
beforeEach(() => void (tab.errors.length = 0));
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

/** Click a notification carrying `data`, in the board's service worker. */
async function clickNotification(data: object) {
	// Chrome stops an idle worker, and starts it for a click.
	await tab.send('ServiceWorker.enable');
	await tab.send('ServiceWorker.startWorker', { scopeURL: `${fixture!.url}/` });
	const targets = async (): Promise<{ type: string; url: string; webSocketDebuggerUrl: string }[]> => (await fetch(`http://127.0.0.1:${browser!.debugPort}/json/list`)).json();
	let target: { webSocketDebuggerUrl: string } | undefined;
	for (let i = 0; i < 100 && !target; i++) {
		if (i) await sleep(50);
		target = (await targets()).find((each) => each.type === 'service_worker' && each.url === `${fixture!.url}/pd-sw.js`);
	}
	if (!target) throw new Error('the service worker did not start');
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	const worker = new Tab(socket);
	try {
		await worker.eval(`(async () => {
			await registration.showNotification('LAT', { tag: 'early', data: ${JSON.stringify(data)} });
			const [notification] = await registration.getNotifications({ tag: 'early' });
			const event = new NotificationEvent('notificationclick', { notification });
			let work;
			event.waitUntil = (promise) => (work = promise);
			self.dispatchEvent(event);
			await work.catch((error) => { if (error.name !== 'InvalidAccessError') throw error; });
		})()`);
	} finally {
		worker.close();
	}
}

/** Load the board with its scripts held back, click the notification, see Chrome hand the message to
 *  the page, and only then let the scripts run. */
async function clickBeforeStart(data: object) {
	tab.paused.length = 0;
	await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Script' }] });
	try {
		await tab.send('Page.navigate', { url: `${fixture!.url}/` });
		await tab.until(`location.pathname === '/' && document.readyState !== 'loading' && document.body.dataset.hydrated === undefined`, 'the page loaded, not started');
		await tab.eval(`(window.__delivered = 0, navigator.serviceWorker.addEventListener('message', () => window.__delivered++), 0)`);
		await clickNotification(data);
		await tab.until(`window.__delivered === 1`, 'the message in the page');
		expect(await tab.eval(`document.body.dataset.hydrated === undefined`)).toBe(true);
		expect(tab.paused.length).toBeGreaterThan(0);
	} finally {
		// The held scripts go on.
		await tab.send('Fetch.disable');
	}
	await tab.boardStarted();
}

/** Fold the window with its 稍後: a click handled again later would open it. */
async function staysFolded(panel: string) {
	await tab.pointerClick(`${panel} button.later`);
	await tab.until(`!document.querySelector('${panel}')`, 'the window folded');
	await sleep(500);
	expect(await tab.eval(`!document.querySelector('${panel}')`)).toBe(true);
	expect(tab.errors).toEqual([]);
}

test.skipIf(!CHROME)('focus-item: the pd request is shown and marked', async () => {
	await setPd({ pending: [pdRequest(7, 'GitHub token'), pdRequest(8, 'npm token')] });
	await clickBeforeStart({ focus: { kind: 'pd', id: 'start-1#8' } });
	await tab.until(`[...document.querySelectorAll('[data-focused]')].map((card) => card.dataset.pdRequest).join() === '8'`, 'request 8 marked');
	await staysFolded('.inbox .pd');
});

test.skipIf(!CHROME)('alert-open: the red card opens, with the list behind it', async () => {
	await clickBeforeStart({ alert });
	await tab.until(`location.search === '?alert=${alert}' && !!document.querySelector('.detail [data-alert="${alert}"]')`, 'the red card');
	await tab.eval(`history.back()`);
	await tab.until(`!location.search.includes('alert') && !document.querySelector('.detail [data-alert]')`, 'the list');
	await sleep(500);
	expect(await tab.eval(`!document.querySelector('.detail [data-alert]')`)).toBe(true);
	expect(tab.errors).toEqual([]);
});

test.skipIf(!CHROME)('proposals-open: the 任務提案 window opens with the focus on it', async () => {
	await clickBeforeStart({ alert: 'task-proposal-0123456789ab' });
	await tab.until(`!!document.activeElement?.matches('.tp')`, 'the window with the focus');
	await staysFolded('.tp');
});

test.skipIf(!CHROME)('pd-open: the pd window opens, also with only a notice, which would start folded', async () => {
	await setPd({ pending: [], vault: 'unavailable' });
	await clickBeforeStart({});
	await tab.until(`!!document.querySelector('.inbox .pd .pd-unavailable')`, 'the pd window with its notice');
	await staysFolded('.inbox .pd');
});
