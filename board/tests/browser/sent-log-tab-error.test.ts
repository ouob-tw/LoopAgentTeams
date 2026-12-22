// A controller's 接回 whose new tab could not get its old name back says so in the 送出紀錄 (#1001),
// while the wake itself stays ✓. Fails when the host has no Chrome.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { wakeText } from '../../src/lib/board/wake.ts';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, type Browser } from '../browser.ts';

let fixture: Fixture;
let cookie: string;
let browser: Browser | undefined;
const at = (minute: number) => new Date(Date.now() - 60 * 60_000 + minute * 60_000).toISOString();

beforeAll(async () => {
	if (!CHROME) return;
	fixture = await startFixture();
	cookie = await fixture.login('sent-log-tab-error');
	const lead = fixture.bound('lat', 'lead', { session_id: 's-lead' });
	fixture.list([lead]);
	fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'listening', launch_context: { pane_id: 'wA:p1' } }] });
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: [{ agent: 'claude', agent_session: { kind: 'id', value: 's-lead' }, agent_status: 'idle', cwd: '/home/someone/projects/lat', pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA' }],
			panes: [{ pane_id: 'wA:p1', workspace_id: 'wA', cwd: '/home/someone/projects/lat' }],
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: '主控' }]
		})
	);
	const wake = {
		id: 'w1', kind: 'wake', time: at(1), controllerId: 's-lead', hcomName: 'lead', herdrWorkspace: 'wA', herdrWorkspaceLabel: 'Alpha',
		workspaceCreated: false, resumedName: null, pane: null, extraArgs: [], error: null, text: '繼續', route: 'resume', outcome: 'pending'
	};
	const lines = [
		wake,
		{ kind: 'resume-result', wakeId: 'w1', outcome: 'started', error: null, resumedName: 'lead', pane: 'wA:p1', time: at(2) },
		{ kind: 'resume-tab', wakeId: 'w1', error: '改分頁名稱失敗：rename refused', time: at(3) },
		// hcom ended without saying the client is ready: still pending, not a success.
		{ ...wake, id: 'w2', time: at(4), text: '再來' },
		{ kind: 'resume-result', wakeId: 'w2', outcome: 'pending', error: 'hcom 沒有回報就緒', resumedName: null, pane: null, time: at(5) },
		{ kind: 'resume-tab', wakeId: 'w2', error: '改分頁名稱失敗：rename refused', time: at(6) }
	];
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	writeFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), lines.map((line) => JSON.stringify(line) + '\n').join(''));
	await fixture.refresh(cookie);
}, 30_000);
afterAll(async () => {
	await browser?.close();
	await fixture?.cleanup();
});

test.skipIf(!CHROME)('a wake whose tab was not renamed shows why under it, without saying more about how the resume went', async () => {
	browser = await launchChrome({ scripts: [] });
	const tab = browser.tab;
	const [name, value] = cookie.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.navigate(`${fixture.url}/?agent=s-lead`);
	await tab.until(`(document.querySelector('#tab-sent')?.click(), document.querySelectorAll('#panel-sent li[data-entry]').length >= 2)`, 'the sent log');
	const rows = await tab.eval<string[]>(`[...document.querySelectorAll('#panel-sent li[data-entry]')].map((row) => row.innerText)`);
	const started = rows.find((row) => row.includes('繼續'))!;
	const pending = rows.find((row) => row.includes('再來'))!;
	for (const row of [started, pending]) {
		expect(row).toContain('改分頁名稱失敗：rename refused');
		expect(row).not.toContain('仍算成功');
	}
	// The first line keeps saying how the resume went: the pending one is not turned into a success.
	expect(started).toContain(wakeText({ outcome: 'started' }));
	expect(pending).toContain(wakeText({ outcome: 'pending' }));
	expect(pending).not.toContain(wakeText({ outcome: 'started' }));
});
