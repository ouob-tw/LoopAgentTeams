// A message the LINE agent sent beside the user's own, in the conversation and in 「我說過的話」, on a
// phone and a computer, light and dark (ouob-tw/LoopAgentTeams-work#1091). LAT_BOARD_SHOTS names a
// folder for the pictures.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, TEST_MS, type Browser } from '../browser.ts';

const LIST = '[data-block="my-messages"]';
const BAR = '[data-block="my-messages-bar"]';
let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let session: string;

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login('relayed');
	const luna = fixture.bound('alpha', 'luna', { client: 'codex' });
	session = luna.session_id;
	fixture.list([luna]);
	const t = Date.now() - 3_600_000;
	const text = '請回報目前進度，並說明匯出檔案的欄位順序是否已經和規格一致';
	const row = (kind: string, words: string, minutes: number) => JSON.stringify({ kind, time: new Date(t + minutes * 60_000).toISOString(), text: words }) + '\n';
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(
		join(fixture.dir, 'transcripts', `${session}.jsonl`),
		row('user', '請先整理匯出功能的測試', 0) + row('assistant', '測試已整理，共 12 項。', 5) + row('user', text, 10) + row('assistant', '欄位順序與規格一致。', 12)
	);
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	const entry = { id: 'm1', kind: 'message', time: new Date(t + 600_000).toISOString(), controllerId: session, hcomName: 'luna', text, ok: true, error: null, via: 'line' };
	appendFileSync(join(fixture.dir, 'board-state/sent-log.jsonl'), JSON.stringify(entry) + '\n');
	await fixture.refresh(cookie);
}, 30_000);
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});
afterAll(() => fixture?.cleanup());

for (const [width, height] of [[390, 844], [1280, 800]] as const) {
	test.skipIf(!CHROME)(`${width}px: the message sent by the LINE agent names it, the user’s own says 你, in the list too`, async () => {
		browser = await launchChrome();
		const tab = browser.tab;
		const phone = width < 761;
		const [name, value] = cookie.split('=');
		await tab.send('Network.setCookie', { name, value, url: fixture.url });
		await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: phone });
		if (phone) await tab.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
		await tab.navigate(`${fixture.url}/?controller=${session}`);
		const who = (seq: number) => `document.querySelector('[data-block="transcript"] li[data-seq="${seq}"] .meta span')?.textContent.trim()`;
		await tab.until(`${who(2)} === 'LINE 助理'`, 'the LINE agent’s message');
		expect(await tab.eval<string>(who(0))).toBe('你');
		const both = async (what: string) => {
			for (const theme of ['light', 'dark']) {
				await tab.eval(`document.documentElement.dataset.theme = '${theme}'`);
				await shot(tab, `relayed-${what}-${width}-${theme}`);
			}
		};
		await both('conversation');
		const bar = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('${BAR}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
		if (phone) await tab.swipe(bar.x, bar.y, 0, { steps: 1, ms: 50 });
		else await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...bar, pointerType: 'mouse' });
		const senders = `[...document.querySelectorAll('${LIST} li .line')].map((line) => line.querySelector('.relayed')?.textContent ?? '')`;
		await tab.until(`${senders}.length === 2`, 'the open list');
		expect(await tab.eval<string[]>(senders)).toEqual(['LINE 助理', '']);
		await both('list');
		expect(await tab.eval<boolean>('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
	}, TEST_MS);
}
