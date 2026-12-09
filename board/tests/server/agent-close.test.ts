// Closing an agent on the 所有 Agent tab. Herdr and hcom are fakes: `hcom kill` and `herdr pane
// close` take the agent and its pane out of the fake Herdr's lists; nothing real is closed.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent } from '../../src/lib/board/types.ts';
import type { AgentAction, AgentActionResponse } from '../../src/lib/board/agent-actions.ts';
import { morariPass, startFixture, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;

beforeAll(async () => {
	fixture = await startFixture({
		// The board runs in this pane; the agent listed in it must never be closed from the board.
		env: { HERDR_PANE_ID: 'wA:p-s-board', LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2', LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS: '2' }
	});
	cookie = await fixture.login();
});
afterAll(() => fixture.cleanup());
beforeEach(async () => {
	for (const file of ['herdr-calls.jsonl', 'herdr.json', 'hcom.json', 'hcom-calls.jsonl', 'hcom-added.json']) rmSync(join(fixture.dir, file), { force: true });
	rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
	fixture.list([]);
	setHerdr(['s-linked', 's-plain', 's-board']);
	fixture.setHcom({ agents: [hcomAgent('lino', 's-linked')] });
	await fixture.refresh(cookie);
});

const pane = (session: string) => `wA:p-${session}`;
function herdrAgent(session: string) {
	return {
		agent: 'claude',
		agent_session: { kind: 'id', value: session },
		agent_status: 'idle',
		cwd: `/projects/${session}`,
		pane_id: pane(session),
		tab_id: `wA:t-${session}`,
		workspace_id: 'wA'
	};
}
const hcomAgent = (name: string, session: string) => ({ name, session_id: session, status: 'listening', launch_context: { pane_id: pane(session) } });
function setHerdr(sessions: string[], extra: object = {}) {
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: sessions.map(herdrAgent),
			panes: sessions.map((session) => ({ pane_id: pane(session), workspace_id: 'wA', tab_id: `wA:t-${session}` })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: sessions.map((session) => ({ tab_id: `wA:t-${session}`, workspace_id: 'wA', label: 'tab' })),
			...extra
		})
	);
}

const lines = (file: string): any[] => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
/** The Herdr commands that act on something, not the lists every read makes nor the pane list
 *  that checks a close. */
const herdrCalls = () => lines(join(fixture.dir, 'herdr-calls.jsonl')).filter((call: string[]) => call.join(' ') !== 'pane list');
const hcomCalls = () => lines(join(fixture.dir, 'hcom-calls.jsonl')).map((call: { args: string[] }) => call.args);

async function close(session: unknown, as = cookie): Promise<{ status: number; body: AgentActionResponse }> {
	const response = await fixture.fetch('/api/agents/close', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ session }),
		cookie: as
	});
	return { status: response.status, body: await response.json() };
}
async function listed(): Promise<string[]> {
	const response = await fixture.fetch('/api/agents', { cookie });
	return ((await response.json()).agents as Agent[]).map((agent) => agent.id!);
}
async function record(session: string): Promise<{ status: number; entries: AgentAction[] }> {
	const response = await fixture.fetch(`/api/agents/log?session=${encodeURIComponent(session)}`, { cookie });
	return { status: response.status, entries: response.ok ? (await response.json()).entries : [] };
}
const sentLog = (): AgentAction[] => lines(join(fixture.dir, 'board-state', 'sent-log.jsonl'));

test('an agent linked to hcom is closed with hcom kill, one that is not with herdr pane close; both leave the tab', async () => {
	const linked = await close('s-linked');
	expect(linked.status).toBe(200);
	expect(linked.body).toMatchObject({ ok: true, reason: null, entry: { action: 'close', route: 'hcom', pane: 'wA:p-s-linked', agentId: 's-linked', ok: true } });
	expect(hcomCalls()).toEqual([['kill', 'lino']]);

	const plain = await close('s-plain');
	expect(plain.status).toBe(200);
	expect(plain.body.entry).toMatchObject({ action: 'close', route: 'herdr', pane: 'wA:p-s-plain', ok: true });
	expect(herdrCalls()).toEqual([['pane', 'close', 'wA:p-s-plain']]);

	// Gone from the list as soon as the close answers, and its record is no longer offered.
	expect(await listed()).toEqual(['s-board']);
	expect((await record('s-plain')).status).toBe(404);
	// The sent log keeps both.
	expect(sentLog().map((entry) => [entry.agentId, entry.action, entry.ok])).toEqual([
		['s-linked', 'close', true],
		['s-plain', 'close', true]
	]);
});

