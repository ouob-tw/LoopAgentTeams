// Ticket numbers on a controller's conversation page, at phone and desktop width (#949): `#927`
// opens its ticket in a new tab; code, colours, `C#8` and HCOM message numbers stay text; a project
// without a tracker has no links. Headless Chrome on the built board with fake data and a fake
// GitHub CLI. Skipped when the host has no Chrome.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { question, startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser } from '../browser.ts';

const TICKET = (number: number) => `https://github.com/someone/work/issues/${number}`;
const MESSAGE = [
	'#927 已合併，**#888** 還在審查，`#123` 是程式碼，hcom 訊息 #886376 已回覆。',
	'色碼 #1a2b3c 與 C#8 照舊；[#887](https://example.com/own) 原本就有連結。',
	'```css\na { color: #123; } /* #927 */\n```',
	'| 票 | 狀態 |\n|---|---|\n| #926 | 完成 |',
	'NO REPLY: #925'
].join('\n\n');

let fixture: Fixture;
let browser: Browser | undefined;
let cookie: string;
let tracked: ReturnType<Fixture['bound']>;
let untracked: ReturnType<Fixture['bound']>;

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login('issue-links');
	writeFileSync(join(fixture.dir, 'gh.json'), JSON.stringify({ 'someone/work': 951 }));
	tracked = fixture.bound('tracked', 'luna', { questions: [question({ id: 'Q-1', asked_at: '2026-10-20T01:00:00.000Z', title: '要不要合併 #934', context: '背景見 #935，`#936` 不是票。' })] });
	untracked = fixture.bound('untracked', 'rana');
	mkdirSync(join(tracked.workspace, '.git'), { recursive: true });
	mkdirSync(join(tracked.workspace, 'docs/agents'), { recursive: true });
	writeFileSync(join(tracked.workspace, 'docs/agents/issue-tracker.md'), '# Issue tracker: GitHub\n\nalways pass `-R someone/work`\n');
	mkdirSync(join(untracked.workspace, '.git'), { recursive: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const asking = { kind: 'assistant', time: '2026-10-20T01:00:30.000Z', text: '請決定。\n\nDECIDE: Q-1 r1 · 合併' };
	const said = { kind: 'assistant', time: '2026-10-20T01:00:50.000Z', text: MESSAGE };
	for (const controller of [tracked, untracked]) {
		const lines = controller === tracked ? [asking, said] : [said];
		writeFileSync(join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`), lines.map((line) => JSON.stringify(line) + '\n').join(''));
		fixture.report(controller.session_id, { tag: 'NO REPLY', summary: '#925 已交付', hcom_name: controller.hcom_name, workspace: controller.workspace });
	}
	fixture.list([tracked, untracked]);
	await fixture.refresh(cookie);
	browser = await launchChrome();
	const [name, value] = cookie.split('=');
	await browser.tab.send('Network.setCookie', { name, value, url: fixture.url });
}, 30_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

async function open(controller: typeof tracked, width: number) {
	const { tab } = browser!;
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture.url}/?controller=${encodeURIComponent(controller.session_id)}` });
	await tab.until(`!!document.querySelector('.history li.said .md table')`, 'the message');
	return tab;
}
const links = (box: string) =>
	browser!.tab.eval<[string, string][]>(`[...document.querySelectorAll(${JSON.stringify(`${box} a`)})].map((a) => [a.innerText, a.href])`);

for (const width of [390, 1280]) {
	test.skipIf(!CHROME)(`ticket numbers open their tickets and nothing else is linked at ${width}px`, async () => {
		const tab = await open(tracked, width);
		await tab.until(`!!document.querySelector('.history li.said .md a[href$="/927"]')`, 'the ticket link');
		expect(await links('.history li.said .md')).toEqual([
			['#927', TICKET(927)],
			['#888', TICKET(888)],
			['#887', 'https://example.com/own'],
			['#926', TICKET(926)],
			['#925', TICKET(925)]
		]);
		expect(await links('.profile .phase')).toEqual([['#925', TICKET(925)]]);
		// The question's card in the conversation.
		await tab.until(`!!document.querySelector('.history [data-content] h2')`, 'the question card');
		expect(await links('.history [data-content] h2')).toEqual([['#934', TICKET(934)]]);
		expect(await links('.history [data-content] .text.md')).toEqual([['#935', TICKET(935)]]);
		expect(await tab.eval<number>('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width);

		// A real click on the number reaches the link, which opens a new tab.
		const at = await tab.eval<{ x: number; y: number }>(`(() => {
			const link = document.querySelector('.history li.said .md a[href$="/927"]');
			link.scrollIntoView({ block: 'center' });
			document.addEventListener('click', (event) => {
				const hit = event.target.closest('a');
				window.clicked = hit && { href: hit.href, target: hit.target, rel: hit.rel, kept: !event.defaultPrevented };
				event.preventDefault();
			}, { once: true });
			const box = link.getBoundingClientRect();
			return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
		})()`);
		for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
		await tab.until('!!window.clicked', 'the click');
		expect(await tab.eval<object>('window.clicked')).toEqual({ href: TICKET(927), target: '_blank', rel: 'noopener noreferrer', kept: true });
		await shot(tab, `issue-links-${width}`);
	}, 60_000);
}

test.skipIf(!CHROME)('a project without a tracker keeps its numbers as text', async () => {
	const tab = await open(untracked, 1280);
	// The page has its answer: no links come later.
	await tab.until(`performance.getEntriesByType('resource').some((entry) => entry.name.includes('/api/issue-tracker') && entry.responseEnd > 0)`, 'the tracker answer');
	await Bun.sleep(300);
	expect(await links('.history li.said .md')).toEqual([['#887', 'https://example.com/own']]);
	await shot(tab, 'issue-links-untracked');
}, 60_000);
