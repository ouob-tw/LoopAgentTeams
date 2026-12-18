// The folder-trust question (#775) shown in place (#941), in a real browser at 1280px and 390px,
// against the fixture's fake hcom and Herdr and a temp HOME. Nothing covers any page while a question
// waits: the page that started the launch shows it (a workspace's new-agent form, the new-controller
// page a roster launch card opens, an automation task's page), and the roster card, the workspace's
// heading or the task's card is marked yellow 等你確認資料夾 until it is answered. 信任並啟動 trusts the
// folder and starts the agent, 取消啟動 does neither. A test device sees the same block with its
// buttons off and who can answer. Frames go to LAT_BOARD_SHOTS when it is set.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import { CHROME, launchChrome, shot, type Browser, type Tab } from '../browser.ts';
import type { AutomationSnapshot, AutomationTask } from '../../src/lib/board/automation.ts';

let fixture: Fixture;
let cookie: string;
let testCookie: string;
let browser: Browser | undefined;
let tab: Tab;
let task: AutomationTask;
let taskFolder: string;

/** Today in Taipei, so the task's window can be put on another day: the scheduler never starts it. */
const taipeiDay = new Date(Date.now() + 8 * 3_600_000).getUTCDate();
const otherDay = (taipeiDay % 28) + 1 === taipeiDay ? 1 : (taipeiDay % 28) + 1;

let folders = 0;
/** A project with a hook and a pre-approved tool in two files, in a path long enough to wrap. */
function projectWithSettings(): string {
	const path = join(fixture.dir, 'projects', `a-long-folder-name-for-the-trust-card-${++folders}`, 'and-a-subfolder');
	mkdirSync(join(path, '.claude'), { recursive: true });
	mkdirSync(join(path, '..', '.git'), { recursive: true });
	writeFileSync(join(path, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'true' }] }] }, permissions: { allow: ['Bash(ls)'] } }));
	writeFileSync(join(path, '.mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'true' } } }));
	return path;
}

const send = (path: string, method: string, body?: unknown, as = cookie) =>
	fixture.fetch(path, { method, cookie: as, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const json = async (response: Promise<Response>) => {
	const done = await response;
	return { status: done.status, body: await done.json() };
};
/** A plain agent from the new-agent form of workspace wA. */
const launchAgent = (path: string) =>
	json(send('/api/launches', 'POST', { client: 'claude', folder: path, text: '', gitInit: false, model: null, effort: null, workspace: { kind: 'existing', id: 'wA' }, agent: { tabName: '', from: 'wA' } }));
/** A controller from the new-controller page: a roster launch card. */
const launchController = (path: string) =>
	json(send('/api/launches', 'POST', { client: 'claude', folder: path, text: '請開始', gitInit: false, model: null, effort: null, mode: 'manual' }));
const hcomLaunches = () => {
	const file = join(fixture.dir, 'hcom-calls.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0;
};
const trusted = (path: string): boolean => JSON.parse(readFileSync(join(fixture.dir, 'home/.claude.json'), 'utf8')).projects?.[path]?.hasTrustDialogAccepted === true;
const automation = async (): Promise<AutomationSnapshot> => (await fixture.fetch('/api/automation', { cookie })).json();

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_HCOM_TIMEOUT_SECONDS: '2', LAT_BOARD_LAUNCH_WAIT_SECONDS: '5', LAT_BOARD_AUTOMATION_AGENT_POLL_SECONDS: '0.2' } });
	cookie = await fixture.login();
	const issued = await fixture.cli('test-login', '--label', 'qa-trust', '--url', fixture.url);
	const code = issued.stdout.match(/login\/test#(\S+)/)![1];
	const redeemed = await fixture.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
	testCookie = redeemed.headers.getSetCookie()[0].split(';')[0];
	taskFolder = projectWithSettings();
	writeFileSync(join(taskFolder, 'brief.md'), '# 每月整理\n');
	task = await (
		await send('/api/automation', 'POST', {
			name: '每月整理',
			schedule: { type: 'monthly', fromDay: otherDay, toDay: otherDay },
			time: '02:00',
			limitMinutes: 30,
			kind: 'agent',
			agent: { client: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', folder: taskFolder, brief: 'brief.md' },
			review: { enabled: false, checklist: [] }
		})
	).json();
}, 60_000);
afterAll(async () => {
	await fixture?.cleanup();
});
beforeEach(() => {
	rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
	mkdirSync(join(fixture.dir, 'home'), { recursive: true });
	// Claude's own file exists with nothing trusted (without it the board cannot tell, and asks nothing).
	writeFileSync(join(fixture.dir, 'home/.claude.json'), JSON.stringify({ projects: {} }));
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }, { workspace_id: 'wZ', number: 2, label: 'AUTOMATION' }],
			tabs: [{ tab_id: 'wA:t1', label: 'one', workspace_id: 'wA' }],
			panes: [{ pane_id: 'wA:p1', workspace_id: 'wA', cwd: '/x', tab_id: 'wA:t1' }],
			agents: [{ agent: 'claude', agent_status: 'idle', cwd: '/x', pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA', agent_session: { value: 's-one' } }]
		})
	);
	writeFileSync(
		join(fixture.dir, 'hcom.json'),
		JSON.stringify({
			names: ['nova'],
			agents: [],
			launched: [{ name: 'nova', session_id: 's-nova', launch_context: { pane_id: 'wA:p-nova' } }],
			launchedHerdr: [{ agent: 'claude', agent_status: 'idle', cwd: '/x', pane_id: 'wA:p-nova', tab_id: 'wA:t-nova', tab_label: 'nova', workspace_id: 'wA', agent_session: { value: 's-nova' } }]
		})
	);
});
afterEach(async () => {
	expect(tab?.errors ?? []).toEqual([]);
	await browser?.close();
	browser = undefined;
});

