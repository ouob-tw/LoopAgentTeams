// 打開這次的 Agent 看對話 on every automation card (#857), in a real browser at 1280px and 390px:
// a red card whose run has a session but no checker, a yellow card answered or ended, and a card
// about a run older than the latest the pages get all link to the run's agent; the link opens a
// read-only page with the conversation while the agent is neither on Herdr nor in 已關閉, and the
// agent's own page while Herdr lists it. A run with no conversation (launch failed, no session in
// time, a command task, missed periods) keeps the button, turned off, with one sentence why. Links
// and buttons are at least 44px tall and nothing reaches past its box. Frames go to LAT_BOARD_SHOTS.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';
import type { AutomationTask } from '../../src/lib/board/automation.ts';

const SCREEN = `({ search: location.search, detail: document.querySelector('.detail')?.innerText.slice(0, 400) ?? '' })`;
const OVERFLOWS = `[...(document.documentElement.scrollWidth > window.innerWidth ? [document.documentElement] : []), ...document.querySelectorAll('.detail .card, .detail .card *, .detail [data-recorded-agent], .detail [data-recorded-agent] *')].filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.tagName + '.' + node.className + ' ' + node.scrollWidth + '>' + node.clientWidth)`;
/** The card's agent link: what it says, where it goes, whether it is off, its height and the sentence beside it. */
const LINK = `(() => {
	const node = document.querySelector('.detail [data-agent-link]');
	if (!node) return null;
	const target = node.matches('a') ? node : node.querySelector('button');
	return { text: target.innerText.trim(), href: target.getAttribute('href'), off: target.disabled === true, height: target.getBoundingClientRect().height, why: node.querySelector('.why')?.innerText ?? null };
})()`;

/** The disabled button's box ends above its sentence. */
const CLEAR = `(() => { const box = document.querySelector('.detail [data-agent-link] button').getBoundingClientRect(); const why = document.querySelector('.detail [data-agent-link] .why').getBoundingClientRect(); return box.bottom <= why.top + 0.5; })()`;

let fixture: Fixture;
let cookie: string;
let agentTask: AutomationTask;
let commandTask: AutomationTask;
let browser: Browser | undefined;
let tab: Tab;
const now = Date.now();
const at = (minutesAgo: number) => now - minutesAgo * 60_000;

