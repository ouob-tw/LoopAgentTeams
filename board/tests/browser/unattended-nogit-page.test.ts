// Unattended mode for a controller whose folder is not a Git repository (#854), on a built board
// with the real helper and lat-unattended: the options menu shows the mode instead of
// 「讀不到：… is not in a Git repository」 at 1280 and 390 wide, the form turns it on, 修改 makes a
// new version and 關掉 ends it, all written to the folder's own .lat, and the settings dialog
// lists the folder as a project and writes its .lat/preauth.toml. With LAT_BOARD_SHOTS set,
// every look is saved there. Headless Chrome over its DevTools protocol; skipped when the host has
// no Chrome.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sleep, startFixture, uvPython, type Fixture } from '../harness.ts';
import { writeSession } from '../lat-session.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';
import type { HelperController } from '../../src/lib/board/types.ts';

const WIDE = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };

const button = (scope: string, label: string) => `[...document.querySelectorAll(${JSON.stringify(`${scope} button`)})].find((b) => b.innerText.trim() === ${JSON.stringify(label)} && b.offsetParent !== null)`;
const DIALOG = 'dialog[aria-labelledby="settings-title"]';
const OPEN_SETTINGS = `document.querySelector('${DIALOG}').open || [...document.querySelectorAll('[aria-label="設定"]')].find((b) => b.offsetParent !== null).click()`;
const PROJECT = `${DIALOG} [data-project="alpha"]`;
const PROJECT_PRESSED = `document.querySelector('${PROJECT} button[aria-pressed="true"]')?.innerText`;
const CARD = '.detail .profile .unattended';
const BADGE = `(document.querySelector('${CARD} .badge')?.innerText ?? '')`;
const MARK = `(document.querySelector('[data-controller="luna"] .unattended')?.innerText ?? '')`;
const OPTIONS = `document.querySelector('.cmd button[aria-label="選項"]')`;
const MENU = '.cmd .popup [aria-label="無人模式"]';
const MENU_TEXT = `(document.querySelector('${MENU}')?.innerText ?? '')`;
const DRAWER = '[aria-labelledby="unattended-form-title"]';
const NO_SIDEWAYS = `document.scrollingElement.scrollWidth <= innerWidth`;
const TAPPABLE = ['button', 'label', 'input:not([type="checkbox"])', 'textarea'];
const SMALL = (scope: string) =>
	`(() => { const shown = [...document.querySelectorAll(${JSON.stringify(TAPPABLE.map((kind) => `${scope} ${kind}`).join())})].filter((b) => b.offsetParent !== null); return shown.length ? shown.filter((b) => b.getBoundingClientRect().height < 44).map((b) => (b.innerText || b.tagName + ':' + b.type).trim() + ' ' + b.getBoundingClientRect().height) : ['nothing to tap']; })()`;
const type = (selector: string, value: string) =>
	`(() => { const box = document.querySelector(${JSON.stringify(selector)}); box.value = ${JSON.stringify(value)}; box.dispatchEvent(new Event('input', { bubbles: true })); })()`;

let fixture: Fixture;
let cookie: string;
let config: string;
let luna: HelperController;
let grantFile: string;
const browsers: Browser[] = [];

beforeAll(async () => {
	if (!CHROME) return;
	config = mkdtempSync(join(tmpdir(), 'lat-board-unattended-nogit-'));
	fixture = await startFixture({ env: { XDG_CONFIG_HOME: config } });
	luna = fixture.bound('alpha', 'luna');
	// No `git init`: the controller's folder keeps its own .lat, as lat-session does there. It has
	// the empty `.git` folder Git cannot read that lat-session activation needs (as /home/swy/workspace).
	mkdirSync(join(luna.workspace, '.git'), { recursive: true });
	writeSession(fixture, { sessionId: luna.session_id, workspace: luna.workspace, agent: 'luna' });
	grantFile = join(luna.workspace, `.lat/v2/unattended/${luna.session_id}-r1.json`);
	fixture.setHelper({ output: { controllers: [luna] }, realUnattended: uvPython(), realPreauth: uvPython() });
	cookie = await fixture.login('unattended-nogit');
	await fixture.refresh(cookie);
}, 30_000);

afterAll(async () => {
	for (const browser of browsers) await browser.close();
	await fixture?.cleanup();
	if (config) rmSync(config, { recursive: true, force: true });
});

async function browse(size = WIDE): Promise<Tab> {
	const browser = await launchChrome();
	browsers.push(browser);
	const tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', size);
	await tab.send('Page.navigate', { url: `${fixture.url}/?controller=${luna.session_id}` });
	await tab.until(`document.querySelector('.detail .profile h2')?.innerText === 'alpha'`, 'the controller page');
	return tab;
}

/** Open the options menu until its 無人模式 part shows the mode (not an error). */
const openMenu = (tab: Tab) => tab.until(`${MENU_TEXT}.includes('現在：') || (!document.querySelector('${MENU}') && ${OPTIONS}?.click(), false)`, 'the mode in the menu');

