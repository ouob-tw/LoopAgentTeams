// Two boards on one host read each other's action records (LAT_BOARD_PEER_STATE_DIR): what the other
// board closed, is switching, started or sent counts on this board's cards and 已關閉 list, and
// nothing is written to its folder. The board runs in this process against fake commands and
// temporary folders; the other board is its sent log, written as the board writes its own.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAction } from '../../src/lib/board/agent-actions.ts';
import type { SentLaunch } from '../../src/lib/board/launch.ts';
import type { SentMessage } from '../../src/lib/board/messages.ts';
import type { SentSwitch } from '../../src/lib/board/models.ts';
import type { SentWake } from '../../src/lib/board/wake.ts';
import { switchAgentModel } from '../../src/lib/server/agent-switch.ts';
import { resumeClosed } from '../../src/lib/server/closed-agents.ts';
import type { AgentHost } from '../../src/lib/server/automation-agent.ts';
import { boardAgentHost } from '../../src/lib/server/automation-host.ts';
import { relinkAgent } from '../../src/lib/server/relink.ts';
import { switchModel } from '../../src/lib/server/switch.ts';
import { wakeController } from '../../src/lib/server/wake.ts';
import type { HelperController } from '../../src/lib/board/types.ts';
import type { Board } from '../../src/lib/server/board.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import { peerBusyReason, peerSends } from '../../src/lib/server/peer-records.ts';
import { appendSent, readPeerLines, type Line } from '../../src/lib/server/sent-log.ts';
import { agySaid } from '../agy-fixture.ts';
import { answerHerdrList, PROPOSAL_ACCEPTOR, uvPython } from '../harness.ts';
import { allowHangUp } from '../hang-up.ts';

const ROOT = join(import.meta.dir, '../..');
const NODE = Bun.which('node') ?? process.execPath;
const dir = mkdtempSync(join(tmpdir(), 'lat-board-peer-'));
const stateDir = join(dir, 'board-state');
const peerDir = join(dir, 'peer-state');
const peerLog = join(peerDir, 'sent-log.jsonl');
const env = { ...process.env };
const KEY = Symbol.for('lat-board');
let board: Board;
/** Herdr's socket, answering for a Herdr that runs no agent. */
const herdr = createServer((connection) => {
	allowHangUp(connection);
	let buffer = '';
	connection.on('data', (chunk) => {
		buffer += chunk.toString();
		let end: number;
		while ((end = buffer.indexOf('\n')) >= 0) {
			const request = JSON.parse(buffer.slice(0, end));
			buffer = buffer.slice(end + 1);
			void answerHerdrList(dir, request).then((answer) => answer && !connection.destroyed && connection.end(answer));
		}
	});
});

const now = () => new Date().toISOString();

function controller(sessionId: string, name: string, final = false) {
	const record = { time: now(), session_id: sessionId, hcom_name: name, client: 'claude', workspace: join(dir, 'workspaces', name), round: 1, summary: '做完了', message: '', final, tag: 'DONE' };
	appendFileSync(join(dir, 'reports', `${sessionId}.jsonl`), JSON.stringify(record) + '\n');
}
/** Its client is gone: hcom's `stopped` event by the user, with a saved conversation to bring back. */
function stopped(sessionId: string, name: string, id: number) {
	const event = { data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot: { name, session_id: sessionId, tool: 'claude', directory: join(dir, 'workspaces', name) } }, id, instance: name, ts: now(), type: 'life' };
	appendFileSync(join(dir, 'hcom-events.jsonl'), JSON.stringify(event) + '\n');
	writeFileSync(join(dir, 'transcripts', `${sessionId}.jsonl`), JSON.stringify({ kind: 'user', time: now(), text: '開始' }) + '\n');
}

function bound(sessionId: string, name: string): HelperController {
	const workspace = join(dir, 'workspaces', name);
	return { hcom_name: name, client: 'claude', session_id: sessionId, workspace, questions_path: join(workspace, '.lat', `questions-${name}.md`), herdr_workspace: 'ws', herdr_tab: 'tab-1', herdr_pane: 'pane-1', notification_pending: false, error: null, questions: [] };
}

