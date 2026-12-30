// Unattended mode in two real browsers on one built board, the real helper and lat-unattended: the
// settings dialog's global and project settings, the options menu's 無人模式 part, the form drawer
// (prefilled with the default template; cancel writes nothing, a blank goal or condition cannot be
// sent, 確認開啟 grants), the status card's badge,
// goal line, details and 修改, the roster's 無人 mark, and 關掉, each reaching the other browser
// without a reload within a few seconds (PAGES_MS); 更新中 on the card and the roster while a write is under way,
// taken off with the mode kept when it is refused. At 1280 and 390 wide nothing scrolls sideways and every button, checkbox row and
// box to type in is at least 44px high. With LAT_BOARD_SHOTS set, every look is saved there. Headless Chrome over its DevTools
// protocol; skipped when the host has no Chrome.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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
const GLOBAL = `${DIALOG} div[role="group"][aria-label="新主控一開始的模式"]`;
const GLOBAL_PRESSED = `[...document.querySelectorAll('${GLOBAL} button[aria-pressed="true"]')].map((b) => b.innerText).join()`;
const project = (name: string) => `${DIALOG} [data-project="${name}"]`;
const PROJECT_PRESSED = (name: string) => `document.querySelector('${project(name)} button[aria-pressed="true"]')?.innerText`;
const CARD = '.detail .profile .unattended';
const BADGE = `(document.querySelector('${CARD} .badge')?.innerText ?? '')`;
const MARK = `(document.querySelector('[data-controller="luna"] .unattended')?.innerText ?? '')`;
const MENU = '.cmd .popup [aria-label="無人模式"]';
const DRAWER = '[aria-labelledby="unattended-form-title"]';
const NO_SIDEWAYS = `document.scrollingElement.scrollWidth <= innerWidth`;
/** From a tap to the new mode on both pages. #688 asks for 2 seconds on the live board; here the path
 *  also runs the real helper twice (the write, then the one-controller read), each a Python start
 *  behind the Node stand-in: about 1.3 s of the 2 s on an idle host, and 2.2–3.1 s end to end in
 *  first runs of the full suite (#808) that took 0.6 s alone. tests/server/unattended.test.ts holds
 *  that a grant is pushed by the write and not by the next full read (that read held back 6 s); no
 *  test holds #688's 2 s from a tap to both pages for create, edit and off. This limit only catches a
 *  page that waits far longer; every time is logged, so a slower path shows in the timing lines. */
const PAGES_MS = 4_000;
/** Wall-clock time in a page, the same clock in every page of this host. The time a change takes to
 *  show is measured with it, inside the pages: from the tap to the moment the page's own DOM showed
 *  the change, not to when this test's polling and DevTools round trips noticed it. */
const EPOCH = `(performance.timeOrigin + performance.now())`;
/** In `tab`, note the moment `condition` first holds (read it with `shownAt`): looked at after every
 *  change of the page's DOM, and on every frame for what only a style change shows. A new watch ends
 *  the older ones of that page, so an older condition that is still true cannot note a later change. */
const watchFor = (tab: Tab, condition: string) =>
	tab.eval(`(() => {
		const id = (window.__watchId = (window.__watchId ?? 0) + 1);
		window.__shownAt = null;
		const watching = () => window.__watchId === id && window.__shownAt === null;
		const check = () => { if (watching() && (${condition})) window.__shownAt = ${EPOCH}; if (!watching()) stop.disconnect(); };
		const stop = new MutationObserver(check);
		stop.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
		const frame = () => { check(); if (watching()) requestAnimationFrame(frame); };
		frame();
	})()`);