const send = (path: string, method: string, body?: unknown) =>
	fixture.fetch(path, { method, cookie, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function create(body: object): Promise<AutomationTask> {
	const response = await send('/api/automation', 'POST', body);
	if (response.status !== 201) throw new Error(`create: ${response.status} ${await response.text()}`);
	return response.json();
}

beforeAll(async () => {
	fixture = await startFixture({ clock: now });
	cookie = await fixture.login();
	const work = join(fixture.dir, 'work');
	mkdirSync(work, { recursive: true });
	writeFileSync(join(work, 'brief.md'), '# 整理客服信件\n');
	const schedule = { type: 'monthly', fromDay: 28, toDay: 28 };
	agentTask = await create({ name: '每日整理客服信件', schedule, time: '09:00', limitMinutes: 30, kind: 'agent', agent: { client: 'codex', model: 'gpt-6.1-sol', effort: 'medium', folder: work, brief: 'brief.md' }, review: { enabled: false, checklist: [] } });
	commandTask = await create({ name: '備份資料庫', schedule, time: '03:00', limitMinutes: 30, kind: 'command', command: { command: 'false', folder: work, checks: [] }, review: { enabled: false, checklist: [] } });
	const base = { taskId: agentTask.id, trigger: 'auto', period: '2026-12' };
	const runs = [
		{ ...base, id: 'r-old', period: '2026-10', startedAt: at(60 * 24 * 40), endedAt: at(60 * 24 * 40 - 20), status: 'success', agentName: 'auto-old', sessionId: 's-old', review: { status: 'fail', client: 'claude', model: 'claude-opus-5-5', effort: 'medium', startedAt: at(60 * 24 * 40 - 20), endedAt: at(60 * 24 * 40 - 25), sessionId: 's-old-chk', items: [{ label: '每封信都已分類', ok: false, reason: '還有 3 封沒分類' }] } },
		// Newer runs, so the old one is past the latest the pages get.
		...Array.from({ length: 22 }, (_, index) => ({ ...base, id: `r-fill-${index}`, period: `2026-11-${index}`, startedAt: at(60 * 24 * 30 - index * 60), endedAt: at(60 * 24 * 30 - index * 60 - 10), status: 'success', agentName: `auto-fill-${index}`, sessionId: `s-fill-${index}` })),
		{ ...base, id: 'r-nosession', startedAt: at(300), endedAt: at(290), status: 'failed', agentName: 'auto-nosession', launchedAt: at(300), reason: 'Agent 開了，但沒有在時限內出現對話紀錄' },
		{ ...base, id: 'r-nolaunch', startedAt: at(240), endedAt: at(239), status: 'failed', reason: '開 Agent 失敗：hcom 沒有給名稱' },
		{ ...base, id: 'r-ended', startedAt: at(200), endedAt: at(190), status: 'timeout', agentName: 'auto-ended', sessionId: 's-ended', asks: [{ question: '要不要連垃圾信一起清？', askedAt: at(195) }] },
		{ ...base, id: 'r-ask', startedAt: at(180), endedAt: at(150), status: 'success', agentName: 'auto-ask', sessionId: 's-ask', asks: [{ question: '客服信箱裡有 2 封是英文信，要一起分類嗎？', askedAt: at(170), answer: '要，一起分類', answeredAt: at(165), source: 'board' }] },
		{ ...base, id: 'r-fail', startedAt: at(90), endedAt: at(60), status: 'failed', agentName: 'auto-fail', sessionId: 's-fail', reason: 'Agent 最後回覆 FAIL：信箱登入被擋' },
		{ ...base, id: 'r-timeout', startedAt: at(85), endedAt: at(55), status: 'timeout', agentName: 'auto-timeout', sessionId: 's-timeout' },
		{ ...base, id: 'r-quota', startedAt: at(84), endedAt: at(54), status: 'quota', agentName: 'auto-quota', sessionId: 's-quota' },
		{ ...base, id: 'r-config', startedAt: at(83), endedAt: at(53), status: 'config-error', agentName: 'auto-config', sessionId: 's-config' },
		{ ...base, id: 'r-herdr', startedAt: at(50), endedAt: at(40), status: 'failed', agentName: 'auto-herdr', sessionId: 's-herdr', reason: 'Agent 最後回覆 FAIL' }
	];
	const card = (id: string, runId: string, kind = 'failed', more: object = {}) => ({ id, taskId: agentTask.id, taskName: agentTask.name, kind, runId, summary: '這次執行失敗', createdAt: at(30), ...more });
	const cards = [
		card('a-fail', 'r-fail'),
		card('a-herdr', 'r-herdr'),
		card('a-timeout', 'r-timeout', 'timeout'),
		card('a-quota', 'r-quota', 'quota'),
		card('a-config', 'r-config', 'config-error'),
		card('a-ask', 'r-ask', 'ask', { question: '客服信箱裡有 2 封是英文信，要一起分類嗎？', ask: 0, resolved: 'answered' }),
		card('a-ended', 'r-ended', 'ask', { question: '要不要連垃圾信一起清？', ask: 0, resolved: 'ended' }),
		card('a-nolaunch', 'r-nolaunch'),
		card('a-nosession', 'r-nosession'),
		card('a-old', 'r-old', 'check-failed'),
		{ ...card('a-command', 'r-cmd'), taskId: commandTask.id, taskName: commandTask.name },
		{ id: 'a-missed', taskId: agentTask.id, taskName: agentTask.name, kind: 'missed', periods: [{ period: '2026-11', from: at(60 * 24 * 20), to: at(60 * 24 * 19), recordedAt: at(60 * 24 * 19) }], summary: '本期錯過', createdAt: at(60 * 24 * 19) }
	];
	await fixture.stop();
	const state = join(fixture.dir, 'board-state');
	for (const run of runs) appendFileSync(join(state, 'automation/runs', `${agentTask.id}.jsonl`), JSON.stringify(run) + '\n');
	appendFileSync(join(state, 'automation/runs', `${commandTask.id}.jsonl`), JSON.stringify({ taskId: commandTask.id, trigger: 'auto', period: '2026-12', id: 'r-cmd', startedAt: at(120), endedAt: at(119), status: 'failed', exitCode: 1, reason: '指令結束代碼 1' }) + '\n');
	writeFileSync(join(state, 'automation-alerts.json'), JSON.stringify(cards));
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	for (const session of ['s-fail', 's-ask', 's-ended', 's-old', 's-old-chk', 's-herdr', 's-timeout', 's-quota', 's-config']) {
		writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), [{ kind: 'user', time: null, text: '請依 brief.md 整理今天的客服信件。' }, { kind: 'assistant', time: null, text: `${session} 的最後回覆` }].map((line) => JSON.stringify(line)).join('\n') + '\n');
	}
	// Herdr lists the agent of one run: its link opens the agent's own page.
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: [{ tab_id: 'wA:t-h', workspace_id: 'wA', label: 'herdr-run' }],
			agents: [{ agent: 'codex', agent_session: { kind: 'id', value: 's-herdr' }, agent_status: 'idle', cwd: work, pane_id: 'wA:p-h', tab_id: 'wA:t-h', workspace_id: 'wA' }]
		})
	);
	await fixture.start();
	cookie = await fixture.login();
	await fixture.refresh(cookie);
}, 90_000);
afterEach(async () => {
	expect(tab?.errors ?? []).toEqual([]);
	await browser?.close();
	browser = undefined;
});
afterAll(async () => {
	await fixture?.cleanup();
});