test.skipIf(!CHROME)('the menu shows the mode, and the form turns it on, edits it and turns it off in the folder’s own .lat', async () => {
	const a = await browse();
	await openMenu(a);
	expect(await a.eval<string>(MENU_TEXT)).toContain('現在：人工確認（來自這個主控）');
	expect(await a.eval<string>(MENU_TEXT)).not.toContain('讀不到');
	expect(await a.eval<string>('document.body.innerText')).not.toContain('not in a Git repository');
	await shot(a, '1280-nogit-menu');
	expect(await a.eval(SMALL(MENU))).toEqual([]);

	await a.eval(`${button(MENU, '開啟無人模式…')}.click()`);
	await a.until(`!!document.querySelector('${DRAWER} input[type="text"]')`, 'the drawer');
	await a.eval(type(`${DRAWER} input[type="text"]`, '#854 無人模式在非 Git 資料夾也能用'));
	await a.eval(type(`${DRAWER} textarea`, '看板選單顯示目前模式\n測試全過'));
	await sleep(400);
	await shot(a, '1280-nogit-drawer');
	await a.eval(`${button(DRAWER, '確認開啟')}.click()`);
	await a.until(`!document.querySelector('${DRAWER}') && ${MARK} === '無人' && ${BADGE} === '無人模式（來自這個主控）'`, 'the mark and badge');
	expect(JSON.parse(readFileSync(grantFile, 'utf8')).versions[0]).toMatchObject({ goal: '#854 無人模式在非 Git 資料夾也能用', source: 'board-form' });
	await shot(a, '1280-nogit-on');

	await a.until(`!!document.querySelector('${CARD} .details') || (document.querySelector('${CARD} .summary').click(), false)`, 'the details');
	// The new version is pushed before the save's own answer is in; until then the card says 更新中.
	await a.until(`(${button(CARD, '修改')} ?? { disabled: true }).disabled === false`, 'the card to take the next change');
	await a.eval(`${button(CARD, '修改')}.click()`);
	await a.until(`document.querySelector('${DRAWER} textarea')?.value === '看板選單顯示目前模式\\n測試全過'`, 'the form with the version in effect');
	await a.eval(type(`${DRAWER} textarea`, '看板選單顯示目前模式'));
	await a.eval(`${button(DRAWER, '送出修改')}.click()`);
	await a.until(`document.querySelector('${CARD} .summary')?.innerText.includes('條件 1 條')`, 'the new version on the card');
	expect(JSON.parse(readFileSync(grantFile, 'utf8')).versions.map((version: { source: string }) => version.source)).toEqual(['board-form', 'user-edit']);

	await a.until(`(${button(CARD, '關掉')} ?? { disabled: true }).disabled === false`, 'the card to take the next change');
	await a.eval(`${button(CARD, '關掉')}.click()`);
	await a.until(`${MARK} === '' && ${BADGE} === ''`, 'manual again');
	expect(JSON.parse(readFileSync(grantFile, 'utf8')).versions.at(-1).end_reason).toBe('off');
	await openMenu(a);
	expect(await a.eval<string>(MENU_TEXT)).toContain('現在：人工確認');
	await shot(a, '1280-nogit-off-menu');
	await a.eval(`${OPTIONS}.click()`);
}, 60_000);

test.skipIf(!CHROME)('the settings dialog lists the folder as a project and writes its .lat/preauth.toml', async () => {
	const a = browsers[0].tab;
	await a.until(`(${OPEN_SETTINGS}, document.querySelector('${DIALOG}').open)`, 'the settings dialog');
	await a.pointerClick('#settings-tab-automation');
	await a.until(`${PROJECT_PRESSED} === '跟全局'`, 'the folder listed as a project');
	await shot(a, '1280-nogit-settings');
	await a.eval(`${button(PROJECT, '人工確認')}.click()`);
	const file = join(luna.workspace, '.lat/preauth.toml');
	for (let i = 0; i < 50 && !(existsSync(file) && readFileSync(file, 'utf8').includes('mode = "manual"')); i++) await sleep(100);
	expect(readFileSync(file, 'utf8')).toContain('mode = "manual"');
	await a.until(`${PROJECT_PRESSED} === '人工確認'`, 'the project setting read back');
	await a.eval(`document.querySelector('${DIALOG}').close()`);
}, 30_000);

test.skipIf(!CHROME)('at 390 wide the menu shows the mode, fits and has nothing too small to tap', async () => {
	const c = await browse(PHONE);
	await openMenu(c);
	expect(await c.eval<string>(MENU_TEXT)).not.toContain('讀不到');
	expect(await c.eval(NO_SIDEWAYS)).toBe(true);
	const menu = await c.eval<{ left: number; right: number }>(`(() => { const r = document.querySelector('.cmd .popup').getBoundingClientRect(); return { left: r.left, right: r.right }; })()`);
	expect(menu.left).toBeGreaterThanOrEqual(0);
	expect(menu.right).toBeLessThanOrEqual(390);
	await shot(c, '390-nogit-menu');
	expect(await c.eval(SMALL(MENU))).toEqual([]);
}, 30_000);