test('through the Morari pass agents close as from a device, the board\'s own pane refused alike, each marked Morari 助理', async () => {
	const assistant = await morariPass(fixture, cookie);
	const own = await close('s-board');
	const linked = await assistant.post('/api/agents/close', { session: 's-linked' });
	const plain = await assistant.post('/api/agents/close', { session: 's-plain' });
	const board = await assistant.post('/api/agents/close', { session: 's-board' });

	expect(linked).toMatchObject({ status: 200, body: { ok: true, reason: null, entry: { action: 'close', route: 'hcom', pane: 'wA:p-s-linked', agentId: 's-linked', ok: true } } });
	expect(plain).toMatchObject({ status: 200, body: { ok: true, entry: { action: 'close', route: 'herdr', pane: 'wA:p-s-plain', ok: true } } });
	const { id: _, time: __, ...refused } = own.body.entry;
	expect(board).toMatchObject({ status: own.status, body: { ok: false, reason: own.body.reason, entry: refused } });
	expect(hcomCalls()).toEqual([['kill', 'lino']]);
	expect(herdrCalls()).toEqual([['pane', 'close', 'wA:p-s-plain']]);
	expect(await listed()).toEqual(['s-board']);
	expect(sentLog().map((entry) => [entry.agentId, entry.ok, entry.via ?? 'device'])).toEqual([
		['s-board', false, 'device'],
		['s-linked', true, 'morari'],
		['s-plain', true, 'morari'],
		['s-board', false, 'morari']
	]);
	expect(assistant.uses().map(({ action, result, status }) => [action, result, status])).toEqual([
		['關閉 Agent', 'ok', 200],
		['關閉 Agent', 'ok', 200],
		['關閉 Agent', 'failed', 409]
	]);
});

test('the agent in the pane the board itself runs in is not closed', async () => {
	const refused = await close('s-board');
	expect(refused.status).toBe(409);
	expect(refused.body).toMatchObject({ ok: false, entry: { action: 'close', route: null, ok: false } });
	expect(refused.body.reason).toContain('看板自己所在的窗格');
	expect(herdrCalls()).toEqual([]);
	expect(hcomCalls()).toEqual([]);
	expect((await record('s-board')).entries[0]).toMatchObject({ action: 'close', ok: false, error: refused.body.reason });
});

test('an agent whose hcom pane is the board\'s own is not closed, though Herdr lists it in another pane', async () => {
	// Paired by session ID, so hcom's pane for it need not be the one Herdr lists it in.
	setHerdr(['s-linked', 's-plain']);
	fixture.setHcom({ agents: [{ ...hcomAgent('lino', 's-linked'), launch_context: { pane_id: 'wA:p-s-board' } }] });
	const refused = await close('s-linked');
	expect(refused.status).toBe(409);
	expect(refused.body.reason).toContain('看板自己所在的窗格');
	expect(hcomCalls()).toEqual([]);
	expect(herdrCalls()).toEqual([]);
});

test('an agent whose hcom name hcom kill reads as many agents, `all` or `tag:…`, is not closed', async () => {
	for (const name of ['all', 'tag:vonu']) {
		fixture.setHcom({ agents: [hcomAgent(name, 's-linked')] });
		const refused = await close('s-linked');
		expect(refused.status).toBe(409);
		expect(refused.body).toMatchObject({
			ok: false,
			reason: `HCOM 名稱 ${name} 會被 hcom kill 當成多個 Agent，沒有關閉。`,
			entry: { action: 'close', route: null, ok: false }
		});
	}
	expect(hcomCalls()).toEqual([]);
	expect(herdrCalls()).toEqual([]);
	expect(await listed()).toContain('s-linked');
});

