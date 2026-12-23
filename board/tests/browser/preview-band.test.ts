// The preview board's mark (#1041) stays in sight over the windows that open on a page, at a
// computer's width and a phone's. With LAT_BOARD_SHOTS set, each look is saved there. Skipped when
// the host has no Chrome.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

let fixture: Fixture;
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
	const cookie = await fixture.login('preview-band');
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
