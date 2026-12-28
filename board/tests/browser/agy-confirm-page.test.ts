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

let plans = 0;
/** A message to an agy whose mode cannot be checked, held back; the page as it then is. */
async function heldBack(width: number, text: string) {
	const lead = fixture.bound('alpha', 'luna', { client: 'agy', session_id: session, herdr_pane: 'wA:p1' });
	fixture.list([lead]);
	fixture.report(session, { tag: 'DONE', summary: '做完', hcom_name: 'luna', client: 'agy', workspace: lead.workspace });
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	appendFileSync(join(fixture.dir, 'board-state/sent-log.jsonl'), JSON.stringify({ kind: 'agy-plan', id: `p-${++plans}`, time: new Date().toISOString(), sessionId: session, mode: 'plan', skip: false, sandbox: false, settings: false }) + '\n');
	held?.kill();
	held = await lateAgy(fixture, { session, pane: 'wA:p1', name: 'luna', args: [], says: { silent: true } });
	await fixture.refresh(cookie);
	const tab = browser!.tab;
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 760 });
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.navigate(`${fixture.url}/?controller=${session}`);
	await tab.boardStarted();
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
	return { tab, press, reachable };
}
const TITLE = `document.querySelector('.cmd button.options').title`;
const POPUP = `document.querySelector('.cmd .popup [aria-label="確認權限模式"]').innerText`;
const sends = (text: string) => {
	const typed = join(fixture.dir, 'inject-typed.jsonl');
	return existsSync(typed) ? readFileSync(typed, 'utf8').split('\n').filter((line) => line.includes(text)).length : 0;
};

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`a message held back is let go by the user's own confirmation, at ${width}`, async () => {
		const text = `繼續 ${width}`;
		const { tab, press, reachable } = await heldBack(width, text);
		expect(await tab.eval(TITLE)).toContain('確認權限模式');
		await shot(tab, `held-${width}`);
		await reachable('確認權限模式');
		await press('確認權限模式');
		await tab.until(`!!document.querySelector('[data-action="agy-confirm"]')`, 'the confirmation');
		await shot(tab, `confirm-${width}`);
		expect(await tab.eval('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
		await reachable('確認');
		await press('確認');
		await tab.until(`document.body.innerText.includes('已確認，請再按一次送出')`, 'it confirmed');
		await tab.eval(`document.querySelector('.cmd button.send').click()`);
		await tab.until(`document.querySelector('.cmd textarea').value === ''`, 'it sent');
		expect(sends(text)).toBe(1);
	}, 60_000);

	test.skipIf(!CHROME)(`a confirmation that gets no answer shows it is under way, cannot be pressed twice or taken back, and ends as unknown, at ${width}`, async () => {
		const text = `等待 ${width}`;
		const { tab, press } = await heldBack(width, text);
		// The board never answers; the page's own limit is what ends it.
		await tab.eval(`(() => { const real = window.fetch; const timeout = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = (ms) => timeout(ms === 120000 ? 8000 : ms); window.confirms = 0; window.fetch = (input, init) => String(input?.url ?? input).includes('agy-confirm') ? (window.confirms++, new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason)))) : real(input, init); })()`);
		await press('確認權限模式');
		await tab.until(`${POPUP}.includes('確認後不會自動送出，請再按一次送出')`, 'what confirming does');
		const pressed = Date.now();
		await press('確認');
		await tab.until(`${POPUP}.includes('確認中')`, 'its progress', 1_000);
		expect(await tab.eval(`[...document.querySelectorAll('.cmd .popup [aria-label="確認權限模式"] button')].map((button) => button.disabled)`)).toEqual([true, true]);
		expect(await tab.eval(`getComputedStyle(document.querySelector('[data-action="agy-confirm"]')).textDecorationLine`)).toBe('none');
		await tab.eval(`document.querySelectorAll('.cmd .popup [aria-label="確認權限模式"] button').forEach((button) => button.click())`);
		await shot(tab, `confirm-pending-${width}`);
		// A message sent meanwhile is held again, and does not offer a second confirmation.
		await tab.eval(`document.querySelector('.cmd button.send').click()`);
		await Bun.sleep(5_000);
		expect(await tab.eval(POPUP)).toContain('確認中');

		await tab.until(`${POPUP}.includes('結果不明')`, 'the end of the wait', 25_000);
		expect(Date.now() - pressed).toBeLessThan(13_000);
		expect(await tab.eval(POPUP)).toContain('再按一次送出');
		expect(await tab.eval(`document.querySelectorAll('.cmd .popup [aria-label="確認權限模式"] button').length`)).toBe(0);
		expect(await tab.eval('window.confirms')).toBe(1);
		expect(await tab.eval(`document.querySelector('.cmd textarea').value`)).toBe(text);
		expect(await tab.eval('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
		await shot(tab, `confirm-unknown-${width}`);
		// Sending again tells: still held, it is offered anew.
		await tab.eval(`document.querySelector('.cmd button.send').click()`);
		await tab.until(`[...document.querySelectorAll('.cmd .popup button')].some((button) => button.innerText.trim() === '確認權限模式')`, 'the way out offered again');
		expect(sends(text)).toBe(0);
	}, 90_000);

	test.skipIf(!CHROME)(`a refused confirmation says why beside the way out, at ${width}`, async () => {
		const { tab, press } = await heldBack(width, `拒絕 ${width}`);
		await press('確認權限模式');
		held!.kill();
		await held!.exited;
		await press('確認');
		await tab.until(`${POPUP}.includes('找不到唯一一個開著這段對話的 agy')`, 'the refusal');
		expect(await tab.eval(`[...document.querySelectorAll('.cmd .popup button')].find((button) => button.innerText.trim() === '確認權限模式').disabled`)).toBe(false);
	}, 60_000);
}
