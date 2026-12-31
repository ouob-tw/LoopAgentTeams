// The queued messages of a conversation in a real browser: dashed cards at its newest end, 插隊 on
// the newest one only, named for what it sends, and its toasts. Herdr is a fake; the screens are the
// clients' own (`tests/fixtures/queued-messages.ts`). `LAT_BOARD_SHOTS` saves screenshots.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { AGY_FIRST, AGY_SECOND, agyScreen, CLAUDE_EMPTY_BOX, claudeMessage, claudeScreen, codexScreen, FIRST, SECOND } from '../fixtures/queued-messages.ts';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, holdRequests, launchChrome, shot, TEST_MS, type Browser, type Tab } from '../browser.ts';

const QUEUED = {
	claude: claudeScreen([claudeMessage(FIRST, 'queued'), claudeMessage(SECOND, 'queued')]),
	one: claudeScreen([claudeMessage(SECOND, 'queued')]),
	codex: codexScreen([FIRST, SECOND]),
	agy: agyScreen([AGY_FIRST, AGY_SECOND])
};
type Name = keyof typeof QUEUED;
const CLIENT: Record<Name, string> = { claude: 'claude', one: 'claude', codex: 'codex', agy: 'agy' };
const SENT = claudeScreen([claudeMessage(SECOND, 'sent')], { queued: false, box: CLAUDE_EMPTY_BOX });
const DRAFT = claudeScreen([claudeMessage(SECOND, 'queued')], { box: `${CLAUDE_EMPTY_BOX}a draft` });
const CTRL_ENTER = '\x1b[13;5u';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
let tab: Tab;

function setHerdr(screens: Partial<Record<Name, string>> = {}, extra: object = {}) {
	const agents = (Object.keys(QUEUED) as Name[]).map((name) => ({
		agent: CLIENT[name],
		agent_session: { kind: 'id', value: `s-${name}` },
		agent_status: 'working',
		cwd: `/projects/${name}`,
		pane_id: `wA:p-${name}`,
		tab_id: `wA:t-${name}`,
		workspace_id: 'wA'
	}));
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents,
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: agents.map((agent) => ({ tab_id: agent.tab_id, workspace_id: 'wA', label: 'tab' })),
			screens: Object.fromEntries((Object.keys(QUEUED) as Name[]).map((name) => [`wA:p-${name}`, [screens[name] ?? QUEUED[name]]])),
			...extra
		})
	);
}

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login('queued-steer');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	for (const name of Object.keys(QUEUED)) {
		writeFileSync(join(fixture.dir, 'transcripts', `s-${name}.jsonl`), JSON.stringify({ kind: 'assistant', time: '2026-12-31T05:44:27.000Z', text: '我先等目前的指令跑完。' }) + '\n');
	}
	browser = await launchChrome();
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
}, TEST_MS);
beforeEach(async () => {
	if (!CHROME) return;
	setHerdr();
	await fixture.refresh(cookie);
});
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

const CARDS = `[...document.querySelectorAll('.detail [data-block="transcript"] li.queued')]`;
const BUTTON = `document.querySelector('.detail [data-block="transcript"] li.queued button.steer')`;
const TOASTS = `[...document.querySelectorAll('.toast p')].map((p) => p.textContent).join('|')`;

async function open(name: Name, count: number, width = 1280) {
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 761 });
	await tab.navigate(`${fixture.url}/?agent=s-${name}`);
	await tab.until(`${CARDS}.length === ${count}`, `${count} queued card(s)`);
}

/** Each card from the top: its badge and, where it has one, its button. */
const cards = () =>
	tab.eval<{ badge: string; button: string | null; dashed: string; text: string }[]>(
		`${CARDS}.map((card) => ({ badge: card.querySelector('.program').textContent, button: card.querySelector('button.steer')?.textContent.trim() ?? null, dashed: getComputedStyle(card).borderTopStyle, text: card.querySelector('.text').textContent }))`
	);

