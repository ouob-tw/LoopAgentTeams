// A Codex account's weekly reserve on the 額度 tab in a real browser, on the built board with a fake
// CPA (ouob-tw/LoopAgentTeams-work#931): each row of 「Codex 帳號設定」 has a reserve box; a value
// that is not an integer 0–100 is held back with why and nothing is kept; a saved reserve the account
// is under turns it off and the row says 保留中, its card 停用・保留額度; it stays after a reload;
// after the weekly reset it comes back on. At 1280px and 390px, each control 44px or more, text 16px
// or more, nothing wider than the window. Skipped when the host has no Chrome. With LAT_BOARD_SHOTS
// set, each state is saved as a screenshot.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { DAY, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { FAKE_CPA_KEY, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';

const MIN = 60_000;
const SCREEN = `({ search: location.search, middle: document.querySelector('.inbox')?.innerText ?? '' })`;
const FITS = `document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll('.inbox, .inbox *')].every((node) => node.closest('.middle-tabs') || node.scrollWidth <= node.clientWidth + 1 || getComputedStyle(node).textOverflow === 'ellipsis')`;
const TAPPABLE = `[...document.querySelectorAll('.quota [data-account-settings] :is(button, input)')].every((node) => { const r = node.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })`;
const SMALLEST = `Math.min(...[...document.querySelectorAll('.quota [data-codex-settings], .quota [data-codex-settings] *')].filter((node) => node.tagName !== 'H2').filter((node) => node.tagName === 'INPUT' || [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim())).map((node) => parseFloat(getComputedStyle(node).fontSize)))`;

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let cpa: FakeCpa;
let clock = Date.now();

const usage = (weeklyUsed: number, resetAt: number) => ({ body: usageBody('plus', { used: 30, seconds: 18_000, resetAt: clock + 3 * 60 * MIN }, { used: weeklyUsed, seconds: 604_800, resetAt }) });
const account = (authIndex: string, email: string, weeklyUsed: number): FakeCpaAccount => ({
	authIndex,
	email,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	usage: usage(weeklyUsed, clock + 2 * DAY)
});

beforeAll(async () => {
	cpa = await startFakeCpa([]);
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '1' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY }, clock });
	cookie = await fixture.login();
}, 30_000);
afterEach(async () => {
	await browser?.close();
});
afterAll(async () => {
	await fixture?.cleanup();
	await cpa?.close();
});

const row = (email: string) => `.quota [data-codex-settings] [data-account-settings="${email}"]`;
const SPENT = 'nearly-spent-with-a-rather-long-address@example-company.com';
const A = row(SPENT);
const reserveBox = (box: string) => `${box} .reserve input`;

async function visit(width: number) {
	browser = await launchChrome({ screen: SCREEN });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture.url}/login` });
	await tab.until(`document.readyState === 'complete'`, 'a page of the board');
	await tab.eval(`localStorage.setItem('lat-board-inbox-width', '360')`);
	await tab.send('Page.navigate', { url: `${fixture.url}/?tab=quota` });
	await tab.boardStarted();
	await tab.until(`document.querySelectorAll('.quota [data-account-settings]').length === 2`, 'the account settings');
}
async function type(box: string, text: string) {
	await tab.eval(`(() => { const input = document.querySelector(${JSON.stringify(box)}); input.focus(); input.select(); })()`);
	await tab.send('Input.insertText', { text });
}
const enter = (box: string) => tab.eval(`document.querySelector(${JSON.stringify(box)}).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
const cardState = (email: string) => tab.eval<string>(`[...document.querySelectorAll('.quota [data-client="codex"] .card')].find((card) => card.querySelector('.email').title === ${JSON.stringify(email)}).querySelector('.state').innerText`);

