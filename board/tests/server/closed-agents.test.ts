// The Herdr tab's 已關閉 section on the built board without a browser: which agents the board lists
// once Herdr no longer does, what it keeps of them, and 接回. hcom, Herdr and the helper are the
// harness's fakes; the fake hcom's `stopped` events stand in for hcom's.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOSED_KEEP_MS, closedGroups, stoppedText, type ClosedAgent } from '../../src/lib/board/closed-agents.ts';
import { RESUME_UNCONFIRMED_REASON } from '../../src/lib/board/wake.ts';
import { noticeTime } from '../../src/lib/board/format.ts';
import { AgentPages } from '../../src/lib/board/navigation.ts';
import type { TranscriptUpdate } from '../../src/lib/board/transcript.ts';
import { CLOSED_GONE_REASON, CLOSED_LISTED_REASON } from '../../src/lib/server/closed-agents.ts';
import { appendSent } from '../../src/lib/server/sent-log.ts';
import { answerHerdrList, DAY, morariPass, NODE, startFixture, until, untilTold, type Fixture } from '../harness.ts';
import { agySaid } from '../agy-fixture.ts';
import { allowHangUp } from '../hang-up.ts';

let fixture: Fixture;
let cookie: string;
const socketDir = mkdtempSync(join(tmpdir(), 'lat-board-closed-'));
/** Herdr's socket: answers every tab move and logs it with the CLI's calls. */
const socketPath = join(socketDir, 'herdr.sock');
let socket: Server;

const WORKSPACES = [
	{ workspace_id: 'wA', number: 1, label: 'Alpha' },
	{ workspace_id: 'wB', number: 2, label: 'Beta' }
];

function herdrAgent(session: string, workspace = 'wA', client = 'claude') {
	return {
		agent: client,
		agent_session: { kind: 'id', value: session },
		agent_status: 'idle',
		cwd: `/projects/${session}`,
		pane_id: `${workspace}:p-${session}`,
		tab_id: `${workspace}:t-${session}`,
		workspace_id: workspace
	};
}
/** Herdr lists these agents, each in a tab named after it, and these workspaces. */
function setHerdr(agents: ReturnType<typeof herdrAgent>[], workspaces = WORKSPACES, panes: object[] = []) {
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents,
			workspaces,
			panes: [...panes, ...agents.map((agent) => ({ pane_id: agent.pane_id, workspace_id: agent.workspace_id, cwd: agent.cwd, tab_id: agent.tab_id }))],
			tabs: agents.map((agent) => ({ tab_id: agent.tab_id, workspace_id: agent.workspace_id, label: `分頁-${agent.agent_session.value}` }))
		})
	);
}
/** A conversation record with these items, the first a user message unless told otherwise. */
function record(session: string, kinds: string[] = ['user', 'assistant']) {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	const lines = kinds.map((kind, index) => JSON.stringify({ kind, time: '2026-10-19T09:00:00.000Z', text: `第 ${index} 段` }) + '\n');
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), lines.join(''));
}
/** agy's conversations have IDs of this shape only. */
const AGY_SESSION = '7c1de0a4-9a53-4e0b-8f5e-2b6f0f1c9a11';
let eventId = 1000;
/** hcom's `stopped` event of a session, as `hcom events --full` prints it; `ts` without a zone is UTC. */
function stopEvent(session: string, by: string, fields: { name?: string; reason?: string; ts?: string; createdAt?: number } = {}) {
	const name = fields.name ?? `n-${session}`;
	const created = fields.createdAt === undefined ? {} : { created_at: fields.createdAt / 1000 };
	const event = {
		data: { action: 'stopped', by, reason: fields.reason ?? 'killed', snapshot: { name, session_id: session, tool: 'claude', directory: `/projects/${session}`, ...created } },
		id: ++eventId,
		instance: name,
		ts: fields.ts ?? new Date().toISOString().replace('Z', '+00:00'),
		type: 'life'
	};
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify(event) + '\n');
}
/** hcom's `batch_launched` event: who launched these agents (names without a tag), and when. */
function launchEvent(by: string, names: string[], time: number) {
	const event = { data: { action: 'batch_launched', by, instances: names, launched: names.length, tag: '', tool: 'claude' }, id: ++eventId, instance: by, ts: new Date(time).toISOString(), type: 'life' };
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify(event) + '\n');
}
const closedOf = async (): Promise<ClosedAgent[]> => (await fixture.refresh(cookie)).closed.agents;
const ids = async () => (await closedOf()).map((agent) => agent.id);
/** The board sees these agents in Herdr, then Herdr no longer lists them. */
async function seeThenGone(...sessions: string[]) {
	setHerdr(sessions.map((session) => herdrAgent(session, 'wA', session.endsWith('-codex') ? 'codex' : session === AGY_SESSION ? 'agy' : 'claude')));
	await fixture.refresh(cookie);
	setHerdr([]);
}
const sentLog = () => {
	const file = join(fixture.dir, 'board-state', 'sent-log.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};
/** The fake hcom's calls so far. It may be writing one while this reads: its file can be empty or end
 *  in part of a line, so only whole lines count. */
const hcomCalls = (): { args: string[]; workspace: string | null; tag: string | null }[] => {
	const file = join(fixture.dir, 'hcom-calls.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line)) : [];
};
const resume = (session: string, wake: object = {}) =>
	fixture.fetch('/api/agents/closed/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, ...wake }), cookie });

const pauseFile = (session: string) => join(fixture.dir, 'hcom-paused', `${session}.json`);
function ticksOf(pid: number) {
	const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
	return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}
async function pauseInOpenPane(client: 'claude' | 'codex', controller: boolean) {
	const session = randomUUID();
	const shown = herdrAgent(session, 'wA', client);
	const pane = { pane_id: shown.pane_id, workspace_id: 'wA', cwd: shown.cwd, tab_id: shown.tab_id };
	const rollout = join(fixture.dir, `rollout-2026-12-26T08-00-00-${session}.jsonl`);
	const script = join(fixture.dir, client);
	writeFileSync(script, `if (process.argv[2]) require('node:fs').openSync(process.argv[2], 'a'); console.log('ready'); setInterval(() => {}, 60000)`);
	const child = Bun.spawn([NODE, script, ...(client === 'codex' ? [rollout] : [])], {
		stdout: 'pipe', env: { PATH: process.env.PATH ?? '', HCOM_PROCESS_ID: 'test-process' }
	});
	const processLink = join(fixture.dir, 'processes', String(child.pid));
	const dispose = async () => {
		if (child.exitCode === null) child.kill();
		await child.exited;
		rmSync(processLink, { force: true });
		rmSync(pauseFile(session), { force: true });
	};
	try {
		const ready = child.stdout.getReader();
		expect(new TextDecoder().decode((await ready.read()).value)).toBe('ready\n');
		ready.releaseLock();
		symlinkSync(`/proc/${child.pid}`, processLink);
		if (client === 'claude') {
			const dir = join(fixture.dir, 'home', '.claude', 'sessions');
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, `${child.pid}.json`), JSON.stringify({ sessionId: session, procStart: ticksOf(child.pid) }));
		}
		if (controller) {
			fixture.list([fixture.bound('lat', 'lead', { session_id: session, client })]);
			fixture.report(session, { tag: 'DONE', hcom_name: 'lead', client, summary: '完成' });
		}
		record(session);
		setHerdr([shown]);
		const herdrFile = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(herdrFile, 'utf8'));
		plan.processes = { [shown.pane_id]: { pane_id: shown.pane_id, shell_pid: 4242, foreground_process_group_id: child.pid,
			foreground_processes: [{ pid: child.pid, argv: [NODE, script] }] } };
		writeFileSync(herdrFile, JSON.stringify(plan));
		fixture.setHcom({ agents: [{ name: 'lead', session_id: session, status: 'listening', tool: client, launch_context: { pane_id: shown.pane_id } }] });
		await fixture.refresh(cookie);
		const result = await fixture.fetch('/api/agents/pause', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session }), cookie });
		expect(await result.json()).toMatchObject({ ok: true, reason: null });
		// hcom stop can emit a stopped event even though the native client still runs.
		stopEvent(session, 'cli', { name: 'lead', reason: 'external' });
		const showPane = (agents: object[] = [], fail?: object) => writeFileSync(herdrFile, JSON.stringify({ ...plan, agents, fail }));
		const exit = async () => {
			child.kill();
			await child.exited;
			rmSync(processLink, { force: true });
			plan.processes[pane.pane_id].foreground_processes = [{ pid: 4242, argv: ['bash'] }];
			showPane();
		};
		return { session, showPane, exit, dispose, shown };
	} catch (error) {
		await dispose();
		throw error;
	}
}