async function visit(width: number, search: string, as = cookie) {
	await browser?.close();
	browser = await launchChrome();
	tab = browser.tab;
	const [name, value] = as.split('=');
	await tab.send('Network.setCookie', { name, value, url: fixture.url });
	await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width < 761 ? 844 : 900, deviceScaleFactor: width < 761 ? 2 : 1, mobile: width < 761 });
	await tab.send('Page.navigate', { url: `${fixture.url}/${search}` });
	await tab.boardStarted();
}
const text = (selector: string) => tab.eval<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
const click = (selector: string) => tab.eval(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) throw new Error('no ${selector.replace(/'/g, '')}'); node.click(); })()`);
/** Nothing is laid over the page: the point in the middle of this control is the control itself. */
const reachable = (selector: string) =>
	tab.eval<boolean>(`(() => {
		const node = document.querySelector(${JSON.stringify(selector)});
		node.scrollIntoView({ block: 'center', inline: 'center' });
		const box = node.getBoundingClientRect();
		const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
		return !!hit && (node === hit || node.contains(hit));
	})()`);
/** The block sits in the page's width, its buttons at least 44px tall, nothing in it past its box. */
const FITS = `(() => {
	const card = document.querySelector('[data-trust-confirm]');
	const box = card.getBoundingClientRect();
	return box.left >= 0 && box.right <= window.innerWidth + 0.5
		&& document.documentElement.scrollWidth <= window.innerWidth
		&& getComputedStyle(card).position === 'static'
		&& [...card.querySelectorAll('button')].every((button) => button.getBoundingClientRect().height >= 44)
		&& [...card.querySelectorAll('*')].every((node) => node.getBoundingClientRect().right <= box.right + 0.5);
})()`;