for (const [round, width] of [1280, 390].entries()) {
	test.skipIf(!CHROME)(`${width}px: a reserve held back when wrong, saved, holding the account under it, kept, and let go after the weekly reset`, async () => {
		// Each round from a fresh pair of accounts the board has not seen.
		clock += round * 3 * DAY;
		fixture.setClock(clock);
		cpa.accounts.splice(0, cpa.accounts.length, account(`spent-${round}`, SPENT, 93), account(`fine-${round}`, 'fine@example.com', 20));
		cpa.calls.length = 0;
		await visit(width);
		// This round's accounts read: no reserve yet, both on.
		await tab.until(`document.querySelector(${JSON.stringify(reserveBox(A))}).value === '' && document.querySelector('${A} .switch')?.getAttribute('aria-checked') === 'true'`, 'the fresh accounts');
		expect(await tab.eval(TAPPABLE)).toBe(true);
		expect(await tab.eval<number>(SMALLEST)).toBeGreaterThanOrEqual(16);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `reserve-${width}-start`, { box: '.quota [data-codex-settings]' });

		for (const typed of ['abc', '101', '2.5']) {
			await type(reserveBox(A), typed);
			await tab.until(`document.querySelector('${A} .problem')?.innerText.includes('0–100')`, `why ${typed} is refused`);
			expect(await tab.eval(`document.querySelector('${A} .reserve .save').disabled`)).toBe(true);
			await enter(reserveBox(A));
		}
		await shot(tab, `reserve-${width}-invalid`, { box: A });
		expect(cpa.patches()).toEqual([]);

		await type(reserveBox(A), '10');
		await enter(reserveBox(A));
		await tab.until(`document.querySelector('${A} .result')?.innerText.includes('剩 10% 以下停用')`, 'the reserve saved');
		// 7% left is under 10%: the board turns it off and says why.
		await tab.until(`document.querySelector('${A}').closest('.row').querySelector('.held')?.innerText.includes('保留中')`, 'the account held');
		await tab.until(`document.querySelector('${A} .switch').getAttribute('aria-checked') === 'false'`, 'its switch off');
		expect(await cardState(SPENT)).toContain('保留額度');
		expect(cpa.accounts[0].disabled).toBe(true);
		expect(cpa.accounts[1].disabled).toBe(false);
		expect(await tab.eval(FITS)).toBe(true);
		expect(await tab.eval<number>(SMALLEST)).toBeGreaterThanOrEqual(16);
		await shot(tab, `reserve-${width}-held`, { box: '.quota [data-codex-settings]' });
		await shot(tab, `reserve-${width}-held-card`, { box: '.quota [data-client="codex"]' });

		// A reload keeps it.
		await tab.send('Page.reload');
		await tab.boardStarted();
		await tab.until(`document.querySelector(${JSON.stringify(reserveBox(A))})?.value === '10'`, 'the reserve after a reload');

		// The weekly window resets: back on, no longer held.
		cpa.accounts[0].usage = usage(4, clock + 9 * DAY);
		fixture.setClock(clock + 2 * DAY + MIN);
		await tab.until(`document.querySelector('${A} .switch')?.getAttribute('aria-checked') === 'true' && !document.querySelector('${A}').closest('.row').querySelector('.held')`, 'the account back on', 20_000);
		expect(cpa.accounts[0].disabled).toBe(false);
		await shot(tab, `reserve-${width}-released`, { box: '.quota [data-codex-settings]' });

		// CPA cannot be read: the section stays, saying why, with nothing to change.
		cpa.list = { status: 500, body: { error: 'raw status text SECRET' } };
		try {
			await tab.until(`document.querySelector('.quota [data-codex-settings] .failed')?.innerText.includes('讀不到 CPA')`, 'the section saying why', 15_000);
			const section = await tab.eval<string>(`document.querySelector('.quota [data-codex-settings]').innerText`);
			expect(section).toContain('⚠ 讀不到 CPA（CPA 回應看不懂），現在不能調整');
			// No good reading is kept for this reason: no rows, nothing to change.
			expect(await tab.eval<number>(`document.querySelectorAll('.quota [data-codex-settings] .row').length`)).toBe(0);
			expect(section).not.toContain('SECRET');
			expect(await tab.eval(`[...document.querySelectorAll('.quota [data-codex-settings] :is(input, button):not([data-codex-use] *)')].every((node) => node.disabled)`)).toBe(true);
			expect(await tab.eval<number>(SMALLEST)).toBeGreaterThanOrEqual(16);
			expect(await tab.eval(FITS)).toBe(true);
			await shot(tab, `reserve-${width}-cpa-unreadable`, { box: '.quota [data-codex-settings]' });
		} finally {
			cpa.list = null;
		}
		await tab.until(`!document.querySelector('.quota [data-codex-settings] .failed') && document.querySelectorAll('.quota [data-account-settings]').length === 2`, 'the section back', 15_000);
	}, TEST_MS);
}

