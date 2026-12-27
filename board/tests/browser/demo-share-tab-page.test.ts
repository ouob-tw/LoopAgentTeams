// The 示意頁 tab of the board in a real browser (headless Chrome, the built board), at 1280 and 375
// wide: the list with its 全部／已分享 filter, search over title and name, keeping time and warnings;
// the detail with its share switch, copy-address button (the clipboard is read back), the link to
// a new tab and the sandboxed preview with its failure and recovery states; the deep link
// `/?demo-share=<name>` including a list that cannot be read and a demo that is gone; the settings
// shortcut; a test device that may only look. With LAT_BOARD_SHOTS set, the looks are saved there.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFixture, sleep, type Fixture } from '../harness.ts';
import { launchChrome, shot, Tab, type Browser } from '../browser.ts';

const DAY = 86_400_000;
const page = (title: string | null, body: string) =>
	`<!doctype html><meta charset="utf-8">${title ? `<title>${title}</title>` : ''}<body style="font:20px sans-serif"><h1 id="body-${body}">${body}</h1><p>preview body ${body}</p>`;
const DEMOS: { name: string; html: string; age: number }[] = [
	{ name: 'd1', html: page('品質報告', 'd1'), age: 1 },
	{ name: 'd2', html: `<!doctype html><meta charset="utf-8"><h1>第二頁標題</h1><p>preview body d2</p>`, age: 2 },
	{ name: 'third-demo', html: page('Third Demo', 'third'), age: 12 },
	{ name: 'old-one', html: page('快清掉的頁面', 'old'), age: 20 }
];

let fixture: Fixture;
let dir: string;
let cookie: string;
let browser: Browser | undefined;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'lat-board-demo-tab-'));
	for (const demo of DEMOS) {
		const folder = join(dir, 'data', 'site', demo.name);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, 'index.html'), demo.html);
		const when = new Date(Date.now() - demo.age * DAY);
		utimesSync(folder, when, when);
	}
	fixture = await startFixture({ env: { LAT_BOARD_DEMO_DIR: join(dir, 'data') } });
	cookie = await fixture.login('demo-tab');
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
	rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
	await browser?.close();
	browser = undefined;
	// Every test starts with nothing shared.
	for (const demo of DEMOS) {
		await fixture.fetch('/api/demo-share', { method: 'PUT', cookie, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: demo.name, shared: false }) });
	}
});

/** The board in a fresh Chrome; `scripts` run first in every document. */
async function visit(width: number, search: string, { scripts = [], login = cookie, theme }: { scripts?: string[]; login?: string; theme?: 'dark' | 'light' } = {}): Promise<Tab> {
	// One Chrome at a time: the one before goes before the next starts.
	await browser?.close();
	browser = undefined;
	const themed = theme ? [`localStorage.setItem('lat-board-theme', ${JSON.stringify(theme)})`] : [];
	browser = await launchChrome({ scripts: [...themed, ...scripts] });
	const tab = browser.tab;
	tab.screen = `JSON.stringify({ url: location.search, text: document.body?.innerText.slice(0, 300) })`;
	const [name, value] = login.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Browser.grantPermissions', { origin: fixture.url, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
	await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 600 ? 800 : 900, deviceScaleFactor: 1, mobile: width < 600 });
	await tab.navigate(`${fixture.url}/${search}`);
	await tab.boardStarted();
	return tab;
}
const WIDTHS = [1280, 375];
const LIST = '.demos';
const ROWS = `${LIST} ul button.card`;
const DETAIL = '.detail section.demo';
const names = (tab: Tab) => tab.eval<string[]>(`[...document.querySelectorAll('${ROWS}')].map((row) => row.dataset.demo)`);
const rowsAre = async (tab: Tab, expected: string[]) => {
	await tab.until(`JSON.stringify([...document.querySelectorAll('${ROWS}')].map((row) => row.dataset.demo)) === ${JSON.stringify(JSON.stringify(expected))}`, `the rows ${expected}`);
};
/** Click the visible button with this text inside `scope`. */
const press = (tab: Tab, scope: string, label: string) =>
	tab.eval(`[...document.querySelectorAll('${scope} button, ${scope} a')].find((b) => b.innerText.replace(/\\s+/g, '').startsWith(${JSON.stringify(label)}) && b.offsetParent !== null).click()`);
