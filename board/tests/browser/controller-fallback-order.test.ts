// The order a controller address that is not on the roster falls back in (#868): the live agent
// first, then the 已關閉 agent, then the conversation an automation run recorded. Each session below
// has a run that recorded it; one is also in Herdr, one is also in 已關閉, one is only recorded. Each
// address must open the page of the highest record, not a lower one. Headless Chrome over DevTools.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, type Browser } from '../browser.ts';
import type { AutomationTask } from '../../src/lib/board/automation.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
const send = (method: string, params: object = {}) => browser!.tab.send(method, params);
const evaluate = <T>(expression: string) => browser!.tab.eval<T>(expression);
const now = Date.now();
const at = (minutesAgo: number) => now - minutesAgo * 60_000;
const DETAIL = `(document.querySelector('.detail')?.innerText ?? '')`;
const RECORDED = `!!document.querySelector('.detail [data-recorded-agent]')`;
const TRANSCRIPT = `!!document.querySelector('.detail #agent-panel-transcript')`;

const LIVE = 's-live-and-recorded';
const CLOSED = 's-closed-and-recorded';
const ONLY = 's-only-recorded';

const herdr = (sessions: string[], cwd: string) =>
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: sessions.map((session) => ({ agent: 'claude', agent_session: { kind: 'id', value: session }, agent_status: 'idle', cwd, pane_id: `wA:p-${session}`, tab_id: `wA:t-${session}`, workspace_id: 'wA' })),
			panes: sessions.map((session) => ({ pane_id: `wA:p-${session}`, workspace_id: 'wA', cwd })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: sessions.map((session) => ({ tab_id: `wA:t-${session}`, workspace_id: 'wA', label: `分頁-${session}` }))
		})
	);

beforeAll(async () => {
	fixture = await startFixture({ clock: now });
	cookie = await fixture.login('controller-fallback-order');
	const work = join(fixture.dir, 'work');
	mkdirSync(work, { recursive: true });
	writeFileSync(join(work, 'brief.md'), '# 整理\n');
	const response = await fixture.fetch('/api/automation', {
		method: 'POST',
		cookie,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ name: '整理信件', schedule: { type: 'monthly', fromDay: 28, toDay: 28 }, time: '09:00', limitMinutes: 30, kind: 'agent', agent: { client: 'claude', model: 'claude-opus-5-5', effort: 'medium', folder: work, brief: 'brief.md' }, review: { enabled: false, checklist: [] } })
	});
	const task: AutomationTask = await response.json();
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	for (const session of [LIVE, CLOSED, ONLY]) {
		const said = [{ kind: 'user', text: '請開始。' }, { kind: 'assistant', text: `${session} 說的話` }];
		writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), said.map((line) => JSON.stringify({ ...line, time: new Date().toISOString() }) + '\n').join(''));
	}
	// Herdr sees the live and the closed agent once; then the closed one's pane goes and hcom logs its stop.
	herdr([LIVE, CLOSED], work);
	await fixture.refresh(cookie);
	herdr([LIVE], work);
	fixture.setHcom({ agents: [] });
	const snapshot = { name: 'closedone', session_id: CLOSED, tool: 'claude', directory: work };
	await fixture.stop();
	const state = join(fixture.dir, 'board-state');
	const runs = [LIVE, CLOSED, ONLY].map((session, index) => ({ taskId: task.id, trigger: 'auto', period: `2026-12-${index}`, id: `r-${index}`, startedAt: at(100 - index), endedAt: at(90 - index), status: 'success', agentName: `auto-${index}`, sessionId: session }));
	for (const run of runs) appendFileSync(join(state, 'automation/runs', `${task.id}.jsonl`), JSON.stringify(run) + '\n');
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ id: 2, type: 'life', instance: 'closedone', ts: new Date(at(1)).toISOString(), data: { action: 'stopped', by: 'pty', reason: 'killed', snapshot } }) + '\n');
	await fixture.start();
	cookie = await fixture.login('controller-fallback-order');
	await fixture.refresh(cookie);
	if (!CHROME) return;
	browser = await launchChrome();
	const [name, value] = cookie.split('=');
	await send('Network.setCookie', { name, value, url: fixture.url });
	await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
}, 90_000);

afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

const open = (session: string) => send('Page.navigate', { url: `${fixture.url}/?controller=${encodeURIComponent(session)}` });

test.skipIf(!CHROME)('live agent and a recording: the running agent’s page, not the recorded one', async () => {
	await open(LIVE);
	await browser!.tab.until(`${TRANSCRIPT} && ${DETAIL}.includes('關閉 Agent')`, 'the live agent page');
	expect(await evaluate<boolean>(RECORDED)).toBe(false);
});

test.skipIf(!CHROME)('closed agent and a recording: the 已關閉 page, not the recorded one', async () => {
	await open(CLOSED);
	await browser!.tab.until(`${DETAIL}.includes('接回')`, 'the closed agent page');
	expect(await evaluate<boolean>(RECORDED)).toBe(false);
	expect(await evaluate<string>(DETAIL)).not.toContain('關閉 Agent');
});

test.skipIf(!CHROME)('only a recording: the read-only recorded page', async () => {
	await open(ONLY);
	await browser!.tab.until(RECORDED, 'the recorded page');
	expect(await evaluate<string>(DETAIL)).toContain('唯讀紀錄');
	expect(await evaluate<string>(DETAIL)).not.toContain('關閉 Agent');
});