for (const width of [1280, 390]) {
	test.skipIf(!CHROME)(`${width}px: a plain agent's question waits on its workspace's new-agent form, the heading marked; nothing covers the other pages`, async () => {
		const kept = projectWithSettings();
		const started = launchAgent(kept);
		await visit(width, '?tab=agents');
		await tab.until(`!!document.querySelector('[data-workspace="wA"] [data-trust-wait]')`, 'the workspace marked');
		expect(await text('[data-workspace="wA"] [data-trust-wait]')).toContain('等你確認資料夾');
		// This page has no question of its own, and nothing lies over it.
		expect(await tab.eval<boolean>(`!document.querySelector('[data-trust-confirm]')`)).toBe(true);
		expect(await reachable('[data-workspace="wA"] [data-trust-wait]')).toBe(true);
		await shot(tab, `${width}-1-workspace-marked`);

		await click('[data-workspace="wA"] [data-trust-wait]');
		await tab.until(`!!document.querySelector('[data-trust-confirm]')`, 'the question on the new-agent form');
		expect(await tab.eval<string>('location.search')).toContain('new-agent=wA');
		const card = await text('[data-trust-confirm]');
		expect(card).toContain('要先請你確認，才能啟動 Claude');
		expect(card).toContain(kept);
		for (const kind of ['hooks', '預先核准的工具', 'MCP 伺服器']) expect(card).toContain(kind);
		expect(await tab.eval<string[]>(`[...document.querySelectorAll('[data-extra] .mono')].map((node) => node.innerText)`)).toEqual(['.claude/settings.json', '.claude/settings.json', '.mcp.json']);
		expect(await text('[data-trust-confirm] .actions')).toBe('信任並啟動\n取消啟動');
		expect(await tab.eval<boolean>(FITS)).toBe(true);
		expect(hcomLaunches()).toBe(0);
		await shot(tab, `${width}-2-new-agent-inline`, { box: '[data-trust-confirm]' });

		await click('[data-trust-confirm] button.primary');
		expect((await started).status).toBe(200);
		await tab.until(`!document.querySelector('[data-trust-confirm]') && !document.querySelector('[data-trust-wait]')`, 'the question and the mark gone');
		expect(trusted(kept)).toBe(true);
		expect(hcomLaunches()).toBe(1);
	}, 60_000);

	test.skipIf(!CHROME)(`${width}px: a controller's question waits on the page its yellow launch card opens; a test device sees it with the buttons off`, async () => {
		const refused = projectWithSettings();
		const stopped = launchController(refused);
		await visit(width, '');
		await tab.until(`!!document.querySelector('.people [data-launch][data-trust-wait]')`, 'the roster card marked');
		expect(await text('.people [data-launch][data-trust-wait] .phase')).toBe('等你確認資料夾');
		expect(await tab.eval<string>(`getComputedStyle(document.querySelector('.people [data-launch][data-trust-wait]')).borderTopStyle`)).toBe('solid');
		expect(await tab.eval<boolean>(`!document.querySelector('[data-trust-confirm]')`)).toBe(true);
		expect(await reachable('.people [data-launch][data-trust-wait] .open')).toBe(true);
		await shot(tab, `${width}-3-roster-card-marked`);

		await click('.people [data-launch][data-trust-wait] .open');
		await tab.until(`!!document.querySelector('[data-trust-confirm]')`, 'the question on the new-controller page');
		expect(await tab.eval<string>('location.search')).toContain('launch');
		expect(await text('[data-trust-confirm] [data-folder]')).toBe(refused);
		expect(await tab.eval<boolean>(FITS)).toBe(true);
		expect(await tab.eval<boolean>(`[...document.querySelectorAll('[data-trust-confirm] button')].every((button) => !button.disabled)`)).toBe(true);
		await shot(tab, `${width}-4-launch-page-inline`, { box: '[data-trust-confirm]' });

		// A test device: the same question, the buttons off, who can answer said.
		await visit(width, '?launch', testCookie);
		await tab.until(`!!document.querySelector('[data-trust-confirm]')`, 'the question on the test device');
		expect(await tab.eval<boolean[]>(`[...document.querySelectorAll('[data-trust-confirm] button')].map((button) => button.disabled)`)).toEqual([true, true]);
		expect(await text('[data-trust-confirm] [data-note="test-device"]')).toBe('測試裝置不能回答，請用你自己的裝置確認。');
		await shot(tab, `${width}-5-test-device-off`, { box: '[data-trust-confirm]' });

		await visit(width, '?launch');
		await tab.until(`!!document.querySelector('[data-trust-confirm]')`, 'the question again');
		await click('[data-trust-confirm] button:not(.primary)');
		const { status, body } = await stopped;
		expect(status).toBe(502);
		expect(body.entry.error).toContain('你取消了');
		await tab.until(`!document.querySelector('[data-trust-confirm]') && !document.querySelector('[data-trust-wait]')`, 'the question and the mark gone');
		expect(trusted(refused)).toBe(false);
		expect(hcomLaunches()).toBe(0);
	}, 60_000);

	test.skipIf(!CHROME)(`${width}px: an automation run's question waits on the task's page, its card marked`, async () => {
		expect((await send(`/api/automation/${task.id}/run`, 'POST')).status).toBe(202);
		await visit(width, '?tab=automation');
		await tab.until(`!!document.querySelector('.automation [data-task="${task.id}"][data-trust-wait], .automation [data-task="${task.id}"] [data-trust-wait]')`, 'the task card marked');
		expect(await text(`.automation [data-task="${task.id}"] [data-trust-wait]`)).toBe('等你確認資料夾');
		expect(await tab.eval<boolean>(`!document.querySelector('[data-trust-confirm]')`)).toBe(true);
		expect(await reachable(`.automation [data-task="${task.id}"]`)).toBe(true);
		await shot(tab, `${width}-6-task-card-marked`);

		await click(`.automation [data-task="${task.id}"]`);
		await tab.until(`!!document.querySelector('[data-trust-confirm]')`, 'the question on the task page');
		expect(await text('[data-trust-confirm] [data-folder]')).toBe(taskFolder);
		expect(await tab.eval<boolean>(FITS)).toBe(true);
		await shot(tab, `${width}-7-task-page-inline`, { box: '[data-trust-confirm]' });

		await click('[data-trust-confirm] button:not(.primary)');
		await tab.until(`!document.querySelector('[data-trust-confirm]') && !document.querySelector('[data-trust-wait]')`, 'the question and the mark gone');
		for (let i = 0; i < 100 && (await automation()).tasks.find((view) => view.task.id === task.id)!.runs[0]?.status === 'running'; i++) await Bun.sleep(50);
		const run = (await automation()).tasks.find((view) => view.task.id === task.id)!.runs[0];
		expect(run.status).toBe('failed');
		expect(run.reason).toContain('你取消了');
		expect(trusted(taskFolder)).toBe(false);
		expect(hcomLaunches()).toBe(0);
	}, 60_000);
}
