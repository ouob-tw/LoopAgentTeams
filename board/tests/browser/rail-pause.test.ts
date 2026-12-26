// A controller whose HCOM link is paused shows HcomBadge's Pause on its mark of the folded rail
// (#1106), clear of the counts and the current frame; one in the older list shows it on its card.
// In a real browser on the built board with fake data. Frames go to LAT_BOARD_SHOTS when it is set.
// Skipped when the host has no Chrome.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { FOLDED_KEY } from '../../src/lib/board/prefs.ts';
import { question, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser } from '../browser.ts';

let fixture: Fixture;
let browser: Browser | undefined;
const ids: Record<string, string> = {};

const send = (method: string, params: object = {}) => browser!.tab.send(method, params);
const evaluate = <T>(expression: string) => browser!.tab.eval<T>(expression);
const until = (expression: string) => browser!.tab.until(expression);

/** plain: paused. busy: paused, waiting with a question and a delegated decision. here: paused, to be
 *  opened. free: not paused. old: paused, no longer bound, last reported three days ago: in the older list. */
beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	const cookie = await fixture.login('rail-pause');
	const names = ['plain', 'busy', 'here', 'free', 'old'];
	const all = names.map((name) => fixture.bound('alpha', name, name === 'busy' ? { questions: [question()] } : {}));
	const days = new Date(Date.now() - 3 * 86_400_000).toISOString();
	mkdirSync(join(fixture.dir, 'hcom-paused'), { recursive: true });
	for (const controller of all) {
		const name = controller.hcom_name;
		ids[name] = controller.session_id;
		fixture.report(controller.session_id, { tag: name === 'busy' ? 'DECIDE' : name === 'old' ? 'DONE' : 'NO REPLY', summary: name, hcom_name: name, workspace: controller.workspace, ...(name === 'old' ? { time: days } : {}) });
		if (name === 'free') continue;
		const record = { session_id: controller.session_id, hcom_name: name, client: 'claude', pane: null, paused_at: new Date(Date.now() - 60_000).toISOString() };
		writeFileSync(join(fixture.dir, 'hcom-paused', `${controller.session_id}.json`), JSON.stringify(record));
	}
	const settings = Object.fromEntries(['mode', 'max_hours'].map((key) => [key, { value: key === 'mode' ? 'manual' : 12, layer: 'controller', source: null }]));
	const delegated = { status: 'ok', state: 'none', settings, layer_modes: { controller: 'manual', project: null, global: null }, version: null, problems: [], files: [], session_id: ids.busy, review: { state: 'ok', path: '/nonexistent/lat/review.md', count: 1, delegated: [{ id: 'LAT-AS', kind: 'assumed', title: '按鈕文字' }] } };
	fixture.setHelper({ output: { controllers: all.filter((controller) => controller.hcom_name !== 'old') }, unattended: { output: { unattended: [delegated] } } });
	fixture.setHcom({ agents: [{ name: 'free', session_id: ids.free, status: 'listening' }] });
	await fixture.refresh(cookie);
	browser = await launchChrome();
	const [name, value] = cookie.split('=');
	await send('Network.setCookie', { name, value, url: fixture.url });
}, TEST_MS);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

async function visit(theme: string, width: number, path = `/?controller=${ids.here}`) {
	await send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 2, mobile: width < 761 });
	await send('Page.navigate', { url: `${fixture.url}/user.css` });
	await until(`location.pathname === '/user.css'`);
	await evaluate(`localStorage.setItem(${JSON.stringify(FOLDED_KEY)}, '1'); localStorage.setItem('lat-board-theme', '${theme}')`);
	await send('Page.navigate', { url: `${fixture.url}${path}` });
	await browser!.tab.started();
}

/** Each rail mark's badge: whether it overlaps a count, and whether it stays inside the frame's inner edge. */
const RAIL = `Object.fromEntries([...document.querySelectorAll('.rail .entry[data-controller]')].map((entry) => {
	const badge = entry.querySelector('.paused')?.getBoundingClientRect();
	const frame = entry.getBoundingClientRect();
	const hit = (node) => { const r = node.getBoundingClientRect(); return r.left < badge.right && r.right > badge.left && r.top < badge.bottom && r.bottom > badge.top; };
	return [entry.dataset.controller, {
		paused: !!badge,
		counts: entry.querySelectorAll('.count, .delegated').length,
		current: entry.classList.contains('current'),
		clear: !badge || (![...entry.querySelectorAll('.count, .delegated')].some(hit) && badge.right <= frame.right - 3 && badge.left >= frame.left + 3)
	}];
}))`;

for (const theme of ['dark', 'light']) {
	test.skipIf(!CHROME)(`${theme}: the folded rail marks each paused controller, clear of its counts and frame`, async () => {
		await visit(theme, 1280);
		await until(`!!document.querySelector('.rail .entry.current .paused') && !!document.querySelector('.rail .delegated')`);
		expect(await evaluate(RAIL)).toEqual({
			plain: { paused: true, counts: 0, current: false, clear: true },
			busy: { paused: true, counts: 2, current: false, clear: true },
			here: { paused: true, counts: 0, current: true, clear: true },
			free: { paused: false, counts: 0, current: false, clear: true }
		});
		await shot(browser!.tab, `rail-pause-1280-${theme}`);
		await browser!.tab.pointerClick('.rail .trigger');
		await until(`!!document.querySelector('.panel [data-controller="old"] .hcom.paused')`);
		await shot(browser!.tab, `rail-pause-1280-older-${theme}`);
		// A phone has no rail: its cards carry the badge.
		await visit(theme, 390, '/');
		await until(`!!document.querySelector('.people [data-controller="plain"] .hcom.paused')`);
		expect(await evaluate(`[...document.querySelectorAll('.rail')].every((rail) => rail.getBoundingClientRect().width === 0)`)).toBe(true);
		await shot(browser!.tab, `rail-pause-390-${theme}`);
	});
}

test.skipIf(!CHROME)('at the largest UI scale the badge grows with the mark and stays clear', async () => {
	await visit('light', 1280);
	await evaluate(`localStorage.setItem('lat-board-scale', '150')`);
	await send('Page.reload');
	await until(`document.documentElement.style.getPropertyValue('--ui-scale') === '1.5'`);
	await browser!.tab.started();
	await until(`!!document.querySelector('.rail .entry.current .paused') && !!document.querySelector('.rail .delegated')`);
	const rail = await evaluate<Record<string, { paused: boolean; clear: boolean }>>(RAIL);
	expect(Object.values(rail).filter((mark) => mark.paused).map((mark) => mark.clear)).toEqual([true, true, true]);
	const ratio = `(() => { const entry = document.querySelector('.rail .entry.current'); return entry.querySelector('.paused').getBoundingClientRect().width / entry.querySelector('.mark').getBoundingClientRect().width; })()`;
	expect(await evaluate<number>(ratio)).toBeCloseTo(0.72, 1);
	await shot(browser!.tab, 'rail-pause-1280-light-scale150');
	await evaluate(`localStorage.removeItem('lat-board-scale')`);
});
