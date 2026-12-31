// The global pre-authorization section of the settings dialog, on one built board and the real
// helper: changes saved as they are made, a second tab's refused change, a broken file and a log
// that cannot be written. Headless Chrome over its DevTools protocol; skipped when the host has no Chrome.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { startFixture, uvPython, type Fixture } from '../harness.ts';
import { CHROME, fakeMic, launchChrome, micIconOff, micOf, shot, speak, type Browser, type Tab } from '../browser.ts';

const SECTION = `document.querySelector('dialog section[aria-label="預先授權（全域）"]')`;
const FILE_TEXT = `# my notes
[actions.push]
allow = true
branches = ["dev"]
source = "D-1"

[advisor]
may_settle = ["先有的一條"]
`;
const button = (scope: string, label: string) => `[...${scope}.querySelectorAll('button')].find((b) => b.innerText.trim().endsWith(${JSON.stringify(label)}))`;
const group = (label: string) => `${SECTION}.querySelector('[role="group"][aria-label="${label}"]')`;
const pressed = (name: string, value: string) => `${group(name)}.querySelector('button.${value}').getAttribute('aria-pressed') === 'true'`;
const alertText = `[...${SECTION}.querySelectorAll('[role="alert"]')].map((a) => a.innerText).join(' ')`;
const SAVED = `${SECTION}.querySelector('[role="status"]')?.innerText === '已儲存'`;
const type = (selector: string, text: string) => `(() => { const box = ${SECTION}.querySelector(${JSON.stringify(selector)}); box.focus(); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input', { bubbles: true })); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`;

let fixture: Fixture;
let cookie: string;
let config: string;
let file: string;
const browsers: Browser[] = [];

beforeAll(async () => {
	if (!CHROME) return;
	config = mkdtempSync(join(tmpdir(), 'lat-board-preauth-'));
	file = join(config, 'lat/preauth.toml');
	mkdirSync(join(config, 'lat'));
	fixture = await startFixture({ env: { XDG_CONFIG_HOME: config } });
	fixture.setHelper({ output: { controllers: [] }, realPreauth: uvPython() });
	cookie = await fixture.login('preauth-settings-page');
}, 30_000);

afterEach(async () => {
	for (const browser of browsers.splice(0)) await browser.close();
});

afterAll(async () => {
	for (const browser of browsers.splice(0)) await browser.close();
	if (fixture) chmodSync(join(fixture.dir, 'board-state'), 0o700);
	await fixture?.cleanup();
	if (config) rmSync(config, { recursive: true, force: true });
});

/** A new Chrome, logged in, with the settings dialog open and the section loaded. */
async function browse({ voice = false } = {}): Promise<Tab> {
	const browser = await launchChrome({ scripts: voice ? [`localStorage.setItem('lat-board-voice', '1')`] : [] });
	browsers.push(browser);
	const tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Page.navigate', { url: fixture.url });
	// A click before the page is ready does nothing, so it clicks until the dialog is open.
	await tab.until(
		`document.querySelector('dialog[aria-labelledby="settings-title"]')?.open || void [...document.querySelectorAll('[aria-label="設定"]')].find((b) => b.offsetParent !== null)?.click()`,
		'the settings dialog'
	);
	await tab.pointerClick('#settings-tab-automation');
	return tab;
}
const loaded = (tab: Tab) => tab.until(`!!${group('推送')}`, 'the loaded form');

