// A delivered controller sent to from its page shows 進行中 on the roster and its page while it and
// the agent it launched work, then 已交付, on a phone and a desktop (#1017). Fake Herdr and hcom.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROME, launchChrome, shot, type Browser } from '../browser.ts';
import { delivered, lists } from '../delivered-working-fixture.ts';
import { NODE, startFixture, type Fixture } from '../harness.ts';

let board: Fixture | undefined;
let browser: Browser | undefined;
let injectDir = '';
afterEach(async () => {
	await browser?.close();
	await board?.cleanup();
	if (injectDir) rmSync(injectDir, { recursive: true, force: true });
	board = browser = undefined;
});

for (const width of [390, 1280]) {
	test.skipIf(!CHROME)(`${width}px: a message to a delivered controller turns its card and page to 進行中, and back to 已交付 once its agent stops`, async () => {
		injectDir = mkdtempSync(join(tmpdir(), 'lat-board-inject-'));
		board = await startFixture({ env: { LAT_BOARD_STATUS_POLL_SECONDS: '0.3', LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-inject.mjs'), injectDir]) } });
		const lead = delivered(board, 'claude');
		lists(board, lead, { lead: 'listening', worker: 'listening' });
		const cookie = await board.login();
		await board.refresh(cookie);
		browser = await launchChrome();
		const { tab } = browser;
		const [name, value] = cookie.split('=');
		await tab.send('Network.setCookie', { name, value, url: board.url });
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 761 });
		await tab.navigate(`${board.url}/?controller=${lead.session_id}`);
		await tab.boardStarted();
		/** Wait until the board has read this agent at work, or not: a busy host may skip a short turn. */
		const reads = async (agent: string, status: string) => {
			for (const deadline = Date.now() + 10_000; (await board!.board(cookie)).agents.find((entry) => entry.id === agent)?.status !== status; await Bun.sleep(100)) {
				if (Date.now() > deadline) throw new Error(`the board did not read ${agent} ${status}`);
			}
		};
		const shows = (text: string) =>
			`!!document.querySelector('[data-controller="lead"] [aria-label="${text}"]') && (document.querySelector('.detail .profile header')?.innerText ?? '').includes('${text}')`;
		const closes = () => tab.eval<string[]>(`[...document.querySelectorAll('.detail [data-action="close"]')].map((button) => button.innerText.trim())`);
		await tab.until(shows('已交付'), 'delivered on both');
		const close = await closes();
		expect(close).toHaveLength(1);
		await shot(tab, `1017-${width}-1-delivered`);

		await tab.eval(`(() => { const box = document.querySelector('.dock .cmd textarea'); box.value = '再改一下'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await tab.until(`!!document.querySelector('.dock .cmd .send-slot button[aria-label="送出"]:enabled')`, 'the send button');
		await tab.eval(`document.querySelector('.dock .cmd .send-slot button[aria-label="送出"]').click()`);
		await tab.until(shows('進行中'), 'working right after the send');
		lists(board, lead, { lead: 'active', worker: 'listening' });
		// A poll started before the send was confirmed can already return "working", but
		// it cannot settle the send. Keep this turn active through a read started after the send.
		const afterSend = await board.refresh(cookie);
		expect(afterSend.agents.find((entry) => entry.id === lead.session_id)?.status).toBe('working');
		lists(board, lead, { lead: 'listening', worker: 'active' });
		await reads('s-worker', 'working');
		await reads(lead.session_id, 'idle');
		// Its own turn is over; the agent it launched works on. It is closed the same way as before.
		expect(await tab.eval(shows('進行中'))).toBe(true);
		expect(await closes()).toEqual(close);
		expect(await tab.eval(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
		await shot(tab, `1017-${width}-2-working`);
		lists(board, lead, { lead: 'listening', worker: 'listening' });
		await tab.until(shows('已交付'), 'delivered again');
		await shot(tab, `1017-${width}-3-delivered-again`);
	});
}