/** The moment the watched change showed in `tab`; a change that was never seen fails the test. */
const shownAt = async (tab: Tab) => {
	const at = await tab.eval<number | null>(`window.__shownAt`);
	expect(at).not.toBeNull();
	return at!;
};
/** Press the button in `tab`; the moment of the press in the page. */
const pressAt = (tab: Tab, element: string) => tab.eval<number>(`(() => { const at = ${EPOCH}; ${element}.click(); return at; })()`);
/** What can be tapped under `scope` (buttons, labels, boxes to type in) less than a finger (44px)
 *  high, by what it says and its height; `nothing to tap` when none is shown, so a wrong scope cannot pass. */
const TAPPABLE = ['button', 'label', 'input:not([type="checkbox"])', 'textarea'];
const SMALL = (scope: string) =>
	`(() => { const shown = [...document.querySelectorAll(${JSON.stringify(TAPPABLE.map((kind) => `${scope} ${kind}`).join())})].filter((b) => b.offsetParent !== null); return shown.length ? shown.filter((b) => b.getBoundingClientRect().height < 44).map((b) => (b.innerText || b.tagName + ':' + b.type).trim() + ' ' + b.getBoundingClientRect().height) : ['nothing to tap']; })()`;

let fixture: Fixture;
let cookie: string;
let config: string;
let luna: HelperController;
let grantFile: string;
const browsers: Browser[] = [];

