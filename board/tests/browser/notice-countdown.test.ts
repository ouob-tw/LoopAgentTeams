// Floating notices that close by themselves, in a real browser (headless Chrome, the built board
// with a fake pd): each counts 5, 4, 3, 2, 1 on its close button and goes at 0, on its own; a
// press closes it at once; a failure and a standing notice have no countdown and stay. The count
// changes nothing a screen reader is told. With LAT_BOARD_SHOTS set, frames are saved, light and
// dark, with mid-countdown ones.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { sleep, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';

let fixture: Fixture | undefined;
let browser: Browser | undefined;
let tab: Tab;
afterEach(async () => {
	await browser?.close();
	browser = undefined;
	await fixture?.cleanup();
	fixture = undefined;
});

const request = (id: number) => ({ id, waiting: 3000, remaining: 600, caller: 'luna', item: `item ${id}`, item_id: `item-${id}`, fields: ['password'], argv: ['true'], cwd: '/tmp', caller_info: { name: 'luna', client: 'claude', group: null, orchestrator: true, source: 'auto', pid: 4242, start_time: 98765, program: 'claude', verified: true, notice: '' } });

/** Every toast's text, its countdown number (null without one) and where it is. */
const TOASTS = `[...document.querySelectorAll('.toast')].map((toast) => ({ text: toast.querySelector('p').textContent, seconds: toast.querySelector('.countdown .seconds')?.textContent ?? null, kind: toast.dataset.kind }))`;
/** Records each toast's numbers in turn and when it appeared and left; and every change a screen
 *  reader could hear: one inside a toast outside what is hidden from it. */
const WATCH = `(() => {
	const seen = (window.seen = {});
	window.heard = [];
	new MutationObserver((changes) => {
		for (const change of changes) {
			const element = change.target.nodeType === 1 ? change.target : change.target.parentElement;
			if (change.type !== 'attributes' && element.closest('.toast') && !element.closest('[aria-hidden="true"]') && element.closest('.toast .countdown')) window.heard.push(element.className);
		}
		const now = new Set();
		for (const toast of document.querySelectorAll('.toast')) {
			const text = toast.querySelector('p').textContent;
			now.add(text);
			const entry = (seen[text] ??= { from: performance.now(), to: null, numbers: [] });
			const number = toast.querySelector('.countdown .seconds')?.textContent;
			if (number && entry.numbers.at(-1) !== number) entry.numbers.push(number);
		}
		for (const [text, entry] of Object.entries(seen)) if (!now.has(text)) entry.to ??= performance.now();
	}).observe(document.body, { childList: true, subtree: true, characterData: true });
})()`;

