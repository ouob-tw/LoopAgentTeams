// Logging a Codex account in from the 額度 tab in a real browser, on the built board with a fake CPA
// (ouob-tw/LoopAgentTeams-work#1109): the card CPA wants logged in again opens the login in its row,
// each row and 登入新帳號 start one, a page loaded again goes on with it, a wrong address says why and
// the right one ends it with the account usable; every end can be started again. At 1280px, 390px and
// a 315px column with 24px text, light and dark: controls 44px or more, text 16px or more, nothing cut
// off. With LAT_BOARD_SHOTS set, each state is saved as a screenshot. Never the real CPA or OpenAI.
import { afterEach, expect, test } from 'bun:test';
import { DAY, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { LOGIN_REASONS } from '../../src/lib/board/codex-login.ts';
import { FAKE_CPA_KEY, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';

const PANEL = '[data-codex-login]';
const SETTINGS = '.quota [data-codex-settings]';
const FITS = `document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll('${SETTINGS}, ${SETTINGS} *, .sign-in')].every((node) => node.scrollWidth <= node.clientWidth + 1 || node.clientWidth === 0 || getComputedStyle(node).textOverflow === 'ellipsis' || node.classList.contains('sr-only'))`;
const TAPPABLE = `[...document.querySelectorAll('${PANEL} :is(a, button, textarea), [data-login-again], [data-login-new], .sign-in')].every((node) => { const r = node.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })`;
const SMALLEST = `Math.min(...[...document.querySelectorAll('${PANEL}, ${PANEL} *, [data-login-again], [data-login-new], .sign-in')].filter((node) => node.tagName === 'TEXTAREA' || [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim())).map((node) => parseFloat(getComputedStyle(node).fontSize)))`;

let fixture: Fixture | undefined;
let cpa: FakeCpa | undefined;
let browser: Browser | undefined;
let tab: Tab;
afterEach(async () => {
	await browser?.close();
	await fixture?.cleanup();
	await cpa?.close();
	browser = fixture = cpa = undefined;
});

const account = (authIndex: string, email: string, extra: Partial<FakeCpaAccount> = {}): FakeCpaAccount => ({
	authIndex,
	email,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	requiresSignIn: false,
	usage: { body: usageBody('plus', { used: 30, seconds: 18_000, resetAt: Date.now() + 3_600_000 }, { used: 40, seconds: 604_800, resetAt: Date.now() + 4 * DAY }) },
	...extra
});
const OUT = 'needs-login-with-a-long-address@example-company.com';

const VIEWS = [
	{ name: '1280', width: 1280, column: 360, font: null },
	{ name: '390', width: 390, column: 360, font: null },
	{ name: '315-24px', width: 1280, column: 315, font: 24 }
];

for (const view of VIEWS) {
	test.skipIf(!CHROME)(
		`${view.name}: an account is logged in again and a new one added, all on the page`,
		async () => {
			cpa = await startFakeCpa([account('a', OUT, { status: 'error', unavailable: true, requiresSignIn: true, weight: 12 }), account('b', 'fine@example.com')]);
			fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '1' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY } });
			const fake = cpa;
			const { url } = fixture;
			const [name, value] = (await fixture.login()).split('=');
			browser = await launchChrome({ screen: `document.querySelector('${SETTINGS}')?.innerText ?? document.body.innerText` });
			tab = browser.tab;
			await tab.send('Network.setCookie', { name, value, url });
			await tab.send('Emulation.setDeviceMetricsOverride', { width: view.width, height: 900, deviceScaleFactor: 1, mobile: view.width < 761 });
			await tab.send('Page.navigate', { url: `${url}/login` });
			await tab.until(`document.readyState === 'complete'`, 'a page of the board');
			await tab.eval(`localStorage.setItem('lat-board-inbox-width', '${view.column}')${view.font ? `; localStorage.setItem('lat-board-min-font', '${view.font}')` : ''}`);
			const open = async () => {
				await tab.send('Page.navigate', { url: `${url}/?tab=quota` });
				await tab.boardStarted();
				await tab.until(`!!document.querySelector('[data-login-new]') || !!document.querySelector('${PANEL}')`, 'the settings');
			};
			const phase = (wanted: string) => tab.until(`document.querySelector('${PANEL}')?.dataset.codexLogin === '${wanted}'`, `the login ${wanted}`);
			const click = (selector: string) => tab.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
			const button = (label: string) => tab.eval(`[...document.querySelectorAll('${PANEL} button')].find((node) => node.innerText.trim() === '${label}').click()`);
			const paste = async (text: string) => {
				await tab.eval(`(() => { const box = document.querySelector('${PANEL} textarea'); box.focus(); box.select(); })()`);
				await tab.send('Input.insertText', { text });
				await button('完成登入');
			};
			const said = () => tab.eval<string>(`document.querySelector('${PANEL}').innerText`);
			const state = () => [...fake.sessions.keys()].at(-1)!;
			const landed = (which = state()) => `http://localhost:1455/auth/callback?code=ac_fake&scope=openid&state=${which}`;
			const look = async (label: string, box = PANEL) => {
				expect([label, await tab.eval(TAPPABLE)]).toEqual([label, true]);
				expect([label, (await tab.eval<number>(SMALLEST)) >= 16]).toEqual([label, true]);
				expect([label, await tab.eval(FITS)]).toEqual([label, true]);
				for (const theme of process.env.LAT_BOARD_SHOTS ? ['light', 'dark'] : []) {
					await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
					await shot(tab, `login-${view.name}-${label}-${theme}`, { box });
				}
			};

			await open();
			await tab.until(`!!document.querySelector('.card .sign-in')`, 'the card asking for a login');
			expect(await tab.eval(`document.querySelectorAll('.card .sign-in').length`)).toBe(1);
			expect(await tab.eval(`document.querySelectorAll('[data-login-again]').length`)).toBe(2);
			await look('card', '.card .sign-in');
			await look('rows', '[data-login-new]');

			// From the card: the panel opens in that account's row, in sight; nothing else can start.
			await click('.card .sign-in');
			await phase('waiting');
			expect(await tab.eval(`document.querySelector('${PANEL}').closest('.row').querySelector('.email').title`)).toBe(OUT);
			expect(await tab.eval(`(() => { const r = document.querySelector('${PANEL}').getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; })()`)).toBe(true);
			expect(await tab.eval(`[...document.querySelectorAll('[data-login-again], [data-login-new], .sign-in')].every((node) => node.disabled)`)).toBe(true);
			const link = await tab.eval<{ href: string; target: string; rel: string }>(`(({ href, target, rel }) => ({ href, target, rel }))(document.querySelector('${PANEL} a'))`);
			expect(link).toMatchObject({ target: '_blank', rel: 'noopener noreferrer' });
			expect(link.href).toStartWith('https://auth.openai.com/');
			expect(await said()).toContain('打不開的頁面是正常的');
			await look('waiting');

			// Loaded again: the same login goes on.
			await open();
			await phase('waiting');
			expect(await tab.eval(`document.querySelector('${PANEL} a').href`)).toBe(link.href);
			await paste('https://chatgpt.com/');
			await tab.until(`!!document.querySelector('${PANEL} .problem')`, 'why it was held back');
			expect(await said()).toContain('這不是登入後的網址');
			// What was pasted stays through the polls, to be put right.
			await Bun.sleep(2_500);
			expect(await tab.eval(`document.querySelector('${PANEL} textarea').value`)).toBe('https://chatgpt.com/');
			await look('wrong-address');
			await paste(landed('another'));
			await tab.until(`document.querySelector('${PANEL} .problem')?.innerText.includes('另一次登入')`, 'another login');
			await look('other-login');

			// Held at the exchange, then done: the card is usable again, its weight kept.
			let release!: () => void;
			fake.exchangeGate = new Promise((resolve) => (release = resolve));
			fake.signsInAs = { email: OUT };
			await paste(landed());
			await phase('checking');
			await look('checking');
			fake.oauthAnswer = { on: 'status', status: 503, body: {} };
			await tab.until(`!!document.querySelector('${PANEL} .problem')`, 'CPA in trouble meanwhile');
			await look('checking-trouble');
			fake.oauthAnswer = null;
			release();
			await phase('done');
			expect(await said()).toContain(`已重新登入：${OUT}`);
			await tab.until(`!document.querySelector('.card .sign-in')`, 'the card usable again');
			await look('done');
			expect(await tab.eval(`document.querySelector('[data-account-settings="${OUT}"] input').value`)).toBe('12');
			await button('關閉');
			await tab.until(`!document.querySelector('${PANEL}')`, 'the panel closed');

			// Another account signs in to a re-login: nothing changes, and it can be added as a new one.
			await tab.eval(`document.querySelector('[data-account-settings="fine@example.com"]').closest('.row').querySelector('[data-login-again]').click()`);
			await phase('waiting');
			fake.signsInAs = { email: 'other@example.com' };
			await paste(landed());
			await phase('failed');
			expect(await said()).toContain('這次登入的不是 fine@example.com，fine@example.com 沒有變動');
			expect(fake.accounts).toHaveLength(2);
			await look('mismatch');
			await button('重試');
			await phase('waiting');
			expect(fake.oauthCalls().findLast((call) => call.on === 'auth-url')!.body).toMatchObject({ auth_index: 'b' });
			await paste(landed());
			await phase('failed');
			await button('當成新帳號登入');
			await phase('waiting');
			expect(await tab.eval(`(() => { const r = document.querySelector('${PANEL}').getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; })()`)).toBe(true);
			expect(fake.oauthCalls().findLast((call) => call.on === 'auth-url')!.body).toEqual({ provider: 'codex' });
			await paste(landed());
			await phase('done');
			expect(await said()).toContain('已加入帳號：other@example.com');
			await button('關閉');
			await tab.until(`!document.querySelector('${PANEL}')`, 'the panel closed');

			// A new account: cancelled, started again, refused by OpenAI, started again, added.
			await click('[data-login-new]');
			await phase('waiting');
			await look('new-waiting');
			await button('取消');
			await phase('failed');
			expect(await said()).toContain('已取消登入');
			await look('cancelled');
			await button('重新開始');
			await phase('waiting');
			fake.exchangeError = 'Failed to exchange authorization code for tokens';
			await paste(landed());
			await phase('failed');
			expect(await said()).toContain('OpenAI 不接受這個網址');
			await look('exchange-refused');
			fake.exchangeError = null;
			fake.signsInAs = { email: 'fresh@example.com' };
			await button('重新開始');
			await phase('waiting');
			await paste(landed());
			await phase('done');
			expect(await said()).toContain('已加入帳號：fresh@example.com');
			await tab.until(`!!document.querySelector('[data-account-settings="fresh@example.com"]')`, 'the new account listed');
			await look('added');
			await button('關閉');
			await tab.until(`!document.querySelector('${PANEL}')`, 'the panel closed');

			// The answer to the pasted address lost: said, and it can be pasted again.
			await click('[data-login-new]');
			await phase('waiting');
			fake.oauthAnswer = { on: 'callback', status: 502, body: {} };
			await paste(landed());
			await tab.until(`document.querySelector('${PANEL}')?.innerText.includes('無法確認 CPA 是否收到網址')`, 'the lost answer');
			await look('unanswered');
			fake.oauthAnswer = null;
			fake.signsInAs = { email: 'fine@example.com' };
			await paste(landed());
			await phase('done');
			await button('關閉');
			await tab.until(`!document.querySelector('${PANEL}')`, 'the panel closed');

			// CPA in trouble at the start, then the login running out of time.
			fake.oauthAnswer = { on: 'auth-url', status: 500, body: {} };
			await click('[data-login-new]');
			await phase('failed');
			expect(await said()).toContain('CPA 未能完成登入');
			await look('cpa-failed');
			fake.oauthAnswer = null;
			await button('重新開始');
			await phase('waiting');
			fixture.setClock(Date.now() + 6 * 60_000);
			await phase('failed');
			expect(await said()).toContain('登入已逾時');
			await look('expired');
			// Ten minutes without CPA's word, as the server then answers (codex-login.test.ts): only the screen.
			await tab.send('Page.addScriptToEvaluateOnNewDocument', {
				source: `{ const real = window.fetch; window.fetch = (input, init) => String(input).endsWith('/api/quota/codex-login') ? Promise.resolve(Response.json({ login: { id: 'x', target: null, phase: 'failed', reason: ${JSON.stringify(LOGIN_REASONS.stuck)} } })) : real(input, init); }`
			});
			await open();
			await phase('failed');
			expect(await said()).toContain(LOGIN_REASONS.stuck);
			await look('stuck');
			expect(tab.errors).toEqual([]);
		},
		TEST_MS * 2
	);
}
