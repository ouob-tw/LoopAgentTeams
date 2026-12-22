// The 常駐 Agent tab (#1012) in a real browser, wide and at a phone's width: the cards and page of
// each state, the tab's number, and pause／resume／start. With LAT_BOARD_SHOTS set it saves each
// state, wide and phone, dark and light. Skipped when the host has no Chrome.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { BOARD_STARTED, CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';
import { residentBoard, status } from '../resident-fixture.ts';

let f: Awaited<ReturnType<typeof residentBoard>>;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const recent = () => [
	{ at: iso(3 * 60_000), result: 'replied', draft: null, ms: 6000, failure: null },
	{ at: iso(9 * 60_000), result: 'draft_pending', draft: 2, ms: 8000, failure: null },
	{ at: iso(31 * 60_000), result: 'draft_sent', draft: 1, ms: 7000, failure: null },
	{ at: iso(58 * 60_000), result: 'failed', draft: null, ms: null, failure: 'send_timeout' },
	{ at: iso(26 * 3600_000), result: 'unknown', draft: null, ms: 4000, failure: null },
	{ at: iso(27 * 3600_000), result: 'draft_dropped', draft: 3, ms: null, failure: null }
];
const reported = (overrides: Record<string, unknown> = {}) => status({ lastDoneAt: iso(3 * 60_000), recent: recent(), since: iso(4000), ...overrides });

beforeAll(async () => {
	if (!CHROME) return;
	f = await residentBoard({ LAT_BOARD_RESIDENTS_SECONDS: '1' });
	cookie = await f.board.login();
}, 30_000);
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});
afterAll(async () => {
	await f?.stop();
});

async function visit(width: number, search: string, scheme = 'dark') {
	browser = await launchChrome({ screen: `({ page: document.querySelector(".detail")?.innerText, errors: location.search })` });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: f.board.url });
	await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.navigate(`${f.board.url}/${search}`);
	await tab.until(BOARD_STARTED);
}
const text = (selector: string) => `(document.querySelector(${JSON.stringify(selector)})?.innerText ?? '')`;
const shows = (selector: string, words: string) => tab.until(`${text(selector)}.includes(${JSON.stringify(words)})`, `${selector} shows ${words}`);
const press = async (selector: string) => {
	await tab.until(`!!document.querySelector(${JSON.stringify(selector)}) && !document.querySelector(${JSON.stringify(selector)}).disabled`, selector);
	await tab.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
};
const FITS = `document.documentElement.scrollWidth <= window.innerWidth`;

test.skipIf(!CHROME)('the empty tab says so, and the tab shows no number', async () => {
	await visit(1280, '?tab=residents');
	await shows('.inbox', '還沒有常駐 Agent。');
	expect(await tab.eval(text('[data-middle="residents"]'))).toBe('常駐 Agent');
	await shot(tab, 'empty-wide-dark');
}, TEST_MS);

test.skipIf(!CHROME)('cards and page follow the agent; pause, resume and start work on a phone', async () => {
	await f.register('line', 'LINE 小號', reported({ needsYou: { drafts: [1, 2], gaveUp: 1 } }));
	await f.register('other', '另一個常駐 Agent', reported({ recent: [] }));
	await visit(390, '?tab=residents');
	await shows('[data-resident="line"]', '需要你・2 則草稿');
	await shows('[data-resident="other"]', '待命');
	expect(await tab.eval(`document.querySelector('[data-middle="residents"] small')?.firstChild.textContent`)).toBe('1');
	await press('[data-resident="line"]');
	await shows('[data-resident-page="line"]', '草稿 2 則（1、2）請到聊天軟體同意');
	await shows('[data-resident-page="line"]', '放棄重試 1 次');
	await shows('[data-resident-page="line"]', '草稿 2 待同意');
	expect(await tab.eval(FITS)).toBe(true);
	await press('[data-action="pause"]');
	await shows('[data-resident-page="line"] [data-state]', '已暫停');
	await press('[data-action="resume"]');
	await shows('[data-resident-page="line"] [data-state]', '需要你');
	f.service('line.service', 'inactive');
	await shows('[data-resident-page="line"] [data-state]', 'Agent 服務沒在跑');
	await shows('[data-action="restart"]', '啟動');
	await press('[data-action="restart"]');
	await shows('[data-resident-page="line"] [data-state]', '需要你');
	f.write('line.plan', { pause: { fail: 'x' } });
	await press('[data-action="pause"]');
	await shows('[data-resident-page="line"] [role="alert"]', '暫停失敗');
	f.write('line.plan', {});
}, TEST_MS);

