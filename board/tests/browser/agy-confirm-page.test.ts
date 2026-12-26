// A resumed agy whose mode the board could not check (#1096): the message stays in the box, the page
// offers 確認權限模式 beside it, and once the user has confirmed, sending again goes through.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lateAgy } from '../agy-fixture.ts';
import { CHROME, launchChrome, shot, type Browser } from '../browser.ts';
import { startFixture, type Fixture } from '../harness.ts';

const session = '6b0c7a52-41de-4f0a-9a57-2f6f4f1c7e10';
let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let held: Awaited<ReturnType<typeof lateAgy>> | undefined;

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login('agy-confirm');
	browser = await launchChrome();
}, 30_000);
afterAll(async () => {
	held?.kill();
	await browser?.close();
	await fixture?.cleanup();
});

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`a message held back is let go by the user's own confirmation, at ${width}`, async () => {
		const lead = fixture.bound('alpha', 'luna', { client: 'agy', session_id: session, herdr_pane: 'wA:p1' });
		fixture.list([lead]);
		fixture.report(session, { tag: 'DONE', summary: '做完', hcom_name: 'luna', client: 'agy', workspace: lead.workspace });
		mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
		appendFileSync(join(fixture.dir, 'board-state/sent-log.jsonl'), JSON.stringify({ kind: 'agy-plan', id: `p-${width}`, time: new Date().toISOString(), sessionId: session, mode: 'plan', skip: false, sandbox: false, settings: false }) + '\n');
		held?.kill();
		held = await lateAgy(fixture, { session, pane: 'wA:p1', name: 'luna', args: [], says: { silent: true } });
		await fixture.refresh(cookie);
		const tab = browser!.tab;
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 760 });
		const [name, value] = cookie.split('=');
		await tab.send('Network.setCookie', { name, value, url: fixture.url });
		await tab.navigate(`${fixture.url}/?controller=${session}`);
		await tab.boardStarted();
		const text = `繼續 ${width}`;
		await tab.until(`!!document.querySelector('.cmd textarea')`, 'the box');
		await tab.eval(`(() => { const box = document.querySelector('.cmd textarea'); box.focus(); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await tab.until(`!document.querySelector('.cmd button.send').disabled`, 'the send button ready');
		await tab.eval(`document.querySelector('.cmd button.send').click()`);
		const press = (label: string) => tab.eval(`[...document.querySelectorAll('.cmd .popup button')].find((button) => button.innerText.trim() === ${JSON.stringify(label)}).click()`);
		/** Nothing lies over the button: a finger there presses it. */
		const reachable = async (label: string) =>
			expect(await tab.eval(`(() => { const button = [...document.querySelectorAll('.cmd .popup button')].find((one) => one.innerText.trim() === ${JSON.stringify(label)}); const at = button.getBoundingClientRect(); return button.contains(document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2)); })()`)).toBe(true);
		await tab.until(`[...document.querySelectorAll('.cmd .popup button')].some((button) => button.innerText.trim() === '確認權限模式')`, 'the way out offered');
		expect(await tab.eval(`document.querySelector('.cmd textarea').value`)).toBe(text);
		await shot(tab, `held-${width}`);
		await reachable('確認權限模式');
		await press('確認權限模式');
		await tab.until(`!!document.querySelector('[data-action="agy-confirm"]')`, 'the confirmation');
		await shot(tab, `confirm-${width}`);
		expect(await tab.eval('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
		await reachable('確認');
		await press('確認');
		await tab.until(`document.body.innerText.includes('已確認，可以再送出')`, 'it confirmed');
		await tab.eval(`document.querySelector('.cmd button.send').click()`);
		await tab.until(`document.querySelector('.cmd textarea').value === ''`, 'it sent');
		const typed = join(fixture.dir, 'inject-typed.jsonl');
		expect(existsSync(typed) && readFileSync(typed, 'utf8').split('\n').filter((line) => line.includes(text))).toHaveLength(1);
	}, 60_000);
}