test.skipIf(!CHROME).each([
	['one', 1, '插隊送出'],
	['claude', 2, '全部插隊送出'],
	['agy', 2, '全部插隊送出'],
	['codex', 2, '僅插隊送出此則']
] as const)('%s: dashed cards newest first, the button on the newest only', async (name, count, label) => {
	await open(name, count);
	const shown = await cards();
	expect(shown.map((card) => [card.badge, card.button, card.dashed])).toEqual(shown.map((_, index) => ['列隊中', index ? null : label, 'dashed']));
	expect(shown[0].text).toContain('ROW13_SECOND');
}, TEST_MS);

test.skipIf(!CHROME)('a press holds the button as 送出中… and the card goes once it is sent', async () => {
	setHerdr({}, { inputSteps: { 'wA:p-one': [{ action: `pane send-text ${CTRL_ENTER}`, screen: SENT }] } });
	await open('one', 1);
	await tab.eval(holdRequests('/api/agents/steer'));
	await tab.eval(`${BUTTON}.click()`);
	await tab.until(`${BUTTON}.disabled && ${BUTTON}.textContent.trim() === '送出中…'`, 'the button to be held');
	await shot(tab, 'sending-390', { phone: true, box: '.detail li.queued', back: { width: 1280, height: 900 } });
	await tab.eval('window.release()');
	await tab.until(`${CARDS}.length === 0`, 'the card to go');
	expect(await tab.eval<string>(TOASTS)).toBe('');
}, TEST_MS);

test.skipIf(!CHROME)('a draft in the input box is refused with its reason, and the card stays', async () => {
	await open('one', 1);
	setHerdr({ one: DRAFT });
	await tab.eval(`${BUTTON}.click()`);
	await tab.until(`${TOASTS}.includes('終端輸入框尚有草稿，未執行插隊，請先清空後再試。')`, 'the draft toast');
	await tab.until(`!${BUTTON}.disabled`, 'the button back');
	await shot(tab, 'refused-390', { phone: true, box: '.detail li.queued', back: { width: 1280, height: 900 } });
}, TEST_MS);

const UNCERTAIN = '無法確認插隊結果，重試前請先查看終端分頁。';
/** The steer request fails at once, or never answers until the page gives it up. */
const stubSteer = (answer: string) =>
	`(() => { const fetch = window.fetch; window.fetch = (input, init) => String(input).includes('/api/agents/steer') ? ${answer} : fetch(input, init); })()`;

test.skipIf(!CHROME).each([
	['offline', `Promise.reject(new TypeError('offline'))`],
	['hanging', `new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))`]
])('an %s request reads as uncertain and frees the button within 5 s', async (_, answer) => {
	await open('one', 1);
	await tab.eval(stubSteer(answer));
	const began = performance.now();
	await tab.eval(`${BUTTON}.click()`);
	await tab.until(`${TOASTS}.includes('${UNCERTAIN}') && !${BUTTON}.disabled`, 'the uncertain toast', 8_000);
	expect(performance.now() - began).toBeLessThan(6_000);
}, TEST_MS);

test.skipIf(!CHROME).each([
	[390, 'light'],
	[390, 'dark'],
	[1280, 'light'],
	[1280, 'dark']
] as const)('at %i in %s the button is at least 44px and nothing scrolls sideways', async (width, theme) => {
	await tab.navigate(fixture.url);
	await tab.eval(`localStorage.setItem('lat-board-theme', '${theme}')`);
	for (const name of ['claude', 'codex'] as const) {
		await open(name, 2, width);
		const size = await tab.eval<{ height: number; font: number; overflow: number }>(
			`(() => { const b = ${BUTTON}; return { height: b.getBoundingClientRect().height, font: parseFloat(getComputedStyle(b).fontSize), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()`
		);
		expect(size.height).toBeGreaterThanOrEqual(44);
		expect(size.font).toBeGreaterThanOrEqual(16);
		expect(size.overflow).toBeLessThanOrEqual(0);
		await shot(tab, `${name}-${width}-${theme}`);
	}
}, TEST_MS);