for (const [client, controller] of [['claude', false], ['claude', true], ['codex', false], ['codex', true]] as const) {
	const role = controller ? 'controller' : 'agent';
	test(`${client} ${role} paused in an open pane can be resumed from the closed list after its process exits`, async () => {
		const agent = await pauseInOpenPane(client, controller);
		try {
			await agent.exit();
			expect(await closedOf()).toMatchObject([{ id: agent.session, controller, endedWhilePaused: true }]);
			expect(existsSync(pauseFile(agent.session))).toBe(true);
			fixture.setHcom({ agents: [], exit: 1, stderr: 'test resume failure' });
			expect((await resume(agent.session)).status).toBe(502);
			expect(await ids()).toContain(agent.session);
			expect(existsSync(pauseFile(agent.session))).toBe(true);
			fixture.setHcom({ agents: [], resumed: { name: 'lead', session_id: agent.session, status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });
			const response = await resume(agent.session);
			expect(await response.json()).toMatchObject({ ok: true });
			await untilTold(async () => {
				const snapshot = await fixture.refresh(cookie);
				return snapshot.agents.some((row) => row.id === agent.session && row.hcom === 'linked') && !existsSync(pauseFile(agent.session));
			}, 10_000, 'the resumed link and its cleared pause');
			expect(resumeCalls()).toHaveLength(2);
			expect(hcomCalls().filter((call) => call.args[0] === 'kill')).toEqual([]);
			const calls = readFileSync(join(fixture.dir, 'herdr-calls.jsonl'), 'utf8');
			expect(calls).not.toContain('["pane","close"');
		} finally {
			await agent.dispose();
		}
	}, 30_000);

	test(`${client} ${role} remains paused across restart and incomplete or uncertain observations`, async () => {
		const agent = await pauseInOpenPane(client, controller);
		const file = pauseFile(agent.session);
		const checked = readFileSync(file, 'utf8');
		const assertPaused = async () => {
			const snapshot = await fixture.refresh(cookie);
			expect(snapshot.closed.agents.some((row) => row.id === agent.session)).toBe(false);
			if (controller) expect(snapshot.controllers.find((row) => row.id === agent.session)).toMatchObject({ running: true, paused: true });
			else expect(snapshot.agents.find((row) => row.id === agent.session)).toMatchObject({ hcom: 'paused' });
			expect(existsSync(file)).toBe(true);
		};
		try {
			// Herdr has stopped detecting the client, but its native process still holds the session.
			agent.showPane();
			await fixture.stop();
			await fixture.start({ anyPort: true });
			await assertPaused();
			await assertPaused();
			await agent.exit();
			expect(await ids()).toContain(agent.session);
			fixture.setHcom({ agents: [], listFail: { stderr: 'test list failure' } });
			await assertPaused();
			fixture.setHcom({ agents: [] });
			agent.showPane([], { 'agent list': { stderr: 'test list failure' } });
			await assertPaused();
			agent.showPane();
			writeFileSync(file, JSON.stringify({ ...JSON.parse(checked), stop_check: { pid: process.pid, ticks: Number(ticksOf(process.pid)) } }));
			await assertPaused();
			// The event task owns its record even when it also contains the exit evidence.
			const event = JSON.stringify({ ...JSON.parse(checked), reason: 'event-task', task_id: 'task' });
			writeFileSync(file, event);
			const waiting = await fixture.refresh(cookie);
			expect(waiting.closed.agents.find((row) => row.id === agent.session)?.endedWhilePaused).toBeUndefined();
			expect(readFileSync(file, 'utf8')).toBe(event);
			writeFileSync(file, checked);
			// A different conversation in that pane never inherits this pause.
			const other = randomUUID();
			agent.showPane([{ ...agent.shown, agent_session: { kind: 'id', value: other } }]);
			const replaced = await fixture.refresh(cookie);
			expect(replaced.closed.agents.some((row) => row.id === agent.session)).toBe(true);
			expect(replaced.agents.find((row) => row.id === other)).toMatchObject({ inHerdr: true, hcom: 'none' });
			// Old records carry no verified process identity.
			const legacy = JSON.parse(checked);
			delete legacy.client_process;
			writeFileSync(file, JSON.stringify(legacy));
			await assertPaused();
		} finally {
			await agent.dispose();
		}
	}, 30_000);
}

test.each(['old pause record', 'HCOM list failure', 'stale Herdr session ID'])('no paused-controller text reaches a reused pane: %s', async (cause) => {
	const agent = await pauseInOpenPane('claude', true);
	try {
		await agent.exit();
		const file = pauseFile(agent.session);
		if (cause === 'old pause record') {
			const old = JSON.parse(readFileSync(file, 'utf8'));
			delete old.client_process;
			writeFileSync(file, JSON.stringify(old));
		} else fixture.setHcom({ agents: [], listFail: { stderr: 'list unavailable' } });
		const other = { ...agent.shown, agent_session: { kind: 'id', value: randomUUID() } };
		agent.showPane([cause === 'stale Herdr session ID' ? agent.shown : other]);
		await fixture.refresh(cookie);
		const requests = [
			['/api/messages', { controllerId: agent.session, text: 'must stay unsent' }],
			['/api/agents/send', { session: agent.session, text: 'must stay unsent' }],
			['/api/agents/keys', { session: agent.session, keys: [{ text: 'must stay unsent' }, { key: 'enter' }], recovery: 'test' }],
			['/api/agents/interrupt', { session: agent.session }]
		] as const;
		for (const [url, body] of requests) {
			const response = await fixture.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie });
			expect(response.status).toBeGreaterThanOrEqual(400);
		}
		const calls = ['herdr-calls.jsonl', 'herdr-socket-calls.jsonl'].flatMap((name) => {
			const file = join(fixture.dir, name);
			return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
		});
		expect(calls.filter((call) => ['prompt', 'send-text', 'send-keys'].includes(call[1]))).toEqual([]);
	} finally {
		await agent.dispose();
	}
}, 30_000);

test('the open Herdr page for a paused controller stays paused when Herdr loses its session', async () => {
	const agent = await pauseInOpenPane('codex', true);
	try {
		const pages = new AgentPages();
		const page = async () => {
			const snapshot = await fixture.refresh(cookie);
			pages.see(snapshot.agents);
			return pages.pageOf(agent.session, { agents: snapshot.agents, agentControllers: snapshot.controllers, closed: snapshot.closed.agents });
		};
		expect(await page()).toMatchObject({ source: 'controller', controller: { paused: true } });
		agent.showPane([{ ...agent.shown, agent_session: undefined }]);
		expect(await page()).toMatchObject({ source: 'controller', controller: { paused: true } });
		agent.showPane();
		expect(await page()).toMatchObject({ source: 'controller', controller: { paused: true } });
		await agent.exit();
		expect(await page()).toMatchObject({ source: 'closed', agent: { controller: true } });
	} finally {
		await agent.dispose();
	}
});

test('a reported controller whose binding ended is closed on verified paused exit', async () => {
	const agent = await pauseInOpenPane('codex', true);
	try {
		fixture.list([]);
		await agent.exit();
		const snapshot = await fixture.refresh(cookie);
		expect(snapshot.closed.agents).toMatchObject([{ id: agent.session, controller: true, endedWhilePaused: true }]);
		expect(snapshot.controllers.find((row) => row.id === agent.session)).toMatchObject({ status: 'closed', running: false, paused: false });
	} finally {
		await agent.dispose();
	}
});

test('a verified paused exit keeps its first date and expires through outages and restarts', async () => {
	const agent = await pauseInOpenPane('claude', false);
	try {
		const first = Date.now();
		fixture.setClock(first);
		fixture.setHcom({ agents: [], eventsFail: { stderr: 'stop event list unavailable' } });
		await fixture.stop();
		await fixture.start({ anyPort: true });
		await agent.exit();
		const stopped = new Date(first).toISOString();
		expect(await ids()).not.toContain(agent.session);
		fixture.setClock(first + DAY);
		fixture.setHcom({ agents: [] });
		expect(await closedOf()).toMatchObject([{ id: agent.session, stoppedAt: stopped }]);
		fixture.setHcom({ agents: [], listFail: { stderr: 'outage' } });
		expect(await ids()).not.toContain(agent.session);
		fixture.setHcom({ agents: [] });
		expect(await closedOf()).toMatchObject([{ id: agent.session, stoppedAt: stopped }]);
		await fixture.stop();
		await fixture.start({ anyPort: true });
		expect(await closedOf()).toMatchObject([{ id: agent.session, stoppedAt: stopped }]);
		fixture.setClock(first + CLOSED_KEEP_MS);
		await fixture.stop();
		await fixture.start({ anyPort: true });
		expect(await ids()).not.toContain(agent.session);
	} finally {
		await agent.dispose();
	}
}, 30_000);

test('preview projects a verified exit and reconnection without writing the shared pause', async () => {
	const agent = await pauseInOpenPane('claude', false);
	let preview: Fixture | undefined;
	try {
		preview = await startFixture({ env: {
			LAT_BOARD_PREVIEW: '1',
			LAT_BOARD_PEER_STATE_DIR: join(fixture.dir, 'board-state'),
			LAT_HCOM_PAUSED_DIR: join(fixture.dir, 'hcom-paused'),
			LAT_BOARD_PROCESSES_DIR: join(fixture.dir, 'processes'),
			CLAUDE_CONFIG_DIR: join(fixture.dir, 'home', '.claude'),
			LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), fixture.dir]),
			LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), fixture.dir]),
			LAT_BOARD_HELPER_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-helper.mjs'), fixture.dir])
		} });
		const file = pauseFile(agent.session);
		const login = await preview.login();
		expect((await preview.refresh(login)).agents.find((row) => row.id === agent.session)).toMatchObject({ hcom: 'paused' });
		const before = readFileSync(file, 'utf8');
		await agent.exit();
		expect((await preview.refresh(login)).closed.agents).toMatchObject([{ id: agent.session, endedWhilePaused: true }]);
		expect(readFileSync(file, 'utf8')).toBe(before);
		await fixture.stop();
		agent.showPane([agent.shown]);
		fixture.setHcom({ agents: [{ name: 'back', session_id: agent.session, status: 'listening', launch_context: { pane_id: agent.shown.pane_id } }] });
		expect((await preview.refresh(login)).agents.find((row) => row.id === agent.session)).toMatchObject({ hcom: 'linked', hcomName: 'back' });
		expect(readFileSync(file, 'utf8')).toBe(before);
	} finally {
		await preview?.cleanup();
		await agent.dispose();
	}
}, 30_000);

