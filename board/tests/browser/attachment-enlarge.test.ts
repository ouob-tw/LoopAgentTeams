// Attachments enlarged in the preview window, in a real browser: an image or video still in the
// message box opens from the browser's own copy, without 下載 while the board has no file; the ✕ on a
// thumbnail only removes it; a sent video's 放大 plays it on in the window, large, and closing the
// window stops it. With LAT_ENLARGE_SHOTS set to a directory, the windows are saved there at 390px and
// 1280px wide.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { NODE, startFixture, type Fixture } from '../harness.ts';
import { launchChrome, type Browser, type Tab } from '../browser.ts';

const BOX = '.dock .cmd textarea';
const SEND = '.dock .cmd .send-slot button[aria-label="送出"]';
const DIALOG = 'dialog.preview[open]';
const SHOTS = process.env.LAT_ENLARGE_SHOTS;

let dir: string;
let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'lat-attach-enlarge-'));
	// A tall photo, so a phone's window has to shrink it to show it whole, and a wide clip.
	for (const [name, args] of [
		['photo.png', ['-f', 'lavfi', '-i', 'color=c=teal:s=1080x2400', '-frames:v', '1']],
		['clip.webm', ['-f', 'lavfi', '-i', 'testsrc=s=1280x720:d=6:r=10', '-c:v', 'libvpx-vp9', '-deadline', 'realtime']]
	] as [string, string[]][]) {
		const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args, '-threads', '1', '-y', join(dir, name)]);
		if (made.status !== 0) throw new Error(`ffmpeg: ${made.stderr}`);
	}
	fixture = await startFixture({ env: { LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-inject.mjs'), dir]) } });
	cookie = await fixture.login('attach-enlarge');
	const lead = fixture.bound('lat', 'lead', { session_id: 's-lead' });
	fixture.list([lead]);
	fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'listening' }] });
	await fixture.refresh(cookie);
}, 60_000);

afterEach(async () => {
	await browser?.close();
	browser = undefined;
});

afterAll(async () => {
	await fixture?.cleanup();
	if (dir) rmSync(dir, { recursive: true, force: true });
});

async function visit(width: number) {
	browser = await launchChrome({ screen: 'document.body.innerText' });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width <= 760 ? 844 : 800, deviceScaleFactor: 1, mobile: width <= 760 });
	await tab.navigate(`${fixture.url}/?controller=s-lead`);
	await tab.boardStarted();
	await tab.until(`!!document.querySelector('${BOX}')`);
}

/** Attaches the files; with `hold`, their uploads wait until `window.release()`, which lets every one
 *  through, those held and those to come. */
async function attach(names: string[], { hold = false } = {}) {
	if (hold)
		await tab.eval(`window.waiting = []; window.held = window.fetch;
			window.fetch = async (...args) => { if (args[1]?.method === 'PUT') await new Promise((resolve) => window.waiting.push(resolve)); return window.held(...args); };
			window.release = () => { window.fetch = window.held; window.waiting.forEach((resolve) => resolve()); };`);
	const { root } = await tab.send('DOM.getDocument');
	const { nodeId } = await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.dock input[type=file]' });
	await tab.send('DOM.setFileInputFiles', { nodeId, files: names.map((name) => join(dir, name)) });
	await tab.until(`document.querySelectorAll('.dock .tray li').length === ${names.length}`, 'the tray');
}

const uploaded = (count: number) => tab.until(`[...document.querySelectorAll('.dock .tray li')].filter((li) => li.title.startsWith('/')).length === ${count}`, 'the uploads');

/** The media in the open window: whether it is whole inside the window's content and the screen, and
 *  how much of the content's width or height it takes. */