beforeAll(async () => {
	await new Promise<void>((resolve) => herdr.listen(join(dir, 'herdr.sock'), resolve));
	for (const name of ['reports', 'home', 'herdr-config', 'herdr-state', 'transcripts', 'peer-state', 'processes']) mkdirSync(join(dir, name));
	// The delivered one is still bound, and hcom runs it; the two others have ended.
	writeFileSync(join(dir, 'helper.json'), JSON.stringify({ output: { controllers: [bound('session-done', 'vera')] } }));
	writeFileSync(join(dir, 'hcom-running.json'), JSON.stringify([{ name: 'vera', session_id: 'session-done' }]));
	controller('session-close', 'luna');
	stopped('session-close', 'luna', 1);
	controller('session-switch', 'nova');
	stopped('session-switch', 'nova', 2);
	controller('session-done', 'vera', true);
	for (const [index, name] of ['switching', 'resuming', 'starting', 'racing', 'left'].entries()) {
		controller(`session-${name}`, name);
		stopped(`session-${name}`, name, 10 + index);
	}
	Object.assign(process.env, {
		HOME: join(dir, 'home'),
		LAT_BOARD_STATE_DIR: stateDir,
		LAT_BOARD_PEER_STATE_DIR: peerDir,
		LAT_REPORTS_DIR: join(dir, 'reports'),
		LAT_USAGE_DIR: join(dir, 'usage'),
		LAT_BOARD_CONFIG_DIR: join(dir, 'board-config'),
		LAT_HCOM_PAUSED_DIR: join(dir, 'hcom-paused'),
		LAT_BOARD_ASKS_DIR: join(dir, 'board-asks'),
		LAT_BOARD_PROCESSES_DIR: join(dir, 'processes'),
		LAT_BOARD_HELPER_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-helper.mjs'), dir]),
		LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-hcom.mjs'), dir]),
		LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-inject.mjs'), dir]),
		LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-herdr.mjs'), dir]),
		LAT_BOARD_CSWAP_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-cswap.mjs'), dir]),
		LAT_BOARD_PD_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-pd.mjs'), dir]),
		LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2',
		LAT_BOARD_UNPAUSE_WAIT_SECONDS: '2',
		HERDR_PANE_ID: 'wA:p-board',
		LAT_BOARD_PROPOSALS_DIR: join(dir, 'task-proposals'),
		LAT_BOARD_PROPOSAL_SOCKET: join(dir, 'task-proposal.sock'),
		LAT_BOARD_PROPOSAL_ACCEPTOR_COMMAND: JSON.stringify([uvPython(), PROPOSAL_ACCEPTOR]),
		LAT_BOARD_CPA_URL: '',
		HERDR_PLUGIN_CONFIG_DIR: join(dir, 'herdr-config'),
		HERDR_PLUGIN_STATE_DIR: join(dir, 'herdr-state'),
		HERDR_SOCKET_PATH: join(dir, 'herdr.sock')
	});
	// Past the retention: a board drops such lines from its own log, never from the other's.
	const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
	appendSent(peerDir, message('m-old', 'session-x', old));
	delete (globalThis as { [KEY]?: Board })[KEY];
	board = (await import('../../src/lib/server/board.ts')).getBoard();
});

afterAll(async () => {
	// A read still under way, as after the last test's change to the other log, would open this log
	// during the next test file.
	board?.close();
	await board?.refresh();
	herdr.close();
	delete (globalThis as { [KEY]?: Board })[KEY];
	for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
	Object.assign(process.env, env);
	rmSync(dir, { recursive: true, force: true });
});

function message(id: string, controllerId: string, time: string): SentMessage {
	return { id, kind: 'message', time, controllerId, hcomName: 'vera', text: '繼續', ok: true, error: null };
}

