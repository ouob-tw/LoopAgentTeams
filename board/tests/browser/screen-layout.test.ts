// How the 終端分頁 is laid out, in a real browser with fake Herdr and hcom: text at the board's size,
// the box from the tabs to the command line, its bottom line at its bottom, long lines sliding inside
// it and staying slid through updates, the status card folded into one line, the 按鍵面板 taking the
// command line's place, and the light theme. `SCREEN_TAB_SHOTS` names a folder to save each step's screenshot in.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { sleep, startFixture, type Fixture } from '../harness.ts';
import { launchChrome, type Browser, type Tab } from '../browser.ts';

const SHOTS = process.env.SCREEN_TAB_SHOTS;
const ESC = '\x1b';
const PANE = 'wA:p-s-plain';
const LONG = `long line ${'x'.repeat(290)} END`;
/** As many lines as asked for, one of them far too long, an approval's options last. */
const lines = (count: number, last = '3. No') => [...Array.from({ length: count - 2 }, (_, index) => (index === 1 ? LONG : `${ESC}[38;5;2mrow ${index + 1}${ESC}[0m`)), '2. Yes, and do not ask again', last].join('\r\n');
const MOUSE = '--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

function setHerdr(screen: string) {
	const agent = { agent: 'claude', agent_session: { kind: 'id', value: 's-plain' }, agent_status: 'blocked', cwd: '/home/someone/projects/s-plain', pane_id: PANE, tab_id: 'wA:t-s-plain', workspace_id: 'wA' };
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: [agent],
			panes: [{ pane_id: agent.pane_id, workspace_id: 'wA', cwd: agent.cwd, tab_id: agent.tab_id }],
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: [{ tab_id: agent.tab_id, workspace_id: 'wA', label: '分頁-plain' }],
			screens: { [PANE]: [screen] }
		})
	);
}

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2' } });
	cookie = await fixture.login('screen-layout');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-plain.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '跑一下單元測試' }) + '\n');
	fixture.setHcom({ agents: [] });
	setHerdr(lines(100));
	await fixture.refresh(cookie);
	if (SHOTS) mkdirSync(SHOTS, { recursive: true });
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
});
beforeEach(() => setHerdr(lines(100)));
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});