const fit = () =>
	tab.eval<{ whole: boolean; fill: number; closeShown: boolean }>(`(() => {
		const area = document.querySelector('${DIALOG} .content');
		const outer = area.getBoundingClientRect();
		const pad = getComputedStyle(area);
		// Inside its padding.
		const content = { left: outer.left + parseFloat(pad.paddingLeft), right: outer.right - parseFloat(pad.paddingRight), top: outer.top + parseFloat(pad.paddingTop), bottom: outer.bottom - parseFloat(pad.paddingBottom) };
		content.width = content.right - content.left;
		content.height = content.bottom - content.top;
		const media = document.querySelector('${DIALOG} .content :is(img, video)');
		const box = media.getBoundingClientRect();
		// The picture itself, inside an element that may be larger than it (a video letterboxes).
		const natural = media.tagName === 'VIDEO' ? { w: media.videoWidth, h: media.videoHeight } : { w: media.naturalWidth, h: media.naturalHeight };
		const scale = Math.min(box.width / natural.w, box.height / natural.h);
		const shown = { w: natural.w * scale, h: natural.h * scale };
		const close = [...document.querySelectorAll('${DIALOG} header button')].find((b) => b.textContent === '關閉').getBoundingClientRect();
		return {
			whole: box.left >= content.left - 1 && box.right <= content.right + 1 && box.top >= content.top - 1 && box.bottom <= content.bottom + 1 && box.right <= innerWidth && box.bottom <= innerHeight,
			fill: Math.max(shown.w / content.width, shown.h / content.height),
			closeShown: close.width > 0 && close.right <= innerWidth && close.top >= 0 && close.bottom <= innerHeight
		};
	})()`);

async function shot(name: string) {
	if (!SHOTS) return;
	const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
	writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}

const thumb = (name: string) => `[...document.querySelectorAll('.dock .tray li')].find((li) => li.querySelector('.name').textContent === '${name}')`;