test.skipIf(!CHROME)('what the agent cannot know reads as unknown, and drafts are counted in any state', async () => {
	f.write('line.json', reported({ activity: 'working', since: null, model: null, needsYou: { drafts: [4, 5], gaveUp: 0 }, recent: [{ at: iso(1000), result: 'replied', draft: null, ms: null, failure: null }] }));
	f.write('other.json', reported({ lastDoneAt: null }));
	await visit(1280, '?resident=line');
	await shows('[data-resident-page="line"]', '草稿 2 則（4、5）請到聊天軟體同意');
	await shows('[data-resident-page="line"]', '模型不明');
	await shows('[data-resident-page="line"]', '耗時不明');
	await shows('[data-resident="line"]', '開始時間不明');
	await shows('[data-resident="other"]', '上次處理時間不明');
	f.write('line.json', reported({ connections: [{ name: 'LINE 連線', ok: false, since: null }] }));
	await shows('[data-resident-page="line"]', '中斷（開始時間不明）');
	await shows('[data-resident="line"]', '中斷時間不明');
}, TEST_MS);

for (const width of [390, 1280]) {
	test.skipIf(!CHROME)(`${width}px: durations keep the right column, and the page has room at its sides`, async () => {
		f.write('line.plan', {});
		f.service('line.service', 'active');
		f.write('line.json', reported());
		await visit(width, '?resident=line');
		await shows('[data-resident-page="line"]', '查看原因');
		const rows = await tab.eval<{ right: number; edge: number; top: number; link: number | null; tap: number | null }[]>(
			`[...document.querySelectorAll('[data-resident-page] li.row')].map((row) => { const time = row.querySelector('.right').getBoundingClientRect(); const link = row.querySelector('summary')?.getBoundingClientRect(); return { right: time.right, edge: row.getBoundingClientRect().right, top: time.bottom, link: link ? link.top : null, tap: link ? link.height : null }; })`
		);
		expect(rows.filter((row) => row.link !== null).length).toBeGreaterThan(0);
		for (const row of rows) {
			expect(Math.abs(row.right - row.edge)).toBeLessThan(1);
			if (row.link === null) continue;
			expect(row.link).toBeGreaterThanOrEqual(row.top);
			expect(row.tap!).toBeGreaterThanOrEqual(44);
		}
		if (width === 390) {
			const box = await tab.eval<{ left: number; right: number }>(`(() => { const b = document.querySelector('[data-resident-page] li.row').getBoundingClientRect(); return { left: b.left, right: window.innerWidth - b.right }; })()`);
			expect(box.left).toBeGreaterThanOrEqual(15);
			expect(box.right).toBeGreaterThanOrEqual(15);
		}
		for (const scheme of ['dark', 'light']) {
			await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
			await shot(tab, `fixed-rows-${width}-${scheme}`);
		}
	}, TEST_MS);

	test.skipIf(!CHROME)(`${width}px: before a status was ever read neither pause nor resume is offered`, async () => {
		const id = `never${width}`;
		f.write(`${id}.plan`, { status: { fail: 'x' } });
		await f.register(id, '還沒讀到');
		await visit(width, `?resident=${id}`);
		await shows(`[data-resident-page="${id}"]`, '無法讀取');
		const offered = await tab.eval<string[]>(`[...document.querySelectorAll('[data-resident-page] [data-action]')].filter((b) => !b.disabled).map((b) => b.dataset.action)`);
		expect(offered).toEqual(['restart']);
		for (const scheme of ['dark', 'light']) {
			await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
			await shot(tab, `fixed-never-${width}-${scheme}`);
		}
		await f.cli('remove', id);
	}, TEST_MS);
}

test.skipIf(!CHROME || !process.env.LAT_BOARD_SHOTS)('screenshots of each state', async () => {
	const states: [string, Record<string, unknown>, Record<string, unknown>?, string?][] = [
		['working', { activity: 'working' }],
		['needs', { needsYou: { drafts: [1, 2], gaveUp: 0 } }],
		['idle', {}],
		['paused', { paused: true, waiting: 3 }],
		['pausing', { paused: true, activity: 'working' }],
		['quota', { activity: 'blocked', reason: 'quota', retryAt: iso(-20 * 60_000) }],
		['login', { activity: 'blocked', reason: 'login', retryAt: iso(-20 * 60_000) }],
		['disconnected', { connections: [{ name: 'LINE 連線', ok: false, since: iso(10 * 60_000) }], waiting: null }],
		['stopped', {}, undefined, 'inactive'],
		['unreadable', {}, { status: { fail: 'x' } }]
	];
	for (const [name, overrides, plan, service] of states) {
		f.write('line.json', reported(overrides));
		f.write('line.plan', plan ?? {});
		f.service('line.service', service ?? 'active');
		for (const [width, size] of [[1280, 'wide'], [390, 'phone']] as const)
			for (const scheme of ['dark', 'light']) {
				await visit(width, width > 761 ? '?resident=line' : '?tab=residents', scheme);
				await tab.until(`document.querySelector('[data-resident="line"] [data-state]') && !document.body.innerText.includes('讀取中')`);
				await new Promise((resolve) => setTimeout(resolve, 1500));
				if (width < 761) {
					await shot(tab, `${name}-${size}-${scheme}-list`);
					await press('[data-resident="line"]');
				}
				await shows('[data-resident-page="line"]', 'LINE 小號');
				expect(await tab.eval(FITS)).toBe(true);
				await shot(tab, `${name}-${size}-${scheme}`);
				await browser!.close();
				browser = undefined;
			}
	}
}, 300_000);