for (const size of [
	{ width: 1280, height: 800 },
	{ width: 390, height: 844 }
]) {
	test.skipIf(!CHROME)(`${size.width}px: notices that close by themselves count down 5 to 1 each on their own; failures stay without a count`, async () => {
		fixture = await startFixture({ env: { LAT_BOARD_PD_SECONDS: '1' } });
		fixture.list([fixture.bound('lat', 'luna', { session_id: 's-luna' })]);
		const setPd = (pending: unknown[]) => writeFileSync(join(fixture!.dir, 'pd.json'), JSON.stringify({ pending }));
		setPd([request(1), request(2), request(3), request(4)]);
		browser = await launchChrome({ screen: `document.querySelector('.toasts')?.innerText` });
		tab = browser.tab;
		const [name, value] = (await fixture.login()).split('=');
		await tab.send('Network.setCookie', { name, value, url: fixture.url });
		await tab.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: size.width < 761 });
		await tab.navigate(`${fixture.url}/`);
		await tab.started();
		await tab.eval(WATCH);
		const open = async () => {
			await tab.eval(`[...document.querySelectorAll('.pd-badge, .pd-banner:not(.proposals-banner)')].find((each) => each.offsetParent)?.click()`);
			await tab.until(`document.querySelector('section.pd [data-pd-request]') !== null`, 'the pd window');
		};
		const deny = async (id: number) => {
			await open();
			await tab.eval(`document.querySelector('[data-pd-request="${id}"] button.deny').click()`);
			await tab.until(`${TOASTS}.some((toast) => toast.text.includes('#${id}（'))`, `the notice of #${id}`);
		};
		const text = (id: number) => `✓ 已拒絕 pd 請求 #${id}（item ${id}）`;

		// A failure that stays: a pd step the conversation does not have.
		await open();
		// 查看對話 shows only once the caller is known among the controllers, which come from another
		// read than pd's list: the request's row can be there before it (#808).
		await tab.until(`document.querySelector('[data-pd-request="4"] button.look') !== null`, 'the 查看對話 of #4');
		await tab.eval(`document.querySelector('[data-pd-request="4"] button.look').click()`);
		await tab.until(`${TOASTS}.some((toast) => toast.kind === 'failed')`, 'the failure');
		await deny(1);
		await sleep(1_500);
		await deny(2);
		const both = await tab.eval<{ text: string; seconds: string | null; kind: string }[]>(TOASTS);
		expect(both.filter((toast) => toast.kind === 'failed').map((toast) => toast.seconds)).toEqual([null]);
		const [first, second] = [1, 2].map((id) => both.find((toast) => toast.text === text(id))!);
		expect(Number(second.seconds)).toBeGreaterThan(Number(first.seconds));
		// The close button: a finger's size, inside the screen, the number 16px or more.
		const button = await tab.eval<{ w: number; h: number; right: number; font: number; hidden: boolean; label: string; wide: boolean }>(
			`(() => { const button = document.querySelector('.toast .countdown'); const r = button.getBoundingClientRect(); const seconds = button.querySelector('.seconds'); return { w: r.width, h: r.height, right: r.right, font: parseFloat(getComputedStyle(seconds).fontSize), hidden: seconds.getAttribute('aria-hidden') === 'true' && button.querySelector('svg').getAttribute('aria-hidden') === 'true', label: button.getAttribute('aria-label'), wide: document.documentElement.scrollWidth > document.documentElement.clientWidth }; })()`
		);
		expect(button).toMatchObject({ hidden: true, label: '關閉', wide: false });
		expect(Math.min(button.w, button.h)).toBeGreaterThanOrEqual(44);
		expect(button.right).toBeLessThanOrEqual(size.width);
		expect(button.font).toBeGreaterThanOrEqual(16);
		await shot(tab, `countdown-${size.width}-1-mid`);
		await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
		await shot(tab, `countdown-${size.width}-2-mid-dark`);
		await tab.send('Emulation.setEmulatedMedia', { features: [] });

		// Closed early: gone at once.
		await deny(3);
		await tab.eval(`[...document.querySelectorAll('.toast')].find((toast) => toast.innerText.includes('#3（')).querySelector('.countdown').click()`);
		expect(await tab.eval(`${TOASTS}.some((toast) => toast.text.includes('#3（'))`)).toBe(false);

		await tab.until(`!${TOASTS}.some((toast) => toast.text.includes('#2（'))`, 'both gone', 9_000);
		const seen = await tab.eval<Record<string, { from: number; to: number; numbers: string[] }>>('window.seen');
		for (const id of [1, 2]) {
			const entry = seen[text(id)];
			expect(entry.numbers).toEqual(['5', '4', '3', '2', '1']);
			expect(entry.to - entry.from).toBeGreaterThan(4_700);
			expect(entry.to - entry.from).toBeLessThan(6_500);
		}
		expect(seen[text(2)].to - seen[text(1)].to).toBeGreaterThan(1_000);
		expect(await tab.eval('window.heard')).toEqual([]);
		expect(await tab.eval<{ kind: string }[]>(TOASTS)).toMatchObject([{ kind: 'failed', seconds: null }]);
		await shot(tab, `countdown-${size.width}-3-failure-stays`);
		expect(tab.errors).toEqual([]);
	}, TEST_MS);
}