for (const width of [390, 1280]) {
	test(`${width}px: tray image and video open in the window from the browser's copy; ✕ only removes`, async () => {
		await visit(width);
		await attach(['photo.png', 'clip.webm'], { hold: true });
		await tab.until(`${thumb('clip.webm')}.querySelector('video').readyState >= 1`, 'the clip thumbnail');
		await shot(`tray-${width}`);

		// Still uploading: the window shows the browser's copy, whole, with no 下載.
		await tab.eval(`${thumb('photo.png')}.querySelector('button.thumb').click()`);
		await tab.until(`document.querySelector('${DIALOG} .content img')?.naturalWidth === 1080`, 'the tray image in the window');
		expect(await tab.eval<string>(`document.querySelector('${DIALOG} img').src`)).toStartWith('blob:');
		expect(await tab.eval<string>(`document.querySelector('${DIALOG} h2').textContent`)).toBe('photo.png');
		expect(await tab.eval<number>(`document.querySelectorAll('${DIALOG} a[download]').length`)).toBe(0);
		const image = await fit();
		expect(image.whole).toBe(true);
		expect(image.fill).toBeGreaterThan(0.95);
		expect(image.closeShown).toBe(true);
		await shot(`tray-image-${width}`);
		// 關閉 does not send the message the tray sits in.
		await tab.eval(`[...document.querySelectorAll('${DIALOG} header button')].find((b) => b.textContent === '關閉').click()`);
		await tab.until(`!document.querySelector('${DIALOG}')`, 'the window closed');
		expect(await tab.eval<number>(`document.querySelectorAll('.dock .tray li').length`)).toBe(2);

		await tab.eval(`${thumb('clip.webm')}.querySelector('button.thumb').click()`);
		await tab.until(`document.querySelector('${DIALOG} .content video')?.readyState >= 1`, 'the tray video in the window');
		expect(await tab.eval<string>(`document.querySelector('${DIALOG} video').src`)).toStartWith('blob:');
		expect(await tab.eval<boolean>(`document.querySelector('${DIALOG} video').controls`)).toBe(true);
		await tab.eval(`document.querySelector('${DIALOG} video').muted = true; document.querySelector('${DIALOG} video').play()`);
		await tab.until(`document.querySelector('${DIALOG} video').currentTime > 0.5`, 'the video playing');
		const clip = await fit();
		expect(clip.whole).toBe(true);
		expect(clip.fill).toBeGreaterThan(0.95);
		expect(clip.closeShown).toBe(true);
		await shot(`tray-video-${width}`);
		await tab.eval(`document.querySelector('${DIALOG}').close()`);
		await tab.until(`!document.querySelector('${DIALOG}')`, 'the window closed');

		// Uploaded while the window is open, the window gains 下載 for the board's file.
		await tab.eval(`${thumb('photo.png')}.querySelector('button.thumb').click()`);
		await tab.until(`!!document.querySelector('${DIALOG} .content img')`, 'the tray image again');
		await tab.eval('window.release()');
		await uploaded(2);
		await tab.until(`!!document.querySelector('${DIALOG} a[download]')`, '下載 once uploaded');
		expect(await tab.eval<string>(`document.querySelector('${DIALOG} a[download]').getAttribute('href')`)).toBe(`/api/uploads/file?path=${encodeURIComponent(await tab.eval<string>(`${thumb('photo.png')}.title`))}`);
		await tab.eval(`document.querySelector('${DIALOG}').close()`);

		// ✕ removes and opens nothing.
		await tab.pointerClick('.dock .tray li .remove');
		await tab.until(`document.querySelectorAll('.dock .tray li').length === 1`, 'one removed');
		await tab.eval('new Promise((resolve) => setTimeout(resolve, 200))');
		expect(await tab.eval<boolean>(`!!document.querySelector('${DIALOG}')`)).toBe(false);
		expect(tab.errors).toEqual([]);
	}, 60_000);

	test(`${width}px: a sent video's 放大 plays it on in the window; closing stops it`, async () => {
		await visit(width);
		await attach(['clip.webm']);
		await uploaded(1);
		await tab.eval(`(() => { const box = document.querySelector('${BOX}'); box.value = '影片'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await tab.eval(`document.querySelector('${SEND}').click()`);
		await tab.until(`!document.querySelector('.dock .tray')`, 'sent');
		await tab.until(`(document.querySelector('#tab-sent')?.click(), document.querySelector('#panel-sent:not([hidden]) .attached video')?.readyState >= 1)`, 'the sent video');
		const inline = `document.querySelector('#panel-sent .attached video')`;
		await tab.eval(`${inline}.muted = true; ${inline}.play()`);
		await tab.until(`${inline}.currentTime > 1`, 'the sent video playing in place');
		await tab.eval(`${inline}.scrollIntoView({ block: 'center' })`);
		await shot(`sent-list-${width}`);
		// 放大 sits on the video's corner, not off to its side.
		expect(
			await tab.eval<boolean>(`(() => {
				const video = ${inline}.getBoundingClientRect();
				const key = document.querySelector('#panel-sent .attached .enlarge').getBoundingClientRect();
				return key.left >= video.left && key.right <= video.right && key.top >= video.top && key.bottom <= video.bottom && key.width >= 44 && key.height >= 44;
			})()`)
		).toBe(true);

		await tab.eval(`document.querySelector('#panel-sent .attached .enlarge').click()`);
		await tab.until(`document.querySelector('${DIALOG} .content video')?.readyState >= 1`, 'the video in the window');
		// The one in place stops; the window's starts where it was.
		expect(await tab.eval<boolean>(`${inline}.paused`)).toBe(true);
		const from = await tab.eval<number>(`${inline}.currentTime`);
		await tab.until(`Math.abs(document.querySelector('${DIALOG} video').currentTime - ${from}) < 0.3`, 'the window at the same place');
		expect(await tab.eval<string>(`document.querySelector('${DIALOG} a[download]').getAttribute('href')`)).toContain('/api/uploads/file?path=');
		await tab.eval(`document.querySelector('${DIALOG} video').muted = true; document.querySelector('${DIALOG} video').play()`);
		await tab.until(`!document.querySelector('${DIALOG} video').paused && document.querySelector('${DIALOG} video').currentTime > ${from} + 0.3`, 'the window playing');
		const clip = await fit();
		expect(clip.whole).toBe(true);
		expect(clip.fill).toBeGreaterThan(0.95);
		expect(clip.closeShown).toBe(true);
		await shot(`sent-video-${width}`);

		// Esc closes the window, and nothing plays on.
		const video = await tab.eval<string>(`(window.playing = document.querySelector('${DIALOG} video'), 'kept')`);
		expect(video).toBe('kept');
		await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
		await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
		await tab.until(`!document.querySelector('${DIALOG}')`, 'the window closed');
		// The window's close event comes a moment after it closes.
		await tab.until('window.playing.paused', 'the video stopped');
		expect(await tab.eval<boolean>(`[...document.querySelectorAll('video')].every((v) => v.paused)`)).toBe(true);
		expect(tab.errors).toEqual([]);
	}, 60_000);
}
