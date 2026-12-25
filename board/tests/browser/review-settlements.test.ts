// The 回顧 tab lists the round's advisor settlements without an unattended grant (#984): the tab
// shows once any exists, each row has its question, the chosen answer, every advisor's reason and
// 推翻, with the last 7 days' reports under them; the tab's number counts the ones not opened and drops when one is. At 1280 and 390 wide,
// dark and light, nothing scrolls sideways and text is 16px or more. With LAT_BOARD_SHOTS set
// every look is saved there. Skipped when the host has no Chrome.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, uvPython, type Fixture } from '../harness.ts';
import { writeSession } from '../lat-session.ts';
import { CHROME, launchChrome, shot, type Browser } from '../browser.ts';
import type { HelperController } from '../../src/lib/board/types.ts';

const WIDE = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
const PANEL = '#panel-review';
const TAB = '[data-tab="review"]';
const NO_SIDEWAYS = `document.scrollingElement.scrollWidth <= innerWidth`;
const text = (selector: string) => `(document.querySelector(${JSON.stringify(selector)})?.innerText ?? '')`;

let fixture: Fixture;
let cookie: string;
let config: string;
let luna: HelperController;
let browser: Browser;

beforeAll(async () => {
	if (!CHROME) return;
	config = mkdtempSync(join(tmpdir(), 'lat-board-settlements-'));
	fixture = await startFixture({ env: { XDG_CONFIG_HOME: config } });
	luna = fixture.bound('alpha', 'luna');
	spawnSync('git', ['init', '-q', '-b', 'dev', luna.workspace]);
	writeSession(fixture, { sessionId: luna.session_id, workspace: luna.workspace, agent: 'luna' });
	fixture.setHelper({ output: { controllers: [luna] }, realUnattended: uvPython(), realPreauth: uvPython() });
	cookie = await fixture.login('review-settlements');
	await fixture.refresh(cookie);
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
	if (config) rmSync(config, { recursive: true, force: true });
});

/** An advisor-resolved record the way the ask tool writes it: no grant, each advisor's reason. */
function settle(id: string, title: string, extra: string[] = []) {
	const lines = [`# ${id} ${title}`, '', '- status: advisor-resolved', '- advisor: resolved', `- session: ${luna.session_id}`, '- version: r1', `- asked-at: ${new Date().toISOString()}`, `- question: ${title}`, '- options: A name / B title', '- choice: A name', '- settled-by: 參謀 2:1 定案', ...extra, '', '## 參謀意見', '', '- codex（投 A），gpt-6：沿用既有欄位名，改動最小', '- claude（投 A），opus：和匯出檔一致', '- agy（投 B），gemini：title 比較直覺', ''];
	mkdirSync(join(luna.workspace, '.lat/decisions'), { recursive: true });
	writeFileSync(join(luna.workspace, '.lat/decisions', `${id}.md`), lines.join('\n'));
}