async function visit({ width, height, phone, theme }: { width: number; height: number; phone: boolean; theme?: 'light' | 'dark' }) {
	browser = await launchChrome({ screen: `document.querySelector('.detail')?.innerText ?? ''`, args: phone ? [] : [MOUSE] });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: phone });
	if (phone) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
	if (theme) await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('lat-board-theme', '${theme}')` });
	await tab.send('Page.navigate', { url: `${fixture.url}/?agent=s-plain` });
	await tab.boardStarted();
	await openTab('終端');
	await tab.until(`!!document.querySelector('.screen-panel pre')`, 'the screen');
}
async function shot(name: string) {
	if (!SHOTS) return;
	const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
	writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}
const openTab = (label: string) => tab.eval(`[...document.querySelectorAll('.detail [role=tab]')].find((tab) => tab.firstChild.textContent.trim() === '${label}').click()`);
/** The text's rows on the page, from a range over it. */
const ROWS = `(() => { const range = document.createRange(); range.selectNodeContents(document.querySelector('.screen-panel pre')); return [...range.getClientRects()]; })()`;
/** Where the box lies against the tabs, the command line and its text. */
const layout = () =>
	tab.eval<{ boxTop: number; boxBottom: number; tabsBottom: number; dockTop: number; lastBottom: number; firstTop: number; fontSize: string; lineHeight: number; scrollerBottom: number; dockBottom: number; pageWide: number; viewport: number; pageTall: number; viewHeight: number; boxLeft: number; boxRight: number; detailLeft: number; detailRight: number; border: string; radius: string; padLeft: number; charWidth: number }>(`(() => {
		const box = document.querySelector('.screen-panel .box').getBoundingClientRect();
		const detail = document.querySelector('.detail');
		const probe = document.createElement('span');
		probe.textContent = '0'.repeat(100);
		document.querySelector('.screen-panel pre').append(probe);
		const charWidth = probe.getBoundingClientRect().width / 100;
		probe.remove();
		const pre = document.querySelector('.screen-panel pre');
		const rows = ${ROWS};
		return {
			boxTop: box.top,
			boxLeft: box.left,
			boxRight: box.right,
			detailLeft: detail.getBoundingClientRect().left,
			detailRight: detail.getBoundingClientRect().left + detail.clientWidth,
			border: getComputedStyle(document.querySelector('.screen-panel .box')).borderTopWidth,
			radius: getComputedStyle(document.querySelector('.screen-panel .box')).borderTopLeftRadius,
			padLeft: parseFloat(getComputedStyle(pre).paddingLeft),
			charWidth,
			boxBottom: box.bottom,
			// Above the scrollbar, where the text can reach.
			scrollerBottom: (() => { const scroller = document.querySelector('.screen-panel .scroller'); return scroller.getBoundingClientRect().top + scroller.clientHeight; })(),
			tabsBottom: document.querySelector('.detail [role=tablist]').getBoundingClientRect().bottom,
			dockTop: document.querySelector('.dock').getBoundingClientRect().top,
			dockBottom: document.querySelector('.dock').getBoundingClientRect().bottom,
			lastBottom: Math.max(...rows.map((row) => row.bottom)),
			firstTop: Math.min(...rows.map((row) => row.top)),
			fontSize: getComputedStyle(pre).fontSize,
			lineHeight: parseFloat(getComputedStyle(pre).lineHeight),
			pageWide: document.documentElement.scrollWidth,
			viewport: innerWidth,
			pageTall: document.documentElement.scrollHeight,
			viewHeight: innerHeight
		};
	})()`);

for (const [device, size] of [
	['phone', { width: 390, height: 844, phone: true }],
	['computer', { width: 1280, height: 800, phone: false }]
] as const) {
	test(`${device}: 16px text, the box from the tabs to the command line, the bottom line at its bottom, the page not scrolling`, async () => {
		await visit(size);
		const at = await layout();
		expect(at.fontSize).toBe('16px');
		// No frame, rounding or margin: the screen joins the tab strip, and lies edge to edge of the content area.
		expect(Math.abs(at.boxTop - at.tabsBottom)).toBeLessThan(2);
		expect(at.border).toBe('0px');
		expect(at.radius).toBe('0px');
		expect(Math.abs(at.boxLeft - at.detailLeft)).toBeLessThan(1);
		expect(Math.abs(at.boxRight - at.detailRight)).toBeLessThan(1);
		// Half a character's room either side of the text.
		expect(Math.abs(at.padLeft - at.charWidth / 2)).toBeLessThan(1);
		expect(Math.abs(at.dockTop - at.boxBottom)).toBeLessThan(2);
		expect(at.scrollerBottom - at.lastBottom).toBeLessThan(at.lineHeight);
		// More lines than fit: the top is cut, not blank.
		expect(at.firstTop).toBeLessThan(at.boxTop);
		expect(at.pageWide).toBeLessThanOrEqual(at.viewport);
		expect(at.pageTall).toBeLessThanOrEqual(at.viewHeight);
		expect(at.lineHeight).toBeCloseTo(21.6, 1);
		await shot(`${device}-fills-dark`);
		if (SHOTS) {
			await tab.eval(`document.documentElement.dataset.theme = 'light'`);
			await shot(`${device}-fills-light`);
		}
	});

	test(`${device}: a smaller window moves the box with it and the bottom line stays at its bottom`, async () => {
		await visit(size);
		await tab.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height - 200, deviceScaleFactor: 1, mobile: size.phone });
		await sleep(200);
		const at = await layout();
		expect(Math.abs(at.dockTop - at.boxBottom)).toBeLessThan(2);
		expect(at.dockTop).toBeLessThan(size.height - 200);
		expect(at.scrollerBottom - at.lastBottom).toBeLessThan(at.lineHeight);
	});

	test(`${device}: a long line slides inside the box; an update, also a narrower one, leaves it where it was`, async () => {
		await visit(size);
		const SCROLLER = `document.querySelector('.screen-panel .scroller')`;
		const slid = await tab.eval<{ scroll: number; page: number; viewport: number }>(`(() => { ${SCROLLER}.scrollLeft = 900; return { scroll: ${SCROLLER}.scrollLeft, page: document.documentElement.scrollWidth, viewport: innerWidth }; })()`);
		expect(slid.scroll).toBe(900);
		expect(slid.page).toBeLessThanOrEqual(slid.viewport);
		// The long line goes from the screen, so the text is narrower than where the box is slid to.
		setHerdr(lines(100, '3. No, changed').replace(LONG, 'short now'));
		await tab.until(`document.querySelector('.screen-panel pre').innerText.includes('changed') && !document.querySelector('.screen-panel pre').innerText.includes('END')`, 'the update');
		expect(await tab.eval(`${SCROLLER}.scrollLeft`)).toBe(900);
		// Slid back, the next update drops the width kept.
		await tab.eval(`${SCROLLER}.scrollLeft = 0`);
		setHerdr(lines(100, '3. No, again').replace(LONG, 'short now'));
		await tab.until(`${SCROLLER}.scrollWidth <= ${SCROLLER}.clientWidth + 1`, 'the width let go');
	});
}

test('phone: a narrower update during a held sideways swipe lets the swipe go on to where the line ended; the width is let go once the finger is up', async () => {
	await visit({ width: 390, height: 844, phone: true });
	const SCROLLER = `document.querySelector('.screen-panel .scroller')`;
	const at = () => tab.eval<{ left: number; width: number; client: number }>(`({ left: ${SCROLLER}.scrollLeft, width: ${SCROLLER}.scrollWidth, client: ${SCROLLER}.clientWidth })`);
	const box = await tab.eval<{ x: number; y: number }>(`(() => { const r = ${SCROLLER}.getBoundingClientRect(); return { x: r.right - 40, y: r.top + r.height / 2 }; })()`);
	const touch = (type: string, x: number) => tab.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: box.y }] });
	// A touch move scrolls on Chrome's compositor a frame or more after it is sent, later on a busy host
	// (#808: read at 215 while the last move still took it to 250): read once it has stopped moving.
	const settled = async () => {
		let last = await at();
		for (let tries = 0; tries < 50; tries++) {
			await tab.eval(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50))))`);
			const now = await at();
			if (now.left === last.left) return now;
			last = now;
		}
		throw new Error(`the box never stopped sliding: ${JSON.stringify(last)}`);
	};
	await touch('touchStart', box.x);
	for (let step = 1; step <= 5; step++) {
		await touch('touchMove', box.x - step * 25);
		await sleep(30);
	}
	const mid = await settled();
	expect(mid.left).toBeGreaterThan(0);
	// The long line goes while the finger is still down.
	setHerdr(lines(100, '3. No, changed').replace(LONG, 'short now'));
	await tab.until(`document.querySelector('.screen-panel pre').innerText.includes('changed')`, 'the update');
	for (let step = 1; step <= 4; step++) {
		await touch('touchMove', box.x - 125 - step * 35);
		await sleep(30);
	}
	const after = await settled();
	expect(after.left).toBeGreaterThan(mid.left + 50);
	await touch('touchEnd', 0);
	// Where the finger left it, any glide after the lift included.
	const released = await settled();
	expect(released.left).toBeGreaterThanOrEqual(after.left);
	// Once the finger is up the next update keeps only where it was slid to.
	setHerdr(lines(100, '3. No, again').replace(LONG, 'short now'));
	await tab.until(`document.querySelector('.screen-panel pre').innerText.includes('again')`, 'the next update');
	const done = await at();
	expect(done.left).toBe(released.left);
	expect(done.width).toBeLessThanOrEqual(done.left + done.client + 1);
});