async function read() {
	const snapshot = await board.refresh();
	const controllers = [...snapshot.controllers, ...snapshot.offRoster];
	return {
		cards: controllers.map((entry) => entry.id),
		status: (id: string) => controllers.find((entry) => entry.id === id)?.status,
		closed: snapshot.closed.agents.map((agent) => agent.id),
		launching: snapshot.launching.map((card) => card.id)
	};
}

test('before the other board does anything, both ended controllers are cards and closed rows', async () => {
	const seen = await read();
	expect(seen.cards).toEqual(expect.arrayContaining(['session-close', 'session-switch']));
	expect(seen.closed).toEqual(expect.arrayContaining(['session-close', 'session-switch']));
	expect(seen.status('session-done')).toBe('delivered');
});

test('a controller the other board closed is no card here', async () => {
	const close: AgentAction = { id: 'c1', kind: 'agent-action', action: 'close', time: now(), agentId: 'session-close', name: 'luna', route: 'hcom', pane: null, text: null, ok: true, error: null, controllerClosed: true };
	appendSent(peerDir, close);
	const seen = await read();
	expect(seen.cards).not.toContain('session-close');
	expect(seen.cards).toContain('session-switch');
});

test('one the other board is switching is not listed as closed until that switch is over', async () => {
	const switching: SentSwitch = { id: 's1', kind: 'switch', time: now(), controllerId: 'session-switch', hcomName: 'nova', client: 'claude', from: null, to: { model: 'claude-opus-5-5', effort: null }, route: 'restart', state: 'stopping', error: null, pane: 'pane-2' };
	appendSent(peerDir, switching);
	expect((await read()).closed).not.toContain('session-switch');
	appendSent(peerDir, { kind: 'switch-step', switchId: 's1', state: 'abandoned', time: now() });
	expect((await read()).closed).toContain('session-switch');
});

test('a controller the other board is starting has a starting card here', async () => {
	const launch: SentLaunch = { id: 'l1', kind: 'launch', time: now(), client: 'claude', folder: dir, scope: dir, text: '', gitInit: false, herdrWorkspace: 'ws', herdrWorkspaceLabel: 'ws', workspaceCreated: false, hcomName: 'mira', earlierSessions: [], outcome: 'started', error: null };
	appendSent(peerDir, launch);
	expect((await read()).launching).toEqual(['l1']);
});

test('a delivered controller the other board just sent to is at work', async () => {
	appendSent(peerDir, message('m1', 'session-done', now()));
	expect((await read()).status('session-done')).toBe('working');
});

test("nothing is written to the other board's folder, and its records stay out of this board's log", async () => {
	const before = readFileSync(peerLog, 'utf8');
	await read();
	expect(readFileSync(peerLog, 'utf8')).toBe(before);
	expect(before).toContain('m-old');
	expect(readdirSync(peerDir)).toEqual(['sent-log.jsonl']);
	let own = '';
	try {
		own = readFileSync(join(stateDir, 'sent-log.jsonl'), 'utf8');
	} catch {
		// Nothing logged by this board at all.
	}
	expect(own).not.toMatch(/"c1"|"s1"|"l1"|"m1"/);
});

test("what the other board writes is read in without anyone asking", async () => {
	const close: AgentAction = { id: 'c2', kind: 'agent-action', action: 'close', time: now(), agentId: 'session-watched', name: 'iris', route: 'hcom', pane: null, text: null, ok: true, error: null, controllerClosed: true };
	await read();
	appendSent(peerDir, close);
	// Well inside the board's fallback re-read, so only the watch of the other log can bring it.
	const until = Date.now() + 3_000;
	while (!(await board.sources()).userClosedControllers?.has('session-watched')) {
		if (Date.now() > until) throw new Error('the other log was not watched');
		await Bun.sleep(50);
	}
});

test("when the other board's log cannot be read, what was last read still counts", async () => {
	renameSync(peerLog, `${peerLog}.kept`);
	mkdirSync(peerLog);
	try {
		expect((await read()).cards).not.toContain('session-close');
	} finally {
		rmSync(peerLog, { recursive: true });
		renameSync(`${peerLog}.kept`, peerLog);
	}
});