test.skipIf(!CHROME)('each change saves at once, one after another; only the offered settings are there', async () => {
	writeFileSync(file, FILE_TEXT);
	const tab = await browse();
	await loaded(tab);
	expect(await tab.eval(`[...${SECTION}.querySelectorAll('h4')].map((h) => h.innerText)`)).toEqual([
		'花費上限（US$）', '合併', '推送', '部署測試版', '部署預覽版', '部署正式版', '更新主機技能', '外觀修改', '參謀可自行定案', '參謀仍要問'
	]);
	expect(await tab.eval<string>(`${SECTION}.innerText`)).not.toMatch(/target|測試環境|改驗收|開新票|花錢|刪資料|沿用全域/);
	expect(await tab.eval(`!!${button(SECTION, '儲存')}`)).toBe(false);
	// The five branch actions stand together, said to be for projects without a branch table (#1154).
	expect(await tab.eval(`[...${SECTION}.querySelectorAll('.old h4')].map((h) => h.innerText)`)).toEqual(['合併', '推送', '部署測試版', '部署預覽版', '部署正式版']);
	expect(await tab.eval(`${SECTION}.querySelector('.old [data-legacy]').innerText`)).toBe('以下五項僅適用尚未改用分支部署表的專案。');
	await shot(tab, 'preauth-settings-desktop', { box: '.old' });
	await shot(tab, 'preauth-settings-phone', { phone: true, box: '.old', back: { width: 1280, height: 900 } });
	// An unset global reads as 要問, and pressing it writes nothing.
	expect(await tab.eval(pressed('合併', 'ask'))).toBe(true);
	await tab.eval(`${group('合併')}.querySelector('button.ask').click()`);
	await Bun.sleep(200);
	expect(await tab.eval(`${SECTION}.querySelector('[role="status"]')`)).toBeNull();
	expect(readFileSync(file, 'utf8')).toBe(FILE_TEXT);

	// Quick changes in a row: none refuses another.
	await tab.eval(`${group('推送')}.querySelector('button.ask').click(); ${group('合併')}.querySelector('button.allow').click()`);
	await tab.until(SAVED, 'the saved mark');
	await tab.until(pressed('合併', 'allow'), 'the second change');
	await tab.eval(type(`input[aria-label="新增合併分支"]`, 'rel'));
	await tab.until(`[...${group('合併分支')}.querySelectorAll('.chip')].length === 1`, 'the chip');
	await tab.eval(`${button(SECTION, '新增可自行定案')}.click()`);
	await tab.until(`document.activeElement?.getAttribute('aria-label') === '可自行定案第 2 條'`, 'the new row, focused');
	// Voice input is off on this browser: no mic beside the rule.
	expect(await tab.eval(`!${micOf('textarea[aria-label="可自行定案第 2 條"]')}`)).toBe(true);
	await shot(tab, 'preauth-rule-voice-off', { phone: true, box: 'textarea[aria-label="可自行定案第 2 條"]' });
	await tab.eval(type('textarea[aria-label="可自行定案第 2 條"]', '新的一條'));
	await tab.until(`!!${SECTION}.querySelector('textarea[aria-label="可自行定案第 2 條"]')`, 'the row');
	const saved = async () => readFileSync(file, 'utf8');
	for (let i = 0; i < 50 && !(await saved()).includes('新的一條'); i++) await Bun.sleep(100);
	const text = await saved();
	expect(text).toContain('# my notes\n[actions.push]\nallow = false\nbranches = ["dev"]\nsource = "board:');
	expect(text).toContain('[actions.merge]\nallow = true');
	expect(text).toContain('branches = ["rel"]');
	expect(text).toContain('"新的一條"');
	expect(await tab.eval(alertText)).toBe('');
}, 60_000);