test('phone: the on-screen keyboard coming up shortens the box, the command line staying above the keyboard and the page not scrolling', async () => {
	await visit({ width: 390, height: 844, phone: true });
	const before = await layout();
	// Chrome shows no on-screen keyboard here: the visual viewport is made to shrink as a keyboard 300px tall shrinks it.
	await tab.eval(`(() => {
		Object.defineProperty(VisualViewport.prototype, 'height', { configurable: true, get: () => innerHeight - 300 });
		visualViewport.dispatchEvent(new Event('resize'));
	})()`);
	await sleep(200);
	const at = await layout();
	expect(Math.round(at.viewHeight - at.dockBottom)).toBe(300);
	expect(Math.abs(at.dockTop - at.boxBottom)).toBeLessThan(2);
	expect(at.boxBottom).toBeLessThan(before.boxBottom - 250);
	expect(at.scrollerBottom - at.lastBottom).toBeLessThan(at.lineHeight);
	expect(at.pageTall).toBeLessThanOrEqual(at.viewHeight);
	expect(at.boxTop).toBe(before.boxTop);
	await shot('phone-keyboard-up');
});
test('a screen shorter than the box has its bottom line at the bottom and blank above', async () => {
	setHerdr(lines(4));
	await visit({ width: 1280, height: 800, phone: false });
	const at = await layout();
	expect(at.scrollerBottom - at.lastBottom).toBeLessThan(at.lineHeight);
	expect(at.firstTop).toBeGreaterThan(at.boxTop + 100);
	await shot('computer-short-screen');
});

