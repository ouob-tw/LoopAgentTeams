// An agent closing itself through the board (#1021): the closed-when-done skill's own close-self.py,
// run beneath a stand-in client, asks the built board on its local socket; the board verifies the
// sender, answers, and closes that sender alone a moment later. hcom and Herdr are fakes, for the
// board and for the script's own fallback (a `herdr` first on its PATH that logs what it is asked).
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { away, ctrlRunning, hcomCalls, pauseRecord, resumeTask, seenInHerdr } from '../event-away-fixture.ts';
import { call, cleanupEventBoard, eventually, setup } from '../event-task-fixture.ts';
import { jsonLines, logged, sleep, until, uvPython, type Fixture } from '../harness.ts';
import { writeSession } from '../lat-session.ts';
import { decrypt, deviceKeys } from '../push-keys.ts';
import { clientBinary, listed, runAsAgent, withAgents, type AgentDouble } from '../task-proposal-fixture.ts';

const SCRIPT = join(import.meta.dir, '../../../skills/local/closed-when-done/scripts/close-self.py');
const BOARD_PANE = 'wA:p-board';

const received: Buffer[] = [];
const service = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	async fetch(request) {
		received.push(Buffer.from(await request.arrayBuffer()));
		return new Response(null, { status: 201 });
	}
});
const ORIGIN = `http://127.0.0.1:${service.port}`;

let fixture: Fixture | undefined;
beforeEach(() => void received.splice(0));
afterEach(async () => {
	await cleanupEventBoard();
	await fixture?.cleanup();
	fixture = undefined;
});
afterAll(() => service.stop(true));

const paneOf = (agent: AgentDouble) => `wA:p-${agent.name}`;
const inPane = (agent: AgentDouble, pane = paneOf(agent)) => listed(agent, { launch_context: { process_id: agent.processId, pane_id: pane } });

/** Agents running in panes of one workspace, as hcom and Herdr list them. */
function running(board: Fixture, agents: AgentDouble[], { panes = {}, hcom = {} }: { panes?: Record<string, string>; hcom?: object } = {}) {
	const pane = (agent: AgentDouble) => panes[agent.name] ?? paneOf(agent);
	writeFileSync(
		join(board.dir, 'herdr.json'),
		JSON.stringify({
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: ['shell', ...agents.map((agent) => agent.name)].map((name) => ({ tab_id: `wA:t-${name}`, workspace_id: 'wA', label: name })),
			panes: [{ pane_id: 'wA:p-shell', tab_id: 'wA:t-shell', workspace_id: 'wA', cwd: board.dir }, ...agents.map((agent) => ({ pane_id: pane(agent), tab_id: `wA:t-${agent.name}`, workspace_id: 'wA', cwd: agent.folder }))],
			agents: agents.map((agent) => ({ agent: agent.client, agent_status: 'working', cwd: agent.folder, pane_id: pane(agent), tab_id: `wA:t-${agent.name}`, workspace_id: 'wA', agent_session: { value: `session-${agent.name}` } }))
		})
	);
	board.setHcom({ agents: agents.map((agent) => inPane(agent, pane(agent))), ...hcom });
}

/** close-self.py run by this agent; its `herdr` is a fake that answers for one pane alone in its tab. */
async function closeSelf(board: Fixture, agent: AgentDouble | null, options: { env?: Record<string, string>; under?: string[] } = {}) {
	const bin = join(board.dir, 'script-bin');
	const log = join(board.dir, 'script-herdr.log');
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, 'herdr'),
		`#!/bin/sh\necho "$*" >> '${log}'\ncase "$1 $2" in\n"pane get") echo '{"result":{"pane":{"tab_id":"wA:t9"}}}';;\n"tab get") echo '{"result":{"tab":{"pane_count":1}}}';;\nesac\n`
	);
	chmodSync(join(bin, 'herdr'), 0o755);
	const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
	const before = calls().length;
	const result = await runAsAgent(board, agent, [...(options.under ?? []), uvPython(), SCRIPT], { env: { PATH: `${bin}:${process.env.PATH}`, HERDR_PANE_ID: 'wA:p9', ...options.env } });
	return { code: result.code, text: result.stdout.trim(), herdr: calls().slice(before) };
}