test.skipIf(!CHROME)('外觀修改 saves to [actions.appearance] and reads back after a reload', async () => {
	writeFileSync(file, FILE_TEXT);
	const tab = await browse();
	await loaded(tab);
	expect(await tab.eval(pressed('外觀修改', 'ask'))).toBe(true);
	await tab.eval(`${group('外觀修改')}.querySelector('button.allow').click()`);
	await tab.until(SAVED, 'the saved mark');
	expect(readFileSync(file, 'utf8')).toMatch(/\[actions\.appearance\]\nallow = true\nsource = "board:/);
	const again = await browse();
	await loaded(again);
	expect(await again.eval(pressed('外觀修改', 'allow'))).toBe(true);
	await again.eval(`${group('外觀修改')}.querySelector('button.ask').click()`);
	await again.until(SAVED, 'the saved mark');
	expect(readFileSync(file, 'utf8')).toMatch(/\[actions\.appearance\]\nallow = false\n/);
	expect(await again.eval(alertText)).toBe('');
}, 60_000);

test.skipIf(!CHROME)('with voice input on, each rule has a mic that puts what was said at the cursor, saved like typing', async () => {
	writeFileSync(file, FILE_TEXT);
	const tab = await browse({ voice: true });
	await loaded(tab);
	const box = 'textarea[aria-label="可自行定案第 1 條"]';
	await tab.until(`${SECTION}.querySelector('${box}')?.value === '先有的一條'`, 'the rule');
	await tab.eval(fakeMic('還有'));
	expect(await tab.eval<number>(micIconOff(box))).toBeLessThanOrEqual(1);
	await tab.eval(`(() => { const box = document.querySelector('${box}'); box.focus(); box.setSelectionRange(2, 2); })()`);
	await speak(tab, box);
	await tab.until(`document.querySelector('${box}').value === '先有還有的一條'`, 'the speech at the cursor');
	await shot(tab, 'preauth-rule-voice-on', { phone: true, box });
	await tab.until(`document.activeElement === document.querySelector('${box}')`, 'the focus back in the box');
	// Enter saves, as leaving the box does (a headless page that has no focus sends no blur).
	await tab.eval(`document.querySelector('${box}').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
	for (let i = 0; i < 50 && !readFileSync(file, 'utf8').includes('先有還有的一條'); i++) await Bun.sleep(100);
	expect(readFileSync(file, 'utf8')).toContain('"先有還有的一條"');
	expect(await tab.eval(alertText)).toBe('');
}, 60_000);

test.skipIf(!CHROME)('of two tabs that read the same file, the second change is refused and put back; a reload shows the first', async () => {
	writeFileSync(file, FILE_TEXT);
	const [a, b] = [await browse(), await browse()];
	await loaded(a);
	await loaded(b);
	await a.eval(`${group('合併')}.querySelector('button.allow').click()`);
	await a.until(`${SECTION}.querySelector('[role="status"]')?.innerText === '已儲存'`, 'the saved mark');
	const after = readFileSync(file, 'utf8');

	await b.eval(`${group('推送')}.querySelector('button.ask').click()`);
	await b.until(`(${alertText}).includes('重新載入')`, 'the refusal');
	expect(readFileSync(file, 'utf8')).toBe(after);
	await b.until(pressed('推送', 'allow'), 'the control put back');
	await b.eval(`${button(SECTION, '重新載入')}.click()`);
	await b.until(pressed('合併', 'allow'), 'the first tab\'s change');
	expect(await b.eval(alertText)).toBe('');
}, 60_000);

test.skipIf(!CHROME)('a change made while a refused save is on its way does not stay looking saved', async () => {
	writeFileSync(file, FILE_TEXT);
	const tab = await browse();
	await loaded(tab);
	await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/preauth' }] });
	await tab.eval(`${group('合併')}.querySelector('button.allow').click()`);
	for (let i = 0; i < 50 && !tab.paused.length; i++) await Bun.sleep(50);
	expect(tab.paused.length).toBe(1);
	await tab.eval(`${group('推送')}.querySelector('button.ask').click()`);
	const elsewhere = `${FILE_TEXT}\n[actions.deploy-prod]\nallow = false\n`;
	writeFileSync(file, elsewhere);
	await tab.send('Fetch.disable');
	for (const requestId of tab.paused.splice(0)) await tab.send('Fetch.continueRequest', { requestId }).catch(() => {});
	await tab.until(`(${alertText}).includes('重新載入') && ${pressed('合併', 'ask')} && ${pressed('推送', 'allow')}`, 'both changes put back, with the reason');
	expect(readFileSync(file, 'utf8')).toBe(elsewhere);
}, 60_000);

test.skipIf(!CHROME)('a broken file shows its error and nothing can be changed', async () => {
	const broken = `${FILE_TEXT}surprise = 1\n`;
	writeFileSync(file, broken);
	const tab = await browse();
	await tab.until(`(${alertText}).includes('surprise')`, 'the error');
	expect(await tab.eval(alertText)).toContain('所有查詢都會要問');
	expect(await tab.eval(`!!${group('推送')}`)).toBe(false);
	expect(readFileSync(file, 'utf8')).toBe(broken);
}, 60_000);

test.skipIf(!CHROME)('when the log cannot be written the page says so, the control and the file are back as they were', async () => {
	writeFileSync(file, FILE_TEXT);
	const tab = await browse();
	await loaded(tab);
	// A save just before, whose mark is still up, must not read as this failure's result.
	await tab.eval(`${group('合併')}.querySelector('button.allow').click()`);
	await tab.until(SAVED, 'the saved mark');
	const before = readFileSync(file, 'utf8');
	chmodSync(join(fixture.dir, 'board-state'), 0o500);
	try {
		await tab.eval(`${group('推送')}.querySelector('button.ask').click()`);
		await tab.until(`(${alertText}).includes('設定已還原')`, 'the failure');
	} finally {
		chmodSync(join(fixture.dir, 'board-state'), 0o700);
	}
	expect(readFileSync(file, 'utf8')).toBe(before);
	expect(await tab.eval(pressed('推送', 'allow'))).toBe(true);
	expect(await tab.eval(`${SECTION}.querySelector('[role="status"]')`)).toBeNull();
}, 60_000);