test('the status card folds into one line on the 終端 tab, shows and folds again on 展開, and is back on another tab', async () => {
	await visit({ width: 390, height: 844, phone: true });
	const shown = () => tab.eval<{ card: boolean; controls: boolean; bar: string; height: number }>(`(() => { const bar = document.querySelector('.detail .screen-bar'); return { card: !!document.querySelector('.detail article.profile'), controls: !!document.querySelector('.detail .controls'), bar: bar?.innerText ?? '', height: bar?.getBoundingClientRect().height ?? 0 }; })()`);
	const folded = await shown();
	expect(folded.card).toBe(false);
	expect(folded.controls).toBe(false);
	expect(folded.bar).toContain('展開');
	expect(folded.height).toBeLessThan(44);
	const closedBox = (await layout()).boxTop;
	await tab.eval(`document.querySelector('.detail .screen-bar button[aria-expanded]').click()`);
	await tab.until(`!!document.querySelector('.detail article.profile') && !!document.querySelector('.detail .controls')`, 'the card');
	expect((await shown()).bar).toContain('收回');
	await shot('phone-status-unfolded');
	await tab.eval(`document.querySelector('.detail .screen-bar button[aria-expanded]').click()`);
	await tab.until(`!document.querySelector('.detail article.profile')`, 'folded again');
	expect((await layout()).boxTop).toBe(closedBox);
	await tab.eval(`document.querySelector('.detail .screen-bar button[aria-expanded]').click()`);
	await openTab('對話紀錄');
	await tab.until(`!document.querySelector('.detail .screen-bar') && !!document.querySelector('.detail article.profile')`, 'the card back');
	// Back on the 終端 tab it is folded again, not left unfolded.
	await openTab('終端');
	await tab.until(`!!document.querySelector('.detail .screen-bar') && !document.querySelector('.detail article.profile')`, 'folded on returning');
});

