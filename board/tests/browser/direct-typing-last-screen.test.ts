// 直打 (#792) in the installed app that opens again on its last screen (#797), in a real browser
// (headless Chrome, the built board, fake data): it starts off, nothing unsent is kept or shown by
// that, and what a login reload wrote down comes back on its own agent's page alone, also while the
// last screen is still being read. `__latStandalone` stands in for running as an app; the app ended
// by the system is its tab crashed and another opened in the same profile.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { jsonLines, sleep, startFixture, type Fixture } from '../harness.ts';
import { standIns } from '../stand-ins.ts';
import { launchChrome, Tab, TEST_MS, type Browser } from '../browser.ts';

const programs = standIns();
const IDS = ['s-plain', 's-other'];
const APP = `window.__latStandalone = true`;
/** The last screen is read this much later, inside the second the start waits for it. */
const SLOW_MS = 500;
const SLOW = `(() => {
	const real = IDBFactory.prototype.open;
	IDBFactory.prototype.open = function (...args) {
		const request = real.apply(this, args);
		let handler = null;
		Object.defineProperty(request, 'onsuccess', { get: () => handler, set: (next) => (handler = next) });
		request.addEventListener('success', (event) => setTimeout(() => ((window.lastRead = true), handler?.call(request, event)), ${SLOW_MS}));
		return request;
	};
})()`;
/** Answers the page's key requests as a refusal before anything was typed; none reaches the board. */
const REFUSED = `(() => {
	const real = fetch;
	window.fetch = (...args) => (String(args[0]).includes('/api/agents/keys') ? Promise.resolve(new Response('{"error":"invalid_keys"}', { status: 400 })) : real(...args));
})()`;
const KEPT = `new Promise((resolve, reject) => {
	const open = indexedDB.open('lat-board-last-screen', 1);
	open.onupgradeneeded = () => open.result.createObjectStore('screen');
	open.onerror = () => reject(open.error);
	open.onsuccess = () => {
		const using = open.result.transaction('screen', 'readonly');
		const all = using.objectStore('screen').getAll();
		using.oncomplete = () => (open.result.close(), resolve(all.result));
	};
})`;

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2', ...programs.env } });
	cookie = await fixture.login('direct-typing-last-screen');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	for (const id of IDS) writeFileSync(join(fixture.dir, 'transcripts', `${id}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '改一下這行' }) + '\n');
	fixture.setHcom({ agents: [] });
	const agents = IDS.map((id) => ({ agent: 'claude', agent_session: { kind: 'id', value: id }, agent_status: 'idle', cwd: `/home/someone/projects/${id}`, pane_id: `wA:p-${id}`, tab_id: `wA:t-${id}`, workspace_id: 'wA' }));
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents,
			panes: agents.map(({ pane_id, cwd, tab_id }) => ({ pane_id, workspace_id: 'wA', cwd, tab_id })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: agents.map(({ tab_id }) => ({ tab_id, workspace_id: 'wA', label: tab_id })),
			screens: Object.fromEntries(agents.map(({ pane_id }) => [pane_id, ['a screen']]))
		})
	);
	await fixture.refresh(cookie);
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
	const called = programs.calls();
	programs.remove();
	expect(called).toEqual([]);
});
beforeEach(() => rmSync(join(fixture.dir, 'herdr-calls.jsonl'), { force: true }));
afterEach(async () => {
	const errors = tab?.errors ?? [];
	await browser?.close();
	browser = undefined;
	expect(errors).toEqual([]);
});

async function setUp(target: Tab, search: string) {
	tab = target;
	tab.screen = `location.href + ' ' + JSON.stringify(window.pressedAt ?? null) + ' ' + document.body.innerText.slice(0, 300)`;
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
	await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Page.navigate', { url: `${fixture.url}/${search}` });
}
async function start(search: string, scripts: string[] = []) {
	browser = await launchChrome({ scripts: [APP, ...scripts], screen: `location.href + ' ' + (document.querySelector('.dock')?.innerText ?? '')` });
	await setUp(browser.tab, search);
	await tab.started();
}
/** The system ends the app without a word to the page, and the user opens it again at `/`. */
async function reopen(scripts: string[] = [], { started = true } = {}) {
	expect(tab.errors).toEqual([]);
	const ended = tab;
	const next = await Tab.open(browser!.debugPort, [APP, ...scripts]);
	ended.send('Page.crash').catch(() => {});
	await setUp(next, '');
	if (started) await tab.started();
}
/** Whichever list is beside it, which the address may name too. */
const on = (id: string) => tab.until(`new URLSearchParams(location.search).get('agent') === '${id}' && !!document.querySelector('.shell.viewing [data-tab=screen]')`, `${id}'s page`);
async function keeps(search: string) {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const kept = await tab.eval<unknown[]>(KEPT);
		// The query alone, with or without a list's name.
		if (kept.length === 1 && (kept[0] === search || kept[0] === `${search}&tab=inbox`)) return;
		if (Date.now() > deadline) throw new Error(`kept: ${JSON.stringify(kept)}, not ${search}`);
		await sleep(50);
	}
}
async function openScreen() {
	await tab.eval(`document.querySelector('[data-tab=screen]').click()`);
	await tab.until(`!!document.querySelector('.screen-panel pre') && !!document.querySelector('.direct-switch') && !document.querySelector('.direct-switch').disabled`, 'the screen and the switch');
}
async function turnOn() {
	await tab.pointerClick('.direct-switch');
	await tab.until(`document.activeElement?.className.includes('direct-box')`, 'its box with the focus');
}
const insert = (text: string) => tab.send('Input.insertText', { text });
const typed = () => (jsonLines(join(fixture.dir, 'herdr-calls.jsonl')) as string[][]).filter((call) => ['send-text', 'send-keys'].includes(call[1]));
const area = () => tab.eval<string | null>(`document.querySelector('.kept section .text')?.textContent ?? null`);
const everything = () => tab.eval<string>(`${KEPT}.then((kept) => JSON.stringify([kept, { ...sessionStorage }, { ...localStorage }]))`);
/** As a login reload leaves it: written down for this tab. */
const WRITTEN = `if (!sessionStorage.getItem('test-written')) {
	sessionStorage.setItem('test-written', '1');
	sessionStorage.setItem('lat-board:direct-unsent', JSON.stringify({ at: Date.now(), kept: { 's-plain': { text: 'secret', keys: [{ key: 'enter' }] } } }));
}`;

test('the app ended with 直打 on opens again on the agent, with 直打 off, also once its 終端分頁 is open: nothing is typed until it is turned on', async () => {
	await start('?agent=s-plain');
	await openScreen();
	await turnOn();
	await insert('甲');
	await keeps('?agent=s-plain');
	for (let wait = 0; wait < 50 && !typed().length; wait++) await sleep(100);
	expect(typed()).toEqual([['pane', 'send-text', 'wA:p-s-plain', '甲']]);
	await reopen();
	await on('s-plain');
	expect(await tab.eval(`!!document.querySelector('.direct-box, .direct-note')`)).toBe(false);
	await openScreen();
	expect(await tab.eval(`document.querySelector('.direct-switch').getAttribute('aria-checked')`)).toBe('false');
	expect(await tab.eval(`!!document.querySelector('.direct-box, .direct-note')`)).toBe(false);
	await tab.eval(`document.querySelector('.dock .message-box textarea').focus()`);
	await insert('draft');
	await sleep(500);
	expect(typed()).toHaveLength(1);
}, TEST_MS);

test('unsent text, paused and then in its area, is in no storage and not in the last screen, and is gone once the app is ended', async () => {
	await start('?agent=s-plain', [REFUSED]);
	await openScreen();
	await turnOn();
	await insert('secret');
	await tab.until(`!!document.querySelector('.direct-note.paused')`, 'the pause');
	await keeps('?agent=s-plain');
	expect(await everything()).not.toContain('secret');
	await tab.pointerClick('.direct-switch');
	await tab.until(`document.querySelector('.kept section .text')?.textContent === 'secret'`, 'the area');
	await tab.eval(`document.querySelector('.inbox [data-agent="s-other"]').click()`);
	await on('s-other');
	await keeps('?agent=s-other');
	expect(await area()).toBeNull();
	expect(await everything()).not.toContain('secret');
	await reopen();
	await on('s-other');
	await sleep(500);
	expect(await tab.eval(`document.body.innerText.includes('secret') || !!document.querySelector('.kept')`)).toBe(false);
	expect(await everything()).not.toContain('secret');
	expect(typed()).toEqual([]);
}, TEST_MS);

test("what a login reload wrote down comes back with a slow start on another agent's page: there only the line, the text on its own page, once", async () => {
	await start('?agent=s-other');
	await on('s-other');
	await keeps('?agent=s-other');
	await reopen([SLOW, WRITTEN]);
	await on('s-other');
	expect(await tab.eval(`window.lastRead`)).toBe(true);
	await tab.until(`!!document.querySelector('.kept a.elsewhere')`, 'the line');
	expect(await area()).toBeNull();
	expect(await tab.eval(`document.body.innerText.includes('secret')`)).toBe(false);
	expect(await everything()).not.toContain('secret');
	expect(await tab.eval(`[...document.querySelectorAll('textarea')].map((box) => box.value).join('')`)).toBe('');
	await tab.eval(`document.querySelector('.kept a.elsewhere').click()`);
	await on('s-plain');
	await tab.until(`document.querySelector('.kept section .text')?.textContent === 'secret'`, 'the text on its own page');
	await keeps('?agent=s-plain');
	expect(await everything()).not.toContain('secret');
	await tab.reload();
	await on('s-plain');
	await sleep(300);
	expect(await tab.eval(`!!document.querySelector('.kept')`)).toBe(false);
	expect(typed()).toEqual([]);
}, TEST_MS);

test("the line pressed while the last screen is still being read opens its agent's page and stays there", async () => {
	await start('?agent=s-other');
	await on('s-other');
	await keeps('?agent=s-other');
	// Pressed as soon as it is there, before the last screen has been read.
	const PRESS = `(() => {
		const look = () => {
			const line = document.querySelector('.kept a.elsewhere');
			if (!line || document.body.dataset.hydrated === undefined) return requestAnimationFrame(look);
			window.pressedAt = { read: !!window.lastRead, search: location.search };
			line.click();
		};
		requestAnimationFrame(look);
	})()`;
	// Not pressed, the same start opens the last screen.
	await reopen([SLOW]);
	await on('s-other');
	expect(await tab.eval(`window.lastRead`)).toBe(true);
	await keeps('?agent=s-other');
	await reopen([SLOW, WRITTEN, PRESS], { started: false });
	await tab.until(`!!window.pressedAt`, 'the press');
	expect(await tab.eval(`window.pressedAt`)).toEqual({ read: false, search: '' });
	await on('s-plain');
	await tab.until(`document.querySelector('.kept section .text')?.textContent === 'secret'`, 'the text on its own page');
	await tab.until(`window.lastRead`, 'the read');
	await sleep(700);
	expect(await tab.eval(`new URLSearchParams(location.search).get('agent')`)).toBe('s-plain');
	expect(await area()).toBe('secret');
	await keeps('?agent=s-plain');
	expect(typed()).toEqual([]);
}, TEST_MS);
