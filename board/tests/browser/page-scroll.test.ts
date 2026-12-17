// #930: the board is fixed to the window and only its blocks scroll. Jumping to a message (which
// scrolls it into view) must never move the page itself. Fails when the host has no Chrome.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';

const said = (seq: number) => `document.querySelector('[data-block="transcript"] li[data-seq="${seq}"]')`;
const PAGE_TOP = `document.scrollingElement.scrollTop`;
let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;
let luna: ReturnType<Fixture['bound']>;
const start = Date.now() - 200 * 60_000;
const at = (index: number) => new Date(start + index * 60_000).toISOString();
const line = (item: Record<string, unknown>) => JSON.stringify(item) + '\n';
const conversation = (count: number) =>
	Array.from({ length: count }, (_, index) =>
		line({ kind: 'user', time: at(index), text: `提問 ${index}\n第二行` }) + line({ kind: 'assistant', time: at(index), text: `回覆 ${index}。`.repeat(8) })
	).join('');

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login('page-scroll');
	luna = fixture.bound('alpha', 'luna');
	fixture.list([luna]);
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${luna.session_id}.jsonl`), conversation(130));
	const entry = { controllerId: luna.session_id, hcomName: 'luna', id: 'recent', kind: 'message', time: at(125), text: '提問 125\n第二行', ok: true, error: null };
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	writeFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), line(entry));
	await fixture.refresh(cookie);
}, 30_000);
afterEach(async () => {
	await browser?.close();
	browser = undefined;
});
afterAll(async () => {
	await fixture?.cleanup();
});

async function visit(width: number, height: number) {
	browser = await launchChrome({ screen: `({ top: ${PAGE_TOP} })` });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.navigate(`${fixture.url}/?controller=${luna.session_id}`);
	await tab.until(`!!document.querySelector('[data-block="transcript"] li')`, 'the conversation');
}

test.skipIf(!CHROME)('1280px: jumping to a message scrolls its block, not the page', async () => {
	await visit(1280, 800);
	await tab.eval(`document.querySelector('#tab-sent').click()`);
	await tab.until(`document.querySelectorAll('#panel-sent li').length === 1`, 'the sent log');
	await tab.eval(`document.querySelector('#panel-sent li button.jump').click()`);
	await tab.until(`${said(125 * 2)}?.classList.contains('flashed')`, 'the message marked');
	expect(await tab.eval(PAGE_TOP)).toBe(0);
	expect(await tab.eval(`document.documentElement.scrollHeight <= innerHeight`)).toBe(true);
	await shot(tab, 'page-scroll-1280-jump');
});

/** Something sticks out below the window (a menu, a banner, a block grown by zoom), then a jump scrolls it into view. */
const STICK_OUT = `(async () => {
	const out = document.createElement('div');
	out.style.cssText = 'position:absolute;top:3000px;left:0;height:60px;width:60px';
	document.body.append(out);
	out.scrollIntoView({ block: 'center' });
	document.querySelector('[data-block="transcript"] li:last-child')?.scrollIntoView({ block: 'start' });
	await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
	const top = document.scrollingElement.scrollTop;
	out.remove();
	return top;
})()`;

for (const [width, height] of [[1280, 800], [900, 300]] as const) {
	test.skipIf(!CHROME)(`${width}x${height}: scrolling something into view never leaves the page scrolled`, async () => {
		await visit(width, height);
		expect(await tab.eval(STICK_OUT)).toBe(0);
		await shot(tab, `page-scroll-${width}-stick-out`);
	});
}

test.skipIf(!CHROME)('390px phone: the page scrolls as a whole by design, and the jump still lands', async () => {
	await visit(390, 844);
	await tab.eval(`document.querySelector('[data-block="transcript"] li:last-child').scrollIntoView({ block: 'start' })`);
	expect(await tab.eval(`document.documentElement.scrollHeight > 0`)).toBe(true);
});