beforeAll(async () => {
	socket = createServer((connection) =>
		connection.on('data', async (chunk) => {
			const request = JSON.parse(chunk.toString().trim());
			if (!fixture) return connection.write(JSON.stringify({ id: request.id, result: { agents: [], workspaces: [], tabs: [] } }) + '\n');
			const listing = await answerHerdrList(fixture.dir, request);
			if (listing !== null) return connection.write(listing);
			appendFileSync(join(fixture.dir, 'herdr-calls.jsonl'), JSON.stringify(['socket', request.method, request.params]) + '\n');
			connection.write(JSON.stringify({ id: request.id, result: { type: 'tab_moved' } }) + '\n');
		})
	);
	socket.on('connection', allowHangUp);
	await new Promise<void>((resolve) => socket.listen(socketPath, resolve));
	// A host set to UTC: what the board shows must not follow it.
	fixture = await startFixture({ env: { TZ: 'UTC', HERDR_SOCKET_PATH: socketPath, LAT_BOARD_LAUNCH_WAIT_SECONDS: '5' } });
	cookie = await fixture.login();
}, 30_000);
afterAll(async () => {
	await fixture?.cleanup();
	socket?.close();
	rmSync(socketDir, { recursive: true, force: true });
});
// Restarts take any free port: nothing here keeps a page open on the old one, and the old one may
// be taken by another process by then.
beforeEach(async () => {
	await fixture.stop();
	for (const name of ['hcom.json', 'herdr.json', 'hcom-added.json', 'hcom-events.jsonl', 'hcom-calls.jsonl', 'herdr-calls.jsonl', 'transcripts']) {
		rmSync(join(fixture.dir, name), { recursive: true, force: true });
	}
	rmSync(join(fixture.dir, 'board-state', 'seen-agents.json'), { force: true });
	rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
	rmSync(join(fixture.dir, 'clock'), { force: true });
	fixture.list([]);
	fixture.setHcom({ agents: [] });
	await fixture.start({ anyPort: true });
});

test('one closed in its Herdr pane is listed with what the board saw of it and its stop', async () => {
	// Restarted for a clean memory of who was seen; the seen file is removed before each test.
	await fixture.stop();
	await fixture.start({ anyPort: true });
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'pty', { name: 'aaaa', reason: 'closed', ts: '2026-10-20T05:46:07' });
	fixture.setClock(Date.parse('2026-10-20T06:00:00Z'));
	const snapshot = await fixture.refresh(cookie);
	expect(snapshot.closed.agents).toEqual([
		{
			id: 's-a',
			hcomName: 'aaaa',
			tab: '分頁-s-a',
			client: 'claude',
			folder: '/projects/s-a',
			workspace: 'wA',
			workspaceLabel: 'Alpha',
			// hcom's time without a zone is UTC.
			stoppedAt: '2026-10-20T05:46:07.000Z',
			controller: false,
			resume: null,
			// No launch record of it: the user's.
			launchedBy: null
		}
	]);
	expect(snapshot.closed.error).toBeNull();
	expect(snapshot.closed.timeZone).toBe('Asia/Taipei');
});

test("a read whose tab list no longer has a closing agent's tab keeps the tab name seen before", async () => {
	await fixture.stop();
	await fixture.start({ anyPort: true });
	record('s-a');
	setHerdr([herdrAgent('s-a')]);
	await fixture.refresh(cookie);
	// Its tab closes between Herdr's answers to the agent list and the tab list: one read lists the
	// agent without its tab.
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ agents: [herdrAgent('s-a')], workspaces: WORKSPACES, panes: [], tabs: [] }));
	await fixture.refresh(cookie);
	setHerdr([]);
	stopEvent('s-a', 'pty', { name: 'aaaa', reason: 'closed', ts: '2026-10-20T05:46:07' });
	fixture.setClock(Date.parse('2026-10-20T06:00:00Z'));
	expect((await closedOf()).map((agent) => [agent.id, agent.tab, agent.workspaceLabel])).toEqual([['s-a', '分頁-s-a', 'Alpha']]);
});

test("each row says who launched it, by hcom's launch records read with the stops: the user, an agent, or none found", async () => {
	const sessions = ['s-user', 's-lead', 's-sub', 's-herdr'];
	for (const session of sessions) record(session);
	await seeThenGone(...sessions);
	const start = Date.now() - 60 * 60_000;
	launchEvent('user', ['uuuu'], start + 500);
	launchEvent('nuvabe', ['llll'], start + 700);
	launchEvent('llll', ['ssss'], start + 900);
	stopEvent('s-user', 'cli', { name: 'uuuu', createdAt: start });
	stopEvent('s-lead', 'pty', { name: 'llll', createdAt: start });
	stopEvent('s-sub', 'cli', { name: 'ssss', createdAt: start });
	stopEvent('s-herdr', 'cli', { name: 'hhhh', createdAt: start });
	const by = Object.fromEntries((await closedOf()).map((agent) => [agent.id, agent.launchedBy]));
	expect(by).toEqual({ 's-user': 'user', 's-lead': 'nuvabe', 's-sub': 'llll', 's-herdr': null });
	// One read asks hcom for both.
	const calls = readFileSync(join(fixture.dir, 'hcom-events-calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	expect(calls.at(-1)).toEqual(expect.arrayContaining(['stopped', 'batch_launched']));
});

test("on a UTC host the days and times still follow Taiwan's date", async () => {
	record('s-night');
	await seeThenGone('s-night');
	// 01:30 on the 20th in Taipei, still the 19th in UTC.
	stopEvent('s-night', 'pty', { ts: '2026-10-19T17:30:00' });
	const now = Date.parse('2026-10-20T06:00:00Z');
	fixture.setClock(now);
	const { agents, timeZone } = (await fixture.refresh(cookie)).closed;
	expect(closedGroups(agents, now, timeZone).map((group) => group.label)).toEqual(['今天']);
	expect(stoppedText(agents[0].stoppedAt, now, timeZone)).toBe('01:30');
	expect(noticeTime(agents[0].stoppedAt, now, timeZone)).toBe('01:30:00');
});

test('closed by the board, hcom kill, Herdr, the client or its process: listed, newest first', async () => {
	const by = ['cli', 'pty', 'session', 'system'];
	for (const who of by) record(`s-${who}`);
	await seeThenGone(...by.map((who) => `s-${who}`));
	for (const [index, who] of by.entries()) stopEvent(`s-${who}`, who, { ts: new Date(Date.now() - (4 - index) * 60_000).toISOString() });
	expect(await ids()).toEqual(['s-system', 's-session', 's-pty', 's-cli']);
});

test('not listed: closed by another agent, a subagent, never seen, still running, or without a saved conversation', async () => {
	record('s-by-agent');
	record('s-subagent');
	record('s-unseen');
	record('s-running');
	record('s-assistant-only', ['assistant', 'tool']);
	record('s-unreadable');
	writeFileSync(join(fixture.dir, 'transcripts', 's-unreadable.fail'), '紀錄檔壞了');
	record('s-listed');
	await seeThenGone('s-by-agent', 's-subagent', 's-running', 's-no-record', 's-assistant-only', 's-unreadable', 's-listed');
	fixture.setHcom({ agents: [{ name: 'runner', session_id: 's-running', status: 'listening' }] });
	stopEvent('s-by-agent', 'lelu');
	stopEvent('s-subagent', 'subagent', { reason: 'idle' });
	stopEvent('s-unseen', 'cli');
	for (const session of ['s-running', 's-no-record', 's-assistant-only', 's-unreadable', 's-listed']) stopEvent(session, 'cli');
	expect(await ids()).toEqual(['s-listed']);
});

test('one listed is no longer once it runs again, and is again after its next stop by the user', async () => {
	record('s-back');
	await seeThenGone('s-back');
	stopEvent('s-back', 'cli');
	expect(await ids()).toEqual(['s-back']);
	setHerdr([herdrAgent('s-back')]);
	expect(await ids()).toEqual([]);
	setHerdr([]);
	stopEvent('s-back', 'lelu');
	expect(await ids()).toEqual([]);
	stopEvent('s-back', 'pty', { reason: 'closed' });
	expect(await ids()).toEqual(['s-back']);
});

test('what the board saw is kept in its state directory across a restart, and dropped 7×24 hours after the stop', async () => {
	record('s-kept');
	await seeThenGone('s-kept');
	const stoppedAt = Date.now() - 60_000;
	stopEvent('s-kept', 'session', { reason: 'exit:prompt_input_exit', ts: new Date(stoppedAt).toISOString() });
	expect(await ids()).toEqual(['s-kept']);
	await fixture.stop();
	await fixture.start({ anyPort: true });
	expect(await ids()).toEqual(['s-kept']);
	const seenFile = join(fixture.dir, 'board-state', 'seen-agents.json');
	// The other tests' agents are in it too: the board's memory of them outlives their files.
	const recorded = () => JSON.parse(readFileSync(seenFile, 'utf8')).agents.map((agent: { sessionId: string }) => agent.sessionId);
	expect(recorded()).toContain('s-kept');

	fixture.setClock(stoppedAt + CLOSED_KEEP_MS - 1000);
	expect(await ids()).toEqual(['s-kept']);
	fixture.setClock(stoppedAt + CLOSED_KEEP_MS);
	expect(await ids()).toEqual([]);
	expect(recorded()).not.toContain('s-kept');
});

test('a stop list that cannot be read keeps the last one and says so', async () => {
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'cli');
	expect(await ids()).toEqual(['s-a']);
	fixture.setHcom({ agents: [], eventsFail: { exit: 1, stderr: 'database locked' } });
	const closed = (await fixture.refresh(cookie)).closed;
	expect(closed.agents.map((agent) => agent.id)).toEqual(['s-a']);
	expect(closed.error).toContain('hcom 的停止紀錄讀不到');
	expect(closed.error).toContain('沿用上次讀到的紀錄');
});

test('an agent with an open model switch is not listed, until the switch is given up', async () => {
	record('s-switch');
	await seeThenGone('s-switch');
	stopEvent('s-switch', 'cli');
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	const place = { name: 'n-s-switch', folder: '/projects/s-switch', workspace: 'wA', workspaceLabel: 'Alpha', workspaceNumber: 1 };
	const entry = {
		id: 'switch-1',
		kind: 'switch',
		time: new Date().toISOString(),
		controllerId: 's-switch',
		hcomName: 'n-s-switch',
		client: 'claude',
		from: null,
		to: { model: 'claude-sonnet-5-5', effort: null },
		route: 'restart',
		state: 'resume-failed',
		error: '接回失敗',
		pane: null,
		agent: place
	};
	writeFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), JSON.stringify(entry) + '\n');
	const snapshot = await fixture.refresh(cookie);
	expect(snapshot.closed.agents).toEqual([]);
	// Listed in the tab's main list instead, to continue or give up.
	expect(snapshot.agents.find((agent) => agent.id === 's-switch')).toMatchObject({ inHerdr: false, switch: { state: 'resume-failed' } });

	const abandoned = await fixture.fetch('/api/agents/model/abandon', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ session: 's-switch' }),
		cookie
	});
	expect(abandoned.status).toBe(200);
	expect(await ids()).toEqual(['s-switch']);
});

