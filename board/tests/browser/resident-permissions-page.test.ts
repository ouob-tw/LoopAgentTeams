// The permissions on a resident agent's page (#1068) in a real browser, at a phone's width and wide:
// the entry, one switch per ability, and what becomes of a press. With LAT_BOARD_SHOTS set it saves
// each state, dark and light.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { BOARD_STARTED, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { conversation, residentBoard, subject } from '../resident-fixture.ts';

let f: Awaited<ReturnType<typeof residentBoard>>;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

const LONG = '名字很長很長的聯絡人，長到一行一定放不下也不能把畫面撐開';
const people = (on = ['quotation', 'cases']) => [
	subject('p1', '小美', { on, tail: '7f3e' }),
	subject('p2', LONG, { on: ['quotation'], tail: '01bc', locked: { knowledge: '內部資料只開放給同事', invoice: '內部資料只開放給同事' } }),
	subject('g1', '維修群組', { kind: 'group', tail: '99d0', problem: '設定檔的格式錯誤，目前沒有生效', locked: { quotation: '請先修正設定檔', invoice: '請先修正設定檔', cases: '請先修正設定檔', knowledge: '請先修正設定檔' } })
];

beforeAll(async () => {
	f = await residentBoard({ LAT_BOARD_RESIDENTS_SECONDS: '1' });
	cookie = await f.board.login();
	await f.register('line', 'LINE 小號', undefined, [conversation()], people());
	await f.register('quiet', '沒有對話的 Agent', undefined, undefined, people());
	await f.register('plain', '沒有權限的 Agent');
}, 30_000);
afterEach(async () => {
	f.write('line.plan', {});
	f.permit('line', people());
	await browser?.close();
	browser = undefined;
});
afterAll(() => f?.stop());

async function visit(width: number, id = 'line', as = cookie) {
	browser = await launchChrome({ screen: `document.querySelector(".detail")?.innerText` });
	tab = browser.tab;
	const [name, value] = as.split('=');
	await tab.send('Network.setCookie', { name, value, url: f.board.url });
	await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.navigate(`${f.board.url}/?resident=${id}`);
	await tab.until(BOARD_STARTED);
	await tab.until(`!!document.querySelector('[data-resident-page="${id}"]')`, 'the page');
}
const PANEL = '[data-permissions]';
const cell = (ref: string, ability: string) => `[data-subject="${ref}"] [data-ability="${ability}"]`;
const at = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
const shows = (selector: string, words: string) => tab.until(`(${at(selector)}?.innerText ?? '').includes(${JSON.stringify(words)})`, `${selector} shows ${words}`);
const press = async (selector: string) => {
	await tab.until(`!!${at(selector)} && !${at(selector)}.disabled`, selector);
	await tab.eval(`${at(selector)}.click()`);
};
const on = (ref: string, ability: string) => tab.eval<string>(`${at(cell(ref, ability))}.getAttribute('aria-checked')`);
const open = async () => {
	await press('[data-permissions-toggle]');
	await shows(PANEL, '小美');
};
const handed = () => f.calls().filter((line) => line.startsWith('set-permission')).length;
async function shots(name: string) {
	expect([name, await tab.eval(`document.documentElement.scrollWidth <= window.innerWidth`)]).toEqual([name, true]);
	for (const scheme of ['dark', 'light']) {
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
		await shot(tab, `${name}-${scheme}`);
	}
	await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
}

