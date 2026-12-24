// The settings dialog's 模型 category (ouob-tw/LoopAgentTeams-work#1079) in a real browser, on the built
// board with the real `model_config.py` and fake clients: a change stays after a reload and a restart
// and the next dispatch uses it; every row says whether it is the default; each refusal says its own
// reason and puts the row back; a row being checked is held and nothing moves; a broken file is told
// where and saves nothing; a test device only looks. At 375px and 1280px nothing is cut, text is 16px
// or more and what can be tapped 44px. With LAT_BOARD_SHOTS set, each state is a frame, light and dark.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fakeModelClients, jsonLines, MODEL_CONFIG, runCli, setModels, startFixture, uvPython, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';

const LONG = 'claude-opus-9-preview-with-a-long-name-20270101-extended';
const PANEL = '#settings-panel-models';
const row = (item: string) => `[data-model-item="${item}"]`;

let clients: string;
let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

beforeAll(async () => {
	clients = mkdtempSync(join(tmpdir(), 'lat-board-model-page-'));
	fixture = await startFixture({ env: fakeModelClients(clients) });
	cookie = await fixture.login();
}, 30_000);
beforeEach(() => {
	setModels(fixture, null);
	for (const name of ['go', 'model-trials.jsonl']) rmSync(join(clients, name), { force: true });
});
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});
afterAll(async () => {
	await fixture?.cleanup();
	if (clients) rmSync(clients, { recursive: true, force: true });
});

const file = () => join(fixture.dir, 'home/.config/lat/models.toml');
const text = () => readFileSync(file(), 'utf8');
const trials = () => jsonLines(join(clients, 'model-trials.jsonl')).map(({ model }) => model);

async function visit(width: number, as = cookie) {
	browser = await launchChrome();
	tab = browser.tab;
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 600 ? 812 : 900, deviceScaleFactor: 1, mobile: width < 600 });
	const [name, value] = as.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await open();
}
async function open(ready = `!!document.querySelector('${PANEL} [data-routes]')`) {
	await tab.navigate(`${fixture.url}/`);
	await tab.boardStarted();
	await tab.eval(`[...document.querySelectorAll('[aria-label="設定"]')].find((b) => b.offsetParent !== null).click()`);
	await tab.eval(`document.querySelector('#settings-tab-models').click()`);
	await tab.until(ready, 'the model settings');
}
/** What a row shows: its model, its mark, and which of its buttons there are. */
const shown = (item: string) =>
	tab.eval<{ model: string; mark: string; buttons: string[] }>(`(() => {
		const row = document.querySelector('${row(item)}');
		return { model: (row.querySelector('.value') ?? row.querySelector('textarea')).textContent, mark: row.querySelector('.mark').textContent.trim(), buttons: ['save', 'cancel', 'restore'].filter((name) => row.querySelector('[data-' + name + ']')) };
	})()`);
