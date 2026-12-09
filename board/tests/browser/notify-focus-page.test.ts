// A notification about one waiting item (#875) opens the board at that item: the 任務提案, the pd
// request or the demo share request, the second of two of each kind. Both ways a click reaches the
// page are taken, as static/pd-sw.js makes them (tests/unit/pd-sw.test.ts): a board tab already open
// gets a `focus-item` message, and with none the board opens at `/?focus=…&id=…`. Either way, on a
// phone and a wide screen, that one card is on screen, not covered, and marked (an accent frame no
// other card has); the address no longer names it afterwards. An item no longer waiting is said so.
// Frames go to LAT_BOARD_SHOTS when it is set.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { type Fixture } from '../harness.ts';
import { BOARD_STARTED, CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';
import { commandTask, parsed, submit, withAgents } from '../task-proposal-fixture.ts';
import { FOCUS_GONE, focusSearch, type PushFocus } from '../../src/lib/board/push-focus.ts';
import { publishedFolder } from '../../src/lib/server/demo-share-requests.ts';

const SIZES = [
	{ name: 'phone', width: 375, height: 812 },
	{ name: 'wide', width: 1280, height: 800 }
];

let fixture: Fixture | undefined;
let browser: Browser | undefined;
let tab: Tab;
let dir: string;
let proposals: string[] = [];

const pdRequest = (id: number, item: string) => ({
	id, daemon: 'start-1', waiting: 2, remaining: 800, caller: 'claude', item, item_id: `item-${id}`,
	fields: ['password'], argv: ['gh', 'api', 'user'], cwd: '/home/u/work'
});

function askToShare(name: string) {
	const site = join(dir, 'data', 'site', name);
	mkdirSync(site, { recursive: true });
	writeFileSync(join(site, 'index.html'), `<!doctype html><title>${name}</title>`);
	const requests = join(dir, 'data', 'share-requests');
	mkdirSync(requests, { recursive: true });
	writeFileSync(join(requests, `${name}.json`), JSON.stringify({ name, folder: publishedFolder(join(dir, 'data', 'site'), name), at: new Date(Date.now() - 60_000).toISOString(), by: 'keti-impl744-nuniva' }));
}

/** Each kind's second item, and where its card is. */
const ITEMS: { focus: PushFocus; card: () => string; other: () => string }[] = [
	{ focus: { kind: 'task-proposal', id: '' }, card: () => `[data-proposal="${proposals[1]}"]`, other: () => `[data-proposal="${proposals[0]}"]` },
	{ focus: { kind: 'pd', id: 'start-1#8' }, card: () => '.pd [data-pd-request="8"]', other: () => '.pd [data-pd-request="7"]' },
	{ focus: { kind: 'demo-share', id: 'shot-b' }, card: () => '[data-share-request="shot-b"]', other: () => '[data-share-request="shot-a"]' }
];
const focusOf = (item: (typeof ITEMS)[number]): PushFocus => (item.focus.kind === 'task-proposal' ? { ...item.focus, id: proposals[1] } : item.focus);

/** 'ok' when `card` is the one marked card, its head on screen and nothing over it; else what is wrong. */
const MARKED = (card: string, other: string) => `(() => {
	const marked = [...document.querySelectorAll('[data-focused]')];
	const card = document.querySelector(${JSON.stringify(card)});
	if (!card) return 'no card';
	if (marked.length !== 1 || marked[0] !== card) return 'marked: ' + marked.map((element) => element.outerHTML.slice(0, 60)).join(' | ');
	const other = document.querySelector(${JSON.stringify(other)});
	if (!other) return 'the other card is not there';
	if (getComputedStyle(other).outlineStyle !== 'none') return 'the other card is framed too';
	const style = getComputedStyle(card);
	if (style.outlineStyle !== 'solid' || parseFloat(style.outlineWidth) < 3) return 'not framed: ' + style.outlineStyle + ' ' + style.outlineWidth;
	const box = card.getBoundingClientRect();
	if (box.top < 0 || box.top > innerHeight - 48 || box.left < 0 || box.right > innerWidth + 0.5) return 'off screen: ' + JSON.stringify(box);
	const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 16);
	if (!card.contains(hit)) return 'covered by ' + (hit ? hit.tagName + '.' + hit.className : 'nothing');
	return 'ok';
})()`;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'lat-board-notify-focus-'));
	const started = await withAgents(
		[
			{ name: 'ctrl', client: 'claude' },
			{ name: 'luna', client: 'codex' }
		],
		{ env: { LAT_BOARD_PD_SECONDS: '1', LAT_BOARD_DEMO_DIR: join(dir, 'data') } },
		(board) => (fixture = board)
	);
	for (const [agent, name] of [
		[started.agents[0], '每日備份'],
		[started.agents[1], '每週清理']
	] as const) {
		const reply = parsed(await submit(started.board, agent, commandTask(agent.folder, { name })));
		expect(reply).toMatchObject({ ok: true, status: 'pending' });
		proposals.push(reply.id);
	}
	writeFileSync(join(started.board.dir, 'pd.json'), JSON.stringify({ pending: [pdRequest(7, 'GitHub token'), pdRequest(8, 'npm token')] }));
	askToShare('shot-a');
	askToShare('shot-b');
	await started.board.refresh(await started.board.login());
	browser = await launchChrome();
	tab = browser.tab;
	const cookie = await started.board.login();
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: started.board.url });
}, 60_000);
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
	rmSync(dir, { recursive: true, force: true });
});