/** A bound controller with a report, seen in Herdr, then closed by the board. */
const LABEL_OF_LEAD = '分頁-s-lead';
async function closedController() {
	const lead = fixture.bound('lat', 'lead', { session_id: 's-lead' });
	fixture.list([lead]);
	fixture.report('s-lead', { tag: 'DONE', hcom_name: 'lead', summary: '完成' });
	fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'listening' }] });
	record('s-lead');
	await seeThenGone('s-lead');
	fixture.setHcom({ agents: [] });
	stopEvent('s-lead', 'cli', { name: 'lead' });
	return lead;
}

test("a closed controller is marked, and its 接回 is the controller's wake with its options", async () => {
	await closedController();
	expect(await closedOf()).toMatchObject([{ id: 's-lead', controller: true }]);
	fixture.setHcom({ agents: [], resumed: { name: 'lead', session_id: 's-lead', status: 'listening', launch_context: { pane_id: 'ws-lat:p-back' } } });

	const answer = await resume('s-lead', { text: '/lat 繼續', model: null, effort: null });
	expect(answer.status).toBe(200);
	expect(await answer.json()).toMatchObject({ ok: true, abandon: null });
	// Woken like a controller: the message as its first message, in its
	// project's workspace.
	const resumed = hcomCalls().filter((call) => call.args[0] === 'r');
	expect(resumed).toEqual([{ args: ['r', 's-lead', '--terminal', 'herdr', '--no-run-here', '--go', '--hcom-prompt', '/lat 繼續'], workspace: expect.any(String), tag: null }]);
	expect(sentLog().find((line) => line.kind === 'wake')).toMatchObject({ controllerId: 's-lead', route: 'resume', text: '/lat 繼續' });
	// Logged as back once Herdr runs it.
	const back = await until(() => sentLog().find((line) => line.action === 'resume'), 10_000, 'the resume logged');
	expect(back).toMatchObject({ agentId: 's-lead', ok: true, route: 'hcom' });
	expect(back.text).toContain('以主控喚醒接回');
	expect(await ids()).toEqual([]);
	// The wake gives its new tab back the name the tab had before it closed (#1001).
	const calls = await until(() => {
		const all = readFileSync(join(fixture.dir, 'herdr-calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
		return all.some((call) => call[0] === 'tab' && call[1] === 'rename') ? all : null;
	}, 10_000, 'the new tab renamed');
	const renames = calls.filter((call: string[]) => call[0] === 'tab' && call[1] === 'rename');
	expect(renames).toHaveLength(1);
	expect(renames[0][3]).toBe(LABEL_OF_LEAD);
});

/** Herdr cannot rename the new tab: the 接回 still succeeds, and the record says the tab was not renamed (#1001). */
function failRenames() {
	const plan = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...plan, fail: { ...plan.fail, 'tab rename': { exit: 1, stderr: 'rename refused' } } }));
}

test('a plain 接回 whose tab cannot be renamed still succeeds, and its log says so (#1001)', async () => {
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'pty', { name: 'aaaa', reason: 'closed' });
	expect(await ids()).toEqual(['s-a']);
	fixture.setHcom({ agents: [], resumed: { name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });
	failRenames();

	const answer = await resume('s-a');
	expect(answer.status).toBe(200);
	const done = await until(() => sentLog().find((line) => line.kind === 'agent-action' && line.action === 'resume'), 10_000, 'the resume to be logged');
	expect(done).toMatchObject({ agentId: 's-a', route: 'hcom', ok: true, error: null });
	expect(done.text).toContain('沒有改回原本的分頁名稱「分頁-s-a」');
	expect(done.text).toContain('rename refused');
});

test("a closed controller's 接回 whose tab cannot be renamed still succeeds, and the sent log says so (#1001)", async () => {
	await closedController();
	fixture.setHcom({ agents: [], resumed: { name: 'lead', session_id: 's-lead', status: 'listening', launch_context: { pane_id: 'ws-lat:p-back' } } });
	failRenames();

	const answer = await resume('s-lead', { text: '/lat 繼續', model: null, effort: null });
	expect(answer.status).toBe(200);
	expect(await answer.json()).toMatchObject({ ok: true });
	const back = await until(() => sentLog().find((line) => line.action === 'resume'), 10_000, 'the resume logged');
	expect(back).toMatchObject({ agentId: 's-lead', ok: true, route: 'hcom' });
	const note = await until(() => sentLog().find((line) => line.kind === 'resume-tab'), 10_000, 'the rename failure noted');
	expect(note.error).toContain('改分頁名稱失敗');
	expect(note.error).toContain('rename refused');
	expect(await ids()).toEqual([]);
});

test("a closed controller's 接回 may go without a message, and a failed one stays on the row", async () => {
	await closedController();
	fixture.setHcom({ agents: [], exit: 1, stderr: 'resume failed' });
	const failed = await resume('s-lead');
	expect(failed.status).toBe(502);
	const body = await failed.json();
	expect(body.reason).toContain('hcom 接回失敗');
	expect(await closedOf()).toMatchObject([{ id: 's-lead', resume: { state: 'failed', reason: body.reason } }]);
	expect(sentLog().filter((line) => line.action === 'resume')).toMatchObject([{ agentId: 's-lead', ok: false, error: body.reason }]);
	// No first message: hcom gets none.
	expect(hcomCalls().filter((call) => call.args[0] === 'r').at(-1)?.args).toEqual(['r', 's-lead', '--terminal', 'herdr', '--no-run-here', '--go']);
});

