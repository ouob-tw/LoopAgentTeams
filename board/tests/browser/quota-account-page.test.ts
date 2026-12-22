// A Codex account's weight and on/off on the 額度 tab in a real browser, on the built board with a
// fake CPA (ouob-tw/LoopAgentTeams-work#926): each account's row in 「Codex 帳號設定」 at the bottom
// of the tab (#931) shows its weight and a switch, the cards none; a weight that
// is not an integer 1–1000000 is held back with why and nothing is sent; 儲存 and Enter save it and
// CPA keeps it; the switch turns an account off and on, the account staying on the tab; turning off
// the only account in use asks first, 取消 sends nothing; CPA failing shows why and the controls go
// back to CPA's own state. At 1280px and 390px, each control 44px or more, text 16px or more,
// nothing wider than the window. Skipped when the host has no Chrome. With LAT_BOARD_SHOTS set,
// each state is saved as a screenshot.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { DAY, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { FAKE_CPA_KEY, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';

const MIN = 60_000;
const SCREEN = `({ search: location.search, middle: document.querySelector('.inbox')?.innerText ?? '' })`;
const FITS = `document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll('.inbox, .inbox *')].every((node) => node.closest('.middle-tabs') || node.scrollWidth <= node.clientWidth + 1 || getComputedStyle(node).textOverflow === 'ellipsis')`;

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let cpa: FakeCpa;

const account = (authIndex: string, email: string, extra: Partial<FakeCpaAccount> = {}): FakeCpaAccount => ({
	authIndex,
	email,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	usage: { body: usageBody('plus', { used: 64, seconds: 18_000, resetAt: Date.now() + 3 * 60 * MIN }, { used: 91, seconds: 604_800, resetAt: Date.now() + 4 * DAY }) },
	...extra
});
const START: FakeCpaAccount[] = [
	account('a', 'weighted-with-a-rather-long-address@example-company.com'),
	account('b', 'second@example.com', { weight: 5 }),
	account('c', 'resting@example.com', { disabled: true, status: 'disabled' })
];