/** The board at `path`, started, with pd's two requests read. */
async function open(path: string) {
	await tab.navigate(`${fixture!.url}${path}`);
	await tab.until(BOARD_STARTED, 'the board started');
}

/** A frame in the light and the dark theme. */
async function frames(name: string) {
	await shot(tab, name);
	await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
	await shot(tab, `${name}-dark`);
	await tab.send('Emulation.setEmulatedMedia', { features: [] });
}

/** A frame taken at once, mid-way through what the page is doing. */
async function frameNow(name: string) {
	const folder = process.env.LAT_BOARD_SHOTS;
	if (!folder) return;
	const { data } = (await tab.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
	writeFileSync(join(folder, `${name}.png`), Buffer.from(data, 'base64'));
}

const message = (focus: PushFocus) => `navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'focus-item', focus: ${JSON.stringify(focus)} } }))`;

for (const size of SIZES) {
	test.skipIf(!CHROME)(`${size.name}: a fresh open and an open tab each land on the second item of each kind, marked`, async () => {
		await tab.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: size.width < 761 });
		for (const item of ITEMS) {
			const focus = focusOf(item);
			// With no board tab: the worker opens the board at the item.
			await open(`/${focusSearch(focus)}`);
			await tab.until(`${MARKED(item.card(), item.other())} === 'ok'`, `${focus.kind}: opened at, marked (${size.name})`, 15_000);
			expect(await tab.eval<string>('location.search')).not.toContain('focus=');
			await frames(`notify-focus-${size.name}-${focus.kind}-fresh`);

			// A board tab already open, showing another screen (the new-controller form): the worker's
			// message has it show the item.
			await open('/?launch');
			await tab.until(`!document.querySelector('[data-focused]')`, 'nothing marked before the click');
			await tab.eval(message(focus));
			await frameNow(`notify-focus-${size.name}-${focus.kind}-open-tab-0-moving`);
			await tab.until(`${MARKED(item.card(), item.other())} === 'ok'`, `${focus.kind}: shown in the open tab, marked (${size.name})`, 15_000);
			await frames(`notify-focus-${size.name}-${focus.kind}-open-tab`);
		}
		expect(tab.errors).toEqual([]);
	});
}

test.skipIf(!CHROME)('a demo share request is shown even when the 待辦 list was left on 已處理', async () => {
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
	await open('/');
	await tab.eval(`[...document.querySelectorAll('button')].find((button) => button.textContent.startsWith('已處理')).click()`);
	await tab.until(`!document.querySelector('[data-share-request]')`, 'the 已處理 list shown');
	const item = ITEMS[2];
	await tab.eval(message(focusOf(item)));
	await tab.until(`${MARKED(item.card(), item.other())} === 'ok'`, 'the share request shown and marked', 15_000);
	expect(tab.errors).toEqual([]);
});

test.skipIf(!CHROME)('an item no longer waiting is said so, and nothing is marked', async () => {
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
	await open('/');
	await tab.eval(message({ kind: 'task-proposal', id: 'gone0000' }));
	await tab.until(`document.body.innerText.includes(${JSON.stringify(FOCUS_GONE['task-proposal'])})`, 'the toast', 15_000);
	expect(await tab.eval('document.querySelectorAll("[data-focused]").length')).toBe(0);
	await frames('notify-focus-wide-gone');
	await open(`/${focusSearch({ kind: 'pd', id: 'start-1#99' })}`);
	await tab.until(`document.body.innerText.includes(${JSON.stringify(FOCUS_GONE.pd)})`, 'the toast on a fresh open', 15_000);
	expect(tab.errors).toEqual([]);
});