const kills = (board: Fixture) => hcomCalls(board).filter((entry) => entry.args[0] === 'kill').map((entry) => entry.args[1]);
const closes = (board: Fixture) => (jsonLines(join(board.dir, 'board-state/sent-log.jsonl')) as { action?: string; ok?: boolean }[]).filter((entry) => entry.action === 'close').map((entry) => entry.ok);
const closed = (board: Fixture, agent: AgentDouble) => until(() => logged(board.serverOutput(), 'self_close_done').some((line) => line.agent === `grp-${agent.name}`), 10_000, `${agent.name} to be closed`);

async function start(names: { name: string; client: 'claude' | 'codex' }[], env: Record<string, string> = {}) {
	const { board, agents } = await withAgents(names, { env: { HERDR_PANE_ID: BOARD_PANE, LAT_BOARD_SELF_CLOSE_SECONDS: '0.2', LAT_BOARD_PUSH_TEST_ORIGIN: ORIGIN, LAT_BOARD_URL: 'https://board.example.test', ...env } }, (started) => (fixture = started));
	return { board, agents, cookie: await board.login('phone') };
}

test('controllers at work, delivered, and delivered with no LAT binding left, and a plain agent close themselves: the controllers leave the roster, the plain agent is on 已關閉 and can be brought back', async () => {
	const { board, agents, cookie } = await start([
		{ name: 'busy', client: 'claude' },
		{ name: 'done', client: 'claude' },
		{ name: 'loose', client: 'codex' },
		{ name: 'luna', client: 'codex' }
	]);
	const [busy, done, loose, luna] = agents;
	running(board, agents);
	writeSession(board, { sessionId: 'session-busy', workspace: busy.folder, agent: 'busy' });
	const bound = (agent: AgentDouble, extra: object = {}) => board.bound(agent.name, `grp-${agent.name}`, { session_id: `session-${agent.name}`, client: agent.client, workspace: agent.folder, ...extra });
	board.list([bound(busy), bound(done, { session_status: 'inactive' })]);
	for (const agent of [busy, done, loose]) board.report(`session-${agent.name}`, { tag: 'DONE', summary: '做完了', hcom_name: `grp-${agent.name}`, client: agent.client, workspace: agent.folder });
	const roster = async () => (await board.refresh(cookie)).controllers.map((controller) => controller.id).sort();
	expect(await roster()).toEqual(['session-busy', 'session-done', 'session-loose']);
	mkdirSync(join(board.dir, 'transcripts'), { recursive: true });
	appendFileSync(join(board.dir, 'transcripts', 'session-luna.jsonl'), JSON.stringify({ kind: 'user', text: 'hi', time: new Date().toISOString() }) + '\n');

	for (const agent of agents) {
		const asked = await closeSelf(board, agent);
		expect(asked).toMatchObject({ code: 0, herdr: [] });
		expect(asked.text).toContain('看板');
		await closed(board, agent);
		expect(kills(board).at(-1)).toBe(`grp-${agent.name}`);
	}
	expect(kills(board)).toHaveLength(4);
	expect(await roster()).toEqual([]);
	expect(closes(board)).toEqual([true, true, true, true]);
	expect(received).toHaveLength(0);

	const after = await eventually(async () => {
		const snapshot = await board.refresh(cookie);
		return snapshot.closed.agents.some((agent) => agent.id === 'session-luna') && snapshot;
	}, 'luna on 已關閉');
	expect(after.agents).toEqual([]);
	board.setHcom({ agents: [], resumed: inPane(luna, 'wA:p-back') });
	const back = await board.fetch('/api/agents/closed/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 'session-luna' }), cookie });
	expect((await back.json()).reason).toBeNull();
}, 60_000);

test('only the sender itself: one not verified, one in another agent\'s identity and one the board cannot close are refused, and nothing is closed, by the board or by Herdr', async () => {
	const { board, agents } = await start([
		{ name: 'luna', client: 'claude' },
		{ name: 'orin', client: 'codex' },
		{ name: 'gone', client: 'claude' }
	]);
	const [luna, orin, gone] = agents;
	// orin is where the board itself runs; gone is on hcom's list but not in Herdr.
	running(board, [luna, orin], { panes: { orin: BOARD_PANE }, hcom: { agents: [inPane(luna), inPane(orin, BOARD_PANE), inPane(gone)] } });
	const refused = async (agent: AgentDouble, why: string, options: Parameters<typeof closeSelf>[2] = {}) => {
		const asked = await closeSelf(board, agent, options);
		expect(asked).toMatchObject({ code: 1, herdr: [] });
		expect(asked.text).toContain('沒有關閉');
		expect(asked.text).toContain(why);
	};
	await refused({ ...luna, processId: 'someone-else' }, 'HCOM 名稱對不上');
	// A client started inside luna's: it has luna's HCOM identity, but a conversation of its own.
	await refused(luna, '另一段對話', { under: ['/usr/bin/env', 'PROPOSAL_HAND_DOWN=CLAUDE_CODE_SESSION_ID=session-child', clientBinary(board, 'claude')] });
	// An agent of another kind started inside luna's, with an HCOM identity of its own.
	await refused(luna, '另一個 Agent', { under: ['/usr/bin/env', 'HCOM_INSTANCE_NAME=agyo', 'HCOM_PROCESS_ID=process-agyo'] });
	// An Agy started there without hcom: nothing but its process tells it from luna.
	const agy = join(board.dir, 'agent-bin/agy');
	writeFileSync(agy, '#!/bin/sh\n"$@"\n');
	chmodSync(agy, 0o755);
	await refused(luna, 'Agy', { under: [agy] });
	await refused(orin, '看板自己所在');
	await refused(gone, 'Herdr');
	await sleep(500);
	expect(kills(board)).toEqual([]);
	expect(closes(board)).toEqual([]);

	// No Claude or Codex above it: the board does not support it, so Herdr closes its pane as before.
	const other = await closeSelf(board, null);
	expect(other.herdr).toEqual(['pane get wA:p9', 'tab get wA:t9', 'tab close wA:t9']);
	expect(kills(board)).toEqual([]);
}, 60_000);

test('a close that fails after it was accepted is pushed to the user with the reason; asked twice, it is done once', async () => {
	const { board, agents, cookie } = await start([{ name: 'luna', client: 'claude' }], { LAT_BOARD_SELF_CLOSE_SECONDS: '2' });
	const [luna] = agents;
	const keys = deviceKeys();
	expect((await board.fetch('/api/push/subscription', { method: 'PUT', cookie, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: `${ORIGIN}/push/phone`, keys: keys.json }) })).status).toBe(200);
	running(board, agents, { hcom: { kill: { exit: 1, stderr: 'database locked' } } });
	expect((await Promise.all([closeSelf(board, luna), closeSelf(board, luna)])).map((asked) => asked.code)).toEqual([0, 0]);
	// Answered first: nothing is closed yet.
	expect(kills(board)).toEqual([]);
	await until(() => received.length > 0, 10_000, 'the push');
	await sleep(500);
	expect(kills(board)).toEqual(['grp-luna']);
	expect(received).toHaveLength(1);
	expect(decrypt(received[0], keys)).toMatchObject({ title: '關閉 Agent', body: expect.stringMatching(/grp-luna[^]*database locked/) });
}, 60_000);

test('a controller waiting for its event task closes itself and its 事件等待 record stays', async () => {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '60', LAT_BOARD_SELF_CLOSE_SECONDS: '0.2' });
	ctrlRunning(s);
	await seenInHerdr(s);
	const task = await resumeTask(s, { type: 'file', path: join(s.work, 'out.txt') });
	expect(await away(s, task)).toMatchObject({ ok: true });
	expect(await closeSelf(s.board, s.ctrl)).toMatchObject({ code: 0, herdr: [] });
	await closed(s.board, s.ctrl);
	expect(kills(s.board)).toEqual(['grp-ctrl']);
	await call(s.board, 'POST', '/api/refresh', { cookie: s.cookie });
	expect(pauseRecord(s.board)).toMatchObject({ session_id: 'session-ctrl', reason: 'event-task', task_id: task });
}, 60_000);
