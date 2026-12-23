// Two boards on one host read each other's action records (LAT_BOARD_PEER_STATE_DIR): what the other
// board closed, is switching, started or sent counts on this board's cards and 已關閉 list, and
// nothing is written to its folder. The board runs in this process against fake commands and
// temporary folders; the other board is its sent log, written as the board writes its own.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAction } from '../../src/lib/board/agent-actions.ts';
import type { SentLaunch } from '../../src/lib/board/launch.ts';
import type { SentMessage } from '../../src/lib/board/messages.ts';
import type { SentSwitch } from '../../src/lib/board/models.ts';
import type { HelperController } from '../../src/lib/board/types.ts';
import type { Board } from '../../src/lib/server/board.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import { peerSends } from '../../src/lib/server/peer-records.ts';
import { appendSent, type Line } from '../../src/lib/server/sent-log.ts';
import { answerHerdrList, PROPOSAL_ACCEPTOR, uvPython } from '../harness.ts';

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
	for (const name of ['reports', 'home', 'herdr-config', 'herdr-state', 'transcripts', 'peer-state']) mkdirSync(join(dir, name));
	// The delivered one is still bound, and hcom runs it; the two others have ended.
	writeFileSync(join(dir, 'helper.json'), JSON.stringify({ output: { controllers: [bound('session-done', 'vera')] } }));
	writeFileSync(join(dir, 'hcom-running.json'), JSON.stringify([{ name: 'vera', session_id: 'session-done' }]));
	controller('session-close', 'luna');
	stopped('session-close', 'luna', 1);
	controller('session-switch', 'nova');
	stopped('session-switch', 'nova', 2);
	controller('session-done', 'vera', true);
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
		LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-herdr.mjs'), dir]),
		LAT_BOARD_CSWAP_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-cswap.mjs'), dir]),
		LAT_BOARD_PD_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-pd.mjs'), dir]),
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
