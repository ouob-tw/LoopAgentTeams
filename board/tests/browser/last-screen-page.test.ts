// The installed app opened again at its start address (`/`) shows the screen and list it last showed
// (#797), in a real browser (headless Chrome, the built board, fake data). `__latStandalone` stands in
// for running as an app, as in the other installed-app tests; where what can be seen at the start matters the page
// is in an app window of Chrome's own (`--app`), which is `display-mode: standalone`. The app ended by the system is its tab closed and
// another opened in the same profile: a new sessionStorage and history, the same database. Ended with
// the whole browser, its process is killed by its PID and the profile opened by a new one.
// Whether the e-reader ends the app or loads `/` in it is for the user to see on the device.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { DAY, question, sleep, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, Tab, TEST_MS, type Browser } from '../browser.ts';
import { startTime } from '../with-owner.ts';

const SCREEN = `({ path: location.pathname, search: location.search, detail: document.querySelector('.detail')?.innerText.slice(0, 300) ?? '' })`;
/** Run `use` on the board's record of the last screen, in its database, made here as the board makes it. */
const record = (mode: string, use: string) => `new Promise((resolve, reject) => {
	const open = indexedDB.open('lat-board-last-screen', 1);
	open.onupgradeneeded = () => open.result.createObjectStore('screen');
	open.onerror = () => reject(open.error);
	open.onsuccess = () => {
		const using = open.result.transaction('screen', '${mode}');
		const request = using.objectStore('screen').${use};
		using.oncomplete = () => (open.result.close(), resolve(request.result ?? null));
	};
})`;
/** The page's own state at each animation frame, not the pixels painted: whether the list would be
 *  in sight (a phone's width shows either the list or a screen), and whether anything would. */
const FRAMES = `(() => {
	window.frames_ = [];
	const look = () => {
		const shell = document.querySelector('.shell');
		if (shell) window.frames_.push(getComputedStyle(document.body).opacity === '0' ? 'nothing' : shell.classList.contains('viewing') ? 'screen' : 'list');
		requestAnimationFrame(look);
	};
	requestAnimationFrame(look);
})()`;

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let scripts: string[];
let appWindow: Tab | undefined;
let luna: ReturnType<Fixture['bound']>;
let sol: ReturnType<Fixture['bound']>;
let taskId: string;
let archivedKey: string;

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login('last-screen');
	luna = fixture.bound('alpha', 'luna', { questions: [question({ id: 'Q-1', title: '要不要合併' })] });
	sol = fixture.bound('beta', 'sol');
	const agent = { agent: 'claude', agent_session: { kind: 'id', value: 's-plain' }, agent_status: 'idle', cwd: '/home/someone/projects/plain', pane_id: 'wA:p-1', tab_id: 'wA:t-1', workspace_id: 'wA' };
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({ agents: [agent], workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }], tabs: [{ tab_id: 'wA:t-1', workspace_id: 'wA', label: '分頁' }] })
	);
	fixture.report('session-gone', { tag: 'DONE', summary: '很久以前的回報', time: new Date(Date.now() - 8 * DAY).toISOString(), hcom_name: 'vega', workspace: join(fixture.dir, 'workspaces', 'gone') });
	fixture.list([luna, sol]);
	const work = join(fixture.dir, 'work');
	mkdirSync(work, { recursive: true });
	const created = await fixture.fetch('/api/automation', {
		method: 'POST',
		cookie,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			name: '每月整理',
			schedule: { type: 'monthly', fromDay: 1, toDay: 2 },
			time: '09:00',
			limitMinutes: 30,
			kind: 'command',
			command: { command: 'echo ok', folder: work, checks: [] },
			review: { enabled: false, checklist: [] }
		})
	});
	if (created.status !== 201) throw new Error(`create: ${created.status} ${await created.text()}`);
	taskId = (await created.json()).id;
	await fixture.refresh(cookie);
	archivedKey = (await fixture.archive(cookie)).at(-1)!.key;
}, 60_000);
afterEach(async () => {
	const errors = tab?.errors ?? [];
	appWindow?.close();
	appWindow = undefined;
	await browser?.close();
	browser = undefined;
	// No error in the page, a mismatch with the server's markup included.
	expect(errors).toEqual([]);
});
afterAll(async () => {
	await fixture?.cleanup();
});