test('the other board is read only when a different, absolute folder is named', () => {
	const base = { HOME: dir, LAT_BOARD_STATE_DIR: stateDir };
	expect(loadConfig(base).peerStateDir).toBeNull();
	expect(loadConfig({ ...base, LAT_BOARD_PEER_STATE_DIR: '' }).peerStateDir).toBeNull();
	expect(loadConfig({ ...base, LAT_BOARD_PEER_STATE_DIR: 'peer-state' }).peerStateDir).toBeNull();
	expect(loadConfig({ ...base, LAT_BOARD_PEER_STATE_DIR: `${stateDir}/` }).peerStateDir).toBeNull();
	expect(loadConfig({ ...base, LAT_BOARD_PEER_STATE_DIR: peerDir }).peerStateDir).toBe(peerDir);
});

/** Wake, switch and 接回 of one session, as their routes call them; why each was refused. */
async function refusals(sessionId: string) {
	const request = { controllerId: sessionId, model: null, effort: null };
	const chosen = { model: 'claude-opus-5-5', effort: null };
	const results = [
		await wakeController(board, { ...request, text: '繼續' }),
		await switchModel(board, { ...request, ...chosen }),
		await switchAgentModel(board, sessionId, chosen),
		await resumeClosed(board, sessionId, { text: '', model: null, effort: null })
	];
	return results.map((result) => result.body.reason ?? '');
}
/** The clients hcom was asked to start or stop. */
function hcomRuns(sessionId: string): string[] {
	try {
		return readFileSync(join(dir, 'hcom-calls.jsonl'), 'utf8').split('\n').filter((line) => line.includes(sessionId));
	} catch {
		return [];
	}
}
const openSwitchOf = (sessionId: string, time: string): SentSwitch => ({ id: `switch-${sessionId}-${time}`, kind: 'switch', time, controllerId: sessionId, hcomName: sessionId.slice(8), client: 'claude', from: null, to: { model: 'claude-opus-5-5', effort: null }, route: 'restart', state: 'stopping', error: null, pane: 'pane-9' });
const openWakeOf = (sessionId: string, time: string): SentWake => ({ id: `wake-${sessionId}-${time}`, kind: 'wake', time, controllerId: sessionId, hcomName: sessionId.slice(8), text: '', route: 'resume', herdrWorkspace: 'ws', herdrWorkspaceLabel: 'ws', workspaceCreated: false, resumedName: null, pane: null, extraArgs: [], switchId: null, outcome: 'pending', error: null });
const startingOf = (hcomName: string, time: string): SentLaunch => ({ id: `launch-${hcomName}-${time}`, kind: 'launch', time, client: 'claude', folder: dir, scope: dir, text: '', gitInit: false, herdrWorkspace: 'ws', herdrWorkspaceLabel: 'ws', workspaceCreated: false, hcomName, earlierSessions: [], outcome: 'started', error: null });

test.each([
	['switching', (time: string) => openSwitchOf('session-switching', time), '另一個看板正在切換它的模型或權限'],
	['resuming', (time: string) => openWakeOf('session-resuming', time), '另一個看板正在喚醒它'],
	['starting', (time: string) => startingOf('starting', time), '另一個看板正在啟動它']
])('what the other board is %s cannot be woken, switched, brought back or restarted here', async (name, record, words) => {
	await read();
	appendSent(peerDir, record(now()));
	const before = readFileSync(peerLog, 'utf8');
	const reasons = await refusals(`session-${name}`);
	// An agent Herdr does not list has no HCOM name to match a launch by, and is refused as gone.
	if (name === 'starting') reasons.splice(2, 1);
	for (const reason of reasons) expect(reason).toContain(words);
	expect(hcomRuns(`session-${name}`)).toEqual([]);
	expect(readFileSync(peerLog, 'utf8')).toBe(before);
});

