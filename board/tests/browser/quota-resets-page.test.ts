// The 額度 tab's Codex 重置次數 section in a real browser, on the built board with a fake CPA
// (ouob-tw/LoopAgentTeams-work#822): below the quota cards, one card per account with its count and
// each credit's expiry on Taiwan's clock, soonest first; 0 and a failed read in their own words;
// 兌換 asks first, 取消 sends nothing, 確定兌換 sends one redeem and shows its result, and the count
// comes back. At 1280px and 390px. Skipped when the host has no Chrome. With LAT_BOARD_SHOTS set,
// each state is saved as a screenshot.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { DAY, startFixture, until, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { FAKE_CPA_KEY, resetCredit, resetsBody, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';

const MIN = 60_000;
const SCREEN = `({ search: location.search, middle: document.querySelector('.inbox')?.innerText ?? '' })`;
/** Nothing on the page reaches past the window's width, nothing in the middle column past its own but the tab row. */
const FITS = `document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll('.inbox, .inbox *')].every((node) => node.closest('.middle-tabs') || node.scrollWidth <= node.clientWidth + 1 || getComputedStyle(node).textOverflow === 'ellipsis')`;

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let cpa: FakeCpa;
// Taiwan's 06:00 the day after tomorrow and in 20 days, whatever the host's zone: the soonest first.
const SOON = Date.now() + 2 * DAY;
const LATE = Date.now() + 20 * DAY;
const taipei = (time: number) => {
	const part = Object.fromEntries(
		new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Taipei', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(time).map(({ type, value }) => [type, value])
	);
	// As the page writes it: the year only when it is not the current one in Taiwan.
	const thisYear = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Taipei', year: 'numeric' }).format(Date.now());
	const year = part.year === thisYear ? '' : `${part.year}/`;
	return `${year}${part.month}/${part.day} ${part.hour}:${part.minute} 到期`;
};

const account = (authIndex: string, email: string, resets: FakeCpaAccount['resets']): FakeCpaAccount => ({
	authIndex,
	email,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	usage: { body: usageBody('plus', { used: 64, seconds: 18_000, resetAt: Date.now() + 3 * 60 * MIN }, { used: 91, seconds: 604_800, resetAt: Date.now() + 4 * DAY }) },
	resets
});

beforeAll(async () => {
	cpa = await startFakeCpa([
		account('a', 'has-credits-with-a-rather-long-address@example-company.com', { body: resetsBody([resetCredit('c-late', LATE), resetCredit('c-soon', SOON)]) }),
		account('b', 'none-left@example.com', { body: resetsBody([]) }),
		account('c', 'unreadable@example.com', { status: 500, body: 'upstream text SECRET' })
	]);
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '1' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY }, clock: Date.now() });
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
	await tab.send('Page.navigate', { url: `${fixture.url}/?tab=quota` });
	await tab.boardStarted();
	await tab.until(`document.querySelectorAll('.resets .card').length === 3`, 'the 重置次數 cards');
}