beforeAll(async () => {
	if (!CHROME) return;
	config = mkdtempSync(join(tmpdir(), 'lat-board-unattended-page-'));
	fixture = await startFixture({ env: { XDG_CONFIG_HOME: config } });
	luna = fixture.bound('alpha', 'luna');
	spawnSync('git', ['init', '-q', '-b', 'dev', luna.workspace]);
	writeSession(fixture, { sessionId: luna.session_id, workspace: luna.workspace, agent: 'luna' });
	grantFile = join(luna.workspace, `.lat/v2/unattended/${luna.session_id}-r1.json`);
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${luna.session_id}.jsonl`), JSON.stringify({ kind: 'user', time: null, text: '#577 的按鈕字改成「儲存」，#578 修錯字。我先睡了，明早 07:30 前做完。' }) + '\n');
	fixture.setHelper({ output: { controllers: [luna] }, realUnattended: uvPython(), realPreauth: uvPython() });
	cookie = await fixture.login('unattended-page');
	await fixture.refresh(cookie);
}, 30_000);

afterAll(async () => {
	for (const browser of browsers) await browser.close();
	await fixture?.cleanup();
	if (config) rmSync(config, { recursive: true, force: true });
});

/** A new Chrome with a profile of its own, logged in, on the controller's page. */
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

const save = (tab: Tab, name: string) => shot(tab, name);
/** Open the settings dialog, once the page has taken over its buttons. */
const openSettings = async (tab: Tab) => {
	await tab.until(`(${OPEN_SETTINGS}, document.querySelector('${DIALOG}').open)`, 'the settings dialog');
	await tab.pointerClick('#settings-tab-automation');
};

test.skipIf(!CHROME)('the settings dialog sets the global mode, delegations, time limit and each project, on every open page', async () => {
	const a = await browse();
	const b = await browse();
	await openSettings(a);
	await a.until(`${GLOBAL_PRESSED} === '人工確認'`, 'the global mode read');
	expect(await a.eval(PROJECT_PRESSED('alpha'))).toBe('跟全局');
	await openSettings(b);
	await b.until(`${GLOBAL_PRESSED} === '人工確認'`, 'the global mode in the other browser');
	await save(a, '1280-settings-manual');
	expect(await a.eval(SMALL(`${DIALOG} .unattended`))).toEqual([]);

	await a.eval(`${button(GLOBAL, '無人模式')}.click()`);
	await a.until(`${GLOBAL_PRESSED} === '無人模式'`, 'the global mode saved');
	await b.until(`${GLOBAL_PRESSED} === '無人模式'`, 'the global mode in the other browser, without a reload');
	// The setting alone starts no grant.
	expect(await b.eval<string[]>(`[${MARK}, ${BADGE}]`)).toEqual(['', '']);

	await a.eval(`document.querySelector('${DIALOG} input[type="checkbox"]').click()`);
	await a.eval(`(() => { const box = document.querySelector('${DIALOG} input[aria-label="時間上限（小時）"]'); box.value = '8'; box.dispatchEvent(new Event('input', { bubbles: true })); box.dispatchEvent(new Event('blur')); })()`);
	await a.until(`!document.querySelector('${DIALOG} input[type="checkbox"]').checked`, 'the delegation saved');
	const globalFile = join(config, 'lat/preauth.toml');
	for (let i = 0; i < 50 && !readFileSync(globalFile, 'utf8').includes('max_hours = 8'); i++) await sleep(100);
	expect(readFileSync(globalFile, 'utf8')).toMatch(/mode = "unattended"[\s\S]*ticket_confirmation = false[\s\S]*max_hours = 8/);
	await b.until(`!document.querySelector('${DIALOG} input[type="checkbox"]').checked && document.querySelector('${DIALOG} input[aria-label="時間上限（小時）"]').value === '8'`, 'the other browser');
	await save(a, '1280-settings-unattended');
	await shot(a, '390-settings-unattended', { phone: true, box: `${DIALOG} [aria-label="新主控一開始的模式"]`, back: WIDE });

	// The project's own mode wins over the global one.
	await a.eval(`${button(project('alpha'), '人工確認')}.click()`);
	await b.until(`${PROJECT_PRESSED('alpha')} === '人工確認'`, 'the project in the other browser');
	// After a reload too.
	await b.send('Page.reload');
	await b.until(`document.querySelector('.detail .profile h2')?.innerText === 'alpha'`, 'the page again');
	await openSettings(b);
	await b.until(`${GLOBAL_PRESSED} === '無人模式' && ${PROJECT_PRESSED('alpha')} === '人工確認'`, 'the settings after a reload');
	await a.eval(`${button(project('alpha'), '跟全局')}.click()`);
	await a.eval(`${button(GLOBAL, '人工確認')}.click()`);
	await a.until(`${GLOBAL_PRESSED} === '人工確認' && ${PROJECT_PRESSED('alpha')} === '跟全局'`, 'back to manual');
	for (const tab of [a, b]) await tab.eval(`document.querySelector('${DIALOG}').close()`);
}, 90_000);

test.skipIf(!CHROME)('the options menu opens the prefilled form; cancel writes nothing, a blank goal or condition cannot be sent, 確認開啟 grants', async () => {
	const [a, b] = [browsers[0].tab, browsers[1].tab];
	await a.until(`${MARK} === ''`, 'manual');
	await a.eval(`document.querySelector('.cmd button[aria-label="選項"]').click()`);
	await a.until(`document.querySelector('${MENU}')?.innerText.includes('現在：人工確認（來自這個主控）')`, 'the mode in the menu');
	await save(a, '1280-menu-manual');
	await a.eval(`${button(MENU, '開啟無人模式…')}.click()`);
	await a.until(`!!document.querySelector('${DRAWER}')`, 'the drawer');
	await sleep(90);
	await save(a, '1280-drawer-sliding');
	await sleep(400);
	await save(a, '1280-drawer');
	// From the right edge, the full height.
	const rect = await a.eval<{ right: number; top: number; bottom: number; width: number }>(`(() => { const r = document.querySelector('${DRAWER}').getBoundingClientRect(); return { right: r.right, top: r.top, bottom: r.bottom, width: r.width }; })()`);
	expect(rect).toEqual({ right: 1280, top: 0, bottom: 800, width: 520 });
	expect(await a.eval(SMALL(DRAWER))).toEqual([]);
	expect(await a.eval(`[...document.querySelectorAll('${DRAWER} :is(input[type="text"], textarea)')].map((box) => box.value)`)).toEqual(['完成用戶訊息', '依照用戶說過的話核對需求是否都完成']);
	// Ready to send as it is.
	expect(await a.eval(`${button(DRAWER, '確認開啟')}.disabled`)).toBe(false);
	// The delegations and time limit from the settings: the first one is off there.
	expect(await a.eval(`[...document.querySelectorAll('${DRAWER} fieldset input[type="checkbox"]:not(:disabled)')].map((box) => box.checked).join()`)).toBe('false,true,true');
	expect(await a.eval(`document.querySelector('${DRAWER} input[type="number"]').value`)).toBe('8');
	// The same untouched form on a phone.
	await shot(a, '390-drawer-new', { phone: true, back: WIDE });
	await shot(a, '390-drawer-new-button', { phone: true, box: `${DRAWER} button[type="submit"]`, back: WIDE });

	await a.eval(`${button(DRAWER, '取消')}.click()`);
	await a.until(`!document.querySelector('${DRAWER}')`, 'the drawer closed');
	await sleep(500);
	expect(existsSync(grantFile)).toBe(false);

	await a.eval(`document.querySelector('.cmd button[aria-label="選項"]').click()`);
	await a.eval(`${button(MENU, '開啟無人模式…')}.click()`);
	await a.until(`!!document.querySelector('${DRAWER} input[type="text"]')`, 'the drawer again');
	await a.eval(`(() => { for (const [box, value] of [['input[type="text"]', ' '], ['textarea', '#577、#578 都合併進開發分支\\n測試全過']]) { const node = document.querySelector('${DRAWER} ' + box); node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
	await a.until(`document.querySelector('${DRAWER} button[type="submit"]').disabled`, 'the send button off');
	expect(await a.eval<string>(`document.querySelector('${DRAWER} .why').innerText`)).toContain('還沒寫這一輪的目標');
	await save(a, '1280-drawer-blank-goal');
	await a.eval(`(() => { for (const [box, value] of [['input[type="text"]', '#577'], ['textarea', '']]) { const node = document.querySelector('${DRAWER} ' + box); node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
	await a.until(`document.querySelector('${DRAWER} .why')?.innerText.includes('怎麼算做完')`, 'the blank conditions said');
	expect(await a.eval(`document.querySelector('${DRAWER} button[type="submit"]').disabled`)).toBe(true);
	await a.eval(`(() => { const box = document.querySelector('${DRAWER} textarea'); box.value = '#577、#578 都合併進開發分支\\n測試全過'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
	await a.eval(`(() => { const box = document.querySelector('${DRAWER} input[type="text"]'); box.value = '#577 按鈕字改「儲存」、#578 修錯字'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
	// Refused first: 更新中 in the roster, then manual again, the roster card not moving at any point.
	const manual = await a.eval(ROSTER_PLACES);
	await holdGrants(a, `new Response(JSON.stringify({ reason: '測試用的拒絕' }), { status: 409, headers: { 'content-type': 'application/json' } })`);
	await a.eval(`${button(DRAWER, '確認開啟')}.click()`);
	await a.until(`${UPDATING_ROSTER} === '更新中'`, '更新中 in the roster');
	expect(await a.eval(ROSTER_PLACES)).toEqual(manual);
	await a.until(`${UPDATING_ROSTER} === '' && document.querySelector('${DRAWER}')?.innerText.includes('測試用的拒絕')`, 'the refusal in the form');
	expect(await a.eval(ROSTER_PLACES)).toEqual(manual);
	expect(await a.eval(MARK)).toBe('');
	expect(existsSync(grantFile)).toBe(false);
	await a.eval('window.fetch = window.__send');
	const shownA = `!document.querySelector('${DRAWER}') && ${MARK} === '無人' && ${BADGE} === '無人模式（來自這個主控）'`;
	const shownB = `${MARK} === '無人' && ${BADGE} === '無人模式（來自這個主控）'`;
	await Promise.all([watchFor(a, shownA), watchFor(b, shownB)]);
	const sentAt = await pressAt(a, button(DRAWER, '確認開啟'));
	await Promise.all([a.until(shownA, 'the mark and badge'), b.until(shownB, 'the mark and badge in the other browser')]);
	// Both pages show it soon after the tap (#688), the time logged.
	const took = Math.max(await shownAt(a), await shownAt(b)) - sentAt;
	console.log(`timing: 確認開啟 → both pages ${Math.round(took)} ms`);
	expect(took).toBeGreaterThan(0);
	expect(took).toBeLessThan(PAGES_MS);
	expect(JSON.parse(readFileSync(grantFile, 'utf8')).versions[0]).toMatchObject({ goal: '#577 按鈕字改「儲存」、#578 修錯字', source: 'board-form' });
	expect(await a.eval<string>(`document.querySelector('${CARD} .summary').innerText`)).toContain('條件 2 條');
	await save(a, '1280-card-collapsed');
	expect(await a.eval(SMALL(CARD))).toEqual([]);
}, 60_000);

test.skipIf(!CHROME)('the card opens to the goal, conditions, stop and layers; 修改 makes a new version shown at once', async () => {
	const [a, b] = [browsers[0].tab, browsers[1].tab];
	await a.eval(`document.querySelector('${CARD} .summary').click()`);
	await a.until(`!!document.querySelector('${CARD} .details')`, 'the details');
	const details = await a.eval<string>(`document.querySelector('${CARD} .details').innerText`);
	for (const part of ['做完的條件', '#577、#578 都合併進開發分支', '測試全過', '額度用完，或跑滿 8 小時', '全域預設 人工確認', '這個專案 沒有另外設', '這個主控 無人模式', '生效的是「這個主控」']) expect(details).toContain(part);
	await save(a, '1280-card-open');
	expect(await a.eval(SMALL(CARD))).toEqual([]);
	await a.eval(`${button(CARD, '修改')}.click()`);
	await a.until(`document.querySelector('${DRAWER} input[type="text"]')?.value === '#577 按鈕字改「儲存」、#578 修錯字'`, 'the form with the version in effect');
	await a.eval(`(() => { const box = document.querySelector('${DRAWER} textarea'); box.value = '#577、#578 都合併進開發分支'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
	const edited = `document.querySelector('${CARD} .summary')?.innerText.includes('條件 1 條')`;
	await Promise.all([watchFor(a, edited), watchFor(b, edited)]);
	const sentAt = await pressAt(a, button(DRAWER, '送出修改'));
	await Promise.all([a.until(edited, 'the new version on the card'), b.until(edited, 'the new version in the other browser')]);
	const took = Math.max(await shownAt(a), await shownAt(b)) - sentAt;
	console.log(`timing: 送出修改 → both pages ${Math.round(took)} ms`);
	expect(took).toBeGreaterThan(0);
	expect(took).toBeLessThan(PAGES_MS);
	const versions = JSON.parse(readFileSync(grantFile, 'utf8')).versions;
	expect(versions.map((version: { source: string }) => version.source)).toEqual(['board-form', 'user-edit']);
	const log = readFileSync(join(fixture.dir, 'board-state/sent-log.jsonl'), 'utf8');
	expect(log.match(/"action":"unattended"/g)?.length).toBe(2);
});

test.skipIf(!CHROME)('at 390 wide the drawer comes up from the bottom and nothing scrolls sideways or is too small to tap', async () => {
	const c = await browse(PHONE);
	expect(await c.eval(NO_SIDEWAYS)).toBe(true);
	expect(await c.eval(SMALL(CARD))).toEqual([]);
	await openSettings(c);
	await c.until(`${GLOBAL_PRESSED} !== ''`, 'the settings on a phone');
	expect(await c.eval(SMALL(`${DIALOG} .unattended`))).toEqual([]);
	await c.eval(`document.querySelector('${DIALOG}').close()`);
	await shot(c, '390-card-collapsed');
	// Clicked again until the page has taken over the button.
	await c.until(`!!document.querySelector('${CARD} .details') || (document.querySelector('${CARD} .summary').click(), false)`, 'the details');
	expect(await c.eval(NO_SIDEWAYS)).toBe(true);
	await shot(c, '390-card-open');
	expect(await c.eval(SMALL(CARD))).toEqual([]);
	await c.eval(`document.querySelector('.cmd button[aria-label="選項"]').click()`);
	await c.until(`!!document.querySelector('${MENU}')`, 'the menu');
	expect(await c.eval(NO_SIDEWAYS)).toBe(true);
	const menu = await c.eval<{ left: number; right: number }>(`(() => { const r = document.querySelector('.cmd .popup').getBoundingClientRect(); return { left: r.left, right: r.right }; })()`);
	expect(menu.left).toBeGreaterThanOrEqual(0);
	expect(menu.right).toBeLessThanOrEqual(390);
	await shot(c, '390-menu-unattended');
	expect(await c.eval(SMALL(MENU))).toEqual([]);
	await c.eval(`document.querySelector('.cmd button[aria-label="選項"]').click()`);
	await c.eval(`${button(CARD, '修改')}.click()`);
	await c.until(`!!document.querySelector('${DRAWER}')`, 'the drawer');
	await sleep(90);
	await shot(c, '390-drawer-sliding');
	await sleep(400);
	const rect = await c.eval<{ left: number; right: number; bottom: number; height: number }>(`(() => { const r = document.querySelector('${DRAWER}').getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom, height: r.height }; })()`);
	expect(rect.left).toBe(0);
	expect(rect.right).toBe(390);
	expect(Math.round(rect.bottom)).toBe(844);
	expect(rect.height).toBeLessThanOrEqual(844 * 0.88 + 1);
	expect(await c.eval(NO_SIDEWAYS)).toBe(true);
	await shot(c, '390-drawer');
	expect(await c.eval(SMALL(DRAWER))).toEqual([]);
	await c.eval(`${button(DRAWER, '取消')}.click()`);
	// The roster with its mark, on a phone.
	await c.send('Page.navigate', { url: `${fixture.url}/` });
	await c.until(`${MARK} === '無人'`, 'the roster mark on a phone');
	expect(await c.eval(NO_SIDEWAYS)).toBe(true);
	await shot(c, '390-roster-mark');
	await c.send('Page.navigate', { url: `${fixture.url}/?controller=${luna.session_id}` });
	await c.until(`${BADGE} !== ''`, 'the controller page again');
}, 30_000);

/** Hold this page's grant writes back for a moment, so 更新中 can be seen; `answer` replaces the server's reply. */
const holdGrants = (tab: Tab, answer = 'send(input, init)') =>
	tab.eval(`(() => { const send = window.__send ??= window.fetch; window.fetch = (input, init) => (new URL(String(input), location.href).pathname === '/api/unattended' ? new Promise((done) => setTimeout(done, 700)).then(() => ${answer}) : send(input, init)); })()`);
const UPDATING_CARD = `(document.querySelector('${CARD} [role="status"]')?.innerText ?? '')`;
const UPDATING_ROSTER = `(document.querySelector('[data-controller="luna"] .mode-slot [role="status"]')?.innerText ?? '')`;
/** Where the roster card's name and mode slot sit, to see that swapping 無人 and 更新中 moves nothing. */
const ROSTER_PLACES = `(() => { const card = document.querySelector('[data-controller="luna"] .handle').closest('[data-controller="luna"]'); const box = (selector) => { const r = card.querySelector(selector).getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }; return { handle: box('.handle'), slot: box('.mode-slot'), card: box('.phase') }; })()`;

test.skipIf(!CHROME)('更新中 shows on the card and the roster from the tap; a refused write takes it off and keeps the mode', async () => {
	const a = browsers[0].tab;
	await holdGrants(a, `new Response(JSON.stringify({ reason: '測試用的拒絕' }), { status: 409, headers: { 'content-type': 'application/json' } })`);
	const places = await a.eval(ROSTER_PLACES);
	await a.eval(`${button(CARD, '關掉')}.click()`);
	await a.until(`${UPDATING_CARD} === '更新中' && ${UPDATING_ROSTER} === '更新中'`, '更新中 on every control');
	await save(a, '1280-updating-refused');
	expect(await a.eval(ROSTER_PLACES)).toEqual(places);
	expect(await a.eval(`document.querySelector('${CARD} .off').disabled`)).toBe(true);
	await a.until(`${UPDATING_CARD} === '' && ${UPDATING_ROSTER} === ''`, 'the mark off after the refusal');
	expect(await a.eval(BADGE)).toBe('無人模式（來自這個主控）');
	expect(await a.eval(MARK)).toBe('無人');
	expect(await a.eval(ROSTER_PLACES)).toEqual(places);
	expect(await a.eval<string>(`document.body.innerText`)).toContain('沒有關掉：測試用的拒絕');
	await save(a, '1280-updating-refused-after');
	expect(JSON.parse(readFileSync(grantFile, 'utf8')).versions.at(-1).end_reason ?? null).toBeNull();
});

test.skipIf(!CHROME)('關掉 on the card says 更新中, then turns it back to manual on every page soon after', async () => {
	const [a, b] = [browsers[0].tab, browsers[1].tab];
	await save(a, '1280-roster-mark');
	await holdGrants(a);
	const off = `${MARK} === '' && ${BADGE} === ''`;
	await watchFor(b, off);
	const at = await pressAt(a, button(CARD, '關掉'));
	await a.until(`${UPDATING_CARD} === '更新中' && ${UPDATING_ROSTER} === '更新中'`, '更新中 while the write is under way');
	await save(a, '1280-updating');
	await a.until(`${UPDATING_ROSTER} === '' && ${MARK} === '' && ${BADGE} === ''`, 'manual, and the mark off, on this page');
	await save(a, '1280-updating-after');
	await b.until(off, 'the mark and badge gone in the other browser');
	// Less the 700 ms this page held the write back for.
	const took = (await shownAt(b)) - at - 700;
	console.log(`timing: 關掉 → other page ${Math.round(took)} ms`);
	expect(took).toBeGreaterThan(0);
	expect(took).toBeLessThan(PAGES_MS);
	await b.eval(`document.querySelector('.cmd button[aria-label="選項"]').click()`);
	await b.until(`document.querySelector('${MENU}')?.innerText.includes('現在：人工確認（來自這個主控）')`, 'the menu back to manual');
	await save(b, '1280-after-off');
	expect(JSON.parse(readFileSync(grantFile, 'utf8')).versions.at(-1).end_reason).toBe('off');
});

test.skipIf(!CHROME)('a failed settings read shows the server\'s reason, and the network wording only when no answer came back', async () => {
	const tab = await browse();
	const failRead = (answer: string) =>
		tab.eval(`(() => { const send = window.fetch; window.fetch = (input, init) => (new URL(String(input), location.href).pathname === '/api/unattended/settings' ? ${answer} : send(input, init)); })()`);
	const shown = `document.querySelector('${DIALOG} section.unattended [role="alert"] p')?.innerText`;
	await failRead(`Promise.resolve(new Response(JSON.stringify({ message: '讀不到無人模式設定：workspace is gone' }), { status: 500, headers: { 'content-type': 'application/json' } }))`);
	await openSettings(tab);
	await tab.until(`${shown} === '讀不到無人模式設定：workspace is gone'`, 'the reason the server gave');
	await tab.eval(`document.querySelector('${DIALOG}').close()`);
	await failRead(`Promise.reject(new TypeError('offline'))`);
	await openSettings(tab);
	await tab.until(`${shown} === '讀不到無人模式設定，請檢查網路後再試。'`, 'the network wording');
	await tab.eval(`document.querySelector('${DIALOG}').close()`);
}, 60_000);