for (const width of [375, 1280]) {
	test(`${width}px: one row each and one switch per ability; a press is sent once and shown`, async () => {
		await visit(width);
		await open();
		expect(await tab.eval<string[][]>(`[...document.querySelectorAll('[data-subject]')].map((row) => [row.querySelector('.name').innerText, ...[...row.querySelectorAll('[role="switch"]')].map((one) => one.innerText.trim() + ':' + one.getAttribute('aria-checked') + (one.disabled ? ':disabled' : ''))])`)).toEqual([
			['小美', '報價單:true', '發票:false', '報修:true', '內部資料:false'],
			[LONG, '報價單:true', '發票:false:disabled', '報修:false', '內部資料:false:disabled'],
			['維修群組', '報價單:false:disabled', '發票:false:disabled', '報修:false:disabled', '內部資料:false:disabled']
		]);
		// Why, in sight without a pointer.
		await shows('[data-subject="p2"]', '發票、內部資料：內部資料只開放給同事');
		await shows('[data-subject="g1"]', '設定檔的格式錯誤，目前沒有生效');
		expect(await tab.eval<number>(`Math.min(...[...document.querySelectorAll('[data-permissions] button')].map((one) => one.getBoundingClientRect().height))`)).toBeGreaterThanOrEqual(44);
		await shots(`permissions-list-${width}`);

		const before = handed();
		f.write('line.plan', { 'set-permission': { sleepMs: 2500 } });
		await tab.eval(`(() => { const one = ${at(cell('p1', 'invoice'))}; one.click(); one.click(); })()`);
		await tab.until(`${at(cell('p1', 'invoice'))}.getAttribute('aria-busy') === 'true'`, 'saving');
		await tab.eval(`${at(cell('p1', 'cases'))}.click()`);
		await shots(`permissions-saving-${width}`);
		await shows('[data-subject="p1"] [data-permission-notice]', '已開啟發票');
		expect([await on('p1', 'invoice'), await on('p1', 'cases'), handed()]).toEqual(['true', 'true', before + 1]);
		await shots(`permissions-on-${width}`);
		f.write('line.plan', {});
		await press(cell('p1', 'invoice'));
		await shows('[data-subject="p1"] [data-permission-notice]', '已關閉發票');
		expect(await on('p1', 'invoice')).toBe('false');
		await shots(`permissions-off-${width}`);
	}, TEST_MS);

	test(`${width}px: one that fails goes back and says why`, async () => {
		await visit(width);
		await open();
		f.write('line.plan', { 'set-permission': { refuse: '設定檔正在被編輯' } });
		await press(cell('p1', 'invoice'));
		await shows('[data-subject="p1"] [role="alert"]', '變更失敗：設定檔正在被編輯');
		expect(await on('p1', 'invoice')).toBe('false');
		expect(await tab.eval<string>(`${at('[data-subject="p1"] [role="alert"]')}.innerText`)).not.toContain('最新狀態');
		await shots(`permissions-failed-${width}`);
		// No usable answer: the state is read again rather than guessed.
		f.write('line.plan', { 'set-permission': { print: 'x' } });
		await press(cell('p1', 'invoice'));
		await shows('[data-subject="p1"] [role="alert"]', '無法確認發票是否已變更；目前顯示最新狀態');
		expect(await on('p1', 'invoice')).toBe('true');
		f.write('line.plan', { 'set-permission': { print: 'x' }, permissions: { fail: 'x' } });
		await press(cell('p1', 'invoice'));
		await shows('[data-subject="p1"] [role="alert"]', '無法讀取最新狀態：指令執行失敗');
		expect(await on('p1', 'invoice')).toBe('true');
	}, TEST_MS);

	test(`${width}px: one changed elsewhere is not overwritten and shows the newest, as opening again does`, async () => {
		await visit(width);
		await open();
		f.permit('line', people(['invoice', 'knowledge']).map((each) => ({ ...each, revision: 'newer' })));
		const taken = handed();
		await press(cell('p1', 'cases'));
		await shows('[data-subject="p1"] [role="alert"]', '狀態已在別處變更，沒有覆寫');
		expect([handed(), await Promise.all(['quotation', 'invoice', 'cases', 'knowledge'].map((key) => on('p1', key)))]).toEqual([taken + 1, ['false', 'true', 'false', 'true']]);
		await shots(`permissions-conflict-${width}`);
		// Opened again, it is read again.
		f.permit('line', people(['cases']));
		await press('[data-permissions-toggle]');
		await tab.until(`!${at(PANEL)}`, 'closed');
		await open();
		expect(await Promise.all(['quotation', 'cases'].map((key) => on('p1', key)))).toEqual(['false', 'true']);
		// Someone no longer listed: said above the rest.
		f.permit('line', people().slice(1));
		await press(cell('p1', 'invoice'));
		await shows(`${PANEL} > [role="alert"]`, '找不到這個對象或項目');
		await tab.until(`!${at('[data-subject="p1"]')}`, 'the row goes');
	}, TEST_MS);

	test(`${width}px: a test device sees every switch and can press none`, async () => {
		const issued = await f.board.cli('test-login', '--url', f.board.url, '--label', 'qa');
		const code = issued.stdout.match(/\/login\/test#(\S+)/)![1];
		const redeemed = await f.board.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
		await visit(width, 'line', redeemed.headers.getSetCookie()[0].split(';')[0]);
		await open();
		await shows(PANEL, '測試裝置不能做這個動作');
		expect(await tab.eval(`[...document.querySelectorAll('[data-permissions] [role="switch"]')].every((one) => one.disabled)`)).toBe(true);
		expect(await on('p1', 'quotation')).toBe('true');
		await shots(`permissions-test-device-${width}`);
	}, TEST_MS);

	test(`${width}px: no entry without the commands; a list that cannot be read says why, and one can be empty`, async () => {
		await visit(width, 'plain');
		await shows('[data-resident-page="plain"]', '最近處理');
		expect(await tab.eval(`!!${at('[data-permissions-toggle]')}`)).toBe(false);
		await shots(`permissions-none-${width}`);
		await browser!.close();
		await visit(width, 'quiet');
		f.write('quiet.plan', { permissions: { sleepMs: 1500, fail: 'x' } });
		await press('[data-permissions-toggle]');
		await shows(PANEL, '讀取中');
		await shows(PANEL, '無法讀取權限：指令執行失敗');
		await shots(`permissions-unreadable-${width}`);
		f.write('quiet.plan', {});
		await press(`${PANEL} .retry`);
		await shows(PANEL, '小美');
		await shots(`permissions-quiet-${width}`);
		f.permit('quiet', []);
		await press('[data-permissions-toggle]');
		await press('[data-permissions-toggle]');
		await shows(PANEL, '沒有可設定的權限');
		await shots(`permissions-empty-${width}`);
		f.permit('quiet', people());
	}, TEST_MS);
}