test('an agent Herdr no longer lists, or a Herdr list that cannot be read, is not closed', async () => {
	setHerdr(['s-linked', 's-board']);
	const gone = await close('s-plain');
	expect(gone.status).toBe(409);
	expect(gone.body.reason).toContain('不在 Herdr 的清單上');

	setHerdr(['s-linked', 's-plain'], { fail: { 'agent list': { exit: 1, stderr: 'server not running' } } });
	const unread = await close('s-plain');
	expect(unread.status).toBe(409);
	expect(unread.body.reason).toContain('server not running');
	expect(herdrCalls()).toEqual([]);
	expect(hcomCalls()).toEqual([]);
});

test('while hcom cannot tell whether an agent is linked it is not closed, and once it can it is', async () => {
	// It appears while hcom's list cannot be read.
	fixture.setHcom({ listFail: { exit: 1, stderr: 'hcom down' } });
	setHerdr(['s-linked', 's-plain', 's-new']);
	const refused = await close('s-new');
	expect(refused.status).toBe(409);
	expect(refused.body.reason).toContain('HCOM 連線無法確認');
	expect(herdrCalls()).toEqual([]);
	expect(hcomCalls()).toEqual([]);

	fixture.setHcom({ agents: [hcomAgent('lino', 's-linked')] });
	expect((await close('s-new')).body).toMatchObject({ ok: true, entry: { route: 'herdr' } });
	expect(herdrCalls()).toEqual([['pane', 'close', 'wA:p-s-new']]);
});

test('a close Herdr or hcom refuses says why', async () => {
	const stderr = JSON.stringify({ error: { code: 'pane_not_found', message: 'pane wA:p-s-plain not found' }, id: 'cli:pane:close' });
	setHerdr(['s-linked', 's-plain'], { fail: { 'pane close': { exit: 1, stderr } } });
	const herdr = await close('s-plain');
	expect(herdr.status).toBe(502);
	expect(herdr.body.reason).toBe('Herdr 沒有關閉：pane wA:p-s-plain not found');

	fixture.setHcom({ agents: [hcomAgent('lino', 's-linked')], kill: { exit: 1, stderr: 'no such agent: lino' } });
	const hcom = await close('s-linked');
	expect(hcom.status).toBe(502);
	expect(hcom.body.reason).toContain('hcom kill 失敗');
	expect(hcom.body.reason).toContain('no such agent: lino');
	// Neither left the tab.
	expect(await listed()).toEqual(['s-linked', 's-plain']);
	expect((await record('s-linked')).entries[0]).toMatchObject({ action: 'close', route: 'hcom', ok: false });
});

test('a close whose pane is still there, or whose command does not answer in time, is reported as not known', async () => {
	fixture.setHcom({ agents: [hcomAgent('lino', 's-linked')], kill: { stays: true } });
	const stays = await close('s-linked');
	expect(stays.status).toBe(502);
	expect(stays.body.reason).toContain('無法確認已關閉');
	expect(stays.body.reason).toContain('窗格還在');

	fixture.setHcom({ agents: [hcomAgent('lino', 's-linked')], kill: { sleepMs: 3_000 } });
	const slow = await close('s-linked');
	expect(slow.status).toBe(502);
	expect(slow.body.reason).toContain('結果不明');
}, 15_000);

test('a linked agent is not closed when hcom\'s list read again right before the kill cannot be read or no longer has it', async () => {
	// The first list is the read every request makes; the second is the one the kill is checked on.
	fixture.setHcom({ agents: [hcomAgent('lino', 's-linked')], listSeries: [[hcomAgent('lino', 's-linked')], { fail: { exit: 1, stderr: 'database locked' } }] });
	const unread = await close('s-linked');
	expect(unread.status).toBe(409);
	expect(unread.body).toMatchObject({ ok: false, entry: { action: 'close', route: null, ok: false } });
	expect(unread.body.reason).toContain('讀不到 hcom 的 Agent 清單');
	expect(unread.body.reason).toContain('database locked');

	fixture.setHcom({ agents: [hcomAgent('lino', 's-linked')], listSeries: [[hcomAgent('lino', 's-linked')], []] });
	const gone = await close('s-linked');
	expect(gone.status).toBe(409);
	expect(gone.body.reason).toBe('hcom 的 Agent 清單裡已經沒有 @lino，沒有關閉。');

	expect(hcomCalls()).toEqual([]);
	expect(herdrCalls()).toEqual([]);
	expect((await record('s-linked')).entries.map((entry) => [entry.action, entry.ok])).toEqual([
		['close', false],
		['close', false]
	]);
});

