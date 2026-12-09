// The Morari pass in the settings dialog (#872), in a real browser, wide and at a phone's width: no
// pass, then one made and shown once, its last use after the assistant read the board, replacing and
// disabling after a confirmation. Nothing is cut or outside the window, and no wrapped line leaves a
// wide gap at its end (the pass broken at its hyphen, a use broken before its address, were both seen).
// With LAT_BOARD_SHOTS set, each state is saved as a frame.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { PASS_HEADER } from '../../src/lib/server/morari-pass.ts';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

const SIZES = [
	{ width: 1280, height: 800 },
	{ width: 375, height: 812 }
];
const SECTION = `document.querySelector('dialog[open] section.pass')`;
const button = (text: string) => `[...${SECTION}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`;

let fixture: Fixture;
let browser: Browser | undefined;
let tab: Tab;
beforeAll(async () => {
	fixture = await startFixture();
});
afterAll(() => fixture?.cleanup());
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});

/** What is wrong with the section's layout: a page wider than the window, something outside it or
 *  cut, or a line of text that wraps with more than 15% of its box free at its end. */
const layoutProblems = `(() => {
	const problems = [];
	const width = document.documentElement.clientWidth;
	if (document.documentElement.scrollWidth > width) problems.push('page wider than the window');
	for (const element of ${SECTION}.querySelectorAll('button, p, code')) {
		const r = element.getBoundingClientRect();
		if (!r.width) continue;
		const name = element.tagName + ' ' + element.textContent.trim().slice(0, 24);
		if (r.left < 0 || r.right > width + 0.5) problems.push(name + ' outside the window');
		if (element.scrollWidth > element.clientWidth + 1) problems.push(name + ' cut off');
		if (element.tagName === 'BUTTON') continue;
		// The lines of its text alone: an icon beside it is no line.
		const lines = new Map();
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const range = document.createRange();
			range.selectNodeContents(node);
			for (const rect of range.getClientRects()) if (rect.width) lines.set(Math.round(rect.top), Math.max(lines.get(Math.round(rect.top)) ?? 0, rect.right));
		}
		const style = getComputedStyle(element);
		const end = r.right - parseFloat(style.paddingRight);
		const box = end - r.left - parseFloat(style.paddingLeft);
		const rights = [...lines.entries()].sort((a, b) => a[0] - b[0]).map(([, right]) => right);
		rights.slice(0, -1).forEach((right, i) => {
			if (end - right > box * 0.15) problems.push(name + ' line ' + (i + 1) + ' wraps with ' + Math.round(end - right) + 'px free of ' + Math.round(box));
		});
	}
	return problems;
})()`;

async function openSettings(cookie: string) {
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.navigate(`${fixture.url}/`);
	for (let tries = 1; ; tries++) {
		await tab.eval(`[...document.querySelectorAll('[aria-label="設定"]')].find((b) => b.offsetParent !== null)?.click()`);
		try {
			await tab.until(`${SECTION}?.querySelector('button') != null`, 'the pass in the settings', 3_000);
			break;
		} catch (error) {
			if (tries === 3) throw error;
		}
	}
	await tab.pointerClick('#settings-tab-account');
	await tab.eval(`${SECTION}.scrollIntoView({ block: 'center', behavior: 'instant' })`);
}

const click = async (text: string) => {
	await tab.eval(`${button(text)}.scrollIntoView({ block: 'center', behavior: 'instant' })`);
	await tab.eval(`${button(text)}.click()`);
};
const texts = () => tab.eval<string[]>(`[...${SECTION}.querySelectorAll('p')].map((p) => p.textContent.trim())`);

for (const size of SIZES) {
	test.skipIf(!CHROME)(`the pass is made, shown once, used, replaced and disabled from the settings (${size.width})`, async () => {
		const passFile = Bun.file(`${fixture.dir}/board-state/morari-pass.json`);
		if (await passFile.exists()) await passFile.delete();
		browser = await launchChrome();
		tab = browser.tab;
		await tab.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: size.width < 761 });
		const cookie = await fixture.login(`pass-${size.width}`);
		await openSettings(cookie);
		expect(await tab.eval(`${button('產生通行證')} != null`)).toBe(true);
		expect(await tab.eval(layoutProblems)).toEqual([]);
		await shot(tab, `pass-${size.width}-1-none`);

		await click('產生通行證');
		await tab.until(`${SECTION}.querySelector('[data-pass-secret]') != null`, 'the new pass');
		const pass = await tab.eval<string>(`${SECTION}.querySelector('[data-pass-secret]').textContent`);
		expect(pass).toMatch(/^lat_pass_/);
		expect(await texts()).toEqual(['啟用中', expect.stringMatching(/^產生 \d+\/\d+ \d\d:\d\d$/), '還沒用過', '只顯示這一次，請現在填進 Morari。']);
		expect(await tab.eval(layoutProblems)).toEqual([]);
		await shot(tab, `pass-${size.width}-2-made`);

		// The assistant reads an address no controller answers; the dialog opened again shows that use
		// and no longer the pass.
		expect((await fixture.fetch('/api/ledger/rounds?controller=gone', { headers: { [PASS_HEADER]: pass } })).status).toBe(404);
		await tab.eval(`document.querySelector('dialog[open]').close()`);
		await openSettings(cookie);
		await tab.until(`${SECTION}.querySelector('[data-pass-use]') != null`, 'the last use');
		expect(await tab.eval(`${SECTION}.querySelector('[data-pass-secret]')`)).toBeNull();
		expect(await tab.eval(layoutProblems)).toEqual([]);
		expect(await texts()).toEqual(['啟用中', expect.stringMatching(/^產生 /), expect.stringMatching(/^最近使用 \d+\/\d+ \d\d:\d\d$/), '讀取 /api/ledger/rounds・失敗（404）']);
		await shot(tab, `pass-${size.width}-3-used`);

		await click('換新');
		expect(await texts()).toContain('舊通行證會立刻失效，Morari 要改填新的。');
		expect(await tab.eval(layoutProblems)).toEqual([]);
		await shot(tab, `pass-${size.width}-4-replace-asked`);
		await click('確認換新');
		await tab.until(`${SECTION}.querySelector('[data-pass-secret]')?.textContent.startsWith('lat_pass_') && ${SECTION}.querySelector('[data-pass-secret]').textContent !== ${JSON.stringify(pass)}`, 'the replacing pass');
		expect((await fixture.fetch('/api/board', { headers: { [PASS_HEADER]: pass } })).status).toBe(401);

		await click('停用');
		expect(await texts()).toContain('停用後助理不能再操作看板。');
		await click('確認停用');
		await tab.until(`${SECTION}.querySelector('[data-pass-state="disabled"]') != null`, 'the pass disabled');
		expect(await tab.eval(`${SECTION}.querySelector('[data-pass-secret]')`)).toBeNull();
		expect((await texts())[0]).toBe('已停用');
		expect(await tab.eval(`${button('產生新通行證')} != null`)).toBe(true);
		expect(await tab.eval(layoutProblems)).toEqual([]);
		await shot(tab, `pass-${size.width}-5-disabled`);
	}, 60_000);
}