const CARDS = `[...document.querySelectorAll('.resets .card')].map((card) => card.innerText.replace(/\\s+/g, ' '))`;
const card = (index: number) => `.resets .card:nth-child(${index + 1})`;
async function press(selector: string) {
	await tab.eval(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
	await tab.pointerClick(selector);
}
/** Every button in the section at least 44px each way. */
const TAPPABLE = `[...document.querySelectorAll('.resets button')].every((button) => { const r = button.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })`;
/** Every piece of text in the section at least 16px (ui-baseline); the smallest found otherwise. */
const SMALLEST = `Math.min(...[...document.querySelectorAll('.resets *')].filter((node) => [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim())).map((node) => parseFloat(getComputedStyle(node).fontSize)))`;
/** The first card's email: one line, its full text in the title. */
const EMAIL_ONE_LINE = `(() => { const e = document.querySelector('${card(0)} .email'); return e.title === e.textContent && e.getBoundingClientRect().height < parseFloat(getComputedStyle(e).lineHeight || '0') * 1.6 + 1 })()`;
/** The count and 兌換 sit on one row, the button at 44px or more, beside or below the email but never across it. */
const TAIL_TOGETHER = `(() => { const q = (s) => document.querySelector('${card(0)} ' + s).getBoundingClientRect(); const c = q('.count'), b = q('.redeem'), e = q('.email'); return Math.abs((c.top + c.bottom) / 2 - (b.top + b.bottom) / 2) < 2 && b.height >= 44 && b.width >= 44 && (c.top >= e.bottom - 1 || c.left >= e.right - 1) })()`;
/** With a short email the email, count and 兌換 share one row. */
const SHORT_ONE_ROW = `(() => { document.querySelector('${card(0)} .email').textContent = 'a@b.co'; const q = (s) => document.querySelector('${card(0)} ' + s).getBoundingClientRect(); const c = q('.count'), b = q('.redeem'), e = q('.email'); return c.top < e.bottom && b.top < e.bottom && c.left >= e.right - 1 })()`;
/** The section starts below the Codex quota group, overlapping nothing of it. */
const BELOW = `document.querySelector('.resets').getBoundingClientRect().top >= document.querySelector('.quota [data-client="codex"]').getBoundingClientRect().bottom`;

for (const [round, width] of [1280, 390].entries()) {
	test.skipIf(!CHROME)(`${width}px: counts, expiries on Taiwan's clock soonest first, 0 and a failed read; 兌換 asks, 取消 sends nothing, 確定兌換 sends one and shows the result`, async () => {
		// Two credits again, read anew: the board's clock past the usage interval.
		cpa.accounts[0].resets = { body: resetsBody([resetCredit('c-late', LATE), resetCredit('c-soon', SOON)]) };
		fixture.setClock(Date.now() + round * 30 * MIN);
		await visit(width);
		await tab.until(`document.querySelector('${card(0)} .count')?.innerText.replace(/\\s+/g, ' ') === '2 次'`, 'two credits');
		const before = cpa.consumes().length;
		const [one, two, three] = await tab.eval<string[]>(CARDS);
		expect(one).toContain('has-credits-with-a-rather-long-address@example-company.com');
		expect(one).toMatch(/2 次 兌換/);
		expect(one.indexOf(taipei(SOON))).toBeGreaterThan(0);
		expect(one.indexOf(taipei(LATE))).toBeGreaterThan(one.indexOf(taipei(SOON)));
		expect(one).toContain('Full reset (Weekly + 5 hr)');
		expect(two).toContain('0 次');
		expect(two).toContain('沒有可用的重置次數');
		expect(await tab.eval(`document.querySelector('${card(1)} button')`)).toBeNull();
		expect(three).toContain('⚠ ChatGPT 回錯');
		expect(three).not.toContain('SECRET');
		expect(await tab.eval(BELOW)).toBe(true);
		expect(await tab.eval(TAPPABLE)).toBe(true);
		expect(await tab.eval<number>(SMALLEST)).toBeGreaterThanOrEqual(16);
		expect(await tab.eval(FITS)).toBe(true);
		// The email is one line with its full text in the title; the count and 兌換 stay together, side by side.
		expect(await tab.eval(EMAIL_ONE_LINE)).toBe(true);
		expect(await tab.eval(TAIL_TOGETHER)).toBe(true);
		await shot(tab, `resets-${width}-counts`, { box: '.resets' });
		expect(await tab.eval(SHORT_ONE_ROW)).toBe(true);

		// 兌換 asks first: the account's usage now and the credit to be used.
		await press(`${card(0)} .redeem`);
		await tab.until(`!!document.querySelector('${card(0)} .confirm')`, 'the confirmation');
		const confirm = await tab.eval<string>(`document.querySelector('${card(0)} .confirm').innerText.replace(/\\s+/g, ' ')`);
		expect(confirm).toContain('5 小時 剩 36%・7 天 剩 9%');
		expect(confirm).toContain(`Full reset (Weekly + 5 hr)（${taipei(SOON)}）`);
		expect(await tab.eval(TAPPABLE)).toBe(true);
		expect(await tab.eval<number>(SMALLEST)).toBeGreaterThanOrEqual(16);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `resets-${width}-confirm`, { box: `${card(0)}` });
		await press(`${card(0)} .confirm button:not(.primary)`);
		await tab.until(`!document.querySelector('${card(0)} .confirm')`, 'the confirmation gone');
		expect(cpa.consumes().length).toBe(before);

		// 確定兌換, held at the fake: the button waits, a second press sends nothing more.
		let open!: () => void;
		cpa.consumeGate = new Promise((resolve) => (open = resolve));
		await press(`${card(0)} .redeem`);
		await tab.until(`!!document.querySelector('${card(0)} .confirm .primary')`, 'the confirmation again');
		await tab.eval(`(() => { const button = document.querySelector('${card(0)} .confirm .primary'); button.click(); button.click(); })()`);
		await tab.until(`document.querySelector('${card(0)} .redeem')?.disabled && document.querySelector('${card(0)} .redeem').innerText === '兌換中…'`, 'the redeem on its way');
		await tab.eval(`document.querySelector('${card(0)} .redeem').click()`);
		await until(() => cpa.consumes().length > before || null, 5_000, 'the redeem sent');
		open();
		cpa.consumeGate = null;
		await tab.until(`document.querySelector('${card(0)} .result')?.innerText.includes('已重置')`, 'the result');
		expect(cpa.consumes().length).toBe(before + 1);
		expect((cpa.consumes().at(-1)!.body as { credit_id: string }).credit_id).toBe('c-soon');
		await tab.until(`document.querySelector('${card(0)} .count')?.innerText.replace(/\\s+/g, ' ') === '1 次'`, 'the new count');
		expect(await tab.eval<number>(SMALLEST)).toBeGreaterThanOrEqual(16);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `resets-${width}-result`, { box: `${card(0)}` });
		// The same in the other theme: every text and frame still seen.
		await tab.eval(`document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'`);
		await shot(tab, `resets-${width}-result-other-theme`, { box: '.resets' });
		await tab.eval(`document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'`);

		// The confirmation keeps the credit it offered: another device spends it and the board reads
		// anew while it is open; the card's list moves on, the confirmation does not, and 確定兌換
		// sends nothing.
		await press(`${card(0)} .redeem`);
		await tab.until(`!!document.querySelector('${card(0)} .confirm .primary')`, 'the confirmation for the last credit');
		const NEW = Date.now() + 9 * DAY;
		cpa.accounts[0].resets = { body: resetsBody([resetCredit('c-new', NEW)]) };
		fixture.setClock(Date.now() + round * 30 * MIN + 10 * MIN);
		await tab.until(`document.querySelector('${card(0)} .credits').innerText.includes(${JSON.stringify(taipei(NEW))})`, 'the new credit on the card');
		const kept = await tab.eval<string>(`document.querySelector('${card(0)} .confirm').innerText.replace(/\\s+/g, ' ')`);
		expect(kept).toContain(taipei(LATE));
		expect(kept).not.toContain(taipei(NEW));
		const sent = cpa.consumes().length;
		await press(`${card(0)} .confirm .primary`);
		await tab.until(`document.querySelector('${card(0)} .result')?.innerText.includes('可用的重置已經變了')`, 'the changed result');
		expect(cpa.consumes().length).toBe(sent);
	}, TEST_MS);
}