beforeAll(async () => {
	cpa = await startFakeCpa(START.map((each) => ({ ...each })));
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

const settings = (email: string) => `.quota [data-codex-settings] [data-account-settings="${email}"]`;
const A = settings(START[0].email!);
const B = settings(START[1].email!);
const C = settings(START[2].email!);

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
	await tab.until(`document.querySelectorAll('.quota [data-account-settings]').length === 3`, 'the account settings');
	// The cards show usage only: no weight, switch or reserve on them.
	expect(await tab.eval(`document.querySelectorAll('.quota [data-client="codex"] .card').length === 3 && !document.querySelector('.quota [data-client="codex"] :is(input, button, [data-account-settings])')`)).toBe(true);
	// The settings come last on the tab, below the reset credits.
	expect(await tab.eval(`document.querySelector('.quota').lastElementChild.matches('[data-codex-settings]')`)).toBe(true);
}

async function press(selector: string) {
	await tab.eval(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
	// On a wide screen the board puts a page that scrolled back to the top on the next scroll event
	// (#930), which moves the control: let that settle, then aim at where the control is now.
	await tab.eval(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
	await tab.pointerClick(selector);
}
/** Replaces the weight typed in a card's box, as a keyboard would. */
async function type(box: string, text: string) {
	await tab.eval(`(() => { const input = document.querySelector('${box} input'); input.focus(); input.select(); })()`);
	await tab.send('Input.insertText', { text });
}
const value = (box: string) => tab.eval<string>(`document.querySelector('${box} input').value`);
const on = (box: string) => tab.eval<boolean>(`document.querySelector('${box} .switch').getAttribute('aria-checked') === 'true'`);
const text = (box: string, part: string) => tab.eval<string>(`document.querySelector('${box} ${part}')?.innerText.replace(/\\s+/g, ' ') ?? ''`);
/** The card's state word, as the header line shows it. */
const state = (email: string) => tab.eval<string>(`[...document.querySelectorAll('.quota [data-client="codex"] .card')].find((card) => card.querySelector('.email').title === ${JSON.stringify(email)}).querySelector('.state').innerText`);

/** Every control in the settings at least 44px each way. */
const TAPPABLE = `[...document.querySelectorAll('.quota [data-account-settings] :is(button, input)')].every((node) => { const r = node.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })`;
/** Every piece of text in the settings at least 16px (ui-baseline); the smallest found otherwise. */
const SMALLEST = `Math.min(...[...document.querySelectorAll('.quota [data-account-settings], .quota [data-account-settings] *')].filter((node) => node.tagName === 'INPUT' || [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim())).map((node) => parseFloat(getComputedStyle(node).fontSize)))`;
/** The weight and the switch share one row, the switch at the row's right. */
const ONE_ROW = (box: string) =>
	`(() => { const q = (s) => document.querySelector('${box} ' + s).getBoundingClientRect(); const i = q('input'), s = q('.switch'), c = document.querySelector('${box}').getBoundingClientRect(); return Math.abs((i.top + i.bottom) / 2 - (s.top + s.bottom) / 2) < 2 && c.right - s.right < 2 })()`;

// The board reads CPA every second, so a reading taken before a change can reach the page after it
// and after a later reading that already has the change. The switch must keep what was just saved
// and never show the old state again, not even for a moment (a click in that moment did the wrong
// thing: #999).
test.skipIf(!CHROME)('an older CPA reading arriving after a saved switch change does not flip the switch back', async () => {
	cpa.patch = null;
	START.forEach((each, index) => Object.assign(cpa.accounts[index], { ...each }));
	cpa.calls.length = 0;
	fixture.setClock(Date.now());
	await visit(1280);
	await tab.until(`document.querySelector('${B} input').value === '5'`, 'the weights read');
	try {
		const before = cpa.staleNow();
		const reads = () => cpa.calls.filter((call) => call.path === '/v8/management/credentials').length;
		await tab.eval(`(() => { window.__states = []; const note = () => window.__states.push(document.querySelector(${JSON.stringify(B + ' .switch')}).getAttribute('aria-checked')); new MutationObserver(note).observe(document.querySelector(${JSON.stringify(B)}), { subtree: true, attributes: true, childList: true, characterData: true }); note(); })()`);
		// Off. The board reads CPA back once the change is in; the next reading is one taken before it, the
		// way a read that was already under way reaches the board late.
		await press(`${B} .switch`);
		for (let waited = 0; cpa.patches().length === 0 && waited < 100; waited++) await new Promise((resolve) => setTimeout(resolve, 20));
		cpa.staleList = { files: before, skip: 1 };
		await tab.until(`document.querySelector('${B} .switch').getAttribute('aria-checked') === 'false' && document.querySelector('${B} .result')?.innerText.includes('已停用')`, 'the second account off');
		expect(cpa.accounts[1].disabled).toBe(true);
		const asked = reads();
		for (let waited = 0; (cpa.staleList || reads() < asked + 2) && waited < 100; waited++) await new Promise((resolve) => setTimeout(resolve, 100));
		await new Promise((resolve) => setTimeout(resolve, 500));
		// On until the change is answered, then off, and off for good: no reading brings the old state back.
		const states = await tab.eval<string[]>('window.__states');
		expect(states.at(-1)).toBe('false');
		expect(states.slice(states.indexOf('false'))).not.toContain('true');
		expect(await on(B)).toBe(false);
	} finally {
		cpa.staleList = null;
		// Put CPA back for the next test, and wait until the board has read it so that test starts from it.
		Object.assign(cpa.accounts[1], { ...START[1] });
		await tab.until(`document.querySelector('${B} .switch').getAttribute('aria-checked') === 'true'`, 'the second account read on again').catch(() => undefined);
	}
}, TEST_MS);

// What was just saved stays on the switch while readings disagree, but only for 30 s: then CPA's own
// state shows again, within one poll (a clock that moves every 30 s once left it there for good).
test.skipIf(!CHROME)('a saved switch change is let go 30 seconds after, once the next reading comes', async () => {
	cpa.patch = null;
	START.forEach((each, index) => Object.assign(cpa.accounts[index], { ...each }));
	cpa.calls.length = 0;
	fixture.setClock(Date.now());
	await visit(1280);
	await tab.until(`document.querySelector('${B} input').value === '5'`, 'the weights read');
	try {
		await press(`${B} .switch`);
		await tab.until(`document.querySelector('${B} .switch').getAttribute('aria-checked') === 'false' && document.querySelector('${B} .result')?.innerText.includes('已停用')`, 'the second account off');
		// CPA goes on reporting the old state, as one that did not keep the change would.
		cpa.accounts[1].disabled = false;
		cpa.accounts[1].status = 'active';
		const reads = () => cpa.calls.filter((call) => call.path === '/v8/management/credentials').length;
		const seen = reads();
		for (let waited = 0; reads() < seen + 3 && waited < 100; waited++) await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await on(B)).toBe(false);
		// 31 s later by the page's clock: the next reading lets it go.
		await tab.eval(`(() => { const real = Date.now.bind(Date); Date.now = () => real() + 31_000; })()`);
		await tab.until(`document.querySelector('${B} .switch').getAttribute('aria-checked') === 'true'`, "CPA's state shown again after the limit", 5_000);
	} finally {
		Object.assign(cpa.accounts[1], { ...START[1] });
	}
}, TEST_MS);

const WIDTHS = [1280, 390, 375];
for (const [round, width] of WIDTHS.entries()) {
	test.skipIf(!CHROME)(`${width}px: weights shown and saved, bad ones held back, accounts off and on, the last one asked, failures shown and undone`, async () => {
		// Each round from CPA's first state.
		cpa.patch = null;
		START.forEach((each, index) => Object.assign(cpa.accounts[index], { ...each }));
		delete cpa.accounts[0].weight;
		cpa.calls.length = 0;
		fixture.setClock(Date.now() + round * 30 * MIN);
		await visit(width);
		await tab.until(`document.querySelector('${B} input').value === '5'`, 'the weights read');
		expect([await value(A), await value(B), await value(C)]).toEqual(['1', '5', '1']);
		expect([await on(A), await on(B), await on(C)]).toEqual([true, true, false]);
		expect(await state(START[2].email!)).toContain('停用');
		expect(await tab.eval(TAPPABLE)).toBe(true);
		expect(await tab.eval<number>(SMALLEST)).toBeGreaterThanOrEqual(16);
		expect(await tab.eval(FITS)).toBe(true);
		for (const box of [A, B, C]) expect(await tab.eval(ONE_ROW(box))).toBe(true);
		await shot(tab, `account-${width}-start`, { box: '.quota [data-codex-settings]' });

		// A weight that cannot be saved: why, 儲存 held back, Enter sends nothing.
		for (const [typed, why] of [
			['1.5', '要是整數'],
			['0', '範圍是 1–1000000'],
			['1000001', '範圍是 1–1000000'],
			['', '請輸入 1–1000000 的整數']
		]) {
			await type(A, typed);
			await tab.until(`document.querySelector('${A} .problem')?.innerText.includes(${JSON.stringify(why)})`, `why ${typed || 'empty'} is refused`);
			expect(await tab.eval(`document.querySelector('${A} .save').disabled`)).toBe(true);
			await tab.eval(`document.querySelector('${A} input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
		}
		await shot(tab, `account-${width}-invalid`, { box: A });
		expect(cpa.patches()).toEqual([]);

		// 250 saved with Enter: kept by CPA, shown, and the box no longer marked.
		await type(A, '250');
		await tab.until(`!document.querySelector('${A} .problem') && !document.querySelector('${A} .save').disabled`, 'a weight that can be saved');
		await shot(tab, `account-${width}-dirty`, { box: A });
		await tab.eval(`document.querySelector('${A} input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
		await tab.until(`document.querySelector('${A} .result')?.innerText.includes('已儲存')`, 'the weight saved');
		expect(cpa.accounts[0].weight).toBe(250);
		expect(await value(A)).toBe('250');
		expect(await tab.eval(`!document.querySelector('${A} .save')`)).toBe(true);
		await shot(tab, `account-${width}-saved`, { box: A });
		// Typing again: the old 已儲存 goes, it is not this number's. The largest weight shows in full.
		await type(A, '1000000');
		await tab.until(`!document.querySelector('${A} .result')`, 'the saved line gone while typing');
		expect(await tab.eval(`(() => { const input = document.querySelector('${A} input'); return input.scrollWidth <= input.clientWidth; })()`)).toBe(true);
		await shot(tab, `account-${width}-max`, { box: A });
		await tab.eval(`document.querySelector('${A} input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
		await tab.until(`document.querySelector('${A} input').value === '250'`, 'Escape back to the saved weight');
		// 儲存 pressed works the same.
		await type(B, '7');
		await press(`${B} .save`);
		await tab.until(`document.querySelector('${B} .result')?.innerText.includes('已儲存')`, 'the second weight saved');
		expect(cpa.accounts[1].weight).toBe(7);

		// While a change is on its way the row keeps its height and the switch stays put (P2798: at
		// 375px a longer 儲存中… label pushed the switch to a second row).
		const ROW = `(() => { const card = document.querySelector('${B}').closest('.row').getBoundingClientRect(); const s = document.querySelector('${B} .switch').getBoundingClientRect(); const i = document.querySelector('${B} input').getBoundingClientRect(); return [card.height, s.left - card.left, s.top - card.top, Math.abs((i.top + i.bottom) / 2 - (s.top + s.bottom) / 2)]; })()`;
		const steady = (before: number[], during: number[]) => {
			expect(Math.abs(during[0] - before[0])).toBeLessThanOrEqual(1);
			expect(Math.abs(during[1] - before[1])).toBeLessThanOrEqual(1);
			expect(Math.abs(during[2] - before[2])).toBeLessThanOrEqual(1);
			expect(during[3]).toBeLessThanOrEqual(2);
		};
		let open!: () => void;
		try {
			await type(B, '9');
			await tab.until(`!document.querySelector('${B} .save').disabled`, 'a weight to save');
			const dirty = await tab.eval<number[]>(ROW);
			// With 儲存 showing, the weight and the switch still share one row.
			expect(dirty[3]).toBeLessThanOrEqual(2);
			cpa.patchGate = new Promise((resolve) => (open = resolve));
			await press(`${B} .save`);
			await tab.until(`document.querySelector('${B} input').disabled`, 'the weight on its way');
			steady(dirty, await tab.eval<number[]>(ROW));
			// Seen to be on its way: a spinner in 儲存's place, the screen-reader status says so.
			expect(await tab.eval(`!!document.querySelector('${B} .save .spinner') && getComputedStyle(document.querySelector('${B} .save')).opacity === '1'`)).toBe(true);
			expect(await text(B, '.sr-only[role="status"]')).toBe('儲存中');
			// Its name for a screen reader stays while the label is hidden.
			const name = await tab.send('Accessibility.getFullAXTree');
			expect((name.nodes as { role?: { value: string }; name?: { value: string }; ignored?: boolean }[]).some((node) => !node.ignored && node.role?.value === 'button' && node.name?.value === '儲存')).toBe(true);
			await shot(tab, `account-${width}-sending`, { box: B });
			open();
			await tab.until(`document.querySelector('${B} .result')?.innerText.includes('已儲存')`, 'the held weight saved');
			const still = await tab.eval<number[]>(ROW);
			cpa.patchGate = new Promise((resolve) => (open = resolve));
			await press(`${B} .switch`);
			await tab.until(`document.querySelector('${B} .switch').disabled`, 'the switch on its way');
			steady(still, await tab.eval<number[]>(ROW));
			// The knob spins, and the line that said 已儲存 now says the switch is on its way.
			expect(await tab.eval(`!!document.querySelector('${B} .knob.spinner')`)).toBe(true);
			expect(await text(B, '.result')).toBe('切換中…');
			expect(await text(B, '.sr-only[role="status"]')).toBe('切換中');
			await shot(tab, `account-${width}-switching`, { box: B });
			open();
			cpa.patchGate = null;
		} finally {
			open?.();
			cpa.patchGate = null;
		}
		await tab.until(`document.querySelector('${B} .result')?.innerText.includes('已停用')`, 'the held switch done');
		await press(`${B} .switch`);
		await tab.until(`document.querySelector('${B} .result')?.innerText.includes('已啟用')`, 'the second account back on');

		// Off and on again: the account stays on the tab, 停用 in its header and its switch.
		await press(`${B} .switch`);
		await tab.until(`document.querySelector('${B} .switch').getAttribute('aria-checked') === 'false' && document.querySelector('${B} .result')?.innerText.includes('已停用')`, 'the second account off');
		expect(cpa.accounts[1].disabled).toBe(true);
		await tab.until(`[...document.querySelectorAll('.quota [data-client="codex"] .state')].filter((node) => node.innerText.includes('停用')).length === 2`, 'two accounts shown off');
		await shot(tab, `account-${width}-off`, { box: B });

		// Now the first is the only one in use: turning it off asks first, 取消 sends nothing.
		const sent = cpa.patches().length;
		await press(`${A} .switch`);
		await tab.until(`!!document.querySelector('${A} .confirm')`, 'the last-account confirmation');
		expect(await text(A, '.confirm')).toContain('唯一啟用中的帳號');
		expect(await tab.eval(TAPPABLE)).toBe(true);
		expect(await tab.eval<number>(SMALLEST)).toBeGreaterThanOrEqual(16);
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `account-${width}-confirm-last`, { box: A });
		await press(`${A} .confirm button:not(.danger)`);
		await tab.until(`!document.querySelector('${A} .confirm')`, 'the confirmation gone');
		expect(cpa.patches().length).toBe(sent);
		expect(await on(A)).toBe(true);
		await press(`${A} .switch`);
		await tab.until(`!!document.querySelector('${A} .confirm .danger')`, 'the confirmation again');
		await press(`${A} .confirm .danger`);
		await tab.until(`document.querySelector('${A} .switch').getAttribute('aria-checked') === 'false'`, 'the last account off');
		expect(cpa.accounts[0].disabled).toBe(true);
		// Both back on, neither asked.
		await press(`${A} .switch`);
		await tab.until(`document.querySelector('${A} .switch').getAttribute('aria-checked') === 'true'`, 'the first account on');
		await press(`${B} .switch`);
		await tab.until(`document.querySelector('${B} .switch').getAttribute('aria-checked') === 'true' && document.querySelector('${B} .result')?.innerText.includes('已啟用')`, 'the second account on');
		expect([cpa.accounts[0].disabled, cpa.accounts[1].disabled]).toEqual([false, false]);

		// CPA failing: why is shown, and the weight and switch show CPA's own state.
		cpa.patch = { status: 500, body: { error: 'raw status text SECRET' } };
		await type(A, '77');
		await press(`${A} .save`);
		await tab.until(`document.querySelector('${A} .result')?.innerText.includes('沒有儲存：CPA 回錯')`, 'the failure');
		expect(await value(A)).toBe('250');
		await press(`${B} .switch`);
		await tab.until(`document.querySelector('${B} .result')?.innerText.includes('沒有儲存：CPA 回錯')`, 'the switch failure');
		expect(await on(B)).toBe(true);
		expect(await tab.eval<string>(`document.querySelector('.quota').innerText`)).not.toContain('SECRET');
		expect(await tab.eval(FITS)).toBe(true);
		await shot(tab, `account-${width}-failed`, { box: A });
		// An account CPA no longer has: said so, nothing shown as saved.
		cpa.patch = { status: 404, body: { error: 'auth file not found' } };
		await type(A, '78');
		await press(`${A} .save`);
		await tab.until(`document.querySelector('${A} .result')?.innerText.includes('找不到這個帳號')`, 'the account not found');
		expect(await value(A)).toBe('250');
		cpa.patch = null;
		expect(cpa.accounts[0].weight).toBe(250);

		// The other theme: every text and frame still seen.
		await tab.eval(`document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'`);
		await shot(tab, `account-${width}-other-theme`, { box: '.quota [data-codex-settings]' });
		await tab.eval(`document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'`);
		// CPA refusing the key (last round only: the key stays refused): kept data, the controls shut,
		// the account that was off shown neither on nor off.
		if (round === WIDTHS.length - 1) {
			cpa.key = 'another-key';
			await tab.until(`document.querySelector('${C} .switch .word')?.innerText === '狀態不明'`, 'the state not known');
			expect(await tab.eval(`!document.querySelector('${C} [role="switch"]')`)).toBe(true);
			expect(await tab.eval(`[...document.querySelectorAll('.quota [data-account-settings] :is(input, button)')].every((node) => node.disabled)`)).toBe(true);
			await shot(tab, `account-${width}-refused`, { box: '.quota [data-codex-settings]' });
		}
	}, TEST_MS);
}