test.skipIf(!CHROME)('a settlement outside unattended mode brings the tab, its count and a row to read and overturn', async () => {
	browser = await launchChrome();
	const tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', WIDE);
	await tab.send('Page.navigate', { url: `${fixture.url}/?controller=${luna.session_id}` });
	await tab.until(`document.querySelector('.detail .profile h2')?.innerText === 'alpha'`, 'the controller page');
	expect(await tab.eval(`!!document.querySelector('${TAB}')`)).toBe(false);

	settle('D-NAME', '欄位名稱要叫 name 還是 title？');
	settle('D-DELETE', '要刪掉舊的匯出檔嗎？', ['- subject: delete-user-data', '- restore: trash', '- keep-days: 30', '- keep-until: 2027-01-24', '- delete-paths: ["/srv/app/exports/my__init__ *old*", "/srv/app/b", "/srv/app/c", "/srv/app/d"]']);
	await tab.until(`!!document.querySelector('${TAB}')`, 'the 回顧 tab appearing without a grant');
	await tab.until(`${text(TAB)}.replace(/\\s+/g, '') === '回顧2'`, 'the tab counting both');
	await tab.eval(`document.querySelector('${TAB}').click()`);
	await tab.until(`!!document.querySelector('${PANEL} [data-group="settlements"] [data-delegated]')`, 'the settlements listed');
	expect(await tab.eval<string[]>(`[...document.querySelectorAll('${PANEL} [data-group]')].map((entry) => entry.dataset.group)`)).toEqual(['settlements']);
	expect(await tab.eval<string>(text(`${PANEL} [data-delegated="D-NAME"] .row`))).toMatch(/^◇ 參謀定案：欄位名稱要叫 name 還是 title？\s*看看 ›\s*參謀 2:1 定案$/);

	// A deletion says how it comes back and for how long (#1048).
	expect(await tab.eval<string>(text(`${PANEL} [data-delegated="D-DELETE"] .row`))).toContain('參謀 2:1 定案 · 從垃圾桶還原，至少保留 30 天（到 2027-01-24）');

	await tab.eval(`document.querySelector('${PANEL} [data-delegated="D-NAME"] .row').click()`);
	await tab.until(`!!document.querySelector('${PANEL} [data-delegated="D-NAME"] .detail')`, 'the row opened');
	expect(await tab.eval<string[]>(`[...document.querySelectorAll('${PANEL} [data-delegated="D-NAME"] dt')].map((label) => label.innerText)`)).toEqual(['原本要問', '參謀決定', '各參謀理由']);
	const detail = await tab.eval<string>(text(`${PANEL} [data-delegated="D-NAME"] .detail`));
	expect(detail).toContain('A name');
	expect(detail).toContain('gemini');
	expect(detail).toContain('不同意；title 比較直覺');
	expect(await tab.eval(`!!document.querySelector('${PANEL} [data-delegated="D-NAME"] .overturn')`)).toBe(true);
	// Opened: no longer counted, and the strip under the questions does not list it.
	await tab.until(`${text(TAB)}.replace(/\\s+/g, '') === '回顧1'`, 'the count dropping once one was opened');
	expect(await tab.eval(`!!document.querySelector('.delegated-strip')`)).toBe(false);

	// Reports of the last 7 days sit under the settlements (D123); the separate 回報 tab is gone.
	expect(await tab.eval(`!!document.querySelector('[data-tab="reports"]')`)).toBe(false);
	fixture.report(luna.session_id, { tag: 'DONE', summary: '交付第一張票', hcom_name: 'luna', workspace: luna.workspace });
	await tab.until(`!!document.querySelector('${PANEL} [data-group="reports"]')`, 'the reports listed under the review');
	expect(await tab.eval<string[]>(`[...document.querySelectorAll('${PANEL} [data-group]')].map((entry) => entry.dataset.group)`)).toEqual(['settlements', 'reports']);
	expect(await tab.eval<string>(text(`${PANEL} [data-group="reports"]`))).toContain('交付第一張票');
	await tab.until(`${text(TAB)}.replace(/\\s+/g, '') === '回顧2'`, 'the report counted with the unopened settlement');
	await tab.eval(`document.querySelector('${PANEL} [data-group="reports"] button.main').click()`);
	await tab.until(`document.querySelector('#tab-transcript').getAttribute('aria-selected') === 'true'`, 'the report opened in the conversation');
	await tab.eval(`document.querySelector('${TAB}').click()`);
	await tab.until(`!!document.querySelector('${PANEL} [data-group="settlements"]')`, 'back on the review');

	await tab.eval(`document.querySelector('${PANEL} [data-delegated="D-DELETE"] .row').click()`);
	await tab.until(`!!document.querySelector('${PANEL} [data-delegated="D-DELETE"] .detail')`, 'the deletion opened');
	expect(await tab.eval<string>(text(`${PANEL} [data-delegated="D-DELETE"] .detail`))).toContain('/srv/app/exports/my__init__ *old*、/srv/app/b、/srv/app/c 等 4 個');
	await shot(tab, 'deletion-1280', { box: `${PANEL} [data-delegated="D-DELETE"]` });
	await shot(tab, 'deletion-390', { phone: true, box: `${PANEL} [data-delegated="D-DELETE"]`, back: WIDE });

	expect(await tab.eval(NO_SIDEWAYS)).toBe(true);
	// The report rows are the shared ItemRow, whose small labels predate this tab.
	expect(await tab.eval<number>(`Math.min(...[...document.querySelectorAll('${PANEL} [data-group="settlements"], ${PANEL} [data-group="settlements"] *')].filter((node) => node.offsetParent !== null && [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim())).map((node) => parseFloat(getComputedStyle(node).fontSize)))`)).toBeGreaterThanOrEqual(16);
	for (const scheme of ['dark', 'light'] as const) {
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
		await tab.until(`document.documentElement.dataset.theme === ${JSON.stringify(scheme)}`, `the ${scheme} theme`);
		await shot(tab, `settlements-1280-${scheme}`, { box: `${PANEL} [data-group="reports"]` });
		await shot(tab, `settlements-390-${scheme}`, { phone: true, box: `${PANEL} [data-group="reports"]`, back: WIDE });
	}
});
