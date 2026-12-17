// The 額度 tab at 1280x800 must not make the page itself taller than the window
// (ouob-tw/LoopAgentTeams-work#930): a visually hidden span with no positioned ancestor escaped the
// scrolling middle column and grew the document, giving a second scrollbar. Asserts on the
// document's scrollHeight, not on scrollTop. Skipped when the host has no Chrome.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { DAY, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, TEST_MS, type Browser } from '../browser.ts';
import { FAKE_CPA_KEY, startFakeCpa, usageBody, type FakeCpa } from '../fake-cpa.ts';

const MIN = 60_000;
let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let cpa: FakeCpa;
const clock = Date.now();

beforeAll(async () => {
	cpa = await startFakeCpa([]);
	for (let i = 0; i < 8; i++) {
		cpa.accounts.push({
			authIndex: `fit-${i}`,
			email: `fit-${i}@example.com`,
			plan: 'plus',
			status: 'active',
			disabled: false,
			unavailable: false,
			usage: { body: usageBody('plus', { used: 30, seconds: 18_000, resetAt: clock + 180 * MIN }, { used: 20, seconds: 604_800, resetAt: clock + 2 * DAY }) }
		});
	}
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

test.skipIf(!CHROME)('1280x800: the quota tab, scrolled to the bottom, leaves the page no taller than the window', async () => {
	browser = await launchChrome({});
	const tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
	await tab.send('Page.navigate', { url: `${fixture.url}/login` });
	await tab.until(`document.readyState === 'complete'`, 'a page of the board');
	await tab.send('Page.navigate', { url: `${fixture.url}/?tab=quota` });
	await tab.boardStarted();
	await tab.until(`document.querySelectorAll('.quota [data-account-settings]').length === 8`, 'the account settings');
	const fit = `(() => { const s = document.scrollingElement; return { scroll: s.scrollHeight, inner: window.innerHeight }; })()`;
	const before = await tab.eval<{ scroll: number; inner: number }>(fit);
	expect(before.scroll).toBeLessThanOrEqual(before.inner);
	// Scroll every column that overflows to its end, then look again.
	await tab.eval(`document.querySelectorAll('.inbox, .inbox *').forEach((node) => { if (node.scrollHeight > node.clientHeight + 1) node.scrollTop = node.scrollHeight; })`);
	const after = await tab.eval<{ scroll: number; inner: number }>(fit);
	expect(after.scroll).toBeLessThanOrEqual(after.inner);
}, TEST_MS);
