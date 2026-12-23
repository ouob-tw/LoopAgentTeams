// The preview board's mark (#1041) stays in sight over the windows that open on a page, at a
// computer's width and a phone's. With LAT_BOARD_SHOTS set, each look is saved there. Skipped when
// the host has no Chrome.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { FOLDED_KEY } from '../../src/lib/board/prefs.ts';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let folder: string;
let file: string;

beforeAll(async () => {
	if (!CHROME) return;
	folder = mkdtempSync(join(tmpdir(), 'lat-board-preview-band-'));
	file = join(folder, 'shot.svg');
	writeFileSync(file, '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1600"><rect width="900" height="1600" fill="teal"/></svg>');
	fixture = await startFixture({ env: { LAT_BOARD_PREVIEW: '1', LAT_BOARD_PEER_STATE_DIR: join(folder, 'live') } });
	cookie = await fixture.login('preview-band');
	browser = await launchChrome();
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
}, 60_000);
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
	if (folder) rmSync(folder, { recursive: true, force: true });
});

/** A mark is in sight: the window's own, on top where it is drawn, or the page's, which the window
 *  does not reach (a modal window leaves the page inert, so hit testing cannot ask it). */
const look = (dialog: string) => `(() => {
	const at = (element) => { const r = element.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); };
	const box = document.querySelector('${dialog}[open]');
	const r = box.getBoundingClientRect();
	const marked = [...document.querySelectorAll('[data-preview-band]')].some((mark) => {
		const m = mark.getBoundingClientRect();
		if (!m.height) return false;
		return box.contains(mark) ? mark.contains(at(mark.querySelector('strong'))) : m.bottom <= r.top;
	});
	const close = [...box.querySelectorAll('button')].find((button) => button.innerText.trim() === '關閉');
	return { marked, close: at(close) === close, inside: r.top >= 0 && r.bottom <= innerHeight + 1 };
})()`;
const clear = { marked: true, close: true, inside: true };

async function open(width: number, height: number) {
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
	await tab.navigate(fixture.url);
	await tab.boardStarted();
}

for (const [width, height] of [[1280, 800], [390, 844]]) {
	test.skipIf(!CHROME)(`the mark stays over an attachment's preview at ${width}`, async () => {
		await open(width!, height!);
		const { root } = (await tab.send('DOM.getDocument')) as { root: { nodeId: number } };
		const { nodeId } = (await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.dock input[type=file]' })) as { nodeId: number };
		await tab.send('DOM.setFileInputFiles', { nodeId, files: [file] });
		await tab.until(`!!document.querySelector('.dock button[aria-label="預覽 shot.svg"]')`);
		await tab.eval(`document.querySelector('.dock button[aria-label="預覽 shot.svg"]').click()`);
		await tab.until(`!!document.querySelector('dialog.preview[open] img')`);
		await shot(tab, `preview-attachment-${width}`);
		expect(await tab.eval(look('dialog.preview'))).toEqual(clear);
	}, 60_000);
}

test.skipIf(!CHROME)('the mark stays over the settings in a short window', async () => {
	await open(1280, 420);
	await tab.eval(`document.querySelector('button[aria-label="設定"]').click()`);
	await tab.until(`!!document.querySelector('dialog[open] header')`);
	await shot(tab, 'preview-settings-short');
	expect(await tab.eval(look('dialog'))).toEqual(clear);
}, 60_000);

/** Both marks are on top where they are drawn, the preview's below the test device's. */
const BOTH = `(() => {
	const seen = (selector) => {
		const mark = document.querySelector(selector);
		const r = mark.querySelector('strong').getBoundingClientRect();
		return mark.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
	};
	const top = (selector) => document.querySelector(selector).getBoundingClientRect();
	return { test: seen('.page > .test-band'), preview: seen('.page > [data-preview-band]'), below: top('.page > [data-preview-band]').top >= top('.page > .test-band').bottom - 0.5 };
})()`;

test.skipIf(!CHROME)('a test device sees both marks', async () => {
	const issued = await fixture.cli('test-login', '--label', 'qa', '--url', fixture.url);
	const redeemed = await fixture.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: issued.stdout.match(/login\/test#(\S+)/)![1] }) });
	const [name, value] = redeemed.headers.getSetCookie()[0]!.split(';')[0]!.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	for (const [width, height] of [[1280, 800], [390, 844]]) {
		await open(width!, height!);
		await tab.until(`!!document.querySelector('.page > .test-band')`);
		await shot(tab, `preview-test-device-${width}`);
		expect(await tab.eval(BOTH)).toEqual({ test: true, preview: true, below: true });
	}
	const [own, secret] = cookie.split('=');
	await tab.send('Network.setCookie', { name: own, value: secret, url: fixture.url });
}, 60_000);

const BAND_BOTTOM = `document.querySelector('.page > [data-preview-band]').getBoundingClientRect().bottom`;

test.skipIf(!CHROME)('my messages and the ended controllers open below the mark', async () => {
	const luna = fixture.bound('alpha', 'luna', { client: 'codex' });
	const old = fixture.bound('alpha', 'old');
	fixture.list([luna, old]);
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${luna.session_id}.jsonl`), Array.from({ length: 60 }, (_, index) => JSON.stringify({ kind: 'user', time: null, text: `提問 ${index}` })).join('\n') + '\n');
	fixture.report(old.session_id, { tag: 'DONE', summary: '舊報告', time: new Date(Date.now() - 36 * 3_600_000).toISOString(), hcom_name: old.hcom_name, workspace: old.workspace });
	fixture.setHcom({ agents: [{ name: 'luna', session_id: luna.session_id, status: 'listening' }] });
	await fixture.refresh(cookie);

	await open(1280, 800);
	await tab.eval(`localStorage.setItem('lat-board-my-messages-bar', '0'); localStorage.setItem('${FOLDED_KEY}', '0')`);
	await tab.navigate(`${fixture.url}/?controller=${luna.session_id}`);
	await tab.boardStarted();
	await tab.until(`!!document.querySelector('[data-block="transcript"] li.said')`);
	const bar = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('[data-block="my-messages-bar"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: bar.x, y: bar.y, pointerType: 'mouse' });
	await tab.until(`getComputedStyle(document.querySelector('[data-block="my-messages"]')).display !== 'none'`);
	await shot(tab, 'preview-my-messages');
	expect(await tab.eval<boolean>(`document.querySelector('[data-block="my-messages"]').getBoundingClientRect().top >= ${BAND_BOTTOM} - 0.5`)).toBe(true);

	// The row at the window's top edge, where the pop-up would otherwise reach over the mark.
	await tab.until(`!!document.querySelector('.people .trigger')`);
	await tab.eval(`(() => { const row = document.querySelector('.people .trigger'); row.style.position = 'fixed'; row.style.top = '0px'; row.style.left = '20px'; })()`);
	await tab.until(`(document.querySelector('.people .panel') || document.querySelector('.people .trigger').click()) && !!document.querySelector('.people .panel')`);
	await shot(tab, 'preview-ended-roster');
	expect(await tab.eval<boolean>(`document.querySelector('.people .panel').getBoundingClientRect().top >= ${BAND_BOTTOM}`)).toBe(true);
}, 60_000);