test('a close whose pane cannot be looked for afterwards is reported as not known, and is not run again', async () => {
	// The first pane list tells whether it is the workspace's last pane; the ones after it fail.
	const failing = { exit: 1, stderr: 'herdr socket gone' };
	const afterwards = { failSeries: { 'pane list': [null, ...Array(5).fill(failing)] } };
	setHerdr(['s-linked', 's-plain', 's-board'], afterwards);
	const plain = await close('s-plain');
	expect(plain.status).toBe(502);
	expect(plain.body.entry).toMatchObject({ route: 'herdr', ok: false });
	expect(plain.body.reason).toContain('無法確認已關閉');
	expect(plain.body.reason).toContain('讀不到 Herdr 的窗格清單');
	expect(plain.body.reason).toContain('herdr socket gone');
	expect(herdrCalls()).toEqual([['pane', 'close', 'wA:p-s-plain']]);

	setHerdr(['s-linked', 's-plain', 's-board'], afterwards);
	const linked = await close('s-linked');
	expect(linked.status).toBe(502);
	expect(linked.body.entry).toMatchObject({ route: 'hcom', ok: false });
	expect(linked.body.reason).toContain('無法確認已關閉');
	expect(hcomCalls()).toEqual([['kill', 'lino']]);
	expect(herdrCalls()).toEqual([['pane', 'close', 'wA:p-s-plain']]);
}, 15_000);

test('requests that are not a close are refused, and closing needs a logged-in device', async () => {
	expect((await close('')).status).toBe(400);
	expect((await close(3)).status).toBe(400);
	expect((await close('s-plain', '')).status).toBe(401);
	expect(herdrCalls()).toEqual([]);
	expect(hcomCalls()).toEqual([]);
});

