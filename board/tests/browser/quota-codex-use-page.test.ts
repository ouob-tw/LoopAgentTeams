// The two Codex switches at the top of 「Codex 帳號設定」 in a real browser, on the built board with a
// fake CPA (ouob-tw/LoopAgentTeams-work#1073): each is saved to the host file and stays after a reload
// and a restart; a save that fails puts the switch back and says why; both still work when CPA cannot
// be read; only a logged-in device may change them. At 1280px and 375px, each switch 44px or more,
// text 16px or more, nothing wider than the window. With LAT_BOARD_SHOTS set, each state is saved as
// a screenshot, light and dark.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { FAKE_CPA_KEY, startFakeCpa, usageBody, type FakeCpa } from '../fake-cpa.ts';

const SCREEN = `({ search: location.search, middle: document.querySelector('.inbox')?.innerText ?? '' })`;
const FITS = `document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll('[data-codex-use], [data-codex-use] *')].every((node) => node.scrollWidth <= node.clientWidth + 1 || node.clientWidth === 0)`;
const TAPPABLE = `[...document.querySelectorAll('[data-codex-use] button')].every((node) => { const r = node.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })`;
const SMALLEST = `Math.min(...[...document.querySelectorAll('[data-codex-use], [data-codex-use] *')].filter((node) => [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim())).map((node) => parseFloat(getComputedStyle(node).fontSize)))`;
const SECTION = '.quota [data-codex-settings]';
const at = (key: 'worker' | 'advisor') => `[data-codex-use] [data-use="${key}"]`;

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let cpa: FakeCpa;
const file = () => join(fixture.dir, 'home/.config/lat/codex-use.json');

beforeAll(async () => {
	const now = Date.now();
	cpa = await startFakeCpa([
		{ authIndex: 'idx-a', email: 'one@example.com', plan: 'plus', status: 'active', disabled: false, unavailable: false, usage: { body: usageBody('plus', { used: 30, seconds: 18_000, resetAt: now + 3_600_000 }, { used: 40, seconds: 604_800, resetAt: now + 86_400_000 }) } }
	]);
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '1' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY } });
	cookie = await fixture.login();
}, 30_000);
afterEach(async () => {
	await browser?.close();
});
afterAll(async () => {
	await fixture?.cleanup();
	await cpa?.close();
});

async function visit(width: number) {
	browser = await launchChrome({ screen: SCREEN });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture.url}/login` });
	await tab.until(`document.readyState === 'complete'`, 'a page of the board');
	await tab.eval(`localStorage.setItem('lat-board-inbox-width', '360')`);
	await open();
}
async function open() {
	await tab.send('Page.navigate', { url: `${fixture.url}/?tab=quota` });
	await tab.boardStarted();
	await tab.until(`document.querySelector('${at('worker')}') && !document.querySelector('${at('worker')}').disabled`, 'the switches read');
}
const checked = () => tab.eval<string>(`[...document.querySelectorAll('[data-codex-use] [role=switch]')].map((node) => node.getAttribute('aria-checked') + ' ' + node.querySelector('.word').textContent).join(', ')`);
const flip = async (key: 'worker' | 'advisor', to: boolean) => {
	await tab.eval(`document.querySelector('${at(key)}').click()`);
	await tab.until(`document.querySelector('${at(key)}').getAttribute('aria-checked') === '${to}' && document.querySelector('${at(key)}').getAttribute('aria-busy') === 'false'`, `${key} ${to}`);
};
async function shots(name: string) {
	expect(await tab.eval(TAPPABLE)).toBe(true);
	expect(await tab.eval<number>(SMALLEST)).toBeGreaterThanOrEqual(16);
	expect(await tab.eval(FITS)).toBe(true);
	for (const theme of ['light', 'dark']) {
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
		await shot(tab, `${name}-${theme}`, { box: SECTION });
	}
}

for (const width of [1280, 375]) {
	test.skipIf(!CHROME)(`${width}px: both on by default, each saved on its own and kept, shown when CPA cannot be read, put back when the save fails`, async () => {
		rmSync(file(), { recursive: true, force: true });
		await visit(width);
		expect(await checked()).toBe('true 開, true 開');
		await shots(`use-${width}-both-on`);

		await flip('worker', false);
		expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ worker: false, advisor: true });
		await shots(`use-${width}-worker-off`);
		await flip('worker', true);
		await flip('advisor', false);
		await shots(`use-${width}-advisor-off`);
		// Kept: after a reload and a board restart.
		await fixture.stop();
		await fixture.start();
		await open();
		expect(await checked()).toBe('true 開, false 關');

		// CPA cannot be read: the switches still save.
		cpa.list = { status: 500, body: '{}' };
		try {
			await tab.until(`!!document.querySelector('${SECTION} .failed')`, 'CPA unreadable', 15_000);
			await flip('advisor', true);
			await flip('worker', false);
			await shots(`use-${width}-cpa-unreadable`);
		} finally {
			cpa.list = null;
		}

		// A folder where the file should be: nothing can be written.
		rmSync(file(), { force: true });
		mkdirSync(join(file(), 'in-the-way'), { recursive: true });
		await open();
		await tab.eval(`document.querySelector('${at('worker')}').click()`);
		await tab.until(`document.querySelector('[data-codex-use] .problem')?.innerText.includes('儲存失敗')`, 'why it was not saved');
		expect(await tab.eval<string>(`document.querySelector('[data-codex-use] .problem').innerText`)).toContain('「工作 Agent」儲存失敗：看板無法寫入設定檔');
		expect(await checked()).toBe('true 開, true 開');
		await shots(`use-${width}-save-failed`);
		rmSync(file(), { recursive: true, force: true });
	}, TEST_MS * 2);
}

test('only a logged-in device changes a switch, and a malformed change is refused', async () => {
	rmSync(file(), { recursive: true, force: true });
	const post = (body: unknown, withCookie = true) =>
		fixture.fetch('/api/quota/codex-use', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(withCookie ? { cookie } : {}) });
	expect([401, 403, 303, 302]).toContain((await post({ worker: false }, false)).status);
	for (const body of [{}, [], null, { worker: 'false' }, { worker: false, other: true }]) expect((await post(body)).status).toBe(400);
	expect(() => readFileSync(file())).toThrow();
	expect(await (await post({ advisor: false })).json()).toEqual({ worker: true, advisor: false });
}, 30_000);