test('a listed agent the other board is switching or starting is not switched or restarted here', async () => {
	const agent = { agent: 'claude', agent_session: { kind: 'id', value: 'session-listed' }, agent_status: 'idle', cwd: dir, pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA' };
	writeFileSync(join(dir, 'herdr.json'), JSON.stringify({ agents: [agent], workspaces: [{ workspace_id: 'wA', number: 1, label: 'A' }], panes: [], tabs: [] }));
	try {
		await read();
		const logged = openSwitchOf('session-listed', now());
		appendSent(peerDir, logged);
		expect((await relinkAgent(board, 'session-listed')).body.reason).toContain('另一個看板正在切換它的模型或權限');
		expect(hcomRuns('session-listed')).toEqual([]);
		// Given up there; then only its launch, under the name hcom lists, is under way.
		appendSent(peerDir, { kind: 'switch-step', switchId: logged.id, state: 'abandoned', time: now() });
		const running = readFileSync(join(dir, 'hcom-running.json'), 'utf8');
		writeFileSync(join(dir, 'hcom-running.json'), JSON.stringify([...JSON.parse(running), { name: 'fresh', session_id: 'session-listed', launch_context: { pane_id: 'wA:p1' } }]));
		try {
			appendSent(peerDir, startingOf('fresh', now()));
			await read();
			const chosen = { model: 'claude-opus-5-5', effort: null };
			expect((await switchAgentModel(board, 'session-listed', chosen)).body.reason).toContain('另一個看板正在啟動它');
			expect((await relinkAgent(board, 'session-listed')).body.reason).toContain('另一個看板正在啟動它');
		} finally {
			writeFileSync(join(dir, 'hcom-running.json'), running);
		}
	} finally {
		rmSync(join(dir, 'herdr.json'));
	}
});

test('a record the other board left open past the launch wait holds nothing up', async () => {
	const old = new Date(Date.now() - 10 * 60_000).toISOString();
	appendSent(peerDir, openSwitchOf('session-left', old));
	appendSent(peerDir, openWakeOf('session-left', old));
	appendSent(peerDir, startingOf('left', old));
	expect((await read()).closed).toContain('session-left');
	const woken = await wakeController(board, { controllerId: 'session-left', text: '繼續', model: null, effort: null });
	expect(woken.body.reason ?? '').not.toContain('另一個看板');
	expect(hcomRuns('session-left')).toHaveLength(1);
});

test('what the other board starts while a wake is being checked here still stops it', async () => {
	await read();
	// Holds the wake's look at hcom's list, after its first look at the other board.
	writeFileSync(join(dir, 'hcom.json'), JSON.stringify({ listDelayMs: 700 }));
	try {
		const woken = wakeController(board, { controllerId: 'session-racing', text: '繼續', model: null, effort: null });
		await Bun.sleep(250);
		appendSent(peerDir, openSwitchOf('session-racing', now()));
		expect((await woken).body.reason).toContain('另一個看板正在切換它的模型或權限');
		expect(hcomRuns('session-racing')).toEqual([]);
	} finally {
		rmSync(join(dir, 'hcom.json'));
	}
});

/** An agent Herdr runs in a process with no hcom hooks, so it can be restarted, and hcom's plan
 *  that brings it back. The process is a real child of this test, for the board to read /proc. */
function hookless(sessionId: string) {
	const child = spawn('sleep', ['60'], { env: { PATH: process.env.PATH ?? '' }, stdio: 'ignore' });
	const agent = { agent: 'claude', agent_session: { kind: 'id', value: sessionId }, agent_status: 'idle', cwd: dir, pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA' };
	const running = { pane_id: 'wA:p1', shell_pid: 4242, foreground_process_group_id: child.pid, foreground_processes: [{ pid: child.pid, name: 'claude', argv: ['claude', '--resume', sessionId] }] };
	const herdr = { agents: [agent], workspaces: [{ workspace_id: 'wA', number: 1, label: 'A' }], panes: [{ pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA', cwd: dir }], tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: 'a' }], screens: { 'wA:p1': ['╭\n' + '─'.repeat(40) + '\n❯ \n' + '─'.repeat(40) + '\n  ⏵⏵ auto mode on (shift+tab to cycle)'] } };
	const write = (fields: object) => writeFileSync(join(dir, 'herdr.json'), JSON.stringify({ ...herdr, ...fields }));
	// `/exit` leaves the client in the foreground until `exit` is called.
	write({ processes: { 'wA:p1': running }, exitOnPrompt: { 'wA:p1': { foreground: running.foreground_processes } } });
	writeFileSync(join(dir, 'transcripts', `${sessionId}.jsonl`), JSON.stringify({ kind: 'user', time: now(), text: 'hi' }) + '\n');
	writeFileSync(join(dir, 'launch-args.json'), JSON.stringify({ [sessionId]: [] }));
	writeFileSync(join(dir, 'hcom.json'), JSON.stringify({ holdTerminal: true, agents: [], names: ['modi'] }));
	return {
		exit: () => write({ processes: { 'wA:p1': { ...running, foreground_process_group_id: 4243, foreground_processes: [{ pid: 4243, name: 'bash', argv: ['-bash'] }] } } }),
		cleanup() {
			child.kill();
			for (const file of ['herdr.json', 'hcom.json', 'launch-args.json']) rmSync(join(dir, file), { force: true });
		}
	};
}
const typedExit = (times: number) => () => {
	try {
		return readFileSync(join(dir, 'herdr-calls.jsonl'), 'utf8').split('\n').filter((line) => line.includes('/exit')).length >= times;
	} catch {
		return false;
	}
};
async function until(done: () => boolean) {
	for (let tries = 0; !done(); tries++) {
		if (tries > 100) throw new Error('timed out');
		await Bun.sleep(50);
	}
}
/** What the other board would be told of a session by this board's log. */
const toldThere = (sessionId: string) => peerBusyReason(readPeerLines(stateDir), sessionId, null, Date.now(), 180_000);

test('a restart is announced in the log while it runs, and stops short of `hcom r` when the other board has begun', async () => {
	const agent = hookless('session-restart');
	try {
		await read();
		const restart = relinkAgent(board, 'session-restart');
		await until(typedExit(1));
		expect(toldThere('session-restart')).toContain('另一個看板正在重新啟動它');
		// Only now does the other board wake it.
		appendSent(peerDir, openWakeOf('session-restart', now()));
		agent.exit();
		const reason = (await restart).body.reason ?? '';
		expect(reason).toContain('另一個看板正在喚醒它');
		expect(reason).toContain('hcom r session-restart');
		expect(hcomRuns('session-restart')).toEqual([]);
		expect(toldThere('session-restart')).toBeNull();
	} finally {
		agent.cleanup();
	}
});

test.each([
	['handback', (host: AgentHost, id: string) => host.resumeController(id, 'claude', 'wA', 'go').then((result) => result.reason ?? '')],
	['fix-round', (host: AgentHost, id: string) => host.resume(id, 'claude', 'wA', 'go').then((reason) => reason ?? '')]
])("an event task's or a task agent's resume (%s) is held by the other board's action, and announced here", async (name, call) => {
	const host = boardAgentHost(loadConfig(), () => board);
	appendSent(peerDir, openWakeOf(`session-held-${name}`, now()));
	expect(await call(host, `session-held-${name}`)).toContain('另一個看板正在喚醒它');
	expect(hcomRuns(`session-held-${name}`)).toEqual([]);
	await call(host, `session-free-${name}`);
	expect(hcomRuns(`session-free-${name}`)).toHaveLength(1);
	const marks = readPeerLines(stateDir).filter((line) => line.kind === 'restart-mark' && line.sessionId === `session-free-${name}`);
	expect(marks.map((mark) => mark.kind === 'restart-mark' && !!mark.done)).toEqual([false, true]);
});

test("neither automation resume dispatches agy while the peer has an overdue launch", async () => {
	const sessionId = 'db78c155-8675-4017-8e95-74fab2332169';
	const host = boardAgentHost(loadConfig(), () => board);
	agySaid(dir, sessionId, { mode: 'accept-edits' });
	appendSent(peerDir, {
		kind: 'agy-plan', id: 'overdue-automation', sessionId, time: new Date(Date.now() - 10 * 60_000).toISOString(),
		mode: 'accept-edits', skip: false, sandbox: false, settings: false
	});
	expect(await host.resume(sessionId, 'agy', 'wA', '請修正')).toContain('前一次接回');
	expect((await host.resumeController(sessionId, 'agy', 'wA', '接手')).reason).toContain('前一次接回');
	expect(hcomRuns(sessionId).filter((line) => !line.includes('"events"'))).toEqual([]);
});

test("a task agent's fix round brings an agy back by the same check as a wake: its old process gone first, its mode kept, the message last (#1096)", async () => {
	const sessionId = '0d3f7a52-6b1c-4c8e-9a47-51e2f8b6c930';
	const host = boardAgentHost(loadConfig(), () => board);
	writeFileSync(join(dir, 'transcripts', `${sessionId}.jsonl`), JSON.stringify({ kind: 'user', time: now(), text: '開始' }) + '\n');
	expect(await host.resume(sessionId, 'agy', 'wA', '請修正')).toContain('讀不到這段對話最後的權限模式');
	expect(hcomRuns(sessionId).filter((line) => !line.includes('"events"'))).toEqual([]);

	agySaid(dir, sessionId, { mode: 'accept-edits' });
	writeFileSync(join(dir, 'herdr.json'), JSON.stringify({ agents: [], panes: [], tabs: [], workspaces: [{ workspace_id: 'wA', number: 1, label: 'A' }] }));
	writeFileSync(join(dir, 'hcom.json'), JSON.stringify({ agents: [], agyClient: {}, resumed: { name: 'fixer', session_id: sessionId, status: 'listening', launch_context: { pane_id: 'wA:p-fixer' } } }));
	// The one just closed takes a moment to end.
	const lock = join(dir, 'presence', `${sessionId}.lock`);
	mkdirSync(join(dir, 'presence'), { recursive: true });
	const old = spawn(NODE, ['-e', `require('node:fs').openSync(${JSON.stringify(lock)}, 'a'); setTimeout(() => {}, 1500)`], { argv0: 'agy', stdio: 'ignore' });
	const link = join(dir, 'processes', String(old.pid));
	symlinkSync(`/proc/${old.pid}`, link);
	let ended = false;
	old.on('exit', () => (ended = true));
	try {
		expect(await host.resume(sessionId, 'agy', 'wA', '請修正')).toBeNull();
		expect(ended).toBe(true);
		const [run] = hcomRuns(sessionId).filter((line) => !line.includes('"events"'));
		expect(run).toContain('"--mode","accept-edits"');
		expect(run).not.toContain('請修正');
		expect(readFileSync(join(dir, 'inject-typed.jsonl'), 'utf8')).toContain('請修正');
	} finally {
		for (const file of ['herdr.json', 'hcom.json', 'hcom-added.json']) rmSync(join(dir, file), { force: true });
	}
});

test("a fix round's agy: input that ran out of time is not sent again nor a failure; one never seen to start fails the round, unsent (#1096)", async () => {
	const host = boardAgentHost({ ...loadConfig(), injectTimeoutMs: 500, launchWaitMs: 2_000 }, () => ({ ...board, config: { ...board.config, injectTimeoutMs: 500, launchWaitMs: 2_000 } }));
	const typedLines = () => readFileSync(join(dir, 'inject-typed.jsonl'), 'utf8').split('\n').filter((line) => line.includes('逾時的修正'));
	const herdr = () => writeFileSync(join(dir, 'herdr.json'), JSON.stringify({ agents: [], panes: [], tabs: [], workspaces: [{ workspace_id: 'wA', number: 1, label: 'A' }] }));
	try {
		const slow = '1c6e2f0b-7d4a-4b39-8a15-90c3d7e5b241';
		agySaid(dir, slow);
		herdr();
		writeFileSync(join(dir, 'inject.json'), JSON.stringify({ slow: { sleepMs: 1_500 } }));
		writeFileSync(join(dir, 'hcom.json'), JSON.stringify({ agents: [], agyClient: {}, resumed: { name: 'slow', session_id: slow, status: 'listening', launch_context: { pane_id: 'wA:p-slow' } } }));
		expect(await host.resume(slow, 'agy', 'wA', '逾時的修正')).toBeNull();
		expect(typedLines()).toHaveLength(1);

		const absent = '2d7f3a1c-8e5b-4c4a-9b26-a1d4e8f6c352';
		agySaid(dir, absent);
		rmSync(join(dir, 'hcom-added.json'), { force: true });
		herdr();
		writeFileSync(join(dir, 'hcom.json'), JSON.stringify({ agents: [], exit: 2 }));
		expect(await host.resume(absent, 'agy', 'wA', '逾時的修正')).toContain('無法確認 agy 是否已啟動');
		expect(typedLines()).toHaveLength(1);
	} finally {
		for (const file of ['herdr.json', 'hcom.json', 'hcom-added.json', 'inject.json']) rmSync(join(dir, file), { force: true });
	}
}, 15_000);

test("an event task's message waits for the check of an agy a board resumed, and goes to one no board did (#1096)", async () => {
	const host = boardAgentHost(loadConfig(), () => board);
	const unchecked = '3e8a4b2d-9f6c-4d5b-8c37-b2e5f9a7d463';
	appendSent(peerDir, { kind: 'agy-plan', id: 'plan-1', time: now(), sessionId: unchecked, mode: 'plan', skip: false, sandbox: false, settings: false });
	expect(await host.message('slow', '接手', unchecked)).toMatchObject({ ok: false, unsure: false, reason: expect.stringContaining('無法確認它接回後的權限模式') });
	appendSent(peerDir, { kind: 'agy-plan-end', id: 'plan-1', time: now(), sessionId: unchecked, by: 'user' });
	expect(((await host.message('slow', '接手', unchecked)) as { reason?: string }).reason ?? '').not.toContain('權限模式');
}, 15_000);

test('an event task brings its controller back in the permission mode it had, not the one it was launched with', async () => {
	const sessionId = 'session-narrowed';
	const event = { data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot: { name: 'narrowed', session_id: sessionId, tool: 'claude', launch_args: JSON.stringify(['--dangerously-skip-permissions']) } }, id: 90, instance: 'narrowed', ts: now(), type: 'life' };
	appendFileSync(join(dir, 'hcom-events.jsonl'), JSON.stringify(event) + '\n');
	writeFileSync(join(dir, 'transcripts', `${sessionId}.jsonl`), JSON.stringify({ kind: 'user', time: now(), text: '開始' }) + '\n');
	writeFileSync(join(dir, 'transcripts', `${sessionId}.permission.json`), JSON.stringify({ mode: 'default' }));
	await boardAgentHost(loadConfig(), () => board).resumeController(sessionId, 'claude', 'wA', 'go');
	const resumes = hcomRuns(sessionId).filter((line) => !line.includes('"events"'));
	expect(resumes).toHaveLength(1);
	expect(resumes[0]).toContain('disableBypassPermissionsMode');
	expect(resumes[0]).toMatch(/"--permission-mode","default"/);
});

test("the other board's resume is waited on until its message arrives or is lost", () => {
	const time = now();
	const wake = { kind: 'wake', time, controllerId: 's', hcomName: 'luna', text: 'go', route: 'resume', messageClient: 'claude', pane: null, switchId: null, outcome: 'pending', error: null };
	const lines = [
		{ ...wake, id: 'open' },
		{ ...wake, id: 'told' },
		{ kind: 'resume-message', wakeId: 'told', result: 'delivered', time },
		{ ...wake, id: 'lost' },
		{ kind: 'resume-closed', wakeId: 'lost', result: 'failed', time },
		// A failed send reached nobody.
		{ ...message('unsent', 's', time), ok: false }
	] as Line[];
	expect(peerSends(lines, Date.parse(time), 60_000).map((send) => [send.id, send.arrived])).toEqual([['open', null], ['told', true], ['lost', false]]);
});