describe('the last agent of a workspace', () => {
	const herdrPlan = () => JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	/** One agent alone in workspace wB, beside wA's. */
	function alone(session: string, extra: object = {}) {
		setHerdr(['s-board'], extra);
		const plan = herdrPlan();
		plan.workspaces.push({ workspace_id: 'wB', number: 2, label: 'Beta' });
		plan.agents.push({ ...herdrAgent(session), pane_id: `wB:p-${session}`, tab_id: `wB:t-${session}`, workspace_id: 'wB' });
		plan.panes.push({ pane_id: `wB:p-${session}`, workspace_id: 'wB', tab_id: `wB:t-${session}` });
		plan.tabs.push({ tab_id: `wB:t-${session}`, workspace_id: 'wB', label: 'tab' });
		writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(plan));
	}
	const wB = () => {
		const plan = herdrPlan();
		return { workspace: plan.workspaces.find((workspace: { workspace_id: string }) => workspace.workspace_id === 'wB'), tabs: plan.tabs.filter((tab: { workspace_id: string }) => tab.workspace_id === 'wB') };
	};

	test('closed with Herdr, it leaves a CMD terminal tab first, so the workspace stays', async () => {
		alone('s-plain');
		await fixture.refresh(cookie);
		const closed = await close('s-plain');
		expect(closed.status).toBe(200);
		expect(herdrCalls()).toEqual([
			['tab', 'create', '--workspace', 'wB', '--cwd', '/projects/s-plain', '--label', 'CMD', '--no-focus'],
			['pane', 'close', 'wB:p-s-plain']
		]);
		expect(wB()).toEqual({ workspace: { workspace_id: 'wB', number: 2, label: 'Beta' }, tabs: [{ tab_id: 'wB:t-new3', workspace_id: 'wB', label: 'CMD' }] });
	});

	test('closed with hcom kill, the CMD tab is opened in the workspace of the pane hcom closes', async () => {
		alone('s-linked');
		fixture.setHcom({ agents: [{ ...hcomAgent('lino', 's-linked'), launch_context: { pane_id: 'wB:p-s-linked' } }] });
		await fixture.refresh(cookie);
		const closed = await close('s-linked');
		expect(closed.status).toBe(200);
		expect(hcomCalls()).toEqual([['kill', 'lino']]);
		expect(herdrCalls()).toEqual([['tab', 'create', '--workspace', 'wB', '--cwd', '/projects/s-linked', '--label', 'CMD', '--no-focus']]);
		expect(wB().tabs.map((tab: { label: string }) => tab.label)).toEqual(['CMD']);
	});

	test('a plain terminal pane left in the workspace counts: no CMD tab is opened', async () => {
		alone('s-plain');
		const plan = herdrPlan();
		plan.panes.push({ pane_id: 'wB:p-shell', workspace_id: 'wB', tab_id: 'wB:t-shell' });
		plan.tabs.push({ tab_id: 'wB:t-shell', workspace_id: 'wB', label: 'shell' });
		writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(plan));
		await fixture.refresh(cookie);
		expect((await close('s-plain')).status).toBe(200);
		expect(herdrCalls()).toEqual([['pane', 'close', 'wB:p-s-plain']]);
		expect(wB().tabs.map((tab: { label: string }) => tab.label)).toEqual(['shell']);
	});

	test('two closes at once of a workspace\'s only two agents still leave it one CMD tab', async () => {
		alone('s-plain');
		const plan = herdrPlan();
		plan.agents.push({ ...herdrAgent('s-new'), pane_id: 'wB:p-s-new', tab_id: 'wB:t-s-new', workspace_id: 'wB' });
		plan.panes.push({ pane_id: 'wB:p-s-new', workspace_id: 'wB', tab_id: 'wB:t-s-new' });
		plan.tabs.push({ tab_id: 'wB:t-s-new', workspace_id: 'wB', label: 'tab' });
		writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(plan));
		await fixture.refresh(cookie);
		const both = await Promise.all([close('s-plain'), close('s-new')]);
		expect(both.map((answer) => answer.status)).toEqual([200, 200]);
		expect(wB().workspace).toEqual({ workspace_id: 'wB', number: 2, label: 'Beta' });
		expect(wB().tabs.map((tab: { label: string }) => tab.label)).toEqual(['CMD']);
	});

	test('a close that fails after the CMD tab was opened says the tab is left there', async () => {
		alone('s-plain', { fail: { 'pane close': { exit: 1, stderr: JSON.stringify({ error: { code: 'x', message: 'refused' } }) } } });
		await fixture.refresh(cookie);
		const failed = await close('s-plain');
		expect(failed.status).toBe(502);
		expect(failed.body.reason).toBe('Herdr 沒有關閉：refused（已先開好 CMD 分頁，它會留在工作區裡）');
		expect(wB().tabs.map((tab: { label: string }) => tab.label)).toEqual(['tab', 'CMD']);
	});

	test('when the CMD tab cannot be opened, or the panes cannot be read, the agent is not closed', async () => {
		alone('s-plain', { fail: { 'tab create': { exit: 1, stderr: JSON.stringify({ error: { code: 'workspace_not_found', message: 'workspace wB not found' } }) } } });
		await fixture.refresh(cookie);
		const refused = await close('s-plain');
		expect(refused.status).toBe(409);
		expect(refused.body).toMatchObject({ ok: false, entry: { action: 'close', route: null, ok: false } });
		expect(refused.body.reason).toBe('開 CMD 分頁失敗：workspace wB not found，沒有關閉，以免工作區跟著關掉。');

		alone('s-plain', { fail: { 'pane list': { exit: 1, stderr: 'herdr socket gone' } } });
		const unread = await close('s-plain');
		expect(unread.status).toBe(409);
		expect(unread.body.reason).toContain('無法確認它是不是工作區最後一個窗格');
		expect(herdrCalls()).toEqual([['tab', 'create', '--workspace', 'wB', '--cwd', '/projects/s-plain', '--label', 'CMD', '--no-focus']]);
		expect(await listed()).toContain('s-plain');
	});
});