const pick = (item: string, model: string) =>
	tab.eval(`(() => { const select = document.querySelector('${row(item)} select'); select.value = ${JSON.stringify(model)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
async function type(item: string, model: string) {
	await pick(item, 'other name');
	await tab.until(`document.activeElement === document.querySelector('${row(item)} textarea')`, 'the text box');
	await tab.send('Input.insertText', { text: model });
}
async function press(item: string, button: 'save' | 'cancel' | 'restore') {
	const at = `${row(item)} [data-${button}]`;
	await tab.until(`document.querySelector('${at}')?.disabled === false`, `${button} of ${item}`);
	await tab.eval(`document.querySelector('${at}').scrollIntoView({ block: 'center' })`);
	await tab.pointerClick(at);
}
const settled = (item: string) => tab.until(`document.querySelector('${row(item)}').getAttribute('aria-busy') === 'false'`, `${item} to be done`, 20_000);
const problem = (item: string) => tab.eval<string>(`document.querySelector('${row(item)} .problem > p')?.innerText ?? ''`);

/** Anything cut off, too small or wider than its place. */
const LAYOUT = `(() => {
	const panel = document.querySelector('${PANEL}');
	const found = [];
	const box = panel.parentElement;
	if (document.documentElement.scrollWidth > innerWidth || box.scrollWidth > box.clientWidth) found.push('scrolls sideways');
	const inside = box.getBoundingClientRect();
	for (const el of panel.querySelectorAll('*')) {
		if (!el.checkVisibility() || el.matches('.spoken, option, select') || el.closest('svg')) continue;
		const named = (el.className?.baseVal ?? el.className) + ' ' + el.textContent.trim().slice(0, 30);
		const r = el.getBoundingClientRect();
		if (r.width && (r.left < inside.left - 0.5 || r.right > inside.right + 0.5)) found.push('outside: ' + named);
		if (el.clientWidth && el.scrollWidth > el.clientWidth + 1) found.push('cut: ' + named);
		if ([...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim()) && parseFloat(getComputedStyle(el).fontSize) < 16) found.push('small text: ' + named);
	}
	for (const el of panel.querySelectorAll('button, select, textarea, summary')) {
		const r = el.getBoundingClientRect();
		if (el.checkVisibility() && (r.height < 43.9 || r.width < 43.9)) found.push('small to tap: ' + (el.getAttribute('aria-label') ?? el.textContent.trim().slice(0, 20)) + ' ' + r.width + 'x' + r.height);
	}
	return found;
})()`;
async function frames(name: string, at?: string) {
	await tab.eval(at ? `document.querySelector('${at}').scrollIntoView({ block: 'center' })` : `document.querySelector('${PANEL}').parentElement.scrollTop = 0`);
	expect([name, await tab.eval(LAYOUT)]).toEqual([name, []]);
	for (const theme of ['light', 'dark']) {
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
		await shot(tab, `${name}-${theme}`);
	}
}

for (const width of [375, 1280]) {
	test.skipIf(!CHROME)(`${width}px: a changed alias stays, the next dispatch uses it, and it can be put back`, async () => {
		await visit(width);
		const marks = () => tab.eval<string[]>(`[...document.querySelectorAll('${PANEL} [data-model-item] .mark')].map((mark) => mark.textContent.trim())`);
		expect(new Set(await marks())).toEqual(new Set(['預設']));
		expect((await marks()).length).toBe(15);
		expect(await shown('models.opus')).toEqual({ model: 'claude-opus-5-6', mark: '預設', buttons: [] });
		await frames(`${width}-1-defaults`);
		await tab.eval(`document.querySelector('${PANEL} [data-routes]').scrollIntoView()`);
		await frames(`${width}-1-orders`, `[data-route="backend-complex"]`);

		// The arrows open the menu; they never pick from a closed one.
		await tab.eval(`document.querySelector('${row('models.opus')} select').focus()`);
		for (const type of ['keyDown', 'keyUp']) await tab.send('Input.dispatchKeyEvent', { type, key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
		expect(await tab.eval(`document.querySelector('${row('models.opus')} select').matches(':open')`)).toBe(true);
		expect(await shown('models.opus')).toEqual({ model: 'claude-opus-5-6', mark: '預設', buttons: [] });
		for (const type of ['keyDown', 'keyUp']) await tab.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });

		// Dropped before saving: nothing was sent.
		await pick('models.opus', 'claude-sonnet-5-6');
		expect((await shown('models.opus')).buttons).toEqual(['save', 'cancel']);
		await frames(`${width}-2-picked`, row('models.opus'));
		await press('models.opus', 'cancel');
		expect((await shown('models.opus')).model).toBe('claude-opus-5-6');

		await type('models.opus', LONG);
		await frames(`${width}-2-typed`, row('models.opus'));
		await press('models.opus', 'save');
		await tab.until(`document.querySelector('${row('models.opus')} .mark').textContent.includes('已改過')`, 'it saved', 20_000);
		await settled('models.opus');
		expect(trials()).toEqual([LONG]);
		expect(text()).toBe(`[models]\nopus = "${LONG}"\n`);
		await frames(`${width}-3-changed`, row('models.opus'));

		await fixture.stop();
		await fixture.start();
		await open();
		expect(await shown('models.opus')).toEqual({ model: LONG, mark: '已改過', buttons: ['restore'] });
		expect((await marks()).filter((mark) => mark !== '預設')).toEqual(['已改過']);
		const home = join(fixture.dir, 'home');
		const plan = await runCli(uvPython(), [join(dirname(MODEL_CONFIG), 'spawn.py'), 'plan', 'security'], { env: { PATH: process.env.PATH, HOME: home } });
		expect(JSON.parse(plan.stdout.trim().split('\n').at(-1)!)[0]).toEqual([LONG, 'high']);

		await press('models.opus', 'restore');
		await tab.until(`document.querySelector('${row('models.opus')} .mark').textContent.trim() === '預設'`, 'the default back');
		expect(await shown('models.opus')).toEqual({ model: 'claude-opus-5-6', mark: '預設', buttons: [] });
		expect(text()).toBe('[models]\n');

		// A fixed use from its client's own list is not tried; the default picked by hand is the default.
		await pick('uses.ui-copy', 'gemini-4-neon-high');
		await press('uses.ui-copy', 'save');
		await tab.until(`document.querySelector('${row('uses.ui-copy')} .mark').textContent.includes('已改過')`, 'the use saved', 20_000);
		await settled('uses.ui-copy');
		await pick('uses.ui-copy', 'gemini-4-neon-medium');
		await press('uses.ui-copy', 'save');
		await tab.until(`document.querySelector('${row('uses.ui-copy')} .mark').textContent.trim() === '預設'`, 'the default by hand');
		expect(trials()).toEqual([LONG]);
		expect(tab.errors).toEqual([]);
	}, TEST_MS * 2);

	test.skipIf(!CHROME)(`${width}px: a row being checked is held, sent once, and nothing moves; the other rows stay free`, async () => {
		await visit(width);
		await type('models.opus', 'claude-opus-slow');
		const places = () => tab.eval<string>(`JSON.stringify([...document.querySelectorAll('${PANEL} [data-model-item]')].map((li) => [li.offsetTop, li.offsetHeight]))`);
		const before = await places();
		await tab.eval(`(() => { const button = document.querySelector('${row('models.opus')} [data-save]'); button.click(); button.click(); const box = document.querySelector('${row('models.opus')} textarea'); for (let i = 0; i < 3; i++) box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); })()`);
		await tab.until(`document.querySelector('${row('models.opus')} .busy')?.textContent.includes('確認中')`, 'the check shown');
		expect(await places()).toBe(before);
		expect((await shown('models.opus')).buttons).toEqual([]);
		await frames(`${width}-4-checking`, row('models.opus'));
		expect(await tab.eval(`document.querySelector('${row('models.sonnet')} select').disabled`)).toBe(false);
		// Another row saved meanwhile: the one that comes later finds the file changed.
		await pick('models.sol', 'gpt-6.1-sol');
		await press('models.sol', 'save');
		await tab.until(`document.querySelector('${row('models.sol')} .mark').textContent.includes('已改過')`, 'the other row saved', 20_000);
		writeFileSync(join(clients, 'go'), '');
		await settled('models.opus');
		expect(await problem('models.opus')).toBe('✕ claude-opus-slow\n檔案已被改過，已重新讀取，請再改一次。');
		expect((await shown('models.opus')).model).toBe('claude-opus-5-6');
		expect(trials()).toEqual(['claude-opus-slow']);
		expect(text()).toBe('[models]\nsol = "gpt-6.1-sol"\n');
		// Tried again, it now goes through.
		await type('models.opus', 'claude-opus-slow');
		await press('models.opus', 'save');
		await tab.until(`document.querySelector('${row('models.opus')} .mark').textContent.includes('已改過')`, 'it saved', 20_000);
		expect(await problem('models.opus')).toBe('');
	}, TEST_MS * 2);

	test.skipIf(!CHROME)(`${width}px: each refusal says its own reason, and the row is back as it was`, async () => {
		const FILE = '# mine\n[models]\nopus = "claude-opus-8"\n';
		setModels(fixture, FILE);
		await visit(width);
		const refused = async (item: string, model: string, frame?: string) => {
			const was = await shown(item);
			await type(item, model);
			await press(item, 'save');
			await tab.until(`!!document.querySelector('${row(item)} .problem')`, `${model} refused`, 20_000);
			await settled(item);
			expect(await shown(item)).toEqual(was);
			if (frame) await frames(`${width}-5-${frame}`, row(item));
			return problem(item);
		};
		expect(await refused('models.opus', 'claude-nope', 'not-found')).toBe('✕ claude-nope\n模型不存在，或這個帳號無法使用。');
		expect(await refused('models.opus', 'claude-limit', 'unconfirmed')).toBe('✕ claude-limit\n目前無法確認模型是否存在：額度不足。');
		expect(await refused('models.opus', 'gpt-9-sol')).toBe('✕ gpt-9-sol\n輸入不正確："gpt-9-sol" 是 codex 的模型，這一項只能用 claude 的模型');
		expect(await refused('models.opus', 'opus 9')).toBe('✕ opus 9\n輸入不正確："opus 9" 格式錯誤，不是 claude 的模型名稱');
		expect(await refused('models.sol', 'gpt-9-weak', 'effort')).toMatch(/^✕ gpt-9-weak\n輸入不正確：gpt-9-weak 不支援強度 /);
		expect(text()).toBe(FILE);

		// Changed by hand after the page was read: the other edit stays, and the row shows what it says.
		setModels(fixture, FILE.replace('opus-8', 'opus-7'));
		await type('models.opus', 'claude-opus-9');
		await press('models.opus', 'save');
		await tab.until(`!!document.querySelector('${row('models.opus')} .problem')`, 'the conflict');
		await settled('models.opus');
		expect(await problem('models.opus')).toContain('檔案已被改過');
		expect((await shown('models.opus')).model).toBe('claude-opus-7');
		await frames(`${width}-5-conflict`, row('models.opus'));

		// A folder that cannot be written; putting back fails the same way.
		const before = text();
		chmodSync(dirname(file()), 0o555);
		try {
			expect(await refused('models.opus', 'claude-opus-9', 'write')).toBe('✕ claude-opus-9\n存檔失敗，無法寫入設定檔。');
			await press('models.opus', 'restore');
			await tab.until(`document.querySelector('${row('models.opus')} .problem')?.innerText.includes('claude-opus-5-6')`, 'why it was not put back');
			expect((await shown('models.opus')).model).toBe('claude-opus-7');
		} finally {
			chmodSync(dirname(file()), 0o755);
		}
		expect(text()).toBe(before);

		// The board gone: not stuck, and said.
		await tab.send('Network.setBlockedURLs', { urls: ['*/api/model-settings'] });
		expect(await refused('models.opus', 'claude-opus-9')).toBe('✕ claude-opus-9\n沒有收到看板的回應，可能尚未存檔，請稍後重新確認。');
	}, TEST_MS * 2);

	test.skipIf(!CHROME)(`${width}px: a broken file says where and saves nothing until it is fixed`, async () => {
		setModels(fixture, '[models]\nopus = "claude-opus-8"\n');
		await visit(width);
		// Broken after the page was read: a save is refused, and the place is shown.
		setModels(fixture, '[models]\nopus = "claude-opus-8"\nsol = \n');
		await pick('models.opus', 'claude-sonnet-5-6');
		await press('models.opus', 'save');
		const broken = `document.querySelector('${PANEL} [data-broken]')?.innerText ?? ''`;
		await tab.until(`(${broken}).includes('第 3 行語法錯誤')`, 'the line');
		const locked = `[...document.querySelectorAll('${PANEL} [data-model-item] :is(select, button)')].every((control) => control.disabled)`;
		await tab.until(locked, 'every row held');
		await settled('models.opus');
		expect(await problem('models.opus')).toBe('✕ claude-sonnet-5-6\n設定檔有錯，請先修正。');
		expect(await tab.eval(`document.activeElement === document.querySelector('${row('models.opus')} .problem')`)).toBe(true);
		expect(await tab.eval(broken)).toContain('上一份正確的設定');
		expect((await shown('models.opus')).model).toBe('claude-opus-8');
		await frames(`${width}-6-broken-line`);

		setModels(fixture, '[models]\nopus = "gpt-9-sol"\n[uses]\ntranslation = "gpt-9-sol"\n');
		await open();
		expect(await tab.eval(broken)).toContain('第 2 行 [models] opus：');
		expect(await tab.eval(broken)).toContain('第 4 行 [uses] translation：');
		expect(await tab.eval(locked)).toBe(true);
		await frames(`${width}-6-broken-items`);

		setModels(fixture, '[models]\nopus = "claude-opus-7"\n');
		await tab.eval(`document.querySelector('${PANEL} [data-broken] button').click()`);
		await tab.until(`!document.querySelector('${PANEL} [data-broken]') && !document.querySelector('${row('models.opus')} select').disabled`, 'the file read again');
		expect((await shown('models.opus')).model).toBe('claude-opus-7');
		expect(trials()).toEqual([]);
	}, TEST_MS * 2);

	test.skipIf(!CHROME)(`${width}px: the preview board only looks; an environment variable's model and a failed read are said`, async () => {
		const main = fixture;
		fixture = await startFixture({ env: Object.assign(fakeModelClients(clients), { LAT_BOARD_HAIKU_COMMAND: JSON.stringify(['false', '--model', LONG]), LAT_BOARD_PREVIEW: '1' }) });
		try {
			await visit(width, await fixture.login());
			expect(await tab.eval(`document.querySelector('${PANEL} [data-note="preview"]').textContent`)).toContain('請到正式站操作');
			expect(await tab.eval(`[...document.querySelectorAll('${PANEL} [data-model-item] :is(select, button)')].every((control) => control.disabled)`)).toBe(true);
			expect(await tab.eval(`document.querySelector('${row('uses.claude-fallback')}').innerText.replace(/\\s+/g, ' ').trim()`)).toContain(`環境變數 ${LONG} 由 LAT_BOARD_HAIKU_COMMAND 指定`);
			await frames(`${width}-8-preview`);
			await frames(`${width}-8-environment`, row('uses.claude-fallback'));
			await tab.send('Network.setBlockedURLs', { urls: ['*/api/model-settings'] });
			await open(`document.querySelector('${PANEL} [role="alert"]')?.innerText.includes('無法讀取模型設定')`);
			await frames(`${width}-8-unread`);
			await tab.send('Network.setBlockedURLs', { urls: [] });
			await tab.eval(`document.querySelector('${PANEL} [role="alert"] button').click()`);
			await tab.until(`!!document.querySelector('${PANEL} [data-routes]') && !document.querySelector('${PANEL} [role="alert"]')`, 'the settings after 重試');
		} finally {
			await fixture.cleanup();
			fixture = main;
		}
	}, TEST_MS * 2);

	test.skipIf(!CHROME)(`${width}px: a test device only looks`, async () => {
		setModels(fixture, '[models]\nopus = "claude-opus-8"\n[routes.codex]\nbackend = ["sol low"]\n');
		const code = (await fixture.cli('test-login', '--label', 'models', '--url', fixture.url)).stdout.match(/login\/test#(\S+)/)![1];
		const redeemed = await fixture.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
		await visit(width, redeemed.headers.getSetCookie()[0].split(';')[0]);
		await tab.until(`!!document.querySelector('${PANEL} [data-note="test-device"]')`, 'why it is locked');
		expect(await tab.eval(`[...document.querySelectorAll('${PANEL} [data-model-item] :is(select, button)')].every((control) => control.disabled)`)).toBe(true);
		await frames(`${width}-7-view-only`);
		// The orders can still be looked through.
		await tab.eval(`[...document.querySelectorAll('${PANEL} .kinds button')].at(-1).click()`);
		await tab.until(`document.querySelector('[data-route="backend"] .mark').textContent.trim() === '已改過'`, 'the Codex orders');
		expect(await tab.eval(`document.querySelector('[data-route="backend"] ol').innerText.replace(/\\s+/g, ' ').trim()`)).toBe('sol low');
		await frames(`${width}-7-codex-orders`, `[data-route="backend"]`);
		// The largest smallest text still fits.
		await tab.eval(`(() => { for (let i = 0; i < 20; i++) document.querySelector('[aria-label="調大"]').click(); })()`);
		await tab.until(`parseFloat(getComputedStyle(document.querySelector('${PANEL} .name')).fontSize) > 20`, 'the larger text');
		await frames(`${width}-9-largest-text`);
		await frames(`${width}-9-largest-orders`, `[data-route="backend"]`);
	}, TEST_MS);
}
