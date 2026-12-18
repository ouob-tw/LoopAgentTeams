// The forms' client picker with agy (Antigravity, #944) in a real browser: the new-controller form
// shows it disabled with its reason, the Herdr new-agent form offers it with agy's own lists and
// sends it, and the three clients stay on one line on a phone. Launching is answered in the page,
// so nothing is started. Skipped when the host has no Chrome.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, type Browser } from '../browser.ts';

let fixture: Fixture;
let browser: Browser | undefined;

const send = (method: string, params: object = {}) => browser!.tab.send(method, params);
const evaluate = <T>(expression: string) => browser!.tab.eval<T>(expression);
const until = (expression: string, timeoutMs?: number) => browser!.tab.until(expression, expression, timeoutMs);

const BOX = `document.querySelector('.new textarea')`;
const SUBMIT = `document.querySelector('form > .primary')`;
const MODES = `[...document.querySelectorAll('.new .mode button')]`;
const pressed = () => evaluate<string[]>(`${MODES}.filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.textContent.trim())`);

/** Answer the next launch in the page, keeping what the form sent. */
const catchLaunch = () =>
	evaluate(`(() => {
		window.sentLaunch = null;
		const fetch = window.realFetch ?? window.fetch;
		window.realFetch = fetch;
		window.fetch = (input, init) => {
			if (String(input).endsWith('/api/launches') && init?.method === 'POST') {
				window.sentLaunch = JSON.parse(init.body);
				return Promise.resolve(new Response(JSON.stringify({ ok: true, reason: null, entry: null, logError: null }), { status: 200, headers: { 'content-type': 'application/json' } }));
			}
			return fetch(input, init);
		};
	})()`);
const open = async (search: string, width = 1400) => {
	await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 700 });
	await send('Page.navigate', { url: `${fixture.url}/${search}` });
	await until(`!!document.querySelector('#folder-box')?.value && !!${BOX}`);
};
const sendForm = async (text: string) => {
	await evaluate(`(() => {
		const box = ${BOX};
		box.value = ${JSON.stringify(text)};
		box.dispatchEvent(new Event('input', { bubbles: true }));
	})()`);
	await catchLaunch();
	await until(`!${SUBMIT}.disabled`);
	await evaluate(`${SUBMIT}.click()`);
	await until('window.sentLaunch !== null');
	return evaluate<Record<string, unknown>>('window.sentLaunch');
};

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	const cookie = await fixture.login('new-agent-agy');
	const luna = fixture.bound('alpha', 'luna');
	mkdirSync(join(luna.workspace, '.git'), { recursive: true });
	fixture.report(luna.session_id, { tag: 'DONE', summary: '好了', hcom_name: 'luna', workspace: luna.workspace });
	fixture.list([luna]);
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }] }));
	await fixture.refresh(cookie);
	browser = await launchChrome();
	const [name, value] = cookie.split('=');
	await send('Network.setCookie', { name, value, url: fixture.url });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

const CLIENTS = `[...document.querySelectorAll('.clients label')]`;
const clients = () =>
	evaluate<{ text: string; disabled: boolean; top: number; right: number }[]>(
		`${CLIENTS}.map((label) => { const box = label.getBoundingClientRect(); return { text: label.textContent.trim(), disabled: label.querySelector('input').disabled, top: Math.round(box.top), right: box.right }; })`
	);

test.skipIf(!CHROME)('the new-controller form shows Antigravity disabled with why, on one line with the others at 390', async () => {
	await open('?launch', 390);
	const shown = await clients();
	// The defect seen at 390: Antigravity alone on a second line.
	expect(shown.map((client) => client.top)).toEqual([shown[0].top, shown[0].top, shown[0].top]);
	expect(shown.map((client) => [client.text, client.disabled])).toEqual([
		['Claude', false],
		['Codex', false],
		['Antigravity不能開 LAT', true]
	]);
	expect(await evaluate<string>(`${CLIENTS}[2].title`)).toContain('agy');
	for (const client of shown) expect(client.right).toBeLessThanOrEqual(390);
}, 30_000);

test.skipIf(!CHROME)('the new-agent form sends agy with its own model and effort lists', async () => {
	await open('?new-agent=wA');
	expect((await clients()).map((client) => client.disabled)).toEqual([false, false, false]);
	await evaluate(`${CLIENTS}[2].querySelector('input').click()`);
	await until(`[...document.querySelectorAll('.settings select')][0].textContent.includes('gemini-4-neon')`);
	expect(await evaluate<string>(`[...document.querySelectorAll('.settings select')][0].options[0].textContent`)).toBe('預設：agy 預設');
	await evaluate(`(() => {
		const [model, effort] = document.querySelectorAll('.settings select');
		model.value = 'gemini-4-neon'; model.dispatchEvent(new Event('change', { bubbles: true }));
		effort.value = 'max'; effort.dispatchEvent(new Event('change', { bubbles: true }));
	})()`);
	const sent = await sendForm('hello agy');
	expect(sent).toMatchObject({ client: 'agy', model: 'gemini-4-neon', effort: 'max', text: 'hello agy' });
	expect(sent.mode).toBeUndefined();
}, 30_000);