async function setUp(target: Tab) {
	tab = target;
	tab.screen = SCREEN;
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
}
async function open(search: string, { app = true, loggedIn = true } = {}) {
	scripts = [...(app ? ['window.__latStandalone = true'] : []), FRAMES];
	browser = await launchChrome({ scripts });
	await setUp(browser.tab);
	const [name, value] = cookie.split('=');
	if (loggedIn) await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await load(search);
}
async function load(search: string) {
	await tab.navigate(`${fixture.url}/${search}`);
	await tab.boardStarted();
}
/** Chrome's own app window, on the board at `search`. */
async function openAppWindow(search: string, profile?: string) {
	const mark = 'data:text/html,app';
	browser = await launchChrome({ args: [`--app=${mark}`], profile });
	const targets: { type: string; url: string; webSocketDebuggerUrl: string }[] = await (await fetch(`http://127.0.0.1:${browser.debugPort}/json/list`)).json();
	const socket = new WebSocket(targets.find((target) => target.type === 'page' && target.url === mark)!.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	appWindow = new Tab(socket);
	await appWindow.start([FRAMES]);
	await setUp(appWindow);
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await load(search);
	expect(await tab.eval(`matchMedia('(display-mode: standalone)').matches`)).toBe(true);
}
/** End a page at once; a crashed page never answers the request. */
function crash(page: Tab) {
	page.send('Page.crash').catch(() => {});
}
/** The system ends the app, without a word to the page, and the user opens it again. */
async function reopen(search = '', { app = true } = {}) {
	expect(tab.errors).toEqual([]);
	const ended = tab;
	scripts = [...(app ? ['window.__latStandalone = true'] : []), FRAMES];
	const next = await Tab.open(browser!.debugPort, scripts);
	crash(ended);
	await setUp(next);
	await load(search);
	expect(await tab.eval(`sessionStorage.getItem('lat-board:kept-place')`)).toBeNull();
}
const kept = () => tab.eval<string | null>(record('readonly', `get('last')`));
const keep = (value: unknown) => tab.eval(record('readwrite', `put(${JSON.stringify(value)}, 'last')`));
/** Wait until `search` is kept: a screen's write is under way when it shows. */
async function keeps(search: string) {
	const deadline = Date.now() + 10_000;
	while ((await kept()) !== search) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${search || 'the list'} to be kept; kept: ${await kept()}`);
		await sleep(50);
	}
}
const at = (search: string) => tab.until(`location.search === ${JSON.stringify(search)}`, `the address ${search || '/'}`);
const onList = (search = '') => tab.until(`location.pathname === '/' && location.search === ${JSON.stringify(search)} && !document.querySelector('.shell.viewing')`, 'the list');
const shows = (selector: string, search: string) =>
	tab.until(`location.search === ${JSON.stringify(search)} && !!document.querySelector('.shell.viewing') && !!document.querySelector(${JSON.stringify(`.detail ${selector}`)}) && !/已不存在|已不在|已經沒有/.test(document.querySelector('.detail').innerText)`, `the screen of ${search}`);
const pressed = (middle: string) => tab.eval<boolean>(`document.querySelector('[data-middle="${middle}"]').getAttribute('aria-pressed') === 'true'`);
const controllerSearch = () => `?controller=${encodeURIComponent(luna.session_id)}`;

test.skipIf(!CHROME)('the app ended and opened again shows the same screen and list, and back goes to the list and stays there', async () => {
	const key = encodeURIComponent((await fixture.board(cookie)).inbox.find((item) => item.kind === 'question')!.key);
	const screens = [
		[controllerSearch(), 'inbox'],
		[`${controllerSearch()}&tab=quota`, 'quota'],
		['?agent=s-plain', 'agents'],
		[`?item=${key}`, 'inbox'],
		[`?automation=${taskId}`, 'automation'],
		['?automation-edit=new', 'automation'],
		['?launch', 'inbox'],
		['?new-agent=wA', 'agents']
	] as const;
	await open('');
	for (const [search, middle] of screens) {
		// An address without a list shows the device's last choice: none, so the inbox.
		await tab.eval(`localStorage.removeItem('lat-board-middle-tab')`);
		await load(search);
		await shows('.topbar', await tab.eval('location.search'));
		const shown = await tab.eval<string>('location.search');
		await keeps(shown);
		await reopen();
		await shows('.topbar', shown);
		expect(await pressed(middle)).toBe(true);
		await tab.eval(`document.querySelector('.topbar button').click()`);
		await tab.until(`!document.querySelector('.shell.viewing')`, 'the list');
		expect(await pressed(middle)).toBe(true);
		await sleep(300);
		expect(await tab.eval('location.pathname')).toBe('/');
		expect(await tab.eval(`!!document.querySelector('.shell.viewing')`)).toBe(false);
	}
}, 3 * TEST_MS);

test.skipIf(!CHROME)('a screen opened by a tap is kept at once, and shown again when the same window loads the start address', async () => {
	await open('');
	await tab.eval(`document.querySelector('.roster .unfolded [data-controller]').click()`);
	await tab.until(`location.search.startsWith('?controller=')`, 'the controller page');
	const search = await tab.eval<string>('location.search');
	await keeps(search);
	await load('');
	await shows('.topbar', search);
	// The phone's own back.
	await tab.eval('history.back()');
	await onList();
	await keeps('');
	await reopen();
	await sleep(500);
	await onList();
}, TEST_MS);

test.skipIf(!CHROME)('the whole browser killed once a tapped screen is written, the next one shows that screen', async () => {
	await openAppWindow('');
	await tab.eval(`document.querySelector('.roster .unfolded [data-controller="luna"]').click()`);
	await shows('.topbar', controllerSearch());
	// Once the write is complete: a read made after it waits for it. The localStorage record is the one
	// kept before the database, which Chrome has not written to disk yet: with it the next browser
	// shows the list.
	const search = controllerSearch();
	const deadline = Date.now() + 10_000;
	while ((await kept()) !== search && (await tab.eval(`localStorage.getItem('lat-board-last-screen')`)) !== `/${search}`) {
		if (Date.now() > deadline) throw new Error('timed out waiting for the screen to be written');
		await sleep(20);
	}
	const killed = browser!;
	const started = startTime(killed.pid);
	process.kill(killed.pid, 'SIGKILL');
	while (startTime(killed.pid) === started) await sleep(20);
	try {
		await openAppWindow('', killed.profile);
		// Out of cover: the last screen, or the list when there is none, is shown by then.
		await tab.until(`document.documentElement.dataset.resuming === undefined`, 'the start to be over');
		expect(await tab.eval('location.search')).toBe(search);
		await shows('.topbar', search);
	} finally {
		// The profile is the new browser's now, which removes it as it ends.
		await browser!.close();
		if (browser !== killed) await killed.close();
		browser = undefined;
	}
}, TEST_MS);

test.skipIf(!CHROME)('at no animation frame is the list in sight before the last screen', async () => {
	await openAppWindow(controllerSearch());
	await keeps(controllerSearch());
	await tab.eval('sessionStorage.clear()');
	await load('');
	await shows('.topbar', controllerSearch());
	await tab.until(`window.frames_.at(-1) === 'screen'`, 'the screen in sight');
	expect(await tab.eval<string[]>(`[...new Set(window.frames_)]`)).not.toContain('list');
	expect(await tab.eval(`document.activeElement === document.querySelector('.detail')`)).toBe(true);
	await shot(tab, 'last-screen-reopened');
}, TEST_MS);

test.skipIf(!CHROME)('the page comes into sight by itself when its own scripts never start', async () => {
	await openAppWindow(controllerSearch());
	await tab.send('Network.setBlockedURLs', { urls: ['*/_app/*.js'] });
	await tab.send('Page.navigate', { url: `${fixture.url}/` });
	await tab.until(`location.search === '' && window.frames_?.at(-1) === 'nothing'`, 'the page kept out of sight');
	await tab.until(`window.frames_.at(-1) === 'list'`, 'the list in sight');
	// The scripts the test blocked.
	tab.errors.length = 0;
}, TEST_MS);

test.skipIf(!CHROME)('an address that names a screen wins over the last one', async () => {
	await open(controllerSearch());
	await keeps(controllerSearch());
	const other = `?controller=${encodeURIComponent(sol.session_id)}`;
	await reopen(other);
	await shows('.topbar', other);
	await keeps(other);
}, TEST_MS);

test.skipIf(!CHROME)('a last item only the archive holds is shown again', async () => {
	const search = `?item=${encodeURIComponent(archivedKey)}`;
	await open(search);
	await tab.until(`document.querySelector('.detail').innerText.includes('很久以前的回報')`, 'the archived report');
	await keeps(search);
	await reopen();
	await tab.until(`document.querySelector('.detail').innerText.includes('很久以前的回報')`, 'the archived report again');
	await tab.eval('history.back()');
	await tab.until(`!document.querySelector('.shell.viewing')`, 'the list');
}, TEST_MS);

test.skipIf(!CHROME)('a last screen that is gone, or a broken value, opens the list, and so does the next start', async () => {
	await open('');
	for (const gone of ['?controller=gone', '?agent=gone', '?item=gone', '?agent=s-plain&item=gone', '?automation=gone', '?automation-edit=gone', '?alert=gone', '?new-agent=gone']) {
		await keep(gone);
		await reopen();
		// The list, on the tab the screen was beside: an item on an agent's page leaves the page too.
		await keeps(/agent/.test(gone) ? '?tab=agents' : /automation/.test(gone) ? '?tab=automation' : '');
		await tab.until(`!location.search.includes('gone') && !document.querySelector('.shell.viewing')`, `the list instead of ${gone}`);
		await reopen();
		expect(await tab.eval(`location.search.includes('gone') || !!document.querySelector('.shell.viewing')`)).toBe(false);
	}
	for (const broken of ['{"x":', 'https://elsewhere.example/', '?%E0%A4%A', 7, { search: '?launch' }]) {
		await keep(broken);
		await reopen();
		expect(await tab.eval(`location.pathname === '/' && !document.querySelector('.shell.viewing')`)).toBe(true);
	}
}, 3 * TEST_MS);

test.skipIf(!CHROME)('without storage the board opens and works as before', async () => {
	browser = await launchChrome({
		scripts: ['window.__latStandalone = true', `for (const name of ['localStorage', 'indexedDB']) Object.defineProperty(window, name, { get() { throw new DOMException('blocked', 'SecurityError'); } })`]
	});
	await setUp(browser.tab);
	tab.screen = undefined;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await load('');
	expect(await tab.eval(`!!document.querySelector('.shell.viewing')`)).toBe(false);
	await load(controllerSearch());
	await shows('.topbar', controllerSearch());
	await tab.eval(`document.querySelector('.topbar button').click()`);
	await tab.until(`!document.querySelector('.shell.viewing')`, 'the list');
}, TEST_MS);

for (const [on, behind] of [
	['', ''],
	['agent=s-plain&', '?agent=s-plain']
] as const) {
	test.skipIf(!CHROME)(`a last item whose archive cannot be read is kept, also when ${behind ? "the agent's page" : 'the list'} shown instead is loaded again, and shown at the next start that can`, async () => {
		const search = `?${on}item=${encodeURIComponent(archivedKey)}`;
		await open('');
		await keep(search);
		const ended = tab;
		// Every request for the archive fails, as when the connection is lost.
		const next = await Tab.open(browser!.debugPort, [
			...scripts,
			`(() => { const real = window.fetch; window.fetch = (input, init) => (String(input?.url ?? input).includes('/api/archive') ? Promise.reject(new TypeError('offline')) : real(input, init)); })()`
		]);
		crash(ended);
		await setUp(next);
		await load('');
		const standsIn = `history.state?.boardStandsIn === true && !location.search.includes('item=') && location.search.startsWith('${behind}') && !!document.querySelector('.shell.viewing') === ${behind !== ''}`;
		await tab.until(standsIn, 'the screen behind the item');
		expect(await kept()).toBe(search);
		await tab.reload();
		await tab.boardStarted();
		await sleep(500);
		expect(await tab.eval(standsIn)).toBe(true);
		expect(await kept()).toBe(search);
		await reopen();
		await tab.until(`location.search.includes('item=') && !!document.querySelector('.shell.viewing')`, 'the item');
		await sleep(500);
		expect(await tab.eval(`location.search.includes('item=')`)).toBe(true);
		expect(await kept()).toBe(search);
	}, TEST_MS);
}

test.skipIf(!CHROME)('logged out, the login screen comes first, and the last screen after the login', async () => {
	await open(controllerSearch());
	await keeps(controllerSearch());
	await tab.send('Network.clearBrowserCookies');
	const ended = tab;
	const next = await Tab.open(browser!.debugPort, scripts);
	ended.close();
	await setUp(next);
	// Not `navigate`: the page that loads the address again (#647) is gone before its own load ends.
	await tab.send('Page.navigate', { url: `${fixture.url}/` });
	await tab.until(`location.pathname === '/login' && document.querySelector('input[type="password"]') !== null`, 'the login screen');
	expect(await tab.eval(`getComputedStyle(document.body).opacity`)).toBe('1');
	// What the login screen does once the login is done.
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url, httpOnly: true, sameSite: 'Strict' });
	await tab.eval(`void (location.href = '/')`);
	await shows('.topbar', controllerSearch());
}, TEST_MS);

test.skipIf(!CHROME)('opened from outside, the one extra load of the same address (#647) still ends at the last screen', async () => {
	await open(controllerSearch());
	await keeps(controllerSearch());
	const [name, value] = cookie.split('=');
	await tab.send('Network.clearBrowserCookies');
	await tab.send('Network.setCookie', { name, value, url: fixture.url, httpOnly: true, sameSite: 'Strict' });
	const ended = tab;
	const next = await Tab.open(browser!.debugPort, scripts);
	ended.close();
	await setUp(next);
	await tab.navigate(`data:text/html,${encodeURIComponent(`<a href="${fixture.url}/">board</a>`)}`);
	await tab.eval(`document.querySelector('a').click()`);
	await shows('.topbar', controllerSearch());
}, TEST_MS);

test.skipIf(!CHROME)("a browser tab of the same device opens the list, in sight from the start, and leaves the app's screen alone", async () => {
	await open(controllerSearch());
	await keeps(controllerSearch());
	const app = await kept();
	await reopen('', { app: false });
	await onList();
	expect(await tab.eval<string[]>(`[...new Set(window.frames_)]`)).toEqual(['list']);
	await load(`?controller=${encodeURIComponent(sol.session_id)}`);
	await at(`?controller=${encodeURIComponent(sol.session_id)}`);
	expect(await kept()).toBe(app);
}, TEST_MS);
