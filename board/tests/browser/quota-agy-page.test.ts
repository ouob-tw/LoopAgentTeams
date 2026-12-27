// The 額度 tab's Antigravity group on the built board with a fake agy, and the same reading from
// `lat-quota`: in headless Chrome at 1280px and a phone's width. A host without agy shows no group.
// With LAT_BOARD_SHOTS set, both widths are saved as screenshots.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { CHROME, launchChrome, shot, TEST_MS, type Browser } from '../browser.ts';
import { startFixture, type Fixture } from '../harness.ts';

const ROOT = join(import.meta.dir, '../..');
let fixture: Fixture | undefined;
let browser: Browser | undefined;
let agyDir = '';
afterEach(async () => {
	await browser?.close();
	browser = undefined;
	await fixture?.cleanup();
	fixture = undefined;
	if (agyDir) rmSync(agyDir, { recursive: true, force: true });
	agyDir = '';
});

async function open(width: number) {
	const cookie = await fixture!.login();
	browser = await launchChrome({ screen: `document.querySelector('.inbox')?.innerText ?? ''` });
	const { tab } = browser;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture!.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture!.url}/?tab=quota` });
	await tab.boardStarted();
	await tab.until(`!!document.querySelector('.quota [data-client="codex"] .failed')`, 'the reading');
	return tab;
}

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: the account with every window, its low one in red, nothing cut; lat-quota says the same`, async () => {
		agyDir = mkdtempSync(join(tmpdir(), 'lat-board-fake-agy-'));
		writeFileSync(join(agyDir, 'agy.json'), JSON.stringify({ email: 'my-antigravity-account@example.com', usage: { groups: [
			{ name: 'Gemini Models', buckets: [
				{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.93, reset_time: new Date(Date.now() + 6 * 86_400_000).toISOString() },
				{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.04, reset_time: new Date(Date.now() + 7_200_000).toISOString() }
			] },
			{ name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1 }, { id: '3p-5h', window: '5h', remaining_fraction: 1 }] }
		] } }));
		fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '1', LAT_BOARD_AGY_COMMAND: JSON.stringify(['node', join(ROOT, 'tests/fake-agy-quota.mjs'), agyDir]) } });
		const tab = await open(width);
		const group = `.quota [data-client="agy"]`;
		await tab.until(`document.querySelectorAll('${group} .window').length === 4`, 'the Antigravity windows');
		const rows = await tab.eval<string[]>(`[...document.querySelectorAll('${group} .window')].map((row) => row.innerText.replace(/\\s+/g, ' ').trim())`);
		expect(rows[0]).toMatch(/^5 小時 4% .+重置$/);
		expect(rows[1]).toMatch(/^7 天 93% .+重置$/);
		expect(rows.slice(2)).toEqual(['Claude 5 小時 100%', 'Claude 7 天 100%']);
		expect(await tab.eval(`document.querySelector('${group} .percent').classList.contains('danger')`)).toBe(true);
		expect(await tab.eval(`document.querySelector('${group} .card').innerText`)).toContain('使用中');
		expect(await tab.eval(`document.querySelector('${group} .card').innerText`)).toContain('Antigravity 帳號無法在看板切換');
		expect(await tab.eval(`document.querySelector('.quota [data-client="codex"]').innerText`)).not.toContain('Antigravity 帳號無法在看板切換');
		expect(await tab.eval(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('${group} .windows').scrollWidth <= document.querySelector('${group} .windows').clientWidth + 1`)).toBe(true);
		await tab.eval(`document.querySelector('${group}').scrollIntoView({ block: 'center' })`);
		await shot(tab, `quota-agy-${width}`);

		const asked = Bun.spawn([join(ROOT, 'scripts/lat-quota'), '--json'], { env: { ...fixture.serverEnv(), PATH: process.env.PATH ?? '' }, stdout: 'pipe', stderr: 'pipe' });
		const answer = JSON.parse(await new Response(asked.stdout).text());
		expect(await asked.exited).toBe(0);
		expect(answer.agy.accounts[0]).toMatchObject({ email: 'my-antigravity-account@example.com', windows: [{ label: '5 小時', remainingPercent: 4 }, { remainingPercent: 93 }, {}, {}] });
	}, TEST_MS);
}

test.skipIf(!CHROME)('a host without agy has no Antigravity group', async () => {
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '1' } });
	const tab = await open(1280);
	expect(await tab.eval(`document.querySelectorAll('.quota [data-client="agy"]').length`)).toBe(0);
}, TEST_MS);
