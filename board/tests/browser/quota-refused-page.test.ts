// The 額度 tab when CPA refuses the board's key (ouob-tw/LoopAgentTeams-work#796, P1709): a stale
// quota cooldown's reset answered 401 marks the key refused, and the Codex group keeps the accounts
// of the last good read, each with its own time, says the key was refused and that the data is
// not current, and sends the key no more. Headless Chrome on the built board with a fake CPA;
// skipped when the host has no Chrome. With LAT_BOARD_SHOTS set, the refused group is saved at
// 1280px and 390px.
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { DAY, startFixture, until, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { FAKE_CPA_KEY, FAKE_CPA_SECRETS, spentAccount, startFakeCpa, usageBody, type FakeCpa } from '../fake-cpa.ts';

const MIN = 60_000;
const SCREEN = `({ search: location.search, middle: document.querySelector('.inbox')?.innerText ?? '' })`;
/** Nothing on the page reaches past the window's width, and nothing in the middle column past its own, but the tab row. */
const FITS = `document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll('.inbox, .inbox *')].every((node) => node.closest('.middle-tabs') || node.scrollWidth <= node.clientWidth + 1 || getComputedStyle(node).textOverflow === 'ellipsis')`;
const CODEX = '.quota [data-client="codex"]';
/** The refused note fits on one line in the 360px column and at a phone's width: no word left alone on a second. */
const ONE_LINE = `(() => { const note = document.querySelector('${CODEX} .failed'); return note.getBoundingClientRect().height < parseFloat(getComputedStyle(note).fontSize) * 2; })()`;

let fixture: Fixture;
let cookie: string;
let cpa: FakeCpa;
let browser: Browser | undefined;
let tab: Tab;
let releaseReset!: () => void;

beforeAll(async () => {
	const now = Date.now();
	const open = (used: number) => usageBody('plus', { used, seconds: 18_000, resetAt: now + 3 * 60 * MIN }, { used: 30, seconds: 604_800, resetAt: now + 4 * DAY });
	cpa = await startFakeCpa([
		// CPA keeps this one cooling for its quota while its usage is open: the board clears it.
		{ ...spentAccount('stale', now + 40 * 60 * MIN), usage: { body: open(3) } },
		{ authIndex: 'other', email: 'other-account-with-a-long-address@example-company.com', plan: 'plus', status: 'active', disabled: false, unavailable: false, usage: { body: open(64) } }
	]);
	// The reset is answered 401 once the test lets it go.
	cpa.reset = { status: 401, body: { error: 'invalid management key' } };
	cpa.resetGate = new Promise<void>((resolve) => (releaseReset = resolve));
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '1' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY } });
	cookie = await fixture.login();
}, 30_000);
afterEach(async () => {
	await browser?.close();
});
afterAll(async () => {
	releaseReset?.();
	await fixture?.cleanup();
	await cpa?.close();
});

const header = () => tab.eval<string>(`document.querySelector('${CODEX} header').innerText.replace(/\\s+/g, ' ').trim()`);
const cards = () => tab.eval<string[]>(`[...document.querySelectorAll('${CODEX} .card')].map((card) => card.innerText.replace(/\\s+/g, ' '))`);

test.skipIf(!CHROME)('a reset refused with 401: the Codex group keeps the last read accounts with their times, marked 金鑰被拒 and not current, at 1280px and 390px; the key is sent no more', async () => {
	browser = await launchChrome({ screen: SCREEN });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
	await tab.send('Page.navigate', { url: `${fixture.url}/login` });
	await tab.until(`document.readyState === 'complete'`, 'a page of the board');
	await tab.eval(`localStorage.setItem('lat-board-inbox-width', '360')`);
	await tab.send('Page.navigate', { url: `${fixture.url}/?tab=quota` });
	await tab.boardStarted();
	await tab.until(`document.querySelectorAll('${CODEX} .card').length === 2`, 'both Codex accounts');
	await until(() => cpa.resets().length === 1 || null, 10_000, 'the reset sent');
	// Read well: the header says how fresh the reading is, as ever.
	expect(await header()).toMatch(/^Codex (剛剛|\d+ 分鐘前)更新$/);

	// CPA refuses the key: the next poll is refused too, and the page keeps both accounts.
	releaseReset();
	await tab.until(`document.querySelector('${CODEX}')?.innerText.includes('CPA 金鑰被拒')`, 'the refusal on the page');
	const shown = await cards();
	expect(shown.length).toBe(2);
	expect(shown[0]).toContain('stale@example.com');
	expect(shown[1]).toContain('other-account-with-a-long-address@example-company.com');
	expect(shown[1]).toContain('36%');
	// What CPA says of them now is not known.
	for (const card of shown) expect(card).toContain('狀態不明');
	// Refused: the header gives the clock time of the last good read and claims nothing fresh (P1710).
	expect(await header()).toMatch(/^Codex 資料停在 (\d+\/\d+ )?\d\d:\d\d$/);
	const group = await tab.eval<string>(`document.querySelector('${CODEX}').innerText`);
	expect(group).toContain('上次讀到');
	expect(await tab.eval(`getComputedStyle(document.querySelector('${CODEX} .updated')).color`)).toBe(
		await tab.eval(`(() => { const probe = document.createElement('span'); probe.style.color = 'var(--warn)'; document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; })()`)
	);
	expect(await tab.eval(FITS)).toBe(true);
	expect(await tab.eval(ONE_LINE)).toBe(true);
	await shot(tab, 'quota-refused-1280', { box: CODEX });

	await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
	await tab.until(`window.innerWidth === 390`, 'the phone width');
	expect(await tab.eval(FITS)).toBe(true);
	expect(await tab.eval(ONE_LINE)).toBe(true);
	await shot(tab, 'quota-refused-390', { box: CODEX });

	// The refused key goes out no more, and neither the page nor the server's output carries it.
	const calls = cpa.calls.length;
	await Bun.sleep(2_500);
	expect(cpa.calls.length).toBe(calls);
	const page = await (await fixture.fetch('/?tab=quota', { cookie })).text();
	for (const text of [page, await tab.eval<string>(`document.documentElement.outerHTML`), fixture.serverOutput()]) {
		for (const secret of [...FAKE_CPA_SECRETS, join(fixture.dir, 'cpa-key')]) expect(text).not.toContain(secret);
	}
}, TEST_MS);