test("a closed controller's 接回 takes the model and effort chosen, and the row says so until it shows up in Herdr", async () => {
	await closedController();
	// hcom lists it once resumed, but nothing runs in Herdr: the outcome comes once the wait is out.
	fixture.setHcom({ agents: [], resumedExits: true, resumed: { name: 'lead', session_id: 's-lead', status: 'listening', launch_context: { pane_id: 'ws-lat:p-gone' } } });
	const answer = await resume('s-lead', { text: '', model: 'claude-sonnet-5-6', effort: 'high' });
	expect(answer.status).toBe(200);
	expect(hcomCalls().filter((call) => call.args[0] === 'r').at(-1)?.args).toEqual([
		'r', 's-lead', '--terminal', 'herdr', '--no-run-here', '--go', '--model', 'claude-sonnet-5-6', '--effort', 'high'
	]);
	// Not logged as back before Herdr runs it, and its row says it is on the way although hcom
	// lists it already.
	expect(sentLog().filter((line) => line.action === 'resume')).toEqual([]);
	expect(await closedOf()).toMatchObject([{ id: 's-lead', resume: { state: 'resuming' } }]);
	const failed = await until(() => sentLog().find((line) => line.action === 'resume'), 15_000, 'the outcome logged');
	expect(failed).toMatchObject({ agentId: 's-lead', ok: false, route: 'hcom' });
	expect(failed.error).toContain('接回後');
	// The row keeps why; another 接回 is refused while hcom still lists it.
	expect(await closedOf()).toMatchObject([{ id: 's-lead', resume: { state: 'failed', reason: failed.error } }]);
	const again = await resume('s-lead', { text: '', model: null, effort: null });
	expect(again.status).toBe(409);
	expect((await again.json()).reason).toBe(CLOSED_LISTED_REASON);
}, 30_000);

test("a closed controller's 接回 stopped by an earlier resume offers to give that one up", async () => {
	await closedController();
	// An earlier resume with no pane recorded: whether it ended cannot be told.
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	const earlier = {
		id: 'wake-earlier', kind: 'wake', time: new Date().toISOString(), controllerId: 's-lead', hcomName: 'lead', text: '早先',
		route: 'resume', herdrWorkspace: null, herdrWorkspaceLabel: null, workspaceCreated: false, resumedName: null, pane: null, extraArgs: [],
		outcome: 'pending', error: null
	};
	appendFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), JSON.stringify(earlier) + '\n');
	const answer = await resume('s-lead', { text: '', model: null, effort: null });
	expect(answer.status).toBe(502);
	const body = await answer.json();
	expect(body).toMatchObject({ ok: false, abandon: 'wake-earlier' });
	expect(await closedOf()).toMatchObject([{ id: 's-lead', resume: { state: 'failed', reason: body.reason } }]);
	expect(hcomCalls().filter((call) => call.args[0] === 'r')).toEqual([]);
});

test('接回 is refused while hcom, Herdr or the stop list cannot be read now, whatever the last ones said', async () => {
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'cli');
	expect(await ids()).toEqual(['s-a']);
	for (const plan of [{ listFail: { exit: 1, stderr: 'hcom down' } }, { eventsFail: { exit: 1, stderr: 'events down' } }]) {
		fixture.setHcom({ agents: [], ...plan });
		const answer = await resume('s-a');
		expect(answer.status).toBe(409);
		expect((await answer.json()).reason).toContain('無法確認它仍可接回');
	}
	fixture.setHcom({ agents: [] });
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ fail: { 'agent list': { exit: 1, stderr: 'herdr down' } } }));
	expect((await resume('s-a')).status).toBe(409);
	expect(hcomCalls().filter((call) => call.args[0] === 'r')).toEqual([]);
});

test('an agent seen while the stop list cannot be read is still recorded, and listed after a restart', async () => {
	await fixture.stop();
	await fixture.start({ anyPort: true });
	fixture.setHcom({ agents: [], eventsFail: { exit: 1, stderr: 'events down' } });
	record('s-early');
	setHerdr([herdrAgent('s-early')]);
	const first = (await fixture.refresh(cookie)).closed;
	expect(first.error).toContain('hcom 的停止紀錄讀不到：events down');
	setHerdr([]);
	fixture.setHcom({ agents: [] });
	stopEvent('s-early', 'pty', { reason: 'closed' });
	await fixture.stop();
	await fixture.start({ anyPort: true });
	expect(await ids()).toEqual(['s-early']);
});

test('a stop list hcom prints in a form the board does not know is not used', async () => {
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'cli');
	for (const raw of ['not json\n', JSON.stringify({ id: 1, instance: 'x', ts: '2026-10-20T00:00:00', data: { action: 'stopped' } }) + '\n', JSON.stringify({ id: 1, instance: 'x', ts: 'yesterday', data: { action: 'stopped', by: 'cli' } }) + '\n']) {
		fixture.setHcom({ agents: [], eventsRaw: raw });
		const closed = (await fixture.refresh(cookie)).closed;
		expect(closed.error).toContain('hcom 的停止紀錄');
	}
});

