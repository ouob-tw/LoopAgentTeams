// 查看對話 on a pd request's card, in a real browser: headless Chrome driven over its DevTools
// protocol, on the built board with a fake pd (tests/fake-pd.mjs) and conversations the fake
// helper pages through. The caller's conversation opens at the `pd run` that made the request,
// marked (also when the conversation shows its command only as `cd …`), and marked 可能不準 too
// when pd did not vouch for the caller; with no such step near the request's time it opens at the newest part and says so; a caller the board does not know has no
// button. Skipped when the host has no Chrome.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { question, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, TEST_MS, WHEEL_WINDOW, type Browser } from '../browser.ts';

const SCREEN = `({ search: location.search, pd: document.querySelector('.inbox .pd')?.innerText ?? '' })`;

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
const now = Date.now();
const iso = (ago: number) => new Date(now - ago * 1000).toISOString();

const checked = (name: string, client: string, verified: boolean) => ({
	name, client, group: null, orchestrator: true, source: 'auto', pid: verified ? 4242 : null, start_time: verified ? 98765 : null, program: verified ? client : null, verified, notice: '程序樹查證，非防竄改'
});
const request = (id: number, waiting: number, caller: string, extra: Record<string, unknown> = {}) => ({
	id, waiting, remaining: 600, caller, item: `item ${id}`, item_id: `item-${id}`, fields: ['password'], argv: ['python3', '/home/u/tools/npm_login.py'], cwd: '/home/u/project', ...extra
});
const setPd = (pending: unknown[]) => writeFileSync(join(fixture.dir, 'pd.json'), JSON.stringify({ pending }));
const talk = (session: string, items: Record<string, unknown>[]) =>
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), items.map((item) => JSON.stringify(item) + '\n').join(''));
const tool = (ago: number, name: string, detail: string) => ({ kind: 'tool', time: iso(ago), name, label: '執行指令', detail, error: false });

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_PD_SECONDS: '1' } });
	const luna = fixture.bound('lat', 'luna', { session_id: 's-luna' });
	const rana = fixture.bound('shop', 'rana', { session_id: 's-rana', client: 'codex' });
	fixture.list([luna, rana]);
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	talk('s-luna', [
		{ kind: 'user', text: '登入 npm', time: iso(600) },
		tool(100, 'Bash', 'ls /home/u/tools'),
		tool(90, 'Bash', 'pd run --item npm-s1 -- python3 /home/u/tools/npm_login.py'),
		{ kind: 'assistant', text: '等你核准 pd 請求。', time: iso(30) }
	]);
	talk('s-rana', [{ kind: 'user', text: '查一下帳號', time: iso(300) }, tool(60, 'exec', 'cd …'), { kind: 'assistant', text: '等核准。', time: iso(20) }]);
	cookie = await fixture.login();
}, 30_000);
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

test.skipIf(!CHROME)('查看對話 opens the caller\'s conversation at its pd run, marks an unvouched one 可能不準, and falls back to the newest part', async () => {
	setPd([request(3, 90, 'luna', { caller_info: checked('luna', 'claude', true) }), request(4, 60, 'rana', { caller_info: checked('rana', 'codex', false) }), request(5, 10, 'codex')]);
	browser = await launchChrome({ screen: SCREEN });
	const tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
	await tab.navigate(`${fixture.url}/`);
	// A click before the page has started does nothing.
	await tab.started();
	const look = (id: number) => `.pd [data-pd-request="${id}"] button.look`;
	// The board can receive the cards before it receives the callers' roster.
	await tab.until(
		`document.querySelectorAll('.inbox .pd .card').length === 3 && !!document.querySelector('${look(3)}') && !!document.querySelector('${look(4)}')`,
		'the three pd cards and both known callers’ conversation buttons'
	);
	// Only for callers the board knows; an unvouched one says the step may not be the right one.
	expect(await tab.eval(`[3, 4, 5].map((id) => !!document.querySelector('.pd [data-pd-request="' + id + '"] button.look'))`)).toEqual([true, true, false]);
	expect(await tab.eval(`document.querySelector('${look(4)}').title`)).toBe('可能不準：pd 沒有查證呼叫者');

	const HIT = `(() => { const hit = document.querySelector('section.detail [data-pd-hit]'); if (!hit) return null; const r = hit.getBoundingClientRect(); return { text: hit.textContent, inView: r.top >= 0 && r.bottom <= innerHeight }; })()`;
	await tab.pointerClick(look(3));
	await tab.until(`location.search.includes('controller=') && !!document.querySelector('section.detail [data-pd-hit]')`, 'luna\'s pd run marked');
	expect(await tab.eval(HIT)).toEqual({ text: expect.stringMatching(/執行指令：pd run --item npm-s1 -- python3 \/home\/u\/tools\/npm_login\.py$/), inView: true });

	await tab.pointerClick(look(4));
	await tab.until(`!!document.querySelector('section.detail [data-pd-hit] .unsure')`, 'rana\'s pd run marked 可能不準');
	expect(await tab.eval<{ text: string }>(HIT)).toMatchObject({ text: expect.stringContaining('cd …可能不準'), inView: true });

	// Made long before any pd run in the conversation: the newest part, and a word why.
	setPd([request(6, 3000, 'luna', { caller_info: checked('luna', 'claude', true) })]);
	await tab.until(`!!document.querySelector('${look(6)}')`, 'the card for #6');
	await tab.pointerClick(look(6));
	await tab.until(`[...document.querySelectorAll('.toast')].some((toast) => toast.innerText.includes('找不到這次 pd 請求的那一步：這份對話在請求送出前後 5 分鐘內沒有執行 pd 的步驟。先顯示最新的部分。'))`, 'the notice');
	expect(await tab.eval(`!!document.querySelector('section.detail [data-pd-hit]')`)).toBe(false);
	expect(tab.errors).toEqual([]);
}, TEST_MS);