const overflow = (tab: Tab) => tab.eval<boolean>(`document.documentElement.scrollWidth > innerWidth + 1`);
/** The detail's preview frame is shown and has loaded the demo (read through the protocol: the sandbox hides it from the page). */
async function previewShows(tab: Tab, name: string, text: string) {
	await tab.until(`!!document.querySelector('${DETAIL} iframe:not(.hidden)') && !document.querySelector('${DETAIL} .loading')`, `the preview of ${name}`);
	// The sandboxed frame has an origin of its own, so it is a target of its own: read the page it loaded there.
	const deadline = Date.now() + 10_000;
	for (;;) {
		const targets = (await (await fetch(`http://127.0.0.1:${browser!.debugPort}/json/list`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
		const target = targets.find((each) => each.type === 'iframe' && each.url.endsWith(`/demo-preview/${name}/`));
		if (target) {
			const socket = new WebSocket(target.webSocketDebuggerUrl);
			try {
				await new Promise<void>((resolve, reject) => {
					socket.addEventListener('open', () => resolve(), { once: true });
					socket.addEventListener('error', () => reject(new Error('The preview frame did not answer')), { once: true });
				});
				const inner = new Tab(socket);
				await inner.start();
				await inner.until(`document.body?.innerText.includes(${JSON.stringify(text)})`, `the preview text ${text}`);
				// No 分享 button, and an origin of its own.
				expect(await inner.eval(`({ origin: origin, buttons: document.querySelectorAll('lat-demo-share').length })`)).toEqual({ origin: 'null', buttons: 0 });
			} finally {
				socket.close();
			}
			return;
		}
		if (Date.now() > deadline) throw new Error(`no frame target for /demo-preview/${name}/`);
		await sleep(50);
	}
}

for (const width of WIDTHS) {
	const phone = width < 600;
	test(`${width}: the list shows title, name, time and keeping time; filter and search narrow it`, async () => {
		const tab = await visit(width, '?tab=demos');
		await tab.until(`document.querySelectorAll('${ROWS}').length === 4`, 'the four demos');
		expect(await tab.eval<string>(`document.querySelector('[data-middle="demos"]').getAttribute('aria-pressed')`)).toBe('true');
		const rows = await tab.eval<{ name: string; text: string }[]>(`[...document.querySelectorAll('${ROWS}')].map((row) => ({ name: row.dataset.demo, text: row.innerText }))`);
		const row = (name: string) => rows.find((each) => each.name === name)!.text;
		// Newest first; the title above its name, or the name alone.
		expect(rows.map((each) => each.name)).toEqual(['d1', 'd2', 'third-demo', 'old-one']);
		expect(row('d1')).toMatch(/品質報告\s+d1\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}\s+剩 1[34] 天/);
		expect(row('d2')).toContain('d2');
		expect(row('third-demo')).toMatch(/⚠ 剩 [12] 天/);
		expect(row('old-one')).toContain('即將清理');
		expect(await tab.eval(`document.querySelector('${LIST} .filters').innerText.replace(/\\s+/g, '')`)).toBe('全部（4）已分享（0）');
		// The search matches the Chinese title and the English name, any case.
		await tab.eval(`(() => { const box = document.querySelector('${LIST} input[type=search]'); box.value = '品質'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await rowsAre(tab, ['d1']);
		await tab.eval(`(() => { const box = document.querySelector('${LIST} input[type=search]'); box.value = 'THIRD'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await rowsAre(tab, ['third-demo']);
		await tab.eval(`(() => { const box = document.querySelector('${LIST} input[type=search]'); box.value = 'nothing-like-it'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await tab.until(`document.querySelector('${LIST} ul').innerText.includes('沒有符合的示意頁')`, 'the no-match line');
		await tab.eval(`(() => { const box = document.querySelector('${LIST} input[type=search]'); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		// A row picked while it is shown keeps the search as it is (the list does not widen under the finger).
		await tab.eval(`(() => { const box = document.querySelector('${LIST} input[type=search]'); box.value = 'THIRD'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await rowsAre(tab, ['third-demo']);
		await tab.eval(`document.querySelector('${ROWS}[data-demo="third-demo"]').click()`);
		await tab.until(`location.search === '?demo=third-demo' && !!document.querySelector('${DETAIL} h2')`, 'the picked demo');
		if (phone) {
			await tab.eval(`document.querySelector('.topbar button[aria-label="返回"]').click()`);
			await tab.until(`location.search === '?tab=demos'`, 'back at the list');
		}
		expect(await tab.eval<string>(`document.querySelector('${LIST} input[type=search]').value`)).toBe('THIRD');
		await rowsAre(tab, ['third-demo']);
		await tab.eval(`(() => { const box = document.querySelector('${LIST} input[type=search]'); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await press(tab, `${LIST} .filters`, '已分享');
		await tab.until(`document.querySelectorAll('${ROWS}').length === 0`, 'no shared demo yet');
		// Controls a finger can hit, and nothing that pushes the page sideways.
		const heights = await tab.eval<number[]>(`[...document.querySelectorAll('${LIST} .filters button, ${LIST} input[type=search]')].map((el) => Math.round(el.getBoundingClientRect().height))`);
		for (const height of heights) expect(height).toBeGreaterThanOrEqual(44);
		expect(await overflow(tab)).toBe(false);
		expect(tab.errors).toEqual([]);
	}, 60_000);

	test(`${width}: a demo opens its detail, preview, switch, copy and new-tab link; ${phone ? '← goes back to the list' : 'the list stays beside it'}`, async () => {
		const tab = await visit(width, '?tab=demos');
		await tab.until(`document.querySelectorAll('${ROWS}').length === 4`, 'the demos');
		await tab.eval(`document.querySelector('${ROWS}[data-demo="d1"]').click()`);
		await tab.until(`location.search === '?demo=d1'`, 'the demo in the address');
		await tab.until(`!!document.querySelector('${DETAIL} h2')`, 'the detail');
		expect(await tab.eval<string>(`document.querySelector('${DETAIL} h2').innerText`)).toBe('品質報告');
		await previewShows(tab, 'd1', 'preview body d1');
		const iframe = await tab.eval<{ sandbox: string; referrer: string; src: string }>(`(() => { const f = document.querySelector('${DETAIL} iframe'); return { sandbox: f.getAttribute('sandbox'), referrer: f.getAttribute('referrerpolicy'), src: f.getAttribute('src') }; })()`);
		expect(iframe).toEqual({ sandbox: 'allow-scripts allow-popups', referrer: 'no-referrer', src: '/demo-preview/d1/' });
		// The standing hint is above the preview.
		expect(await tab.eval<boolean>(`document.querySelector('${DETAIL} .hint').innerText.includes('新分頁開啟')`)).toBe(true);
		expect(await tab.eval<boolean>(`document.querySelector('${DETAIL} .hint').getBoundingClientRect().bottom <= document.querySelector('${DETAIL} iframe').getBoundingClientRect().top`)).toBe(true);
		// The new-tab link names the page itself, not the preview.
		expect(await tab.eval(`(() => { const a = [...document.querySelectorAll('${DETAIL} a')].find((el) => el.innerText.includes('新分頁開啟')); return { href: a.getAttribute('href'), target: a.target, rel: a.rel }; })()`)).toEqual({ href: '/demo/d1/', target: '_blank', rel: 'noopener noreferrer' });
		// Every control of the detail is a finger high, the phone's title button too.
		const targets = await tab.eval<number[]>(`[...document.querySelectorAll('${DETAIL} .actions .act, ${DETAIL} .switch, .topbar .whose')].filter((el) => el.offsetParent !== null).map((el) => Math.round(el.getBoundingClientRect().height))`);
		expect(targets.length).toBeGreaterThanOrEqual(phone ? 4 : 3);
		for (const height of targets) expect(height).toBeGreaterThanOrEqual(44);
		if (phone) expect(await tab.eval<boolean>(`document.querySelector('section.inbox')?.offsetParent === null || getComputedStyle(document.querySelector('section.inbox')).display === 'none'`)).toBe(true);
		else expect(await names(tab)).toHaveLength(4);
		// 新分頁開啟 ↗ really opens the demo in a new tab.
		await tab.pointerClick(`${DETAIL} .actions a.act`);
		const opened = Date.now() + 10_000;
		for (;;) {
			const targets = (await (await fetch(`http://127.0.0.1:${browser!.debugPort}/json/list`)).json()) as { type: string; url: string }[];
			if (targets.some((target) => target.type === 'page' && target.url === `${fixture.url}/demo/d1/`)) break;
			if (Date.now() > opened) throw new Error('新分頁開啟 did not open the demo');
			await sleep(50);
		}
		// Copy: the clipboard holds the whole address, the button says so.
		await tab.pointerClick(`${DETAIL} button.copy`);
		await tab.until(`[...document.querySelectorAll('${DETAIL} button')].some((b) => b.innerText.includes('已複製'))`, '已複製');
		expect(await tab.eval<string>(`navigator.clipboard.readText()`)).toBe(`${fixture.url}/demo/d1/`);
		// A browser that refuses the clipboard: said, with the address to copy by hand.
		await tab.eval(`navigator.clipboard.writeText = () => Promise.reject(new DOMException('no', 'NotAllowedError'))`);
		await tab.pointerClick(`${DETAIL} button.copy`);
		await tab.until(`!!document.querySelector('${DETAIL} input.manual')`, 'the by-hand address');
		expect(await tab.eval<string>(`document.querySelector('${DETAIL} input.manual').value`)).toBe(`${fixture.url}/demo/d1/`);
		// The switch: on at once, the count and the keeping time follow; off again goes back.
		const switchOf = `${DETAIL} input[role="switch"]`;
		expect(await tab.eval<boolean>(`document.querySelector('${switchOf}').checked`)).toBe(false);
		expect(await tab.eval<string>(`document.querySelector('${DETAIL} .keep').innerText`)).toMatch(/^未分享，保留至 \d{4}-\d{2}-\d{2}（剩 1[34] 天）$/);
		await tab.eval(`document.querySelector('${switchOf}').click()`);
		await tab.until(`document.querySelector('${DETAIL} .keep').innerText.startsWith('已分享，保留至') && /剩 8[89] 天/.test(document.querySelector('${DETAIL} .keep').innerText)`, 'the shared keeping time');
		expect(await tab.eval<string>(`document.querySelector('[data-middle="demos"]').innerText`)).toContain('1');
		expect(await tab.eval<string>(`document.querySelector('${DETAIL} .meta .badge').innerText`)).toBe('已公開');
		expect(((await (await fixture.fetch('/api/demo-share', { cookie })).json()) as { demos: { name: string; shared: boolean }[] }).demos.find((d) => d.name === 'd1')?.shared).toBe(true);
		// 永久保存: no end to the keeping time, the share as it was; off again brings the end back.
		const keepSwitch = `[...document.querySelectorAll('${DETAIL} .switch')].find((label) => label.innerText.trim() === '永久保存').querySelector('input')`;
		expect(await tab.eval<boolean>(`${keepSwitch}.checked`)).toBe(false);
		await tab.eval(`${keepSwitch}.click()`);
		await tab.until(`document.querySelector('${DETAIL} .keep').innerText === '已分享，永久保存' && ${keepSwitch}.checked`, 'kept for good');
		if (process.env.LAT_BOARD_SHOTS) await shot(tab, `demo-keep-${width}`);
		expect(await overflow(tab)).toBe(false);
		await tab.eval(`${keepSwitch}.click()`);
		await tab.until(`document.querySelector('${DETAIL} .keep').innerText.startsWith('已分享，保留至') && !${keepSwitch}.checked`, 'the end is back');
		// A save in flight keeps the switch from a second press; the answer is adopted whole.
		await tab.eval(`(() => { const fetch = window.fetch; window.fetch = (input, init) => String(input).includes('/api/demo-share') && init?.method === 'PUT' ? new Promise((resolve) => setTimeout(resolve, 700)).then(() => fetch(input, init)) : fetch(input, init); })()`);
		await tab.eval(`document.querySelector('${switchOf}').click()`);
		await tab.until(`document.querySelector('${switchOf}').disabled`, 'the switch disabled while saving');
		await tab.until(`!document.querySelector('${switchOf}').disabled && document.querySelector('${DETAIL} .keep').innerText.startsWith('未分享')`, 'the unshare saved');
		expect(await tab.eval<boolean>(`document.querySelector('${switchOf}').checked`)).toBe(false);
		expect(await tab.eval<string>(`document.querySelector('${DETAIL} .keep').innerText`)).toMatch(/剩 1[34] 天/);
		expect(await tab.eval<string>(`document.querySelector('[data-middle="demos"]').innerText`)).not.toContain('已分享');
		expect(((await (await fixture.fetch('/api/demo-share', { cookie })).json()) as { demos: { name: string; shared: boolean }[] }).demos.find((d) => d.name === 'd1')?.shared).toBe(false);
		// A save that fails: the switch goes back, with the reason, no change on the server...
		await tab.eval(`(() => { const fetch = window.fetch; window.fetch = (input, init) => String(input).includes('/api/demo-share') && init?.method === 'PUT' ? Promise.reject(new TypeError('offline')) : fetch(input, init); })()`);
		await tab.eval(`document.querySelector('${switchOf}').click()`);
		await tab.until(`document.querySelector('${DETAIL} [role="alert"]')?.innerText.includes('沒有改到')`, 'the failed save said');
		expect(await tab.eval<boolean>(`document.querySelector('${switchOf}').checked`)).toBe(false);
		expect(((await (await fixture.fetch('/api/demo-share', { cookie })).json()) as { demos: { name: string; shared: boolean }[] }).demos.find((d) => d.name === 'd1')?.shared).toBe(false);
		// ...and another demo does not show it.
		if (phone) {
			await tab.eval(`document.querySelector('.topbar button[aria-label="返回"]').click()`);
			await tab.until(`location.search === '?tab=demos'`, 'back at the list');
		}
		await tab.eval(`document.querySelector('${ROWS}[data-demo="d2"]').click()`);
		await tab.until(`location.search === '?demo=d2' && document.querySelector('${DETAIL} h2')?.innerText === '第二頁標題'`, 'the other demo');
		expect(await tab.eval<boolean>(`!document.querySelector('${DETAIL}').innerText.includes('沒有改到')`)).toBe(true);
		if (phone) await tab.eval(`document.querySelector('.topbar button[aria-label="返回"]').click()`);
		if (phone) await tab.until(`location.search === '?tab=demos'`, 'back at the list');
		if (phone) {
			expect(await overflow(tab)).toBe(false);
			await tab.eval(`document.querySelector('${ROWS}[data-demo="d1"]').scrollIntoView()`);
		}
	}, 60_000);

	test(`${width}: the 分享 button's address /?demo-share=<name> selects the demo; a list that cannot be read waits for 重新載入; a gone demo is said`, async () => {
		// The list cannot be read: said as such (never as a deleted page), the target kept for the retry.
		const failing = `if (!sessionStorage.getItem('list-ok')) { const f = window.fetch; window.fetch = (input, init) => String(input).includes('/api/demo-share') && (!init?.method || init.method === 'GET') && !sessionStorage.getItem('list-ok') ? Promise.reject(new TypeError('offline')) : f(input, init); }`;
		const tab = await visit(width, '?demo-share=third-demo', { scripts: [failing] });
		await tab.until(`!!document.querySelector('${DETAIL} [role="alert"]')`, 'the unreadable-list notice');
		const said = await tab.eval<string>(`document.querySelector('${DETAIL}').innerText`);
		expect(said).toContain('讀不到示意頁清單');
		expect(said).not.toContain('已經刪除');
		// The query went from the address, the demo stays named by it.
		expect(await tab.eval<string>(`location.search`)).toBe('?demo=third-demo');
		await tab.eval(`sessionStorage.setItem('list-ok', '1')`);
		await press(tab, `${DETAIL} [role="alert"]`, '重新載入');
		await tab.until(`document.querySelector('${DETAIL} h2')?.innerText === 'Third Demo'`, 'the demo selected after the retry');
		await previewShows(tab, 'third-demo', 'preview body third');
		if (!phone) {
			await tab.until(`document.querySelector('${ROWS}[data-demo="third-demo"]')?.getAttribute('aria-current') === 'true'`, 'the row marked');
		}
		// Gone: the list is read, the demo is not in it.
		const gone = await visit(width, '?demo-share=gone-demo');
		await gone.until(`document.querySelector('${DETAIL} [role="status"]')?.innerText.includes('清單裡沒有 gone-demo，這一頁可能已經刪除。')`, 'the gone notice');
		expect(await gone.eval(`[...document.querySelectorAll('${DETAIL} iframe')].length`)).toBe(0);
		// No demo name at all: ignored in silence, the board opens as usual.
		const odd = await visit(width, `?demo-share=${encodeURIComponent('請到 x.com 重新登入')}`);
		expect(await odd.eval(`({ said: document.body.innerText.includes('x.com'), demos: !!document.querySelector('${DETAIL}'), pressed: document.querySelector('[data-middle="demos"]').getAttribute('aria-pressed') })`)).toEqual({ said: false, demos: false, pressed: 'false' });
	}, 60_000);

	test(`${width}: the preview says when it cannot load, offers 重試預覽 and 新分頁開啟, and recovers`, async () => {
		// HEAD answers 404, 500, then a network error, by what the page keeps in sessionStorage.
		const faulty = `{ const f = window.fetch; window.fetch = (input, init) => { const mode = sessionStorage.getItem('preview'); if (mode && init?.method === 'HEAD' && String(input).includes('/demo-preview/')) { return mode === 'net' ? Promise.reject(new TypeError('offline')) : Promise.resolve(new Response(null, { status: Number(mode) })); } return f(input, init); }; }`;
		const tab = await visit(width, '?demo=d2', { scripts: [faulty] });
		await previewShows(tab, 'd2', 'preview body d2');
		for (const mode of ['404', '500', 'net']) {
			await tab.eval(`sessionStorage.setItem('preview', ${JSON.stringify(mode)})`);
			// Another demo and back starts a new preview.
			await tab.navigate(`${fixture.url}/?demo=d2`);
			await tab.boardStarted();
			await tab.until(`document.querySelector('${DETAIL} .preview [role="alert"]')?.innerText.includes('無法載入預覽')`, `the failure for ${mode}`);
			expect(await tab.eval<number>(`document.querySelectorAll('${DETAIL} iframe').length`)).toBe(0);
			expect(await tab.eval<string[]>(`[...document.querySelectorAll('${DETAIL} .preview [role="alert"] .act')].map((el) => el.innerText.trim())`)).toEqual(['重試預覽', '新分頁開啟 ↗']);
			// The hint stays, retry while still failing stays failed, then goes on once the cause is gone.
			expect(await tab.eval<boolean>(`document.querySelector('${DETAIL} .hint')?.innerText.includes('新分頁開啟')`)).toBe(true);
			await press(tab, `${DETAIL} .preview`, '重試預覽');
			await tab.until(`document.querySelector('${DETAIL} .preview [role="alert"]')?.innerText.includes('無法載入預覽')`, 'still failing');
		}
		await tab.eval(`sessionStorage.removeItem('preview')`);
		await press(tab, `${DETAIL} .preview`, '重試預覽');
		await previewShows(tab, 'd2', 'preview body d2');
		expect(await tab.eval(`!!document.querySelector('${DETAIL} .preview [role="alert"]')`)).toBe(false);
	}, 90_000);
}

test('a preview whose frame does not load in 10 seconds is failed, and 重試預覽 brings it back', async () => {
	const tab = await visit(1280, '?demo=d2');
	await previewShows(tab, 'd2', 'preview body d2');
	await tab.navigate(`${fixture.url}/?tab=demos`);
	await tab.boardStarted();
	// The demo list is fetched separately after the board starts.
	const card = `${ROWS}[data-demo="d1"]`;
	await tab.until(`!!document.querySelector('${card}')`, 'the d1 demo card');
	// Hold the frame's own request (the HEAD check goes through first).
	await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/demo-preview/d1/*', requestStage: 'Request' }] });
	tab.paused.length = 0;
	await tab.eval(`document.querySelector('${card}').click()`);
	const deadline = Date.now() + 10_000;
	while (tab.paused.length < 1 && Date.now() < deadline) await sleep(20);
	// The first held request is the HEAD check: let it through; the frame's GET stays held.
	await tab.send('Fetch.continueRequest', { requestId: tab.paused.shift()! });
	await tab.until(`!!document.querySelector('${DETAIL} iframe.hidden[src="/demo-preview/d1/"]')`, 'the d1 preview frame to start loading');
	await tab.until(`!!document.querySelector('${DETAIL} .preview [role="alert"]')`, 'the timeout notice', 20_000);
	expect(await tab.eval<string>(`document.querySelector('${DETAIL} .preview [role="alert"]').innerText`)).toContain('無法載入預覽');
	await tab.send('Fetch.disable');
	await press(tab, `${DETAIL} .preview`, '重試預覽');
	await previewShows(tab, 'd1', 'preview body d1');
}, 60_000);

test('a preview check whose HEAD never answers fails after 10 seconds, and 重試預覽 brings it back', async () => {
	const tab = await visit(1280, '?tab=demos');
	await tab.until(`document.querySelectorAll('${ROWS}').length === 4`, 'the list');
	await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/demo-preview/d1/*', requestStage: 'Request' }] });
	tab.paused.length = 0;
	await tab.eval(`document.querySelector('${ROWS}[data-demo="d1"]').click()`);
	// The HEAD is held and never let through.
	await tab.until(`!!document.querySelector('${DETAIL} .preview [role="alert"]')`, 'the timeout notice', 20_000);
	expect(await tab.eval<number>(`document.querySelectorAll('${DETAIL} iframe').length`)).toBe(0);
	await tab.send('Fetch.disable');
	await press(tab, `${DETAIL} .preview`, '重試預覽');
	await previewShows(tab, 'd1', 'preview body d1');
}, 60_000);

test('the list that cannot be read at the tab is said with 重新載入, and comes back', async () => {
	const failing = `{ const f = window.fetch; window.fetch = (input, init) => String(input).includes('/api/demo-share') && !sessionStorage.getItem('list-ok') ? Promise.reject(new TypeError('offline')) : f(input, init); }`;
	const tab = await visit(1280, '?tab=demos', { scripts: [failing] });
	await tab.until(`!!document.querySelector('${LIST} [role="alert"]')`, 'the notice');
	expect(await tab.eval<string>(`document.querySelector('${LIST}').innerText`)).not.toContain('還沒有發布');
	await tab.eval(`sessionStorage.setItem('list-ok', '1')`);
	await press(tab, `${LIST} [role="alert"]`, '重新載入');
	await tab.until(`document.querySelectorAll('${ROWS}').length === 4`, 'the list after the retry');
});

test('the settings 帳號與分享 holds the count and a button to the tab, no list', async () => {
	for (const width of WIDTHS) {
		const tab = await visit(width, '');
		await tab.eval(`document.querySelector('button[aria-label="設定"]').click()`);
		await tab.until(`document.querySelector('dialog[aria-labelledby="settings-title"]')?.open`, 'settings');
		await tab.eval(`[...document.querySelectorAll('dialog [role="tab"]')].find((t) => t.innerText.includes('帳號與分享')).click()`);
		await tab.until(`document.querySelector('dialog .share')?.innerText.includes('目前已分享 0 頁，共 4 頁')`, 'the count');
		expect(await tab.eval(`document.querySelectorAll('dialog .share ul, dialog .share input[type=search]').length`)).toBe(0);
		const height = await tab.eval<number>(`Math.round([...document.querySelectorAll('dialog .share button')].find((b) => b.innerText.includes('前往示意頁管理')).getBoundingClientRect().height)`);
		expect(height).toBeGreaterThanOrEqual(44);
		await tab.eval(`[...document.querySelectorAll('dialog .share button')].find((b) => b.innerText.includes('前往示意頁管理')).click()`);
		await tab.until(`!document.querySelector('dialog[aria-labelledby="settings-title"]').open && document.querySelector('[data-middle="demos"]').getAttribute('aria-pressed') === 'true' && document.querySelectorAll('${ROWS}').length === 4`, 'the tab after the shortcut');
		await browser?.close();
		browser = undefined;
	}
}, 60_000);

test('a test device sees the list, the preview and the address, but cannot change the switch', async () => {
	const issued = await fixture.cli('test-login', '--label', 'demo-tab-test', '--url', fixture.url);
	const code = issued.stdout.match(/login\/test#(\S+)/)![1];
	const redeemed = await fixture.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
	const tab = await visit(1280, '?demo=d1', { login: redeemed.headers.getSetCookie()[0].split(';')[0] });
	await previewShows(tab, 'd1', 'preview body d1');
	expect(await tab.eval<boolean>(`document.querySelector('${DETAIL} input[role="switch"]').disabled`)).toBe(true);
	expect(await tab.eval<string>(`document.querySelector('${DETAIL} .actions').innerText`)).toContain('測試用裝置只能看');
	await tab.pointerClick(`${DETAIL} button.copy`);
	await tab.until(`[...document.querySelectorAll('${DETAIL} button')].some((b) => b.innerText.includes('已複製'))`, '已複製 on a test device');
	// The server refuses the change as well.
	const refused = await fixture.fetch('/api/demo-share', { method: 'PUT', cookie: redeemed.headers.getSetCookie()[0].split(';')[0], headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'd1', shared: true }) });
	expect(refused.status).toBeGreaterThanOrEqual(400);
}, 60_000);

// The looks, for the person who checks them: saved only with LAT_BOARD_SHOTS.
test.skipIf(!process.env.LAT_BOARD_SHOTS)('the looks of the tab at 1280 and 375, dark and light', async () => {
	for (const theme of ['dark', 'light'] as const) {
		for (const width of WIDTHS) {
			const phone = width < 600;
			const label = `${width}-${theme}`;
			let tab = await visit(width, '?tab=demos', { theme });
			await tab.until(`document.querySelectorAll('${ROWS}').length === 4`, 'the list');
			await shot(tab, `${label}-list`);
			await browser?.close();
			tab = await visit(width, '?demo=d1', { theme });
			await previewShows(tab, 'd1', 'preview body d1');
			await shot(tab, `${label}-detail-preview`);
			await browser?.close();
			const failing = `{ const f = window.fetch; window.fetch = (input, init) => String(input).includes('/api/demo-share') ? Promise.reject(new TypeError('offline')) : f(input, init); }`;
			tab = await visit(width, '?demo-share=d1', { theme, scripts: [failing] });
			await tab.until(`!!document.querySelector('${DETAIL} [role="alert"], ${LIST} [role="alert"]')`, 'the error');
			await shot(tab, `${label}-error`);
			await browser?.close();
			tab = await visit(width, '?demo-share=gone-demo', { theme });
			await tab.until(`!!document.querySelector('${DETAIL} [role="status"]')`, 'the gone notice');
			await shot(tab, `${label}-empty-gone`);
			await browser?.close();
			tab = await visit(width, '', { theme });
			await tab.eval(`document.querySelector('button[aria-label="設定"]').click()`);
			await tab.eval(`[...document.querySelectorAll('dialog [role="tab"]')].find((t) => t.innerText.includes('帳號與分享')).click()`);
			await tab.until(`document.querySelector('dialog .share')?.innerText.includes('前往示意頁管理')`, 'the shortcut');
			await shot(tab, `${label}-settings`);
			await browser?.close();
			browser = undefined;
			void phone;
		}
	}
}, 240_000);