test('phone: the key panel shows under the command line, the dock growing upward, and covers no part of the screen box', async () => {
	await visit({ width: 390, height: 844, phone: true });
	await tab.until(`!!document.querySelector('.dock .keys-toggle')`, 'the 按鍵 button');
	const place = () => tab.eval<{ boxTop: number; boxBottom: number; dockTop: number; dockBottom: number; barBottom: number; tall: number; inner: number }>(`(() => {
		const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
		return { boxTop: rect('.screen-panel .box').top, boxBottom: rect('.screen-panel .box').bottom, dockTop: rect('.dock').top, dockBottom: rect('.dock').bottom, barBottom: rect('.dock .cmd').bottom, tall: document.documentElement.scrollHeight, inner: innerHeight };
	})()`);
	const line = await place();
	expect(Math.abs(line.boxBottom - line.dockTop)).toBeLessThan(2);
	await shot('phone-line-dark');
	await tab.eval(`document.querySelector('.dock .keys-toggle').click()`);
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the keys');
	await sleep(100);
	const keys = await place();
	const keysTop = await tab.eval<number>(`document.querySelector('.dock .keys-area').getBoundingClientRect().top`);
	// The keys sit under the line; the box keeps its top and ends where the taller dock begins.
	expect(Math.abs(keysTop - keys.barBottom)).toBeLessThan(2);
	expect(keys.boxTop).toBe(line.boxTop);
	expect(keys.dockTop).toBeLessThan(line.dockTop);
	expect(keys.dockBottom).toBe(line.dockBottom);
	expect(Math.abs(keys.boxBottom - keys.dockTop)).toBeLessThan(2);
	expect(keys.tall).toBeLessThanOrEqual(keys.inner);
	await shot('phone-keys-dark');
});

test('the light theme has the board\'s white background whichever Herdr theme is named, or when none can be read', async () => {
	const config = join(fixture.dir, 'home', '.config', 'herdr', 'config.toml');
	mkdirSync(join(fixture.dir, 'home', '.config', 'herdr'), { recursive: true });
	const backgroundFor = async (text: string) => {
		writeFileSync(config, text);
		await visit({ width: 390, height: 844, phone: true, theme: 'light' });
		const background = await tab.eval<string>(`getComputedStyle(document.querySelector('.screen-panel .scroller')).backgroundColor`);
		await browser?.close();
		browser = undefined;
		return background;
	};
	try {
		expect(await backgroundFor('[theme]\nname = "gruvbox-light"\n')).toBe('rgb(255, 255, 255)');
		expect(await backgroundFor('[theme]\nname = "one-light"\n')).toBe('rgb(255, 255, 255)');
		// A dark theme named in Herdr: the light screen still has a light theme's colours.
		expect(await backgroundFor('[theme]\nname = "dracula"\n')).toBe('rgb(255, 255, 255)');
	} finally {
		rmSync(config, { force: true });
	}
});

test('the light theme draws the screen in the Herdr light theme\'s colours with no filter, at once when the theme changes; the key panel stays in the theme', async () => {
	await visit({ width: 390, height: 844, phone: true, theme: 'light' });
	await tab.until(`!!document.querySelector('.dock .keys-toggle')`, 'the 按鍵 button');
	await shot('phone-line-light');
	await tab.eval(`document.querySelector('.dock .keys-toggle').click()`);
	await tab.until(`!!document.querySelector('.dock .keys-pane')`, 'the key panel');
	const look = () => tab.eval<{ filter: string; theme: string; background: string; color: string; green: string; menu: string }>(`(() => {
		const scroller = document.querySelector('.screen-panel .scroller');
		const style = getComputedStyle(scroller);
		const green = [...scroller.querySelectorAll('span')].find((span) => span.textContent.startsWith('row'));
		return { filter: style.filter, theme: document.documentElement.dataset.theme, background: style.backgroundColor, color: style.color, green: green ? getComputedStyle(green).color : '', menu: getComputedStyle(document.querySelector('.dock .keys-pane')).filter };
	})()`);
	// The Herdr theme in this test's settings is the default, catppuccin-latte: #ffffff and #4c4f69, green #40a02b.
	expect(await look()).toEqual({ filter: 'none', theme: 'light', background: 'rgb(255, 255, 255)', color: 'rgb(76, 79, 105)', green: 'rgb(64, 160, 43)', menu: 'none' });
	await tab.eval(`document.documentElement.dataset.theme = 'dark'`);
	expect(await look()).toMatchObject({ filter: 'none', background: 'rgb(11, 12, 14)', color: 'rgb(212, 212, 212)', green: 'rgb(13, 188, 121)' });
	await tab.eval(`document.documentElement.dataset.theme = 'light'`);
	await shot('phone-keys-light');
});