async function visit(width: number, path: string) {
	browser = await launchChrome({ screen: SCREEN });
	tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 761 ? 844 : 800, deviceScaleFactor: width < 761 ? 2 : 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture.url}/login` });
	await tab.until(`document.readyState === 'complete'`, 'a page of the board');
	await tab.eval(`localStorage.setItem('lat-board-inbox-width', '400')`);
	await tab.send('Page.navigate', { url: `${fixture.url}${path}` });
	await tab.boardStarted();
}
const link = async () => {
	await tab.until(`!!document.querySelector('.detail [data-agent-link]')`, 'the card’s agent link');
	return tab.eval<{ text: string; href: string | null; off: boolean; height: number; why: string | null }>(LINK);
};

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: every card with a session links to its agent; following it shows the conversation read-only, off Herdr`, async () => {
		for (const [card, session] of [['a-fail', 's-fail'], ['a-timeout', 's-timeout'], ['a-quota', 's-quota'], ['a-config', 's-config'], ['a-ask', 's-ask'], ['a-ended', 's-ended'], ['a-old', 's-old']]) {
			await visit(width, `/?alert=${card}`);
			const found = await link();
			expect([card, found.text, found.href, found.off, found.height >= 44]).toEqual([card, '打開這次的 Agent 看對話 ›', `?agent=${session}`, false, true]);
			expect(await tab.eval(OVERFLOWS)).toEqual([]);
			await shot(tab, `${width}-857-${card}`);
			await tab.eval(`document.querySelector('.detail a[data-agent-link]').click()`);
			await tab.until(`new URLSearchParams(location.search).get('agent') === '${session}' && !!document.querySelector('.detail [data-recorded-agent="${session}"]')`, `the read-only page of ${session}`);
			await tab.until(`document.querySelector('.detail')?.innerText.includes('${session} 的最後回覆')`, `the conversation of ${session}`);
			const page = await tab.eval<string>(`document.querySelector('.detail').innerText`);
			expect(page).toContain('唯讀紀錄');
			expect(page).toContain('每日整理客服信件');
			expect(page).not.toContain('已不在 Herdr');
			expect(await tab.eval(OVERFLOWS)).toEqual([]);
			if (card === 'a-fail') await shot(tab, `${width}-857-transcript`);
			if (card === 'a-old') await shot(tab, `${width}-857-transcript-old`);
			await browser?.close();
			browser = undefined;
		}
	});

	test.skipIf(!CHROME)(`${width}px: a run with no conversation keeps the button, turned off, with one sentence why`, async () => {
		const cases = [
			['a-nolaunch', '這次沒有開出 Agent，所以沒有對話。'],
			['a-nosession', 'Agent 沒在時限內開好，所以沒有對話。'],
			['a-command', '指令型任務不會開 Agent，所以沒有對話。'],
			['a-missed', '錯過的時段沒有執行，所以沒有對話。']
		];
		for (const [card, why] of cases) {
			await visit(width, `/?alert=${card}`);
			const found = await link();
			expect([card, found.text, found.off, found.height >= 44, found.why]).toEqual([card, '打開這次的 Agent 看對話', true, true, why]);
			expect(await tab.eval(OVERFLOWS)).toEqual([]);
			await shot(tab, `${width}-857-${card}`);
			// The light theme frames a disabled button: the frame must end above the sentence.
			await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
			await tab.until(`document.documentElement.dataset.theme === 'light'`, 'the light theme');
			expect(await tab.eval(CLEAR)).toBe(true);
			await shot(tab, `${width}-857-${card}-light`);
			await browser?.close();
			browser = undefined;
		}
	});
}

test.skipIf(!CHROME)('an address naming an older run’s checker opens its read-only page; one naming no recorded run says the agent is gone', async () => {
	await visit(390, '/?agent=s-old-chk');
	await tab.until(`!!document.querySelector('.detail [data-recorded-agent="s-old-chk"]')`, 'the checker’s read-only page');
	await tab.until(`document.querySelector('.detail')?.innerText.includes('s-old-chk 的最後回覆')`, 'the checker’s conversation');
	expect(await tab.eval<string>(`document.querySelector('.detail').innerText`)).toContain('檢查官');
	await browser?.close();
	browser = undefined;
	await visit(390, '/?agent=s-nobody');
	await tab.until(`document.querySelector('.detail')?.innerText.includes('已不在 Herdr')`, 'the gone agent’s words');
	expect(await tab.eval(`!!document.querySelector('[data-recorded-agent]')`)).toBe(false);
});

test.skipIf(!CHROME)('a card whose agent Herdr lists opens the agent’s own page', async () => {
	await visit(1280, '/?alert=a-herdr');
	expect((await link()).href).toBe('?agent=s-herdr');
	await tab.eval(`document.querySelector('.detail a[data-agent-link]').click()`);
	await tab.until(`new URLSearchParams(location.search).get('agent') === 's-herdr' && !!document.querySelector('.detail [data-agent="s-herdr"]')`, 'the agent’s own page');
	expect(await tab.eval(`!!document.querySelector('[data-recorded-agent]')`)).toBe(false);
});