// Last: a refused key stays refused for the rest of this board's life (the board does not send it again).
test.skipIf(!CHROME)('1280px: CPA refusing the key shuts an open last-account confirmation and shows what CPA last read, not unsaved typing', async () => {
	const LAST = 'last-on@example.com';
	const OTHER = 'other@example.com';
	cpa.accounts.splice(0, cpa.accounts.length, account('last-on', LAST, 20), account('other', OTHER, 20));
	fixture.setClock(clock + 2 * DAY + 2 * MIN);
	await visit(1280);
	const L = row(LAST);
	const O = row(OTHER);
	await tab.until(`document.querySelector('${L} .switch')?.getAttribute('aria-checked') === 'true' && document.querySelector('${O} .switch')?.getAttribute('aria-checked') === 'true'`, 'both accounts on');
	// The other account: a reserve of 20 saved, then turned off by hand, leaving the first the only one on.
	await type(reserveBox(O), '20');
	await enter(reserveBox(O));
	await tab.until(`document.querySelector('${O} .result')?.innerText.includes('剩 20% 以下停用')`, 'the reserve saved');
	await tab.eval(`document.querySelector('${O} .switch').click()`);
	await tab.until(`document.querySelector('${O} .switch').getAttribute('aria-checked') === 'false'`, 'the other account off');
	// Typed but not saved: 90 over the saved 20, and a weight over the read 1.
	await type(reserveBox(O), '90');
	await type(`${L} .weight input`, '4321');
	await tab.until(`document.querySelector(${JSON.stringify(reserveBox(O))}).value === '90' && document.querySelector('${L} .weight input').value === '4321'`, 'the typed values');
	// The confirmation to turn off the last account in use is open.
	await tab.eval(`document.querySelector('${L} .switch').click()`);
	await tab.until(`!!document.querySelector('${L} .confirm .danger')`, 'the last-account confirmation');
	const sent = cpa.patches().length;

	cpa.key = 'another-key';
	await tab.until(`document.querySelector('.quota [data-codex-settings] .failed')?.innerText.includes('以下是上次讀到的設定')`, 'the section saying why', 15_000);
	expect(await tab.eval<string>(`document.querySelector('.quota [data-codex-settings] .failed').innerText`)).toContain('讀不到 CPA（CPA 金鑰被拒），現在不能調整');
	await tab.until(`!document.querySelector('${L} .confirm')`, 'the confirmation gone');
	expect(await tab.eval<number>(`document.querySelectorAll('.quota [data-codex-settings] .row').length`)).toBe(2);
	// What CPA last read, not the typing.
	expect(await tab.eval<string>(`document.querySelector(${JSON.stringify(reserveBox(O))}).value`)).toBe('20');
	expect(await tab.eval<string>(`document.querySelector('${L} .weight input').value`)).toBe('1');
	expect(await tab.eval(`[...document.querySelectorAll('.quota [data-codex-settings] :is(input, button):not([data-codex-use] *)')].every((node) => node.disabled)`)).toBe(true);
	expect(await tab.eval(`!document.querySelector('.quota [data-codex-settings] .problem, .quota [data-codex-settings] .save')`)).toBe(true);
	await shot(tab, 'reserve-1280-key-refused', { box: '.quota [data-codex-settings]' });
	await Bun.sleep(500);
	expect(cpa.patches().length).toBe(sent);
}, TEST_MS);