test('接回 that cannot pick a workspace, or whose agent never shows up in Herdr, fails on the row and in the record', async () => {
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'cli');
	// Herdr's pane list is not what the board expects: no workspace can be picked.
	const plan = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...plan, workspaces: [WORKSPACES[1]], raw: { 'pane list': 'not json' } }));
	const unpicked = await resume('s-a');
	expect(unpicked.status).toBe(502);
	expect((await unpicked.json()).reason).toContain('沒有接回：讀不到 Herdr 的窗格清單');
	expect(hcomCalls().filter((call) => call.args[0] === 'r')).toEqual([]);

	// hcom resumes it and lists it, but nothing runs in Herdr: it fails once the wait is out.
	setHerdr([]);
	fixture.setHcom({ agents: [], resumedExits: true, resumed: { name: 'n-s-a', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-gone' } } });
	expect((await resume('s-a')).status).toBe(200);
	const failed = await until(() => sentLog().filter((line) => line.action === 'resume')[1], 15_000, 'the failure logged');
	expect(failed).toMatchObject({ ok: false, route: 'hcom' });
	expect(failed.error).toContain('接回後');
	expect(await closedOf()).toMatchObject([{ id: 's-a', resume: { state: 'failed', reason: failed.error } }]);
}, 30_000);

test('接回 resumes the same conversation in a new tab of its old workspace, moved to the front; it leaves the section', async () => {
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'pty', { name: 'aaaa', reason: 'closed' });
	expect(await ids()).toEqual(['s-a']);
	fixture.setHcom({ agents: [], resumed: { name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });

	const answer = await resume('s-a');
	expect(answer.status).toBe(200);
	expect(await answer.json()).toEqual({ ok: true, reason: null, logError: null, abandon: null });
	const resumed = hcomCalls().filter((call) => call.args[0] === 'r');
	expect(resumed).toEqual([{ args: ['r', 's-a', '--terminal', 'herdr', '--no-run-here', '--go'], workspace: 'wA', tag: null }]);

	// Followed until Herdr runs it, then its tab goes first and the attempt is logged.
	const done = await until(() => sentLog().find((line) => line.kind === 'agent-action' && line.action === 'resume'), 10_000, 'the resume to be logged');
	expect(done).toMatchObject({ agentId: 's-a', name: 'aaaa', route: 'hcom', ok: true, error: null, text: '開在工作區「Alpha」' });
	const moves = readFileSync(join(fixture.dir, 'herdr-calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	expect(moves).toContainEqual(['socket', 'tab.move', { tab_id: 'wA:t-s-a', insert_index: 0 }]);
	const snapshot = await fixture.refresh(cookie);
	expect(snapshot.closed.agents).toEqual([]);
	expect(snapshot.agents.find((agent) => agent.id === 's-a')).toMatchObject({ inHerdr: true, hcomName: 'aaaa' });
	// Its record on the agent page has it.
	const log = await (await fixture.fetch('/api/agents/log?session=s-a', { cookie })).json();
	expect(log.entries[0]).toMatchObject({ action: 'resume', ok: true });
});

test('接回 preserves a confirmed effort with the model from the last turn', async () => {
	const session = 's-a';
	record(session);
	const now = Date.now();
	writeFileSync(join(fixture.dir, 'transcripts', session + '.current.json'), JSON.stringify({
		model: 'claude-sonnet-5-6', effort: 'low', time: new Date(now - 3000).toISOString()
	}));
	await seeThenGone(session);
	stopEvent(session, 'pty', { name: 'aaaa', reason: 'closed' });
	const state = join(fixture.dir, 'board-state');
	appendSent(state, { kind: 'switch', id: 'effort-change', time: new Date(now - 2000).toISOString(),
		controllerId: session, hcomName: 'aaaa', client: 'claude', from: null,
		to: { model: null, effort: 'medium' }, route: 'in-place', state: 'sent', error: null, pane: null });
	appendSent(state, { kind: 'switch-step', switchId: 'effort-change', time: new Date(now - 1000).toISOString(), state: 'done' });
	fixture.setHcom({ agents: [], resumed: { name: 'aaaa', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });
	expect((await resume(session)).status).toBe(200);
	expect(resumeCalls().at(-1)?.args.slice(-4)).toEqual(['--model', 'claude-sonnet-5-6', '--effort', 'medium']);
	expect(sentLog().find((line) => line.kind === 'wake')).toMatchObject({
		controllerId: session, nativeSettings: { pair: { model: 'claude-sonnet-5-6', effort: 'medium' } }
	});
}, 25_000);

for (const client of ['claude', 'codex'] as const) {
	for (const mode of ['saved model', 'saved effort', 'both saved', 'later launch', 'untouched'] as const) {
		test(`${client}: plain reopen with ${mode} carries all known settings only after a board change`, async () => {
			const session = client === 'claude' ? 's-a' : 's-a-codex';
			const model = client === 'claude' ? 'claude-haiku-5-5' : 'gpt-6.1-terra';
			const other = client === 'claude' ? 'claude-sonnet-5-6' : 'gpt-6.1-sol';
			const flags = (name: string, effort: string) => ['--model', name, ...(client === 'claude'
				? ['--effort', effort] : ['-c', `model_reasoning_effort="${effort}"`])];
			const savedModel = mode === 'saved model' || mode === 'both saved' ? model : other;
			const savedEffort = mode === 'saved effort' || mode === 'both saved' ? 'medium' : 'low';
			const now = Date.now();
			record(session);
			writeFileSync(join(fixture.dir, 'transcripts', session + '.current.json'),
				JSON.stringify({ model, effort: 'medium', time: new Date(now - 1000).toISOString() }));
			await seeThenGone(session);
			appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({
				id: ++eventId, instance: 'aaaa', ts: new Date().toISOString(), type: 'life',
				data: { action: 'stopped', by: 'pty', reason: 'closed', snapshot: {
					name: 'aaaa', session_id: session, tool: client, directory: '/projects/' + session,
					created_at: (now - (mode === 'later launch' ? 2000 : 10000)) / 1000,
					launch_args: JSON.stringify(flags(savedModel, savedEffort))
				} }
			}) + '\n');
			if (mode !== 'untouched') appendSent(join(fixture.dir, 'board-state'), {
				kind: 'switch', id: 'board-' + client + '-' + mode, time: new Date(now - 5000).toISOString(),
				controllerId: session, hcomName: 'aaaa', client, from: null, to: { model, effort: 'medium' },
				route: 'in-place', state: 'done', error: null, pane: null, nativePair: { model, effort: 'medium' }
			});
			fixture.setHcom({ agents: [], resumed: { name: 'aaaa', tool: client, session_id: session,
				status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });
			expect((await resume(session)).status).toBe(200);
			expect(resumeCalls().at(-1)?.args.slice(6)).toEqual(mode === 'untouched' ? [] : flags(model, 'medium'));
		}, 25_000);
	}
}

test("接回 moves its new tab to the front as soon as hcom lists its pane, while hcom's command still waits for the client, and only once", async () => {
	record('s-a');
	setHerdr([herdrAgent('s-a'), herdrAgent('s-b')]);
	await fixture.refresh(cookie);
	setHerdr([herdrAgent('s-b')]);
	stopEvent('s-a', 'pty', { name: 'aaaa', reason: 'closed' });
	// hcom lists it at once, then waits 1.5 s for the client as the real one does; Herdr has nothing
	// of it yet. Its pane and tab show up meanwhile, its agent after.
	fixture.setHcom({ agents: [], resumedExits: true, sleepMs: 1_500, resumed: { name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });
	const herdrCalls = () => {
		const file = join(fixture.dir, 'herdr-calls.jsonl');
		return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
	};
	const moves = () => herdrCalls().filter((call) => call[1] === 'tab.move');

	let answered = false;
	const answer = resume('s-a').then((response) => ((answered = true), response));
	await until(() => hcomCalls().some((call) => call.args[0] === 'r'), 3_000, 'hcom to resume it');
	const opened = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	opened.panes.push({ pane_id: 'wA:p-new', workspace_id: 'wA', cwd: '/projects/s-a', tab_id: 'wA:t-s-a' });
	opened.tabs.push({ tab_id: 'wA:t-s-a', workspace_id: 'wA', label: 'resumed' });
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(opened));
	await until(() => moves().length > 0, 1_200, 'the early move');
	expect(answered).toBe(false);
	expect(moves()).toEqual([['socket', 'tab.move', { tab_id: 'wA:t-s-a', insert_index: 0 }]]);
	expect((await answer).status).toBe(200);
	expect(sentLog().some((line) => line.kind === 'agent-action' && line.action === 'resume')).toBe(false);

	// Herdr now runs it: it is logged back, and its tab is not moved again.
	const plan = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	plan.agents.push({ ...herdrAgent('s-a'), pane_id: 'wA:p-new' });
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(plan));
	const done = await until(() => sentLog().find((line) => line.kind === 'agent-action' && line.action === 'resume'), 10_000, 'the resume to be logged');
	expect(done).toMatchObject({ ok: true, error: null, text: '開在工作區「Alpha」' });
	expect(moves()).toHaveLength(1);
});

test("接回 keeps a Claude session's permission mode that hcom's stored arguments lack", async () => {
	record('s-a');
	writeFileSync(join(fixture.dir, 'transcripts', 's-a.permission.json'), JSON.stringify({ mode: 'bypassPermissions' }));
	await seeThenGone('s-a');
	stopEvent('s-a', 'pty', { name: 'aaaa', reason: 'closed' });
	fixture.setHcom({ agents: [], resumed: { name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });

	expect((await resume('s-a')).status).toBe(200);
	expect(hcomCalls().filter((call) => call.args[0] === 'r').map((call) => call.args)).toEqual([
		['r', 's-a', '--terminal', 'herdr', '--no-run-here', '--go', '--permission-mode', 'bypassPermissions']
	]);
	await until(() => sentLog().find((line) => line.kind === 'agent-action' && line.action === 'resume'), 10_000, 'the resume to be logged');
});

test('with its old workspace gone, 接回 opens where its folder is', async () => {
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'cli');
	// Alpha is gone; Beta has a pane inside the agent's folder.
	setHerdr([], [WORKSPACES[1]], [{ pane_id: 'wB:p-other', workspace_id: 'wB', cwd: '/projects/s-a/sub' }]);
	fixture.setHcom({ agents: [], resumed: { name: 'n-s-a', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wB:p-new' } } });
	expect((await resume('s-a')).status).toBe(200);
	expect(hcomCalls().find((call) => call.args[0] === 'r')?.workspace).toBe('wB');
	await until(() => sentLog().find((line) => line.action === 'resume'), 10_000, 'the resume to be logged');
	expect(sentLog().find((line) => line.action === 'resume')).toMatchObject({ ok: true, text: '開在工作區「Beta」' });
});

/** A plain agent closed in its Herdr pane, listed in the section. */
async function closedPlain(session = 's-a', name = 'aaaa') {
	record(session);
	await seeThenGone(session);
	stopEvent(session, 'pty', { name, reason: 'closed' });
	expect(await ids()).toEqual([session]);
}
const wakesOf = async (session: string): Promise<any[]> => (await (await fixture.fetch(`/api/messages?controller=${session}`, { cookie })).json()).entries.filter((entry: any) => entry.kind === 'wake');
const resumeCalls = () => hcomCalls().filter((call) => call.args[0] === 'r');

test("a plain agent whose client still has the conversation open is not resumed beside it (#1014)", async () => {
	await closedPlain();
	const own = Bun.spawn(['bash', '-c', 'exec -a claude sleep 60'], { env: { PATH: process.env.PATH ?? '' } });
	await until(() => readFileSync(`/proc/${own.pid}/cmdline`, 'utf8').startsWith('claude'), 5_000, 'the stand-in client');
	const ticks = readFileSync(`/proc/${own.pid}/stat`, 'latin1').split(') ')[1].split(' ')[19];
	const sessions = join(fixture.dir, 'home', '.claude', 'sessions');
	mkdirSync(sessions, { recursive: true });
	writeFileSync(join(sessions, `${own.pid}.json`), JSON.stringify({ pid: own.pid, sessionId: 's-a', procStart: ticks }));
	mkdirSync(join(fixture.dir, 'processes'), { recursive: true });
	const link = join(fixture.dir, 'processes', String(own.pid));
	symlinkSync(`/proc/${own.pid}`, link);
	try {
		const answer = await resume('s-a', { text: '繼續' });
		expect(answer.status).not.toBe(200);
		expect((await answer.json()).reason).toContain('沒有送出');
		expect(resumeCalls()).toEqual([]);
	} finally {
		own.kill();
		rmSync(link);
	}
});

test("a plain agent's 接回 with a message gives it to the resumed client as its first message, once (#1007)", async () => {
	await closedPlain();
	fixture.setHcom({ agents: [], resumed: { name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });
	// Pressed twice: the second finds the first under way or done.
	const answers = await Promise.all([resume('s-a', { text: '繼續\r\n做完' }), resume('s-a', { text: '繼續\r\n做完' })]);
	expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
	expect(resumeCalls()).toEqual([{ args: ['r', 's-a', '--terminal', 'herdr', '--no-run-here', '--go', '--hcom-prompt', '繼續\n做完'], workspace: 'wA', tag: null }]);
	const done = await until(() => sentLog().find((line) => line.action === 'resume' && line.ok), 10_000, 'the resume to be logged');
	expect(done.text).toBe('開在工作區「Alpha」；第一則訊息：繼續\n做完');
	expect(await ids()).toEqual([]);
});

for (const [client, lat] of [['claude', '/lat 繼續'], ['codex', '$lat 繼續']]) {
	test(`a message brings back a closed ${client} agent as typed, but for /lat to Codex; only white space is no message (#1007)`, async () => {
		const session = `s-a-${client}`;
		await closedPlain(session);
		fixture.setHcom({ agents: [], exit: 1, stderr: 'no' });
		// A leading dash goes behind a line break, or hcom takes it for an option.
		for (const [typed, given] of [['/lat 繼續', lat], ['/compact', '/compact'], ['!ls -la', '!ls -la'], ['- 第一點', '\n- 第一點']]) {
			expect((await resume(session, { text: typed })).status).toBe(502);
			const { args } = resumeCalls().at(-1)!;
			expect(args.slice(0, 2)).toEqual(['r', session]);
			expect(args[args.indexOf('--hcom-prompt') + 1]).toBe(given);
		}
		expect((await resume(session, { text: ' \n' })).status).toBe(502);
		expect(resumeCalls().at(-1)!.args).not.toContain('--hcom-prompt');
	});
}

for (const client of ['claude', 'codex', 'agy']) {
	test(`${client}: started is not delivered: the client that dies before its first message fails with hcom's reason, and a press tries again (#1007)`, async () => {
		const sharedFixture = fixture;
		const sharedCookie = cookie;
		// agy needs time to resume, receive the prompt and be observed missing. Use the board's
		// default launch window here while the shared fixture still exercises five-second timeouts.
		const agyFixture = client === 'agy' ? await startFixture({ env: { TZ: 'UTC' } }) : null;
		try {
			if (agyFixture) {
				fixture = agyFixture;
				cookie = await fixture.login();
			}
			const session = client === 'agy' ? AGY_SESSION : `s-dies-${client}`;
			await closedPlain(session);
			// An agy gets the text typed in, once it is seen to be back in its mode.
			if (client === 'agy') agySaid(fixture.dir, session);
			const agyClient = client === 'agy' ? {} : undefined;
			const resumed = { name: 'aaaa', tool: client === 'agy' ? 'antigravity' : client, session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-dies' } };
			fixture.setHcom({ agents: [], agyClient, resumed, prompt: { lost: true, afterMs: client === 'agy' ? 5_500 : 1_500 } });
			expect((await resume(session, { text: '別弄丟' })).status).toBe(200);
			const message = async () => (await wakesOf(session))[0];
			// Running, as hcom and Herdr say, and still not delivered.
			await untilTold(async () => (await fixture.refresh(cookie)).agents.some((agent) => agent.id === session && agent.inHerdr), 10_000, 'the client running');
			expect((await message()).message).toBe('waiting');
			await untilTold(async () => (await message()).message === 'lost', 15_000, 'the message told lost');
			expect((await message()).messageReason).toContain('database is locked');
			await untilTold(async () => (await closedOf()).some((agent) => agent.id === session && agent.resume?.state === 'failed'), 10_000, 'the row to say it failed');
			expect((await closedOf()).find((agent) => agent.id === session)!.resume).toMatchObject({ reason: expect.stringContaining('database is locked') });
			expect(sentLog().some((line) => line.action === 'resume' && line.ok)).toBe(false);
			expect(resumeCalls()).toHaveLength(1);

			// Slow, then there: the same text again counts for the second attempt alone.
			fixture.setHcom({ agents: [], agyClient, resumed, prompt: { delayMs: 2_500 } });
			expect((await resume(session, { text: '別弄丟' })).status).toBe(200);
			expect((await message()).message).toBe('waiting');
			await untilTold(async () => (await message()).message === 'delivered', 15_000, 'the message seen');
			expect((await wakesOf(session)).map((wake) => wake.message)).toEqual(['delivered', 'lost']);
			expect(resumeCalls()).toHaveLength(2);
			await until(() => sentLog().some((line) => line.action === 'resume' && line.ok), 10_000, 'the resume to be logged');
		} finally {
			if (agyFixture) {
				fixture = sharedFixture;
				cookie = sharedCookie;
				await agyFixture.cleanup();
			}
		}
	}, 60_000);
}

test('hcom and Herdr losing sight of a client whose message is awaited: no failure said once it arrives, and no second resume meanwhile (#1007)', async () => {
	await closedPlain();
	fixture.setHcom({ agents: [], resumed: { name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-gap' } }, resumedExits: true, exit: 2, stderr: 'still launching' });
	expect((await resume('s-a', { text: '有空窗' })).status).toBe(200);
	rmSync(join(fixture.dir, 'hcom-added.json'), { force: true });
	await fixture.refresh(cookie);
	await Bun.sleep(2_000);
	expect((await resume('s-a', { text: '有空窗' })).status).not.toBe(200);
	expect(resumeCalls()).toHaveLength(1);
	appendFileSync(join(fixture.dir, 'transcripts', 's-a.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: '有空窗' }) + '\n');
	await until(() => sentLog().some((line) => line.action === 'resume' && line.ok), 15_000, 'the resume to be logged');
	expect(sentLog().filter((line) => line.action === 'resume' && !line.ok).every((line) => line.error !== null && line.route === null)).toBe(true);
	expect((await wakesOf('s-a')).find((wake) => wake.route === 'resume').message).toBe('delivered');
}, 40_000);

test('a message never seen in the conversation is unknown after the wait, not sent again, and seen when it comes late, after a restart too (#1007)', async () => {
	await closedPlain();
	fixture.setHcom({ agents: [], resumed: { name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-late' } }, prompt: { silent: true } });
	expect((await resume('s-a', { text: '晚到' })).status).toBe(200);
	await untilTold(async () => (await wakesOf('s-a'))[0].message === 'unknown', 15_000, 'the wait to run out');
	await fixture.stop();
	await fixture.start({ anyPort: true });
	expect((await wakesOf('s-a'))[0].message).toBe('unknown');
	expect(resumeCalls()).toHaveLength(1);
	// Somebody else's text, and the same one from before the resume, are not it.
	const line = (time: number, text: string) => appendFileSync(join(fixture.dir, 'transcripts', 's-a.jsonl'), JSON.stringify({ kind: 'user', time: new Date(time).toISOString(), text }) + '\n');
	line(Date.now() - 3_600_000, '晚到');
	line(Date.now(), '別的');
	await Bun.sleep(6_000);
	await wakesOf('s-a');
	await Bun.sleep(1_000);
	expect((await wakesOf('s-a'))[0].message).toBe('unknown');
	// As agy writes it, to the second.
	appendFileSync(join(fixture.dir, 'transcripts', 's-a.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString().replace(/\.\d+/, ''), text: '晚到' }) + '\n');
	await untilTold(async () => (await wakesOf('s-a'))[0].message === 'delivered', 15_000, 'the late one seen');
	expect(resumeCalls()).toHaveLength(1);
}, 60_000);

test("the page's own ID names the attempt in the sent log, and the same request again is not made twice (#1007)", async () => {
	await closedPlain();
	fixture.setHcom({ agents: [], exit: 1, stderr: 'no' });
	const id = '3f0c1f3e-7f0a-4c55-9a53-0a2f6f6f7a11';
	expect((await resume('s-a', { text: '繼續', id })).status).toBe(502);
	expect(sentLog().find((line) => line.kind === 'wake')).toMatchObject({ id, controllerId: 's-a', text: '繼續' });
	expect((await resume('s-a', { text: '繼續', id })).status).toBe(409);
	expect(resumeCalls()).toHaveLength(1);
	expect((await resume('s-a', { text: '繼續', id: 'not-a-uuid' })).status).toBe(400);
});

test("a plain agent's 接回 that hcom could not confirm, and never shows up, is not made twice until given up (#1007)", async () => {
	await closedPlain();
	// hcom's exit 2: started, not known to be ready; and nothing lists it after.
	fixture.setHcom({ agents: [], exit: 2, stderr: 'still launching' });
	const pending = await resume('s-a', { text: '只做一次' });
	expect(pending.status).toBe(200);
	expect((await pending.json()).reason).toBeTruthy();
	expect(await closedOf()).toMatchObject([{ id: 's-a', resume: { state: 'resuming', uncertain: true } }]);
	await until(() => sentLog().find((line) => line.action === 'resume' && !line.ok), 15_000, 'the wait to run out');

	const again = await resume('s-a', { text: '只做一次' });
	expect(again.status).toBe(502);
	const body = await again.json();
	expect(body.reason).toBe(RESUME_UNCONFIRMED_REASON);
	expect(resumeCalls()).toHaveLength(1);
	// Still so after a restart of the board.
	await fixture.stop();
	await fixture.start({ anyPort: true });
	expect((await (await resume('s-a', { text: '只做一次' })).json()).abandon).toBe(body.abandon);
	expect(resumeCalls()).toHaveLength(1);

	const given = await fixture.fetch('/api/wake/abandon', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId: 's-a', wakeId: body.abandon }), cookie });
	expect(given.status).toBe(200);
	fixture.setHcom({ agents: [], resumed: { name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });
	expect((await resume('s-a', { text: '只做一次' })).status).toBe(200);
	expect(resumeCalls()).toHaveLength(2);
}, 40_000);

test('a 接回 that fails keeps the row with why, and logs it', async () => {
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'cli');
	fixture.setHcom({ agents: [], exit: 1, stderr: 'session not found' });
	const answer = await resume('s-a');
	expect(answer.status).toBe(502);
	const body = await answer.json();
	expect(body.ok).toBe(false);
	expect(body.reason).toContain('hcom 接回失敗');
	const [row] = await closedOf();
	expect(row).toMatchObject({ id: 's-a', resume: { state: 'failed', reason: body.reason } });
	expect(sentLog().filter((line) => line.action === 'resume')).toMatchObject([{ agentId: 's-a', route: 'hcom', ok: false, error: body.reason }]);

	// Tried again, it can go through.
	fixture.setHcom({ agents: [], resumed: { name: 'n-s-a', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });
	expect((await resume('s-a')).status).toBe(200);
	await until(() => sentLog().filter((line) => line.action === 'resume').length === 2, 10_000, 'the second resume to be logged');
	expect(await ids()).toEqual([]);
});

test('through the Morari pass 接回 resumes as from a device, and its record is marked Morari 助理, the refused one too', async () => {
	const assistant = await morariPass(fixture, cookie);
	record('s-a');
	await seeThenGone('s-a');
	stopEvent('s-a', 'pty', { name: 'aaaa', reason: 'closed' });
	expect(await ids()).toEqual(['s-a']);
	fixture.setHcom({ agents: [], resumed: { name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-new' } } });

	expect(await assistant.post('/api/agents/closed/resume', { session: 's-a' })).toEqual({ status: 200, body: { ok: true, reason: null, logError: null, abandon: null } });
	expect(hcomCalls().filter((call) => call.args[0] === 'r')).toEqual([{ args: ['r', 's-a', '--terminal', 'herdr', '--no-run-here', '--go'], workspace: 'wA', tag: null }]);
	// Logged once Herdr runs it, later than the request: still the assistant's.
	const done = await until(() => sentLog().find((line) => line.kind === 'agent-action' && line.action === 'resume'), 10_000, 'the resume to be logged');
	expect(done).toMatchObject({ agentId: 's-a', name: 'aaaa', route: 'hcom', ok: true, error: null, via: 'morari' });
	expect((await fixture.refresh(cookie)).closed.agents).toEqual([]);

	const gone = await assistant.post('/api/agents/closed/resume', { session: 's-nobody' });
	expect(gone).toMatchObject({ status: 409, body: { reason: CLOSED_GONE_REASON } });
	expect(sentLog().filter((line) => line.agentId === 's-nobody')).toMatchObject([{ action: 'resume', ok: false, error: CLOSED_GONE_REASON, via: 'morari' }]);
	expect(assistant.uses().map(({ action, result }) => [action, result])).toEqual([
		['接回已關閉的 Agent', 'ok'],
		['接回已關閉的 Agent', 'failed']
	]);
});

test('接回 of one that is no longer listed is refused and logged', async () => {
	const answer = await resume('s-nobody');
	expect(answer.status).toBe(409);
	expect((await answer.json()).reason).toBe(CLOSED_GONE_REASON);
	expect(sentLog()).toMatchObject([{ action: 'resume', agentId: 's-nobody', route: null, ok: false, error: CLOSED_GONE_REASON }]);
	expect(hcomCalls()).toEqual([]);
});

test("the board's own 關閉 makes the fake hcom record a stop by cli, and the agent is listed", async () => {
	record('s-a');
	setHerdr([herdrAgent('s-a')]);
	fixture.setHcom({ agents: [{ name: 'aaaa', session_id: 's-a', status: 'listening', launch_context: { pane_id: 'wA:p-s-a' } }] });
	await fixture.refresh(cookie);
	const closed = await fixture.fetch('/api/agents/close', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 's-a' }), cookie });
	expect(closed.status).toBe(200);
	expect(await closedOf()).toMatchObject([{ id: 's-a', hcomName: 'aaaa' }]);
});

test("a listed one's conversation is read, a page at a time and live, by the client it was closed with", async () => {
	record('s-old-codex', Array.from({ length: 60 }, (_, index) => (index ? 'assistant' : 'user')));
	await seeThenGone('s-old-codex');
	stopEvent('s-old-codex', 'pty');
	expect(await closedOf()).toMatchObject([{ id: 's-old-codex', client: 'codex' }]);

	const latest = await fixture.fetch('/api/agents/transcript?session=s-old-codex', { cookie });
	expect(latest.status).toBe(200);
	const update: TranscriptUpdate = await latest.json();
	if (!update.ok) throw new Error(update.reason);
	expect(update.page.items.length).toBe(50);
	expect(fixture.helperArgs('transcript').at(-1)).toEqual(['board', 'transcript', '--client=codex', '--session-id=s-old-codex']);
	const earlier = await fixture.fetch(`/api/agents/transcript?session=s-old-codex&before=${update.page.before}`, { cookie });
	expect(earlier.status).toBe(200);
	const page: TranscriptUpdate = await earlier.json();
	if (!page.ok) throw new Error(page.reason);
	expect(page.page.items.length).toBe(10);

	const abort = new AbortController();
	const events = await fixture.fetch('/api/agents/transcript/events?session=s-old-codex', { cookie, signal: abort.signal });
	expect(events.status).toBe(200);
	expect(events.headers.get('content-type')).toBe('text/event-stream');
	abort.abort();
});

test('a session the board saw in Herdr keeps its conversation without the 已關閉 section listing it (#869); one never seen, or dropped after 7×24 hours, has none', async () => {
	// Seen and stopped, but by another agent: never listed. Seen and not stopped yet: the gap before
	// the 已關閉 section has it. One stopped 7×24 hours ago: its record is dropped.
	record('s-by-agent');
	record('s-gap');
	record('s-too-old');
	await seeThenGone('s-by-agent', 's-gap', 's-too-old');
	stopEvent('s-by-agent', 'lelu');
	const stoppedAt = Date.now() - 60_000;
	stopEvent('s-too-old', 'cli', { ts: new Date(stoppedAt).toISOString() });
	expect(await ids()).toEqual(['s-too-old']);

	for (const session of ['s-by-agent', 's-gap']) {
		const latest = await fixture.fetch(`/api/agents/transcript?session=${session}`, { cookie });
		expect(latest.status).toBe(200);
		const update: TranscriptUpdate = await latest.json();
		if (!update.ok) throw new Error(update.reason);
		expect(update.page.items.map((item) => item.kind)).toEqual(['user', 'assistant']);
		expect(fixture.helperArgs('transcript').at(-1)).toEqual(['board', 'transcript', '--client=claude', `--session-id=${session}`]);
	}

	fixture.setClock(stoppedAt + CLOSED_KEEP_MS);
	expect(await ids()).toEqual([]);
	const calls = fixture.helperArgs('transcript').length;
	for (const session of ['s-too-old', 's-nobody']) {
		expect((await fixture.fetch(`/api/agents/transcript?session=${session}`, { cookie })).status).toBe(404);
		expect((await fixture.fetch(`/api/agents/transcript/events?session=${session}`, { cookie })).status).toBe(404);
	}
	expect(fixture.helperArgs('transcript').length).toBe(calls);
});

test('seven days back is asked of hcom by the board clock', async () => {
	fixture.setClock(Date.parse('2026-10-20T00:00:00Z'));
	await fixture.refresh(cookie);
	const calls = readFileSync(join(fixture.dir, 'hcom-events-calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	const last = calls.at(-1);
	expect(last.slice(0, 6)).toEqual(['events', '--type', 'life', '--action', 'stopped', '--full']);
	expect(last[last.indexOf('--after') + 1]).toBe(new Date(Date.parse('2026-10-20T00:00:00Z') - 7 * DAY).toISOString());
});


test('overlapping stop events stay unique, merge with new stops and expire at CLOSED_KEEP_MS', async () => {
	const now = Date.parse('2026-10-21T12:00:00Z');
	fixture.setClock(now);
	record('s-overlap'); record('s-next');
	await seeThenGone('s-overlap', 's-next');
	stopEvent('s-overlap', 'pty', { ts: new Date(now - 1000).toISOString() });
	expect(await ids()).toEqual(['s-overlap']);
	expect(await ids()).toEqual(['s-overlap']);
	stopEvent('s-next', 'pty', { ts: new Date(now).toISOString() });
	expect((await ids()).sort()).toEqual(['s-next', 's-overlap']);
	fixture.setHcom({ eventsFail: { exit: 1, stderr: 'offline' } });
	expect((await ids()).sort()).toEqual(['s-next', 's-overlap']);
	fixture.setClock(now + CLOSED_KEEP_MS - 1000);
	expect(await ids()).toEqual(['s-next']);
	fixture.setHcom({});
	fixture.setClock(now + CLOSED_KEEP_MS);
	expect(await ids()).toEqual([]);
});

test("an agent stopped by its own name is listed and its 接回 succeeds; a stop by another agent's name stays refused (#939)", async () => {
	fixture.setClock(Date.parse('2026-10-22T00:00:00Z'));
	record('s-self');
	record('s-other');
	await seeThenGone('s-self', 's-other');
	fixture.setHcom({ agents: [] });
	const ts = '2026-10-21T23:59:00.000Z';
	stopEvent('s-self', 'self-name', { name: 'self-name', ts });
	stopEvent('s-other', 'lelu', { name: 'other-name', ts });
	expect(await ids()).toEqual(['s-self']);
	fixture.setHcom({ agents: [], resumed: { name: 'self-name', session_id: 's-self', status: 'listening', launch_context: { pane_id: 'wA:p-back' } } });
	const answer = await resume('s-self');
	expect(answer.status).toBe(200);
	expect(await answer.json()).toMatchObject({ ok: true });
	const refused = await resume('s-other');
	expect(refused.status).toBe(409);
	expect((await refused.json()).reason).toBe(CLOSED_GONE_REASON);
});
