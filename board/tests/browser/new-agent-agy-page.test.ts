// The forms' client picker with agy (Antigravity, #944, #968) in a real browser: the new-controller
// form and the Herdr new-agent form offer it with agy's own lists and send it, and the three clients
// stay on one line on a phone. Launching is answered in the page,
// so nothing is started. Skipped when the host has no Chrome.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser } from '../browser.ts';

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
	mkdirSync(join(fixture.dir, 'home/.gemini/antigravity-cli'), { recursive: true });
	writeFileSync(join(fixture.dir, 'home/.gemini/antigravity-cli/settings.json'), JSON.stringify({ model: 'Gemini Neon (Medium)' }));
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

test.skipIf(!CHROME)('the new-controller form offers Antigravity, on one line with the others at 390, and sends it', async () => {
	await open('?launch', 390);
	const shown = await clients();
	// The defect seen at 390: Antigravity alone on a second line.
	expect(shown.map((client) => client.top)).toEqual([shown[0].top, shown[0].top, shown[0].top]);
	expect(shown.map((client) => [client.text, client.disabled])).toEqual([
		['Claude', false],
		['Codex', false],
		['Antigravity', false]
	]);
	for (const client of shown) expect(client.right).toBeLessThanOrEqual(390);
	await evaluate(`${CLIENTS}[2].querySelector('input').click()`);
	await until(`[...document.querySelectorAll('.settings select')].map((select) => select.selectedOptions[0].textContent).join() === 'gemini-4-neon：預設,medium：預設'`);
	await shot(browser!.tab, 'agy-controller-390', { box: '.settings' });
	expect(await sendForm('做事')).toMatchObject({ client: 'agy', text: '做事', mode: 'manual' });
}, 30_000);

test.skipIf(!CHROME)('the new-agent form sends agy with its own model and effort lists', async () => {
	await open('?new-agent=wA', 1280);
	expect((await clients()).map((client) => client.disabled)).toEqual([false, false, false]);
	await evaluate(`${CLIENTS}[2].querySelector('input').click()`);
	await until(`[...document.querySelectorAll('.settings select')].map((select) => select.selectedOptions[0].textContent).join() === 'gemini-4-neon：預設,medium：預設'`);
	// The fixture's own HOME holds agy's settings: `Gemini Neon (Medium)`, so both fields name it.
	const shown = await evaluate<string[]>(`[...document.querySelectorAll('.settings select')].map((select) => select.selectedOptions[0].textContent)`);
	expect(shown).toEqual(['gemini-4-neon：預設', 'medium：預設']);
	await shot(browser!.tab, 'agy-defaults-1280', { box: '.settings' });
	await open('?new-agent=wA', 390);
	await evaluate(`${CLIENTS}[2].querySelector('input').click()`);
	await until(`[...document.querySelectorAll('.settings select')].map((select) => select.selectedOptions[0].textContent).join() === 'gemini-4-neon：預設,medium：預設'`);
	await shot(browser!.tab, 'agy-defaults-390', { box: '.settings' });
	// The two fields stay side by side-or-stacked inside the window, never cut off.
	expect(await evaluate<boolean>(`[...document.querySelectorAll('.settings select')].every((select) => select.getBoundingClientRect().right <= innerWidth)`)).toBe(true);
	await open('?new-agent=wA', 1280);
	await evaluate(`${CLIENTS}[2].querySelector('input').click()`);
	await until(`[...document.querySelectorAll('.settings select')].map((select) => select.selectedOptions[0].textContent).join() === 'gemini-4-neon：預設,medium：預設'`);
	await evaluate(`(() => {
		const [model, effort] = document.querySelectorAll('.settings select');
		model.value = 'gemini-4-carbon'; model.dispatchEvent(new Event('change', { bubbles: true }));
		effort.value = 'max'; effort.dispatchEvent(new Event('change', { bubbles: true }));
	})()`);
	const sent = await sendForm('hello agy');
	expect(sent).toMatchObject({ client: 'agy', model: 'gemini-4-carbon', effort: 'max', text: 'hello agy' });
	expect(sent.mode).toBeUndefined();
}, 30_000);