const filler = (from: number, count = 10) =>
	Array.from({ length: count }, (_, index) => ({ kind: 'assistant', text: `第 ${from}-${index} 段。\n\n${'很長的一段話。'.repeat(40)}`, time: iso(from - index) }));
const LS = (ago: number) => tool(ago, 'Bash', 'ls /home/u/tools');
const PD_RUN = tool(90, 'Bash', 'pd run --item npm-s1 -- python3 /home/u/tools/npm_login.py');
const STEP = `document.querySelector('section.detail [data-pd-hit]')`;

/** A new Chrome at the `pd run` of `name`, whose conversation is `items`, in the middle of a turn that
 *  asked a question `asked` s ago in no message. `endTurn` ends it: the question's card comes among
 *  the operations that are shown as one line with the step. */
async function atStep(id: number, name: string, asked: number, items: Record<string, unknown>[]) {
	const session = `s-${name}`;
	const controller = fixture.bound(`desk-${name}`, name, { session_id: session, questions: [question({ id: 'SQ-1', title: '漏寫題號的題目', asked_at: iso(asked) })] });
	talk(session, items);
	fixture.list([controller]);
	await fixture.refresh(cookie);
	setPd([request(id, 90, name, { caller_info: checked(name, 'claude', true) })]);
	await browser?.close();
	browser = await launchChrome({ screen: SCREEN, args: WHEEL_WINDOW });
	const tab = browser.tab;
	const [cookieName, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name: cookieName, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
	await tab.navigate(`${fixture.url}/`);
	await tab.started();
	const look = `.pd [data-pd-request="${id}"] button.look`;
	await tab.until(`!!document.querySelector('${look}')`, 'the pd card');
	await tab.pointerClick(look);
	await tab.until(`!!${STEP}`, 'the pd run marked');
	const still = `new Promise((resolve) => { const top = ${STEP}.getBoundingClientRect().top; setTimeout(() => resolve(${STEP}.getBoundingClientRect().top === top && top > 0 && top < innerHeight), 500); })`;
	await tab.until(still, 'the step scrolled to');
	const card = `document.querySelector('.history li.asking [data-content="q:${session}:SQ-1"]')`;
	expect(await tab.eval(`!!${card}`)).toBe(false);
	return {
		tab,
		top: (element: string) => tab.eval<number>(`${element}.getBoundingClientRect().top`),
		async endTurn() {
			fixture.report(session, { tag: 'NO REPLY', summary: '漏寫題號', message: '漏寫題號。', time: iso(0), hcom_name: name, workspace: controller.workspace });
			await fixture.refresh(cookie);
			await tab.until(`!!${card}`, 'the card by its time');
			await tab.until(`!!${STEP}`, 'the step still shown');
			// The card is in the DOM before the reading-place ResizeObserver adjusts the scroll.
			// Measure after Chrome has had a rendering update to deliver that observer.
			await tab.eval(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
		}
	};
}

for (const [id, name, asked, items, part] of [
	[7, 'mina', 95, [...filler(300), LS(100), PD_RUN, ...filler(60)], 'later'],
	// The conversation's top is in view, where what is read is not kept in place.
	[8, 'nora', 85, [...filler(300), PD_RUN, LS(80), { kind: 'assistant', text: '好了。', time: iso(60) }], 'earlier']
] as const) {
	test.skipIf(!CHROME)(`a step in the ${part} part of the operations a question's card splits stays open and where it is on screen`, async () => {
		const { tab, top, endTurn } = await atStep(id, name, asked, [...items]);
		if (part === 'earlier') expect(await top(`document.querySelector('.history')`)).toBeGreaterThanOrEqual(0);
		const was = await top(STEP);
		await endTurn();
		expect(Math.abs((await top(STEP)) - was)).toBeLessThanOrEqual(1);
		expect(tab.errors).toEqual([]);
	}, TEST_MS);
}

test.skipIf(!CHROME)('scrolled on from the step, what is read stays where it is when the card comes, and the step stays open', async () => {
	const { tab, top, endTurn } = await atStep(9, 'olga', 95, [...filler(300), LS(100), PD_RUN, ...filler(60)]);
	const from = await top(STEP);
	await tab.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 1000, y: 400, deltaX: 0, deltaY: Math.round(from) - 40 });
	// Still in view, at the top edge.
	await tab.until(`new Promise((resolve) => { const top = ${STEP}.getBoundingClientRect().top; setTimeout(() => resolve(top < 120 && top >= 0 && ${STEP}.getBoundingClientRect().top === top), 500); })`, 'the step at the top edge');
	await tab.eval(`window.reading = [...document.querySelectorAll('.history li.said')].find((li) => { const r = li.getBoundingClientRect(); return r.top <= 400 && r.bottom > 400; })`);
	expect(await tab.eval(`!!window.reading`)).toBe(true);
	const was = await top('window.reading');
	await endTurn();
	expect(Math.abs((await top('window.reading')) - was)).toBeLessThanOrEqual(1);
	expect(tab.errors).toEqual([]);
}, TEST_MS);
