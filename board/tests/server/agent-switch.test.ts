// Switching the model and effort of an agent on the 所有 Agent tab, continuing a switch left
// unfinished and giving it up. Herdr, hcom and the helper are fakes: `hcom kill` takes the agent
// and its pane out of the fake Herdr, `hcom r` can put them back; nothing real is stopped or resumed.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentAction } from '../../src/lib/board/agent-actions.ts';
import {
	AGENT_BUSY_REASON,
	AGENT_FIXED_MODEL_REASON,
	AGENT_HCOM_UNKNOWN_SWITCH_REASON,
	AGENT_NO_OPEN_SWITCH_REASON,
	AGENT_NOT_LINKED_SWITCH_REASON,
	NOT_OFFERED_REASON,
	modelShort,
	type AgentModelStatus,
	type SwitchResponse,
	type SwitchView
} from '../../src/lib/board/models.ts';
import { appendSent } from '../../src/lib/server/sent-log.ts';
import type { Agent } from '../../src/lib/board/types.ts';
import { checkRunHere, legacyModelProcesses, NODE, setModels, sleep, startFixture, until, versionedModelProcess, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;
let stopVersions: () => Promise<void>;
/** The other board's state folder; its log is empty unless a test writes one. */
const peerDir = mkdtempSync(join(tmpdir(), 'lat-switch-peer-'));

beforeAll(async () => {
	fixture = await startFixture({
		// The board runs in this pane; the agent listed in it must never be stopped from the board.
		env: {
			HERDR_PANE_ID: 'wA:p-s-board',
			LAT_BOARD_MODEL_OPTIONS: JSON.stringify({ claude: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } }),
			LAT_BOARD_PEER_STATE_DIR: peerDir,
			LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2',
			LAT_BOARD_HCOM_TIMEOUT_SECONDS: '2',
			LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS: '2'
		}
	});
	stopVersions = legacyModelProcesses(fixture.dir);
	cookie = await fixture.login();
});
afterAll(async () => {
	await stopVersions();
	await fixture.cleanup();
	rmSync(peerDir, { recursive: true, force: true });
});
beforeEach(async () => {
	checkRunHere(fixture.dir);
	for (const file of ['herdr-calls.jsonl', 'herdr-socket-calls.jsonl', 'native-read-checks.jsonl', 'herdr.json', 'hcom.json', 'hcom-calls.jsonl', 'hcom-added.json', 'hcom-events.jsonl', 'launch-args.json']) {
		rmSync(join(fixture.dir, file), { force: true });
	}
	rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
	fixture.list([]);
	setHerdr(['s-claude', 's-codex', 's-plain', 's-board']);
	fixture.setHcom({ agents: [hcomAgent('clio', 's-claude'), hcomAgent('coxa', 's-codex'), hcomAgent('boro', 's-board')] });
	for (const session of ['s-claude', 's-codex']) lastTurn(session, session === 's-codex' ? 'gpt-6.1-sol' : 'claude-opus-5-5');
	rmSync(join(fixture.dir, 'transcripts', 's-claude.permission.json'), { force: true });
	await fixture.refresh(cookie);
});

const pane = (session: string) => `wA:p-${session}`;
function herdrAgent(session: string, paneId = pane(session)) {
	return {
		agent: session === 's-codex' ? 'codex' : 'claude',
		agent_session: { kind: 'id', value: session },
		agent_status: 'idle',
		cwd: `/projects/${session}`,
		pane_id: paneId,
		tab_id: `wA:t-${session}`,
		workspace_id: 'wA'
	};
}
const hcomAgent = (name: string, session: string, status = 'listening', paneId = pane(session)) => ({
	name,
	tool: session === 's-codex' ? 'codex' : 'claude',
	session_id: session,
	status,
	process_bound: true,
	launch_context: { pane_id: paneId }
});
function setHerdr(sessions: string[]) {
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			legacyModelSwitch: 'claude',
			agents: sessions.map((session) => herdrAgent(session)),
			panes: sessions.map((session) => ({ pane_id: pane(session), workspace_id: 'wA', tab_id: `wA:t-${session}`, cwd: `/projects/${session}` })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: sessions.map((session) => ({ tab_id: `wA:t-${session}`, workspace_id: 'wA', label: `tab-${session}` }))
		})
	);
}
/** What the client's record says the latest turn used. */
function lastTurn(session: string, model: string) {
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), '');
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.current.json`), JSON.stringify({ model, effort: 'medium', time: '2026-10-19T09:00:00Z' }));
}
const launchArgs = (session: string, args: string[]) => {
	const file = join(fixture.dir, 'launch-args.json');
	const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
	writeFileSync(file, JSON.stringify({ ...all, [session]: args }));
};
const hcomPlan = (plan: object) => fixture.setHcom({ agents: [hcomAgent('clio', 's-claude'), hcomAgent('coxa', 's-codex')], ...plan });

// A poll can read the log while the last record is still being appended.
const lines = (file: string): any[] =>
	existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line)) : [];
/** Every hcom command that acts (`kill`, `r`), and every Herdr one that acts, not the lists. */
const hcomCalls = (): string[][] => lines(join(fixture.dir, 'hcom-calls.jsonl')).map((call: { args: string[] }) => call.args);
const herdrActs = (): string[][] =>
	lines(join(fixture.dir, 'herdr-calls.jsonl')).filter((call: string[]) => !['pane list', 'workspace list'].includes(call.slice(0, 2).join(' ')));
const nativeWrites = () => herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1));
const resumeWorkspaces = () => lines(join(fixture.dir, 'hcom-calls.jsonl')).filter((call: { args: string[] }) => call.args[0] === 'r').map((call: { workspace: string }) => call.workspace);

async function post(path: string, body: object, as = cookie): Promise<{ status: number; body: SwitchResponse }> {
	const response = await fixture.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie: as });
	return { status: response.status, body: await response.json() };
}
const change = (session: string, model: string | null, effort: string | null) => post('/api/agents/model', { session, model, effort });
const carryOn = (session: string) => change(session, null, null);
const giveUp = (session: string) => post('/api/agents/model/abandon', { session });
async function agents(): Promise<Agent[]> {
	return (await (await fixture.fetch('/api/agents', { cookie })).json()).agents;
}
const find = async (session: string) => (await agents()).find((agent) => agent.id === session);
async function record(session: string): Promise<{ status: number; entries: AgentAction[]; switches: SwitchView[] }> {
	const response = await fixture.fetch(`/api/agents/log?session=${encodeURIComponent(session)}`, { cookie });
	return response.ok ? { status: response.status, ...(await response.json()) } : { status: response.status, entries: [], switches: [] };
}
async function restart() {
	await fixture.stop();
	await fixture.start();
	cookie = await fixture.login();
	await fixture.refresh(cookie);
}

const captured = (name: string) => readFileSync(join(import.meta.dir, '../fixtures', name), 'utf8');
const divider = '─'.repeat(62);
const claudeIdle = ['Claude Code v2.1.358', divider, '❯', divider, '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n');
const codexIdle = ['>_ OpenAI Codex (v0.180.0)', divider, '› Ask Codex to do anything', divider, '  GPT-6.1 Sol medium · /project'].join('\n');
const acknowledged = (screen: string, confirmation: string) => screen.replace(divider, confirmation + '\n' + divider);
const effortAck = '❯ /effort\n  ⎿  Set effort level to medium (this session only): Balanced approach';

function nativePlan(session: string, screen: string, steps: Array<{ action: string; screen: string }>, versionKnown = true) {
	const client = session === 's-claude' ? 'claude' : 'codex';
	const child = versionedModelProcess(fixture.dir, client, versionKnown ? (client === 'claude' ? '2.1.358' : '0.180.0') : null);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.screens = { [pane(session)]: [screen] };
	plan.nativeCodexStyle = client === 'codex';
	plan.processes = { [pane(session)]: { shell_pid: 42, foreground_process_group_id: child.pid,
		foreground_processes: [{ pid: child.pid, name: client, argv: [client, '120'] }] } };
	plan.inputSteps = { [pane(session)]: steps };
	writeFileSync(file, JSON.stringify(plan));
	return child;
}

test('native model switch: Codex sends one paired command in the same pane and waits for a fresh confirmation', async () => {
	const oldAcknowledgement = '• Model changed to gpt-6.1-sol high for this session only\n';
	const child = nativePlan('s-codex', oldAcknowledgement + codexIdle, []);
	try {
		const result = await change('s-codex', null, 'high');
		expect(result.status).toBe(200);
		expect(result.body.entry).toMatchObject({ route: 'in-place', state: 'sent', appliedAt: null });
		expect(herdrActs().filter((args) => args[0] === 'agent' && args[1] === 'prompt').map((args) => args.at(-1))).toEqual(['/model gpt-6.1-sol --reasoning=high']);
		expect(hcomCalls().filter((args) => ['kill', 'r'].includes(args[0]))).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: Claude uses the captured effort picker and applies only with s', async () => {
	const picker = captured('claude-effort-picker.txt');
	const medium = picker.replace('─▲────────────────────────────────────────', '──────────▲───────────────────────────────');
	const child = nativePlan('s-claude', claudeIdle, [
		{ action: 'agent prompt /effort', screen: picker },
		{ action: 'pane send-keys right', screen: medium },
		{ action: 'pane send-text s', screen: acknowledged(claudeIdle, effortAck) }
	]);
	try {
		lastTurn('s-claude', 'claude-opus-5-5');
		const result = await change('s-claude', null, 'medium');
		expect(result.body.entry).toMatchObject({ route: 'in-place', state: 'done' });
		expect(result.body.entry?.appliedAt).toBeString();
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1))).toEqual(['/effort', 'right', 's']);
		expect(hcomCalls().filter((args) => ['kill', 'r'].includes(args[0]))).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: a visible Claude draft is refused before a slash command or restart', async () => {
	const child = nativePlan('s-claude', claudeIdle.replace('❯', '❯ keep this draft'), []);
	try {
		const result = await change('s-claude', null, 'high');
		expect(result.status).toBe(409);
		expect(result.body.reason).toContain('還沒送出');
		expect(herdrActs().filter((args) => args[1] === 'prompt' || args[1].startsWith('send'))).toEqual([]);
		expect(hcomCalls().filter((args) => ['kill', 'r'].includes(args[0]))).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: Claude follows the cursor rather than the tick, then carries effort', async () => {
	const menu = captured('claude-model-picker.txt');
	const sonnet = menu.replace('    4. Sonnet', '  ❯ 4. Sonnet').replace('  ❯ 5. Haiku', '    5. Haiku');
	const effort = captured('claude-effort-picker.txt').replace('─▲────────────────────────────────────────', '──────────▲───────────────────────────────');
	const modelAck = acknowledged(claudeIdle, '❯ /model\n  ⎿  Set model to Sonnet 5.6 for this session only');
	const child = nativePlan('s-claude', claudeIdle, [
		{ action: 'agent prompt /model', screen: menu },
		{ action: 'pane send-keys up', screen: sonnet },
		{ action: 'pane send-text s', screen: modelAck },
		{ action: 'agent prompt /effort', screen: effort },
		{ action: 'pane send-text s', screen: acknowledged(modelAck, effortAck) }
	]);
	try {
		const result = await change('s-claude', 'claude-sonnet-5-6', null);
		expect(result.body.entry).toMatchObject({ route: 'in-place', state: 'done', nativePair: { model: 'claude-sonnet-5-6', effort: 'medium' } });
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1))).toEqual(['/model', 'up', 's', '/effort', 's']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test.each(['claude-opus-5-5', 'claude-sonnet-5-5'])('native model switch: %s is not in the Claude picker, so it is closed and the conversation resumed once with the full ID', async (model) => {
	const child = nativePlan('s-claude', claudeIdle, [
		{ action: 'agent prompt /model', screen: captured('claude-model-picker.txt') },
		{ action: 'pane send-keys esc', screen: claudeIdle }
	]);
	try {
		const result = await change('s-claude', model, 'high');
		expect(result.body.entry).toMatchObject({ route: 'restart', to: { model, effort: 'high' } });
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1))).toEqual(['/model', 'esc']);
		const resumes = hcomCalls().filter((args) => args[0] === 'r');
		expect(resumes).toHaveLength(1);
		expect(resumes[0].slice(resumes[0].indexOf('--model'), resumes[0].indexOf('--model') + 2)).toEqual(['--model', model]);
		expect((await record('s-claude')).switches.map((entry) => [entry.route, entry.state === 'refused'])).toEqual([['restart', false], ['in-place', true]]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: after a restart to an unlisted model, and no new turn, later resumes keep it', async () => {
	lastTurn('s-claude', 'claude-opus-5-6');
	fixture.list([fixture.bound('ctl', 'clio', { session_id: 's-claude' })]);
	const child = nativePlan('s-claude', claudeIdle, [
		{ action: 'agent prompt /model', screen: captured('claude-model-picker.txt') },
		{ action: 'pane send-keys esc', screen: claudeIdle }
	]);
	try {
		hcomPlan({ resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-back'), resumedHerdr: herdrAgent('s-claude', 'wA:p-back') });
		expect(await change('s-claude', 'claude-opus-5-5', null)).toMatchObject({ status: 200 });
		await fixture.refresh(cookie);
		const status: AgentModelStatus = await (await fixture.fetch('/api/agents/model?session=s-claude', { cookie })).json();
		expect(status.resumeCommand).toBe('hcom r s-claude --go --model claude-opus-5-5 --effort medium');

		rmSync(join(fixture.dir, 'hcom-added.json'), { force: true });
		hcomPlan({ agents: [hcomAgent('coxa', 's-codex')] });
		setHerdr(['s-codex']);
		await fixture.refresh(cookie);
		const response = await fixture.fetch('/api/wake', {
			method: 'POST', headers: { 'content-type': 'application/json' }, cookie,
			body: JSON.stringify({ controllerId: 's-claude', text: '接著做', model: null, effort: 'high' })
		});
		expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 200 });
		expect(hcomCalls().filter((args) => args[0] === 'r').at(-1)!.join(' ')).toContain('--model claude-opus-5-5 --effort high');
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test.each([false, true])('native model switch: the restart to an unlisted model keeps the effort set by hand (earlier switch %s)', async (earlier) => {
	lastTurn('s-claude', 'claude-opus-5-6');
	fixture.list([fixture.bound('ctl', 'clio', { session_id: 's-claude' })]);
	if (earlier) appendSent(join(fixture.dir, 'board-state'), {
		kind: 'switch', id: 'earlier-switch', time: new Date(Date.now() - 60_000).toISOString(),
		controllerId: 's-claude', hcomName: 'clio', client: 'claude', from: null,
		to: { model: 'claude-opus-5-6', effort: 'low' }, route: 'in-place', state: 'done',
		error: null, pane: null, nativePair: { model: 'claude-opus-5-6', effort: 'low' }
	});
	const before = '❯ /effort\n  ⎿ Set effort level to high (this session only)\n\n     ● high · /effort\n' +
		[divider, '❯', divider, '  ⏵⏵ auto mode on'].join('\n');
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /model', screen: captured('claude-model-picker.txt') },
		{ action: 'pane send-keys esc', screen: before }
	]);
	try {
		hcomPlan({ resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-back'), resumedHerdr: herdrAgent('s-claude', 'wA:p-back') });
		expect(await change('s-claude', 'claude-opus-5-5', null)).toMatchObject({ status: 200 });
		expect(hcomCalls().filter((args) => args[0] === 'r').at(-1)!.join(' ')).toContain('--model claude-opus-5-5 --effort high');
		await fixture.refresh(cookie);
		const status: AgentModelStatus = await (await fixture.fetch('/api/agents/model?session=s-claude', { cookie })).json();
		expect(status.resumeCommand).toBe('hcom r s-claude --go --model claude-opus-5-5 --effort high');
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test.each(['draft', 'busy'])('native model switch: a 5.5 choice with a %s client is refused without a restart', async (kind) => {
	const child = nativePlan('s-claude', kind === 'draft' ? claudeIdle.replace('❯', '❯ keep this draft') : claudeIdle, []);
	if (kind === 'busy') hcomPlan({ agents: [hcomAgent('clio', 's-claude', 'active'), hcomAgent('coxa', 's-codex')] });
	try {
		const result = await change('s-claude', 'claude-opus-5-5', null);
		expect(result.status).toBe(409);
		expect(herdrActs().filter((args) => args[1] === 'prompt' || args[1].startsWith('send'))).toEqual([]);
		expect(hcomCalls().filter((args) => ['kill', 'r'].includes(args[0]))).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: retained Claude menu above a new draft receives neither s nor Esc', async () => {
	const menu = captured('claude-effort-picker.txt');
	const child = nativePlan('s-claude', claudeIdle, [
		{ action: 'agent prompt /effort', screen: menu },
		{ action: 'pane send-keys right', screen: menu + '\n' + claudeIdle.replace('❯', '❯ unsent draft') }
	]);
	try {
		const result = await change('s-claude', null, 'medium');
		expect(result.body.entry).toMatchObject({ route: 'in-place', state: 'sent', appliedAt: null });
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1))).toEqual(['/effort', 'right']);
		expect(hcomCalls().filter((args) => ['kill', 'r'].includes(args[0]))).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: both boards share the claim with other writes and model changes', async () => {
	const picker = captured('claude-effort-picker.txt');
	const child = nativePlan('s-claude', claudeIdle, [{ action: 'agent prompt /effort', screen: picker }]);
	const reached = join(fixture.dir, 'native-prompt-reached');
	const release = join(fixture.dir, 'native-prompt-release');
	const planPath = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(planPath, 'utf8'));
	plan.barriers = { 'agent prompt': { ready: reached, release } };
	writeFileSync(planPath, JSON.stringify(plan));
	const command = (kind: string) => JSON.stringify([NODE, join(import.meta.dir, `../fake-${kind}.mjs`), fixture.dir]);
	const other = await startFixture({
		env: {
			LAT_BOARD_STATE_DIR: peerDir,
			LAT_BOARD_PEER_STATE_DIR: join(fixture.dir, 'board-state'),
			LAT_HCOM_PAUSED_DIR: join(fixture.dir, 'hcom-paused'),
			LAT_BOARD_HCOM_COMMAND: command('hcom'),
			LAT_BOARD_HERDR_COMMAND: command('herdr'),
			LAT_BOARD_INJECT_COMMAND: command('inject'),
			HERDR_SOCKET_PATH: join(fixture.dir, 'herdr.sock'),
			// Holds the typed command until released, however slow the host answers the requests below.
			LAT_BOARD_HERDR_TIMEOUT_SECONDS: '60'
		}
	});
	const secondCookie = await other.login();
	let switching: Promise<Response> | undefined;
	try {
		switching = other.fetch('/api/agents/model', { method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ session: 's-claude', model: null, effort: 'high' }), cookie: secondCookie });
		await until(() => existsSync(reached), 5000, 'the original prompt is still in flight');
		for (const [path, status, body] of [
			['/api/agents/send', 502, { session: 's-claude', text: 'hold this message' }],
			['/api/agents/keys', 409, { session: 's-claude', keys: [{ key: 'esc' }], recovery: 'other-board-test' }],
			['/api/agents/permission', 409, { session: 's-claude', client: 'claude', mode: 'manual' }],
			['/api/agents/model', 409, { session: 's-claude', model: null, effort: 'medium' }],
			['/api/agents/close', 409, { session: 's-claude' }]
		] as const) {
			const response = await fixture.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie });
			expect({ path, status: response.status, body: await response.json() }).toMatchObject({
				path, status, body: { reason: expect.stringContaining('另一個看板') }
			});
		}
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1))).toEqual(['/effort']);
		expect(hcomCalls().filter((args) => args[0] === 'kill')).toEqual([]);
	} finally {
		writeFileSync(release, '');
		await switching;
		child.kill();
		await child.exited;
		await other.cleanup();
		for (const file of ['sent-log.jsonl', 'native-prompt-reached', 'native-prompt-release'])
			rmSync(file.endsWith('.jsonl') ? join(peerDir, file) : join(fixture.dir, file), { force: true });
	}
}, 30_000);

test('native model switch: a failed final log append leaves the acknowledged command pending and reports the write error', async () => {
	const command = '/model gpt-6.1-sol --reasoning=high';
	const fresh = acknowledged(codexIdle, '• Model changed to gpt-6.1-sol high for this session only');
	const child = nativePlan('s-codex', codexIdle, [{ action: 'agent prompt ' + command, screen: fresh }]);
	const reached = join(fixture.dir, 'native-log-prompt-reached');
	const release = join(fixture.dir, 'native-log-prompt-release');
	const state = join(fixture.dir, 'board-state', 'sent-log.jsonl');
	const planPath = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(planPath, 'utf8'));
	plan.barriers = { 'agent prompt': { ready: reached, release } };
	writeFileSync(planPath, JSON.stringify(plan));
	const switching = change('s-codex', null, 'high');
	try {
		await until(() => existsSync(reached), 5000, 'the command reached Herdr');
		chmodSync(state, 0o400);
		writeFileSync(release, '');
		const result = await switching;
		expect(result).toMatchObject({ status: 500, body: { ok: false, entry: { state: 'sent' }, logError: expect.any(String) } });
		expect(herdrActs().filter((args) => args[0] === 'agent').map((args) => args.at(-1))).toEqual([command]);
	} finally {
		if (existsSync(state)) chmodSync(state, 0o600);
		writeFileSync(release, '');
		await switching;
		child.kill();
		await child.exited;
		rmSync(reached, { force: true });
		rmSync(release, { force: true });
	}
}, 30_000);

/** The calls that hold a shell beside s-claude: made in a tab of its own, moved over, told its new ID. */
const HELD = [
	['tab', 'create', '--workspace', 'wA', '--cwd', '/projects/s-claude', '--label', '看板暫用', '--no-focus'],
	['pane', 'move', expect.any(String), '--tab', 'wA:t-s-claude', '--split', 'right', '--target-pane', 'wA:p-s-claude', '--no-focus'],
	['pane', 'run', 'wA:p-s-claude-split', 'export HERDR_PANE_ID=wA:p-s-claude-split']
];

test('with hcom\'s herdr-reuse preset a shell is held in the agent\'s tab before the stop, and it is resumed there without moving the tab', async () => {
	// Planned in a pane and tab of its own: only HCOM_REUSE_PANE puts it in the held one.
	hcomPlan({ holdTerminal: true, resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-new'), resumedHerdr: { ...herdrAgent('s-claude', 'wA:p-new'), tab_id: 'wA:t-new' } });
	const tabsBefore = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8')).tabs;

	const switched = await change('s-claude', 'claude-sonnet-5-6', 'high');
	expect(switched.status).toBe(200);
	expect(herdrActs()).toEqual(HELD);
	const [kill, resume] = hcomCalls();
	expect(kill).toEqual(['kill', 'clio']);
	expect(resume).toEqual(['r', 's-claude', '--terminal', 'herdr-reuse', '--no-run-here', '--go', '--model', 'claude-sonnet-5-6', '--effort', 'high']);
	expect(resumeWorkspaces()).toEqual(['wA']);
	// The shell is in the log before the stop, so a board restarted meanwhile still finds it.
	expect(sentLog().find((line) => line.kind === 'switch' && line.id === switched.body.entry!.id)).toMatchObject({ state: 'stopping', holdPane: 'wA:p-s-claude-split' });

	await until(() => sentLog().some((line) => line.kind === 'resume-pane' && line.pane === 'wA:p-s-claude-split'), 5_000, 'the resumed pane noted');
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toMatchObject({ inHerdr: true, switch: null, herdr: { pane: 'wA:p-s-claude-split' } });
	expect(lines(join(fixture.dir, 'herdr-socket-calls.jsonl')).filter((call: string[]) => call[0] === 'tab' && call[1] === 'move')).toEqual([]);
	expect(JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8')).tabs).toEqual(tabsBefore);
});

/** Hold the fake Herdr's move of the held shell at a barrier, or make it and the split fail. */
function splitPlan(plan: { barrier?: { ready: string; release: string }; fail?: boolean }) {
	const file = join(fixture.dir, 'herdr.json');
	const herdr = JSON.parse(readFileSync(file, 'utf8'));
	if (plan.barrier) herdr.barriers = { 'pane move': plan.barrier };
	if (plan.fail) herdr.fail = { 'pane move': { exit: 1, stderr: 'move refused' }, 'pane split': { exit: 1, stderr: 'split refused' } };
	writeFileSync(file, JSON.stringify(herdr));
}

test.each([false, true])('the held shell is made full size in its own tab and moved beside the client (ID kept %s)', async (keeps) => {
	const planPath = join(fixture.dir, 'herdr.json');
	writeFileSync(planPath, JSON.stringify({ ...JSON.parse(readFileSync(planPath, 'utf8')), ...(keeps && { moveKeepsId: true }) }));
	hcomPlan({ holdTerminal: true });
	expect((await change('s-claude', 'claude-sonnet-5-6', 'high')).status).toBe(200);
	const acts = herdrActs();
	const made = acts.find((args) => args[1] === 'create')!;
	expect(made).toEqual(['tab', 'create', '--workspace', 'wA', '--cwd', '/projects/s-claude', '--label', '看板暫用', '--no-focus']);
	const move = acts.find((args) => args[1] === 'move')!;
	expect(move.slice(3)).toEqual(['--tab', 'wA:t-s-claude', '--split', 'right', '--target-pane', 'wA:p-s-claude', '--no-focus']);
	const held = keeps ? move[2] : 'wA:p-s-claude-split';
	expect(acts.filter((args) => args[1] === 'run')).toEqual(keeps ? [] : [['pane', 'run', held, `export HERDR_PANE_ID=${held}`]]);
	expect(acts.filter((args) => args[1] === 'split')).toEqual([]);
	const plan = JSON.parse(readFileSync(planPath, 'utf8'));
	expect(plan.panes.find((listed: { pane_id: string }) => listed.pane_id === held)).toMatchObject({ tab_id: 'wA:t-s-claude', size: 'full' });
});

test('a move that fails closes the tab made for the held shell and splits the pane as before', async () => {
	hcomPlan({ holdTerminal: true });
	const planPath = join(fixture.dir, 'herdr.json');
	writeFileSync(planPath, JSON.stringify({ ...JSON.parse(readFileSync(planPath, 'utf8')), fail: { 'pane move': { exit: 1, stderr: 'move refused' } } }));
	expect((await change('s-claude', 'claude-sonnet-5-6', 'high')).status).toBe(200);
	const acts = herdrActs();
	const made = acts.find((args) => args[1] === 'move')![2];
	expect(acts.filter((args) => ['close', 'split'].includes(args[1])).map((args) => args.slice(1, 3))).toEqual([['close', made], ['split', 'wA:p-s-claude']]);
});

test('an agent that starts working while its shell is split off is not stopped, and the shell is closed again', async () => {
	hcomPlan({ holdTerminal: true });
	const barrier = { ready: join(fixture.dir, 'split-ready'), release: join(fixture.dir, 'split-release') };
	splitPlan({ barrier });
	const switching = change('s-claude', 'claude-sonnet-5-6', 'high');
	let refused: Awaited<typeof switching>;
	try {
		await until(() => existsSync(barrier.ready), 5_000, 'the pane split waiting to finish');
		hcomPlan({ holdTerminal: true, agents: [hcomAgent('clio', 's-claude', 'active'), hcomAgent('coxa', 's-codex')] });
	} finally {
		try {
			writeFileSync(barrier.release, '');
		} finally {
			refused = await switching;
		}
	}

	expect(refused.status).toBe(409);
	expect(hcomCalls()).toEqual([]);
	expect(herdrActs()).toEqual([
		...HELD,
		['pane', 'close', 'wA:p-s-claude-split']
	]);
});

test('with hcom\'s herdr-reuse preset a split that fails leaves the switch to open a new tab as before', async () => {
	hcomPlan({ holdTerminal: true, resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-new'), resumedHerdr: herdrAgent('s-claude', 'wA:p-new') });
	splitPlan({ fail: true });

	const switched = await change('s-claude', null, 'high');
	expect(switched.status).toBe(200);
	expect(switched.body.entry?.holdPane).toBeUndefined();
	expect(hcomCalls()[1].slice(0, 5)).toEqual(['r', 's-claude', '--terminal', 'herdr', '--no-run-here']);
});

test('a held shell is not used on a retry once hcom no longer has the herdr-reuse preset: the resume opens a new tab', async () => {
	hcomPlan({ holdTerminal: true, exit: 1, stderr: 'resume refused' });
	const failed = await change('s-claude', null, 'high');
	expect(failed.status).toBe(502);
	expect(hcomCalls()[1].slice(0, 4)).toEqual(['r', 's-claude', '--terminal', 'herdr-reuse']);

	hcomPlan({ agents: [hcomAgent('coxa', 's-codex')], resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-new'), resumedHerdr: herdrAgent('s-claude', 'wA:p-new') });
	const retried = await carryOn('s-claude');
	expect(retried.status).toBe(200);
	expect(hcomCalls().at(-1)!.slice(0, 4)).toEqual(['r', 's-claude', '--terminal', 'herdr']);
});

for (const [session, name] of [['s-claude', 'clio'], ['s-codex', 'coxa']]) {
	test(`${session}: the agent remains switching while its old pane is gone and hcom is resuming`, async () => {
		const resumeBarrier = { ready: join(fixture.dir, `${session}.ready`), release: join(fixture.dir, `${session}.release`) };
		const back = 'wA:p-back';
		hcomPlan({ resumeBarrier, resumed: hcomAgent(name, session, 'listening', back), resumedHerdr: herdrAgent(session, back) });
		const switching = change(session, null, 'high');
		try {
			await until(() => existsSync(resumeBarrier.ready), 10_000, 'hcom is resuming');
			await fixture.refresh(cookie);
			expect(await find(session)).toMatchObject({ inHerdr: false, restartActivity: 'switch', switch: expect.any(Object) });
		} finally {
			writeFileSync(resumeBarrier.release, '');
			expect((await switching).status).toBe(200);
		}
		await fixture.refresh(cookie);
		const settled = await find(session);
		expect(settled).toMatchObject({ inHerdr: true, switch: null });
		expect(settled?.restartActivity).toBeUndefined();
	});
}

test('a listening agent linked to hcom is stopped and resumed in its own workspace with the new settings', async () => {
	hcomPlan({ resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-new'), resumedHerdr: herdrAgent('s-claude', 'wA:p-new') });
	const switched = await change('s-claude', 'claude-sonnet-5-6', 'high');
	expect(switched.status).toBe(200);
	expect(switched.body.entry).toMatchObject({ route: 'restart', controllerId: 's-claude', to: { model: 'claude-sonnet-5-6', effort: 'high' }, from: { model: 'claude-opus-5-5', effort: 'medium' } });
	const [kill, resume] = hcomCalls();
	expect(kill).toEqual(['kill', 'clio']);
	expect(resume.slice(0, 2)).toEqual(['r', 's-claude']);
	expect(resume.slice(-4)).toEqual(['--model', 'claude-sonnet-5-6', '--effort', 'high']);
	expect(resumeWorkspaces()).toEqual(['wA']);
	// Nothing is typed into the conversation, and without hcom's herdr-reuse preset no shell is held.
	expect(herdrActs().filter((call) => call[0] === 'agent' || call[0] === 'pane')).toEqual([]);

	// Back in Herdr under its session; the switch is over once hcom lists it.
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toMatchObject({ inHerdr: true, switch: null, herdr: { pane: 'wA:p-new' } });
	const { switches } = await record('s-claude');
	expect(switches.map((view) => view.state)).toEqual(['done']);
});

test("a switch keeps the Claude session's permission mode, which hcom's stored arguments lack, with the new settings after it", async () => {
	writeFileSync(join(fixture.dir, 'transcripts', 's-claude.permission.json'), JSON.stringify({ mode: 'bypassPermissions' }));
	// Started outside hcom: the arguments hcom stored for it are only the last switch's.
	hcomPlan({
		agents: [{ ...hcomAgent('clio', 's-claude'), launch_args: JSON.stringify(['--model', 'claude-opus-5-5']) }, hcomAgent('coxa', 's-codex')],
		resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-new'),
		resumedHerdr: herdrAgent('s-claude', 'wA:p-new')
	});
	expect((await change('s-claude', 'claude-sonnet-5-6', 'high')).status).toBe(200);
	expect(hcomCalls()[1].slice(6)).toEqual(['--permission-mode', 'bypassPermissions', '--model', 'claude-sonnet-5-6', '--effort', 'high']);
});

test('a switch adds no permission argument when the stored ones keep the mode, and never turns another mode into bypass permissions', async () => {
	writeFileSync(join(fixture.dir, 'transcripts', 's-claude.permission.json'), JSON.stringify({ mode: 'bypassPermissions' }));
	const stored = (args: string[]) => ({ ...hcomAgent('clio', 's-claude'), launch_args: JSON.stringify(args) });
	hcomPlan({ agents: [stored(['--dangerously-skip-permissions']), hcomAgent('coxa', 's-codex')], resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-new'), resumedHerdr: herdrAgent('s-claude', 'wA:p-new') });
	expect((await change('s-claude', 'claude-sonnet-5-6', null)).status).toBe(200);
	expect(hcomCalls()[1].slice(6)).toEqual(['--model', 'claude-sonnet-5-6', '--effort', 'medium']);

	// In auto mode now, though its last launch was in bypass permissions by `--permission-mode`.
	rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
	writeFileSync(join(fixture.dir, 'transcripts', 's-claude.permission.json'), JSON.stringify({ mode: 'auto' }));
	setHerdr(['s-claude', 's-codex', 's-plain', 's-board']);
	hcomPlan({ agents: [stored(['--permission-mode', 'bypassPermissions']), hcomAgent('coxa', 's-codex')], resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-new'), resumedHerdr: herdrAgent('s-claude', 'wA:p-new') });
	rmSync(join(fixture.dir, 'hcom-added.json'), { force: true });
	await fixture.refresh(cookie);
	expect((await change('s-claude', 'claude-opus-5-6', null)).status).toBe(200);
	expect(hcomCalls()[1].slice(6)).toEqual(['--permission-mode', 'auto', '--model', 'claude-opus-5-6', '--effort', 'medium']);
});

test("the resumed tab goes to the front of its workspace once Herdr runs it, though hcom still lists the session in the pane the stop closed", async () => {
	const herdrFile = join(fixture.dir, 'herdr.json');
	const tabs = () => JSON.parse(readFileSync(herdrFile, 'utf8')).tabs.map((tab: { tab_id: string }) => tab.tab_id);
	const before = tabs();
	hcomPlan({ resumed: hcomAgent('clio', 's-claude'), resumedHerdr: { ...herdrAgent('s-claude', 'wA:p-new'), tab_id: 'wA:t-new' } });
	expect((await change('s-claude', 'claude-sonnet-5-6', 'high')).status).toBe(200);
	await fixture.refresh(cookie);
	const moves = () => lines(join(fixture.dir, 'herdr-socket-calls.jsonl')).filter((call: string[]) => call[0] === 'tab' && call[1] === 'move');
	await until(() => moves().length > 0 && tabs()[0] === 'wA:t-new', 5000, 'the tab moved');
	expect(moves()).toEqual([['tab', 'move', 'wA:t-new', '0']]);
	// The others keep their order; the old tab closed with its pane, as Herdr closes a tab with its last pane.
	expect(tabs()).toEqual(['wA:t-new', ...before.filter((tab: string) => tab !== 'wA:t-s-claude')]);
	const panes = lines(join(fixture.dir, 'board-state', 'sent-log.jsonl')).filter((line: { kind: string }) => line.kind === 'resume-pane').map((line: { pane: string }) => line.pane);
	expect(panes).toEqual(['wA:p-new']);
});

test('a Codex keeps the effort when only the model changes: -c overrides only, the latest effort carried', async () => {
	hcomPlan({ resumed: hcomAgent('coxa', 's-codex'), resumedHerdr: herdrAgent('s-codex') });
	const switched = await change('s-codex', 'gpt-6-astra', null);
	expect(switched.status).toBe(200);
	const resume = hcomCalls().find((args) => args[0] === 'r')!;
	expect(resume.slice(-4)).toEqual(['-c', 'model="gpt-6-astra"', '-c', 'model_reasoning_effort="medium"']);
	expect(resume).not.toContain('--model');
});

test('a Codex started with --model, -m or --oss cannot change its model, only its effort; one started with -c model= can', async () => {
	for (const fixed of [['--model', 'gpt-6.1-sol'], ['-m', 'gpt-6.1-sol'], ['--oss']]) {
		launchArgs('s-codex', fixed);
		const status: AgentModelStatus = await (await fixture.fetch('/api/agents/model?session=s-codex', { cookie })).json();
		expect(status).toMatchObject({ lock: 'fixed', options: { models: ['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.2-astra'] } });
		const refused = await change('s-codex', 'gpt-6-astra', null);
		expect(refused.status).toBe(409);
		expect(refused.body.reason).toBe(AGENT_FIXED_MODEL_REASON);
	}
	expect(hcomCalls()).toEqual([]);

	hcomPlan({ resumed: hcomAgent('coxa', 's-codex'), resumedHerdr: herdrAgent('s-codex') });
	const effort = await change('s-codex', null, 'high');
	expect(effort.status).toBe(200);
	expect(hcomCalls().find((args) => args[0] === 'r')!.slice(-2)).toEqual(['-c', 'model_reasoning_effort="high"']);

	rmSync(join(fixture.dir, 'hcom-calls.jsonl'));
	launchArgs('s-codex', ['-c', 'model="gpt-6.1-sol"']);
	expect(await (await fixture.fetch('/api/agents/model?session=s-codex', { cookie })).json()).toMatchObject({ lock: 'free' });
	setHerdr(['s-claude', 's-codex']);
	hcomPlan({ resumed: hcomAgent('coxa', 's-codex'), resumedHerdr: herdrAgent('s-codex') });
	await fixture.refresh(cookie);
	const model = await change('s-codex', 'gpt-6-astra', 'low');
	expect(model.status).toBe(200);
	expect(hcomCalls().find((args) => args[0] === 'r')!.slice(-4)).toEqual(['-c', 'model="gpt-6-astra"', '-c', 'model_reasoning_effort="low"']);
});

test('an agent at work, one not linked to hcom, one hcom cannot tell about, and the board\'s own are not switched', async () => {
	fixture.setHcom({ agents: [hcomAgent('clio', 's-claude', 'active'), hcomAgent('boro', 's-board')] });
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toMatchObject({ status: 'working' });
	const busy = await change('s-claude', null, 'high');
	expect(busy.status).toBe(409);
	expect(busy.body.reason).toBe(AGENT_BUSY_REASON);

	const plain = await change('s-plain', null, 'high');
	expect(plain.status).toBe(409);
	expect(plain.body.reason).toBe(AGENT_NOT_LINKED_SWITCH_REASON);

	const own = await change('s-board', null, 'high');
	expect(own.status).toBe(409);
	expect(own.body.reason).toContain('看板自己所在的窗格');

	const offList = await change('s-gone', null, 'high');
	expect(offList.status).toBe(409);
	expect(offList.body.reason).toContain('已不在 Herdr 的清單上');

	const notOffered = await change('s-claude', 'gpt-6-astra', null);
	expect(notOffered.status).toBe(409);
	expect(notOffered.body.reason).toContain('不在這個 client 的選項裡');
	expect(hcomCalls()).toEqual([]);

	// Every attempt is in the agent's record, refused.
	expect((await record('s-claude')).switches.map((view) => [view.state, view.error])).toEqual([
		['refused', notOffered.body.reason],
		['refused', AGENT_BUSY_REASON]
	]);
	expect((await record('s-plain')).switches.map((view) => view.state)).toEqual(['refused']);
});

test('while hcom\'s list has never been read, no switch is made', async () => {
	await fixture.stop();
	fixture.setHcom({ listFail: { exit: 1, stderr: 'down' } });
	await fixture.start();
	cookie = await fixture.login();
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toMatchObject({ hcom: 'unknown' });
	const refused = await change('s-claude', null, 'high');
	expect(refused.status).toBe(409);
	expect(refused.body.reason).toBe(AGENT_HCOM_UNKNOWN_SWITCH_REASON);
	expect(hcomCalls()).toEqual([]);
});

test('a resume that fails keeps the agent listed after a reread and a restart; 繼續切換 then resumes it', async () => {
	hcomPlan({ exit: 1, stderr: 'resume refused' });
	const failed = await change('s-claude', null, 'high');
	expect(failed.status).toBe(502);
	expect(hcomCalls().map((args) => args[0])).toEqual(['kill', 'r']);
	// Stopped: no longer in Herdr, still listed from its switch.
	const unfinished = { inHerdr: false, name: 'clio', hcomName: 'clio', client: 'claude', folder: '/projects/s-claude', switch: { state: 'resume-failed', to: { effort: 'high' } }, herdr: { workspace: 'wA', workspaceLabel: 'Alpha', workspaceNumber: 1 } };
	expect(await find('s-claude')).toMatchObject(unfinished);
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toMatchObject(unfinished);
	await restart();
	expect(await find('s-claude')).toMatchObject(unfinished);
	// Its record is still offered.
	expect((await record('s-claude')).switches[0]).toMatchObject({ state: 'resume-failed', open: true });

	// Nothing but the switch is done to it while Herdr does not list it.
	for (const path of ['/api/agents/send', '/api/agents/interrupt', '/api/agents/close']) {
		const refused = await fixture.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 's-claude', text: 'hi' }), cookie });
		expect(refused.status).toBe(409);
	}
	expect(hcomCalls().map((args) => args[0])).toEqual(['kill', 'r']);

	fixture.setHcom({ agents: [], resumed: hcomAgent('clio', 's-claude'), resumedHerdr: herdrAgent('s-claude') });
	const resumed = await carryOn('s-claude');
	expect(resumed.status).toBe(200);
	const calls = hcomCalls();
	expect(calls.map((args) => args[0])).toEqual(['kill', 'r', 'r']);
	expect(calls[2].slice(-2)).toEqual(['--effort', 'high']);
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toMatchObject({ inHerdr: true, switch: null });
	expect((await record('s-claude')).switches[0]).toMatchObject({ state: 'done', open: false });
});

test('a resume sent whose agent has not shown up yet is still listed as unfinished after a restart', async () => {
	// hcom answers, but the resumed agent is in neither list yet.
	fixture.setHcom({ agents: [hcomAgent('clio', 's-claude')] });
	const sent = await change('s-claude', 'claude-haiku-5-5', null);
	expect(sent.status).toBe(200);
	expect(sent.body.entry).toMatchObject({ state: 'resuming', open: true });
	await restart();
	expect(await find('s-claude')).toMatchObject({ inHerdr: false, switch: { state: 'resuming' } });
});

test('giving up a switch whose stop failed runs nothing and ends it; the agent, still in Herdr, is listed as usual', async () => {
	hcomPlan({ kill: { exit: 1, stderr: 'no such agent' } });
	const failed = await change('s-claude', null, 'high');
	expect(failed.status).toBe(502);
	expect(await find('s-claude')).toMatchObject({ inHerdr: true, switch: { state: 'stop-failed' } });
	const before = { hcom: hcomCalls().length, herdr: herdrActs().length };

	const given = await giveUp('s-claude');
	expect(given.status).toBe(200);
	expect(given.body.entry).toMatchObject({ state: 'abandoned', open: false });
	expect({ hcom: hcomCalls().length, herdr: herdrActs().length }).toEqual(before);
	expect(await find('s-claude')).toMatchObject({ inHerdr: true, switch: null });
	expect((await record('s-claude')).switches[0]).toMatchObject({ state: 'abandoned', abandonedAt: expect.any(String) });

	// Over: nothing to give up any more, and a new switch is a switch of its own.
	expect((await giveUp('s-claude')).body.reason).toBe(AGENT_NO_OPEN_SWITCH_REASON);
	hcomPlan({ resumed: hcomAgent('clio', 's-claude'), resumedHerdr: herdrAgent('s-claude') });
	const again = await change('s-claude', null, 'low');
	expect(again.status).toBe(200);
	expect(again.body.entry!.id).not.toBe(given.body.entry!.id);
});

test('giving up a switch whose resume failed runs nothing; the agent, no longer in Herdr, leaves the list for good', async () => {
	hcomPlan({ exit: 1, stderr: 'resume refused' });
	await change('s-claude', null, 'high');
	expect(await find('s-claude')).toMatchObject({ inHerdr: false });
	const before = { hcom: hcomCalls().length, herdr: herdrActs().length };

	const given = await giveUp('s-claude');
	expect(given.status).toBe(200);
	expect({ hcom: hcomCalls().length, herdr: herdrActs().length }).toEqual(before);
	expect(await find('s-claude')).toBeUndefined();
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toBeUndefined();
	await restart();
	expect(await find('s-claude')).toBeUndefined();
	// The sent log keeps the switch as given up.
	const logged = lines(join(fixture.dir, 'board-state', 'sent-log.jsonl'));
	expect(logged.filter((line) => line.kind === 'switch-step').at(-1)).toMatchObject({ state: 'abandoned' });
	// 繼續切換 has nothing to pick up, and a new switch needs it in Herdr.
	const late = await carryOn('s-claude');
	expect(late.status).toBe(409);
	expect(hcomCalls().length).toBe(before.hcom);
});

test('giving up a switch while its resume is still on its way closes that resume too, without a command', async () => {
	fixture.setHcom({ agents: [hcomAgent('clio', 's-claude')] });
	await change('s-claude', null, 'high');
	expect(await find('s-claude')).toMatchObject({ switch: { state: 'resuming' } });
	const given = await giveUp('s-claude');
	expect(given.status).toBe(200);
	const logged = lines(join(fixture.dir, 'board-state', 'sent-log.jsonl'));
	expect(logged.find((line) => line.kind === 'resume-closed')).toMatchObject({ result: 'abandoned' });
	expect(await find('s-claude')).toBeUndefined();
	expect(hcomCalls().map((args) => args[0])).toEqual(['kill', 'r']);
});

test('a give-up sent while the stop runs waits for it to end', async () => {
	hcomPlan({ kill: { exit: 1, sleepMs: 600 } });
	const order: string[] = [];
	const switching = change('s-claude', null, 'high').then((result) => (order.push('switch'), result));
	await Bun.sleep(150);
	const giving = giveUp('s-claude').then((result) => (order.push('give up'), result));
	const pending = [switching, giving] as const;
	const [switched, given] = await Promise.all(pending).finally(async () => {
		await Promise.allSettled(pending);
	});
	expect(order).toEqual(['switch', 'give up']);
	expect(switched.body.entry).toMatchObject({ state: 'stop-failed' });
	expect(given.status).toBe(200);
	expect(given.body.entry).toMatchObject({ state: 'abandoned' });
});

test('the switch endpoints need a logged-in device and a well-formed request', async () => {
	for (const [path, init] of [
		['/api/agents/model?session=s-claude', {}],
		['/api/agents/model', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 's-claude', model: null, effort: 'high' }) }],
		['/api/agents/model/abandon', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 's-claude' }) }]
	] as const) {
		expect((await fixture.fetch(path, init)).status).toBe(401);
	}
	expect((await post('/api/agents/model', { session: 's-claude', model: 1, effort: null })).status).toBe(400);
	expect((await post('/api/agents/model', { model: null, effort: 'high' })).status).toBe(400);
	expect((await post('/api/agents/model/abandon', {})).status).toBe(400);
	expect((await fixture.fetch('/api/agents/model?session=s-nobody', { cookie })).status).toBe(404);
	expect(hcomCalls()).toEqual([]);
});

test('a new switch is refused while Herdr\'s list cannot be read now, though the last one listed the agent', async () => {
	const file = join(fixture.dir, 'herdr.json');
	writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), fail: { 'agent list': { exit: 1, stderr: 'herdr down' } } }));
	const refused = await change('s-claude', null, 'high');
	expect(refused.status).toBe(409);
	expect(refused.body.reason).toContain('無法確認這個 Agent 仍在 Herdr 的清單上');
	expect(hcomCalls()).toEqual([]);
});

test('an agent still in Herdr with a switch left unfinished is not sent text, interrupted or closed', async () => {
	hcomPlan({ kill: { exit: 1, stderr: 'no such agent' } });
	await change('s-claude', null, 'high');
	expect(await find('s-claude')).toMatchObject({ inHerdr: true, switch: { state: 'stop-failed' } });
	const before = { hcom: hcomCalls().length, herdr: herdrActs().length };
	for (const path of ['/api/agents/send', '/api/agents/interrupt', '/api/agents/close']) {
		const response = await fixture.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 's-claude', text: 'hi' }), cookie });
		expect(response.status).toBe(409);
		expect((await response.json()).reason).toContain('模型切換未完成');
	}
	expect({ hcom: hcomCalls().length, herdr: herdrActs().length }).toEqual(before);
});

test('a controller switched from its information page whose resume fails is listed here too, and can be given up here', async () => {
	const binding = fixture.bound('ctl', 'clio', { session_id: 's-claude' });
	fixture.list([binding]);
	hcomPlan({ exit: 1, stderr: 'resume refused' });
	await fixture.refresh(cookie);
	const response = await fixture.fetch('/api/model', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ controllerId: 's-claude', model: null, effort: 'high' }),
		cookie
	});
	expect(response.status).toBe(502);
	expect((await response.json()).entry).toMatchObject({ state: 'resume-failed', agent: { workspace: 'wA', folder: '/projects/s-claude' } });
	// The tab shows it from the next read of the lists.
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toMatchObject({ inHerdr: false, controller: true, switch: { state: 'resume-failed' }, herdr: { workspace: 'wA' } });
	await restart();
	expect(await find('s-claude')).toMatchObject({ inHerdr: false, switch: { state: 'resume-failed' } });

	const before = hcomCalls().length;
	expect((await giveUp('s-claude')).status).toBe(200);
	expect(hcomCalls().length).toBe(before);
	expect(await find('s-claude')).toBeUndefined();
	// The controller's sent log shows it given up.
	const sent = await (await fixture.fetch('/api/messages?controller=s-claude', { cookie })).json();
	expect(sent.entries.find((entry: { kind: string }) => entry.kind === 'switch')).toMatchObject({ state: 'abandoned', open: false });
});

// --- A client with no saved conversation, and a resume that does not run ------------------------------

const sentLog = (): any[] => lines(join(fixture.dir, 'board-state', 'sent-log.jsonl'));
/** The switch once a step put it in one of these states. */
async function switchReaches(switchId: string, states: string[], timeoutMs = 14_000): Promise<any[]> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const steps = sentLog().filter((line) => line.switchId === switchId && line.kind === 'switch-step');
		if (steps.some((line) => states.includes(line.state))) return steps;
		if (Date.now() > deadline) throw new Error(`switch never reached ${states.join('/')}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}
/** No saved conversation: the client has had no turn yet. */
const noRecord = (session: string) => rmSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), { force: true });
/** After the stop (hcom's first call), hcom starts a fresh client under this name, which Herdr runs
 *  in a new tab at the end unless `runs` is false. */
function freshPlan(name: string, client: 'claude' | 'codex', runs = true, holdTerminal = false) {
	hcomPlan({
		holdTerminal,
		names: [null, name],
		launched: [null, hcomAgent(name, `s-${name}`, 'listening', `wA:p-${name}`)],
		launchedHerdr: [
			null,
			runs ? { ...herdrAgent(`s-${name}`, `wA:p-${name}`), agent: client, tab_id: `wA:t-${name}`, tab_label: name } : null
		]
	});
}

test('an agent with no saved conversation is started afresh with its launch arguments and the new settings, its tab named like the old one', async () => {
	setHerdr(['s-codex', 's-claude', 's-plain', 's-board']);
	noRecord('s-claude');
	launchArgs('s-claude', ['--dangerously-skip-permissions', '--effort', 'low']);
	freshPlan('nova', 'claude');
	await fixture.refresh(cookie);

	const switched = await change('s-claude', null, 'medium');
	expect(switched.status).toBe(200);
	expect(switched.body.entry).toMatchObject({ state: 'resuming', open: true, relaunch: { tabLabel: 'tab-s-claude', tabIndex: 1 }, relaunchedName: 'nova' });
	// Stopped, then a fresh launch in its folder and workspace: never a resume of a conversation that is not there.
	expect(hcomCalls()).toEqual([
		['kill', 'clio'],
		['claude', '--dir', '/projects/s-claude', '--terminal', 'herdr', '--no-run-here', '--go', '--dangerously-skip-permissions', '--effort', 'low', '--effort', 'medium']
	]);
	expect(lines(join(fixture.dir, 'hcom-calls.jsonl')).at(-1).workspace).toBe('wA');

	await switchReaches(switched.body.entry!.id, ['done']);
	expect(herdrActs()).toContainEqual(['tab', 'rename', 'wA:t-nova', 'tab-s-claude']);
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toBeUndefined();
	expect(await find('s-nova')).toMatchObject({ hcomName: 'nova', inHerdr: true, herdr: { tabPlace: { label: 'tab-s-claude' } } });
});

test('with hcom\'s herdr-reuse preset an agent with no saved conversation starts afresh in a shell held in its old tab, left as it is', async () => {
	noRecord('s-claude');
	launchArgs('s-claude', ['--dangerously-skip-permissions']);
	freshPlan('mira', 'claude', true, true);

	const switched = await change('s-claude', null, 'medium');
	expect(switched.status).toBe(200);
	expect(herdrActs()).toEqual(expect.arrayContaining(HELD));
	expect(hcomCalls().at(-1)).toEqual(['claude', '--dir', '/projects/s-claude', '--terminal', 'herdr-reuse', '--no-run-here', '--go', '--dangerously-skip-permissions', '--effort', 'medium']);
	await switchReaches(switched.body.entry!.id, ['done']);
	// Already where it was, under its old label: neither renamed nor moved.
	expect(herdrActs().filter((call) => call[0] === 'tab' && call[1] !== 'create')).toEqual([]);
	expect(lines(join(fixture.dir, 'herdr-socket-calls.jsonl')).filter((call: string[]) => call[0] === 'tab' && call[1] === 'move')).toEqual([]);
	await fixture.refresh(cookie);
	expect(await find('s-mira')).toMatchObject({ inHerdr: true, herdr: { pane: 'wA:p-s-claude-split', tabPlace: { label: 'tab-s-claude' } } });
});

test('a Codex with no saved conversation is started afresh too, with -c overrides after its own arguments', async () => {
	noRecord('s-codex');
	launchArgs('s-codex', ['--yolo']);
	freshPlan('kiro', 'codex');

	const switched = await change('s-codex', null, 'high');
	expect(switched.status).toBe(200);
	expect(hcomCalls().at(-1)).toEqual(['codex', '--dir', '/projects/s-codex', '--terminal', 'herdr', '--no-run-here', '--go', '--yolo', '-c', 'model_reasoning_effort="high"']);
	await switchReaches(switched.body.entry!.id, ['done']);
});

test('a fresh start is not launched when the other board has begun to wake it since the stop', async () => {
	noRecord('s-claude');
	launchArgs('s-claude', ['--dangerously-skip-permissions']);
	freshPlan('late', 'claude');
	// Holds the relaunch at the workspace it picks, between the stop and the launch.
	const file = join(fixture.dir, 'herdr.json');
	writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), slowMs: { 'workspace list': 1_000 } }));
	const switching = change('s-claude', null, 'medium');
	try {
		await until(() => hcomCalls().some((call) => call[0] === 'kill'), 5_000, 'the stop');
		appendSent(peerDir, { id: 'peer-wake', kind: 'wake', time: new Date().toISOString(), controllerId: 's-claude', hcomName: 'clio', text: '', route: 'resume', herdrWorkspace: 'wA', herdrWorkspaceLabel: 'Alpha', workspaceCreated: false, resumedName: null, pane: null, extraArgs: [], switchId: null, outcome: 'pending', error: null });
		expect((await switching).body.reason).toContain('另一個看板正在喚醒它');
		expect(launches()).toEqual([]);
	} finally {
		await Promise.allSettled([switching]);
		rmSync(join(peerDir, 'sent-log.jsonl'), { force: true });
	}
}, 20_000);

test('without its launch arguments an agent with no saved conversation is not stopped', async () => {
	noRecord('s-claude');
	const refused = await change('s-claude', null, 'medium');
	expect(refused.status).toBe(409);
	expect(refused.body.reason).toContain('還沒有對話紀錄');
	expect(hcomCalls()).toEqual([]);
});

test('a fresh start that never runs in Herdr fails with the reason; the switch stays unfinished', async () => {
	noRecord('s-claude');
	launchArgs('s-claude', ['--dangerously-skip-permissions']);
	freshPlan('lost', 'claude', false);

	const switched = await change('s-claude', null, 'medium');
	expect(switched.status).toBe(200);
	const steps = await switchReaches(switched.body.entry!.id, ['resume-failed', 'done']);
	expect(steps.at(-1)).toMatchObject({ state: 'resume-failed' });
	expect(steps.at(-1).error).toContain('@lost');
	await fixture.refresh(cookie);
	expect(await find('s-claude')).toMatchObject({ inHerdr: false, switch: { state: 'resume-failed' } });
}, 20_000);

test('a resume whose client exits at once is closed as failed, never as succeeded; the switch stays unfinished and can be continued', async () => {
	// hcom reports the resume ready and lists the session, but nothing runs in its new tab.
	hcomPlan({ resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-new'), resumedExits: true });
	const switched = await change('s-claude', null, 'high');
	expect(switched.status).toBe(200);

	// Still waiting for it to run: not settled either way.
	await fixture.refresh(cookie);
	expect(sentLog().some((line) => line.kind === 'resume-closed')).toBe(false);
	// Its time to run is over (the board's clock), and Herdr still runs nothing in its tab.
	fixture.setClock(Date.now() + 20_000);
	await fixture.refresh(cookie);
	const closed = sentLog().find((line) => line.kind === 'resume-closed');
	expect(closed).toMatchObject({ result: 'failed' });
	expect(closed.reason).toContain('Herdr 仍沒有在執行它');
	const listed = await find('s-claude');
	expect(listed?.switch).toMatchObject({ state: 'resume-failed' });
	expect(listed?.switch?.error).toContain('Herdr 仍沒有在執行它');
	rmSync(join(fixture.dir, 'clock'), { force: true });

	// 繼續切換 resumes again; this time the client runs, and the switch is done.
	hcomPlan({ agents: [hcomAgent('coxa', 's-codex')], resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-again') });
	expect((await carryOn('s-claude')).status).toBe(200);
	await fixture.refresh(cookie);
	expect(sentLog().filter((line) => line.kind === 'resume-closed').map((line) => line.result)).toEqual(['failed', 'succeeded']);
	expect((await find('s-claude'))?.switch).toBeNull();
});

/** Herdr now runs the fresh client hcom started under this name, in a new tab at the end. */
function runsNow(name: string) {
	const file = join(fixture.dir, 'herdr.json');
	const herdr = JSON.parse(readFileSync(file, 'utf8'));
	herdr.agents.push(herdrAgent(`s-${name}`, `wA:p-${name}`));
	herdr.panes.push({ pane_id: `wA:p-${name}`, workspace_id: 'wA', cwd: '/projects/s-claude' });
	herdr.tabs.push({ tab_id: `wA:t-s-${name}`, workspace_id: 'wA', label: name });
	writeFileSync(file, JSON.stringify(herdr));
}
const launches = () => hcomCalls().filter((args) => args[0] === 'claude' || args[0] === 'codex');
const lastStep = (switchId: string) => sentLog().filter((line) => line.kind === 'switch-step' && line.switchId === switchId).at(-1);

test('the old tab\'s name is kept for the fresh client as it is, the old HCOM name too', async () => {
	for (const [label, kept] of [['clio QA', 'clio QA'], ['clio', 'clio']] as const) {
		rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
		setHerdr(['s-claude', 's-codex']);
		const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
		herdr.tabs[0].label = label;
		writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(herdr));
		noRecord('s-claude');
		launchArgs('s-claude', ['--dangerously-skip-permissions']);
		freshPlan('nova', 'claude', false);
		await fixture.refresh(cookie);
		const switched = await change('s-claude', null, 'medium');
		expect(switched.body.entry?.relaunch?.tabLabel ?? null).toBe(kept);
		expect((await giveUp('s-claude')).status).toBe(200);
		rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
	}
});

test('while a fresh client is awaited, 繼續切換 launches nothing more, and giving up stays given up', async () => {
	noRecord('s-claude');
	launchArgs('s-claude', ['--dangerously-skip-permissions']);
	freshPlan('slow', 'claude', false);
	const switched = await change('s-claude', null, 'medium');
	const again = await carryOn('s-claude');
	expect(again.status).toBe(409);
	expect(again.body.reason).toContain('@slow');
	expect(launches()).toHaveLength(1);

	expect((await giveUp('s-claude')).status).toBe(200);
	// The client never runs: what the wait finds later does not reopen the switch.
	await new Promise((resolve) => setTimeout(resolve, 10_000));
	expect(lastStep(switched.body.entry!.id)).toMatchObject({ state: 'abandoned' });
}, 20_000);

test('a board restarted while a fresh client is awaited settles it by its reads: failed once the wait is over, then done without a second launch once it runs', async () => {
	noRecord('s-claude');
	launchArgs('s-claude', ['--dangerously-skip-permissions']);
	freshPlan('late', 'claude', false);
	const switched = await change('s-claude', null, 'medium');
	const id = switched.body.entry!.id;
	await restart();
	expect(lastStep(id)).toMatchObject({ relaunchedName: 'late' });

	// Still within the wait: nothing settled, and nothing launched again.
	expect((await carryOn('s-claude')).status).toBe(409);
	// The wait is over: failed, with why, and still open to continue or give up.
	fixture.setClock(Date.now() + 200_000);
	await fixture.refresh(cookie);
	await fixture.refresh(cookie);
	expect(lastStep(id)).toMatchObject({ state: 'resume-failed' });
	expect(lastStep(id).error).toContain('@late');
	expect((await find('s-claude'))?.switch).toMatchObject({ state: 'resume-failed' });

	// It came up after all: 繼續切換 ends the switch on it instead of launching another.
	rmSync(join(fixture.dir, 'clock'), { force: true });
	runsNow('late');
	const done = await carryOn('s-claude');
	expect(done.status).toBe(200);
	expect(lastStep(id)).toMatchObject({ state: 'done' });
	expect(launches()).toHaveLength(1);
}, 30_000);

test('a board restarted while a fresh client is awaited marks it done by its reads once Herdr runs it', async () => {
	noRecord('s-claude');
	launchArgs('s-claude', ['--dangerously-skip-permissions']);
	freshPlan('back', 'claude', false);
	const switched = await change('s-claude', null, 'medium');
	await restart();
	runsNow('back');
	await fixture.refresh(cookie);
	const deadline = Date.now() + 5_000;
	while (lastStep(switched.body.entry!.id)?.state !== 'done' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	expect(lastStep(switched.body.entry!.id)).toMatchObject({ state: 'done' });
	expect(launches()).toHaveLength(1);
});

/** Herdr starts running `agent` in a pane of its own, as a resumed client's new pane. */
function herdrRuns(agent: { pane_id: string; [field: string]: unknown }) {
	const herdrFile = join(fixture.dir, 'herdr.json');
	const herdr = JSON.parse(readFileSync(herdrFile, 'utf8'));
	herdr.agents = [...herdr.agents.filter((listed: { pane_id: string }) => listed.pane_id !== agent.pane_id), agent];
	if (!herdr.panes.some((listed: { pane_id: string }) => listed.pane_id === agent.pane_id)) {
		herdr.panes.push({ pane_id: agent.pane_id, workspace_id: 'wA', tab_id: 'wA:t-s-codex', cwd: '/projects/s-codex' });
	}
	writeFileSync(herdrFile, JSON.stringify(herdr));
}
const codexRows = async () =>
	(await agents()).filter((agent) => agent.client === 'codex').map((agent) => ({ id: agent.id, name: agent.name, inHerdr: agent.inHerdr, pane: agent.herdr.pane, state: agent.switch?.state ?? null }));

test('a Codex resumed in a pane Herdr knows no session for yet stays exactly one row from the switch to its first turn', async () => {
	// hcom lists the resumed client at once; Herdr runs it a read later, with no session until its first turn.
	hcomPlan({ resumed: hcomAgent('coxa', 's-codex', 'listening', 'wA:p-new'), resumedExits: true });
	expect((await change('s-codex', null, 'high')).status).toBe(200);
	const switchRow = { id: 's-codex', name: 'coxa', inHerdr: false, pane: 'wA:p-s-codex', state: 'resuming' as const };
	expect(await codexRows()).toEqual([switchRow]);

	herdrRuns({ ...herdrAgent('s-codex', 'wA:p-new'), agent_session: null });
	expect(await codexRows()).toEqual([switchRow]);
	await fixture.refresh(cookie);
	await until(() => sentLog().some((line) => line.kind === 'resume-closed'), 5_000, 'the resume settled');
	// Until its first turn it is the pane's card: Herdr knows no session to key it by (ouob-tw/LoopAgentTeams-work#362).
	const paneRow = { id: null, name: 'coxa', inHerdr: true, pane: 'wA:p-new', state: null };
	expect(await codexRows()).toEqual([paneRow]);
	await fixture.refresh(cookie);
	expect(await codexRows()).toEqual([paneRow]);

	herdrRuns(herdrAgent('s-codex', 'wA:p-new'));
	await fixture.refresh(cookie);
	expect(await codexRows()).toEqual([{ id: 's-codex', name: 'coxa', inHerdr: true, pane: 'wA:p-new', state: null }]);
});

test("a pane hcom still has the resumed Codex in, once another session's agent runs there, is not shown as that Codex", async () => {
	hcomPlan({ resumed: hcomAgent('coxa', 's-codex', 'listening', 'wA:p-new'), resumedExits: true });
	expect((await change('s-codex', null, 'high')).status).toBe(200);
	// Another client runs in the pane hcom lists the Codex in, under a session of its own.
	herdrRuns({ ...herdrAgent('s-other', 'wA:p-new'), agent: 'codex' });
	for (const hcomOther of [true, false]) {
		const added = join(fixture.dir, 'hcom-added.json');
		const listed = JSON.parse(readFileSync(added, 'utf8')).filter((agent: { name: string }) => agent.name !== 'zora');
		writeFileSync(added, JSON.stringify(hcomOther ? [...listed, hcomAgent('zora', 's-other', 'listening', 'wA:p-new')] : listed));
		await fixture.refresh(cookie);
		const inPane = (await codexRows()).filter((row) => row.pane === 'wA:p-new');
		expect(inPane).toHaveLength(1);
		expect(inPane[0]).toMatchObject({ id: 's-other', inHerdr: true });
		expect(inPane[0].name).not.toBe('coxa');
	}
});

test('a connected page whose status poll sees the resumed Codex pane before its switch settles is pushed one row for it, and the switch done at once', async () => {
	hcomPlan({ resumed: hcomAgent('coxa', 's-codex', 'listening', 'wA:p-new'), resumedExits: true });
	expect((await change('s-codex', null, 'high')).status).toBe(200);
	await fixture.refresh(cookie);
	const page = fixture.watch(cookie);
	const pushed = () => (page.latest()?.agents ?? []).filter((agent) => agent.client === 'codex').map((agent) => [agent.id, agent.inHerdr, agent.switch?.state ?? null]);
	await until(() => pushed().length > 0, 5_000, 'the first snapshot');
	expect(pushed()).toEqual([['s-codex', false, 'resuming']]);

	// Only the status poll reads the lists from here. Herdr has no session for the client yet; the
	// full read that closes the resume is asked for by that poll, not left to the fallback (#1025).
	const first = page.snapshots.length;
	const reads = fixture.helperArgs('list').length;
	herdrRuns({ ...herdrAgent('s-codex', 'wA:p-new'), agent_session: null });
	await until(() => sentLog().some((line) => line.kind === 'resume-closed' && line.result === 'succeeded'), 8_000, 'the resume to be closed');
	await until(() => pushed()[0]?.[2] === null, 2_000, 'the switch to be shown as done');
	await sleep(3_000);
	expect(fixture.helperArgs('list').length).toBe(reads + 1);
	for (const snapshot of page.snapshots.slice(first)) expect(snapshot.agents.filter((agent) => agent.client === 'codex')).toHaveLength(1);
	page.close();
});

test("a model of the host's settings is offered for an agent and taken for its switch", async () => {
	setModels(fixture, '[uses]\nreview-claude = "claude-opus-9"\n');
	try {
		const status: AgentModelStatus = await (await fixture.fetch('/api/agents/model?session=s-claude', { cookie })).json();
		expect(status.options?.models.filter((model) => model === 'claude-opus-9')).toHaveLength(1);
		const { body } = await post('/api/agents/model', { session: 's-claude', model: 'claude-opus-9', effort: null });
		expect(body.reason).not.toBe(NOT_OFFERED_REASON);
		expect(hcomCalls().filter((args) => args[0] === 'r').at(-1)).toContain('claude-opus-9');
	} finally {
		setModels(fixture, null);
	}
});

test('native model switch: confirming Claude effort needs no model evidence', async () => {
	const picker = captured('claude-effort-picker.txt');
	const medium = picker.replace('─▲────────────────────────────────────────', '──────────▲───────────────────────────────');
	const child = nativePlan('s-claude', claudeIdle, [
		{ action: 'agent prompt /effort', screen: picker },
		{ action: 'pane send-keys right', screen: medium },
		{ action: 'pane send-text s', screen: acknowledged(claudeIdle, effortAck) }
	]);
	try {
		appendSent(join(fixture.dir, 'board-state'), {
			kind: 'switch', id: 'pending-model', time: new Date(Date.now() - 4000).toISOString(),
			controllerId: 's-claude', hcomName: 'clio', client: 'claude', from: null,
			to: { model: 'claude-sonnet-5-6', effort: 'low' }, route: 'in-place', state: 'sent',
			error: null, pane: null, nativePair: { model: 'claude-sonnet-5-6', effort: 'low' }
		});
		const result = await change('s-claude', null, 'medium');
		expect(result.body.entry).toMatchObject({ state: 'done' });
		expect(result.body.entry?.nativePair).toBeUndefined();
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1))).toEqual(['/effort', 'right', 's']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: identical Codex text without native hint styling is a draft', async () => {
	const child = nativePlan('s-codex', codexIdle, []);
	try {
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		plan.recent = { [pane('s-codex')]: codexIdle };
		writeFileSync(file, JSON.stringify(plan));
		expect((await change('s-codex', null, 'high')).status).toBe(409);
		expect(herdrActs().filter((args) => args[1] === 'prompt')).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: a reflowed Codex success above a new rejection stays pending', async () => {
	const ack = '• Model changed to gpt-6.1-sol high for this session only';
	const child = nativePlan('s-codex', acknowledged(codexIdle, ack.replace('this session', 'this\nsession')), [
		{ action: 'agent prompt /model gpt-6.1-sol --reasoning=high',
			screen: acknowledged(codexIdle, ack + '\n■ Model unavailable. Use /model to see available models.') }
	]);
	try {
		expect((await change('s-codex', null, 'high')).body.entry?.state).toBe('sent');
		expect(hcomCalls().filter((args) => ['kill', 'r'].includes(args[0]))).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: the next Claude key waits for the expected selection after a transient draft', async () => {
	const picker = captured('claude-effort-picker.txt');
	const medium = picker.replace('─▲────────────────────────────────────────', '──────────▲───────────────────────────────');
	const child = nativePlan('s-claude', claudeIdle, [
		{ action: 'agent prompt /effort', screen: picker },
		{ action: 'pane send-keys right', screen: claudeIdle.replace('❯', '❯ typed draft') },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowEffortAck }
	]);
	const noticedDraft = join(fixture.dir, 'saw-draft');
	rmSync(noticedDraft, { force: true });
	const file = join(fixture.dir, 'herdr.json');
	const before = JSON.parse(readFileSync(file, 'utf8'));
	before.observeDraft = true;
	writeFileSync(file, JSON.stringify(before));
	const switching = change('s-claude', null, 'medium');
	try {
		await until(() => existsSync(noticedDraft), 4000, 'the board read the draft after the arrow');
		expect(nativeWrites()).toEqual(['/effort', 'right']);
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		plan.screens[pane('s-claude')] = [medium];
		writeFileSync(file, JSON.stringify(plan));
		expect((await switching).body.entry?.state).toBe('done');
		expect(nativeWrites()).toEqual(['/effort', 'right', 's']);
	} finally {
		await switching;
		child.kill();
		await child.exited;
		rmSync(noticedDraft, { force: true });
	}
}, 30_000);

test('native model switch: terminal version banners cannot establish an unknown process version', async () => {
	const child = nativePlan('s-claude', 'Previous version:\nClaude Code v2.1.250\n' + claudeIdle.split('\n').slice(1).join('\n'), [], false);
	try {
		expect((await change('s-claude', null, 'high')).status).toBe(409);
		expect(hcomCalls().filter((args) => ['kill', 'r'].includes(args[0]))).toEqual([]);
		expect(herdrActs().filter((args) => args[1] === 'prompt')).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

const nativeCaptures = JSON.parse(captured('native-model-captures.json')) as Record<string, string>;

test('native model switch: captured Claude model repaint reaches the effort picker', async () => {
	const child = nativePlan('s-claude', nativeCaptures.claudeBefore, [
		{ action: 'agent prompt /model', screen: nativeCaptures.claudeModelPicker },
		{ action: 'pane send-keys up', screen: nativeCaptures.claudeSonnetSelected },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeSonnetApplied },
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeEffortPicker }
	]);
	try {
		await change('s-claude', 'claude-sonnet-5-6', 'high');
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1)))
			.toEqual(['/model', 'up', 's', '/effort', 's']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: captured Claude effort confirmation survives its changing status header', async () => {
	const child = nativePlan('s-claude', nativeCaptures.claudeEffortBefore, [
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeEffortPicker },
		{ action: 'pane send-keys left', screen: nativeCaptures.claudeMediumSelected },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeMediumApplied }
	]);
	try {
		lastTurn('s-claude', 'claude-sonnet-5-6');
		expect((await change('s-claude', null, 'medium')).body.entry).toMatchObject({ state: 'done' });
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

for (const [width, before, paired, effort] of [
	['wide', 'codexBefore', 'codexLunaHigh', 'codexLunaMedium'],
	['narrow', 'codexNarrowBefore', 'codexNarrowPairAck', 'codexNarrowEffortAck']
] as const) {
	test(`native model switch: captured Codex pair and effort-only confirmations, ${width}`, async () => {
		const high = '• Model changed to gpt-6-luna high for this session only';
		const medium = high.replace(' high ', ' medium ');
		const returned = nativeCaptures[effort].replace(medium, medium + '\n\n' + high)
			.replace('Luna medium fast', 'Luna high fast');
		const repeated = returned.replace(high, high + '\n\n' + high);
		const child = nativePlan('s-codex', nativeCaptures[before], [
			{ action: 'agent prompt /model gpt-6-luna --reasoning=high', screen: nativeCaptures[paired] },
			{ action: 'agent prompt /model gpt-6-luna --reasoning=medium', screen: nativeCaptures[effort] },
			{ action: 'agent prompt /model gpt-6-luna --reasoning=high', screen: returned },
			{ action: 'agent prompt /model gpt-6-luna --reasoning=high', screen: repeated }
		]);
		try {
			setModels(fixture, '[uses]\nreview-codex = "gpt-6-luna"\n');
			expect((await change('s-codex', 'gpt-6-luna', 'high')).body.entry).toMatchObject({ state: 'done' });
			expect((await change('s-codex', null, 'medium')).body.entry).toMatchObject({ state: 'done' });
			expect((await change('s-codex', null, 'high')).body.entry).toMatchObject({ state: 'done' });
			expect((await change('s-codex', null, 'high')).body.entry).toMatchObject({ state: 'done' });
			expect(herdrActs().filter((args) => args[0] === 'agent' && args[1] === 'prompt')).toHaveLength(4);
		} finally {
			setModels(fixture, null);
			child.kill();
			await child.exited;
		}
	}, 30_000);
}

test('native model switch: captured narrow Claude model and both effort actions', async () => {
	const returned = nativeCaptures.claudeNarrowEffortAck.replace(/^\s{5,}◐ medium · \/effort$/m,
		'❯ /effort\n  ⎿  Set effort level to high (this session only): Comprehensive approach\n\n          ● high · /effort');
	const repeated = returned.replace(/^(❯ \/effort\n  ⎿  Set effort level to high.*)$/m, '$1\n\n$1');
	const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, [
		{ action: 'agent prompt /model', screen: nativeCaptures.claudeNarrowModel },
		{ action: 'pane send-keys up', screen: nativeCaptures.claudeNarrowSonnet },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowModelAck },
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowEffortLow },
		{ action: 'pane send-keys right', screen: nativeCaptures.claudeNarrowEffortMedium },
		{ action: 'pane send-keys right', screen: nativeCaptures.claudeNarrowEffortHigh },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowPairAck },
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowEffortAgain },
		{ action: 'pane send-keys left', screen: nativeCaptures.claudeNarrowMediumAgain },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowEffortAck },
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowMediumAgain },
		{ action: 'pane send-keys right', screen: nativeCaptures.claudeNarrowEffortAgain },
		{ action: 'pane send-text s', screen: returned },
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowEffortAgain },
		{ action: 'pane send-text s', screen: repeated }
	]);
	try {
		expect((await change('s-claude', 'claude-sonnet-5-6', 'high')).body.entry).toMatchObject({ state: 'done' });
		expect((await change('s-claude', null, 'medium')).body.entry).toMatchObject({ state: 'done' });
		expect((await change('s-claude', null, 'high')).body.entry).toMatchObject({ state: 'done' });
		expect((await change('s-claude', null, 'high')).body.entry).toMatchObject({ state: 'done' });
		expect(herdrActs().filter((args) => args[0] === 'agent' && args[1] === 'prompt')).toHaveLength(5);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: Claude confirms the cached model change before changing effort', async () => {
	const dialog = captured('claude-switch-cached-recent-53.txt');
	const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, [
		{ action: 'agent prompt /model', screen: nativeCaptures.claudeNarrowModel },
		{ action: 'pane send-keys up', screen: nativeCaptures.claudeNarrowSonnet },
		{ action: 'pane send-text s', screen: dialog },
		{ action: 'pane send-keys enter', screen: nativeCaptures.claudeNarrowModelAck },
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowEffortLow },
		{ action: 'pane send-keys right', screen: nativeCaptures.claudeNarrowEffortMedium },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowEffortAck }
	]);
	try {
		expect((await change('s-claude', 'claude-sonnet-5-6', 'medium')).body.entry).toMatchObject({ state: 'done' });
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1)))
			.toEqual(['/model', 'up', 's', 'enter', '/effort', 'right', 's']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: Codex confirms the pair with its real wrapped status footer', async () => {
	const child = nativePlan('s-codex', nativeCaptures.codexBefore, [
		{ action: 'agent prompt /model gpt-6-luna --reasoning=medium', screen: JSON.parse(captured('codex-wrapped-status.json')) }
	]);
	try {
		setModels(fixture, '[uses]\nreview-codex = "gpt-6-luna"\n');
		expect((await change('s-codex', 'gpt-6-luna', 'medium')).body.entry).toMatchObject({ state: 'done' });
	} finally {
		setModels(fixture, null);
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: Claude never presses Enter when the cached model dialog selects No', async () => {
	const dialog = captured('claude-switch-cached-model.txt')
		.replace('❯ 1. Yes, switch to Sonnet 5.6', '  1. Yes, switch to Sonnet 5.6')
		.replace('2. No, go back', '❯ 2. No, go back');
	const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, [
		{ action: 'agent prompt /model', screen: nativeCaptures.claudeNarrowModel },
		{ action: 'pane send-keys up', screen: nativeCaptures.claudeNarrowSonnet },
		{ action: 'pane send-text s', screen: dialog }
	]);
	try {
		expect((await change('s-claude', 'claude-sonnet-5-6', 'medium')).body.entry).toMatchObject({ state: 'sent' });
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1)))
			.toEqual(['/model', 'up', 's']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('native model switch: Claude does not confirm a dialog after seeing the empty composer', async () => {
	const idle = claudeIdle + '\n  ';
	const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, [
		{ action: 'agent prompt /model', screen: nativeCaptures.claudeNarrowModel },
		{ action: 'pane send-keys up', screen: nativeCaptures.claudeNarrowSonnet },
		{ action: 'pane send-text s', screen: idle }
	]);
	try {
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		plan.afterRead = { screen: idle, next: captured('claude-switch-cached-model.txt') };
		writeFileSync(file, JSON.stringify(plan));
		expect((await change('s-claude', 'claude-sonnet-5-6', 'medium')).body.entry).toMatchObject({ state: 'sent' });
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1)))
			.toEqual(['/model', 'up', 's']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);


test('native model switch: Claude waits for the submitted model command to paint its picker', async () => {
	const repaint = captured('claude-model-command-repaint.txt');
	const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, [
		{ action: 'agent prompt /model', screen: repaint },
		{ action: 'pane send-keys up', screen: nativeCaptures.claudeNarrowSonnet },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowModelAck },
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowEffortLow },
		{ action: 'pane send-keys right', screen: nativeCaptures.claudeNarrowEffortMedium },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowEffortAck }
	]);
	try {
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		plan.afterRead = { screen: repaint, next: nativeCaptures.claudeNarrowModel };
		writeFileSync(file, JSON.stringify(plan));
		expect((await change('s-claude', 'claude-sonnet-5-6', 'medium')).body.entry).toMatchObject({ state: 'done' });
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1)))
			.toEqual(['/model', 'up', 's', '/effort', 'right', 's']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test.each(['settles', 'draft', 'dialog', 'different pane', 'different session', 'different process'])(
	'native model switch: Claude stale blocked status before effort, %s', async (outcome) => {
		const frames = JSON.parse(captured('claude-switch-cached-live.json'));
		const child = nativePlan('s-claude', frames.before, [
			{ action: 'agent prompt /model', screen: frames.picker },
			{ action: 'pane send-keys up', screen: frames.sonnet },
			{ action: 'pane send-text s', screen: frames.dialog },
			{ action: 'pane send-keys enter', screen: frames.ack },
			{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowEffortLow },
			{ action: 'pane send-keys right', screen: nativeCaptures.claudeNarrowEffortMedium },
			{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowEffortAck }
		]);
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		const blocked = plan.agents.map((row: ReturnType<typeof herdrAgent>) =>
			row.pane_id === pane('s-claude') ? { ...row, agent_status: 'blocked' } : row);
		const next = outcome === 'draft' ? frames.ack.replace(/^❯$/m, '❯ typed draft')
			: outcome === 'dialog' ? frames.dialog : frames.ack;
		const replacement = blocked.map((row: ReturnType<typeof herdrAgent>) => {
			if (row.pane_id !== pane('s-claude')) return row;
			if (outcome === 'different session') return { ...row, agent_session: { kind: 'id', value: 'unrelated-session' } };
			if (outcome === 'different pane') return { ...row, pane_id: 'wA:p-moved' };
			return row;
		});
		const processes = outcome === 'different process' ? { [pane('s-claude')]: {
			shell_pid: 42, foreground_process_group_id: 42, foreground_processes: []
		} } : undefined;
		plan.afterRead = [
			{ screen: frames.ack, next, agents: replacement, processes },
			{ screen: frames.ack, next: frames.ack, agents: plan.agents }
		];
		writeFileSync(file, JSON.stringify(plan));
		try {
			const result = await change('s-claude', 'claude-sonnet-5-6', 'medium');
			expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1)))
				.toEqual(outcome === 'settles' ? ['/model', 'up', 's', 'enter', '/effort', 'right', 's'] : ['/model', 'up', 's', 'enter']);
			expect(result.body.entry).toMatchObject({ state: outcome === 'settles' ? 'done' : 'sent', nativePair: { model: 'claude-sonnet-5-6', effort: 'medium' } });
			expect(hcomCalls()).toEqual([]);
		} finally {
			child.kill();
			await child.exited;
		}
	}, 25_000);

test('native model switch: Codex waits for the pinned session to reappear before the first prompt', async () => {
	const child = nativePlan('s-codex', codexIdle, [{
		action: 'agent prompt /model gpt-6.1-sol --reasoning=high',
		screen: acknowledged(codexIdle, '• Model changed to gpt-6.1-sol high for this session only')
	}]);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.afterRead = [
		{ screen: codexIdle, next: codexIdle, agents: plan.agents.filter((row: ReturnType<typeof herdrAgent>) => row.pane_id !== pane('s-codex')) },
		{ screen: codexIdle, next: codexIdle, agents: plan.agents }
	];
	writeFileSync(file, JSON.stringify(plan));
	try {
		const result = await change('s-codex', 'gpt-6.1-sol', 'high');
		expect(herdrActs().filter((args) => args[0] === 'agent')).toEqual([['agent', 'prompt', pane('s-codex'), '/model gpt-6.1-sol --reasoning=high']]);
		expect(result.body.entry).toMatchObject({ state: 'done', nativePair: { model: 'gpt-6.1-sol', effort: 'high' } });
		expect(hcomCalls()).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test('native model switch: Codex waits for its idle composer to finish drawing before dispatch', async () => {
	const partial = '\n\n  GPT 6.1 Sol M';
	const child = nativePlan('s-codex', partial, [{
		action: 'agent prompt /model gpt-6.1-sol --reasoning=high',
		screen: acknowledged(codexIdle, '• Model changed to gpt-6.1-sol high for this session only')
	}]);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.afterRead = { screen: partial, next: codexIdle };
	writeFileSync(file, JSON.stringify(plan));
	try {
		expect((await change('s-codex', 'gpt-6.1-sol', 'high')).body.entry?.state).toBe('done');
		expect(nativeWrites()).toEqual(['/model gpt-6.1-sol --reasoning=high']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test.each(['own command', 'own autocomplete', 'foreign command', 'foreign dialog'])(
	'native model switch: Claude effort opening redraw, %s', async (opening) => {
		const picker = nativeCaptures.claudeNarrowEffortLow;
		const command = opening === 'foreign command' ? '/effort high' : '/effort';
		const composer = claudeIdle.replace(/^❯$/m, `❯ ${command}`);
		const first = opening === 'foreign dialog' ? captured('claude-switch-cached-model.txt')
			: opening === 'own autocomplete' ? '  ❯ /effort           Set effort level for Claude\n' + composer : composer;
		const partial = picker.slice(0, picker.indexOf('←/→ to adjust')).trimEnd();
		const child = nativePlan('s-claude', nativeCaptures.claudeEffortBefore, [
			{ action: 'agent prompt /effort', screen: first },
			{ action: 'pane send-keys right', screen: nativeCaptures.claudeNarrowEffortMedium },
			{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowEffortAck }
		]);
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		if (opening.startsWith('own'))
			plan.afterRead = [{ screen: first, next: partial }, { screen: partial, next: picker }];
		writeFileSync(file, JSON.stringify(plan));
		try {
			const { body } = await change('s-claude', null, 'medium');
			const accepted = opening.startsWith('own');
			expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1)))
				.toEqual(accepted ? ['/effort', 'right', 's'] : ['/effort']);
			expect(body.entry).toMatchObject({ state: accepted ? 'done' : 'sent' });
		} finally {
			child.kill();
			await child.exited;
		}
	}, 25_000);

test('native model switch: Claude effort confirmation waits through a partly erased owned picker', async () => {
	const picker = nativeCaptures.claudeNarrowEffortMedium;
	const rows = picker.split('\n');
	const heading = rows.findIndex((row) => row.trim() === 'Effort');
	const partial = rows.slice(0, heading + 4).join('\n');
	const child = nativePlan('s-claude', nativeCaptures.claudeEffortBefore, [
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowEffortLow },
		{ action: 'pane send-keys right', screen: picker },
		{ action: 'pane send-text s', screen: partial }
	]);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.afterRead = [{ screen: partial, next: nativeCaptures.claudeNarrowEffortAck }];
	writeFileSync(file, JSON.stringify(plan));
	try {
		expect((await change('s-claude', null, 'medium')).body.entry).toMatchObject({ state: 'done' });
		expect(herdrActs().filter((args) => args[0] === 'agent' || args[1].startsWith('send')).map((args) => args.at(-1)))
			.toEqual(['/effort', 'right', 's']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

const nativePairReads = [
	{ action: 'agent prompt /model', screen: nativeCaptures.claudeNarrowModel },
	{ action: 'pane send-keys up', screen: nativeCaptures.claudeNarrowSonnet },
	{ action: 'pane send-text s', screen: captured('claude-switch-cached-model.txt') },
	{ action: 'pane send-keys enter', screen: nativeCaptures.claudeNarrowModelAck },
	{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowEffortLow },
	{ action: 'pane send-keys right', screen: nativeCaptures.claudeNarrowEffortMedium },
	{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowEffortAck }
];

test('native model switch: Claude waits through arbitrary frames before every read after dispatch', async () => {
	const noise = Array.from({ length: 13 }, (_, index) =>
		`paint ${((index + 1) * 0x9e3779b1 >>> 0).toString(36)}\n` +
		['', '❯ a draft\n  second row', 'Switch model?\n❯ 2. No, go back', 'Effort\n──▲───────'][index % 4]);
	const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, nativePairReads);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.nativeReadFault = { kind: 'repaint', pane: pane('s-claude'), steps: nativePairReads.length, frames: noise };
	writeFileSync(file, JSON.stringify(plan));
	try {
		expect((await change('s-claude', 'claude-sonnet-5-6', 'medium')).body.entry).toMatchObject({ state: 'done' });
		expect(nativeWrites()).toEqual(['/model', 'up', 's', 'enter', '/effort', 'right', 's']);
		const reads: { active: boolean; remaining: number }[] = lines(join(fixture.dir, 'native-read-checks.jsonl')).slice(0, 26);
		expect(reads).toHaveLength(26);
		for (let i = 0; i < reads.length; i += 2) {
			expect(reads[i]).toMatchObject({ active: true });
			expect(reads[i + 1]).toMatchObject({ active: false, remaining: reads[i].remaining });
		}
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

for (const width of [46, 47, 62, 119]) {
	test('native model switch: Claude quote does not hide a new native result at ' + width + ' columns', async () => {
		const rule = '─'.repeat(width);
		const before = ['❯ What does this mean?', '  ⎿ Set model to Sonnet 5.6 for this',
			'  session only', '     ◐ medium · /effort', rule, '❯', rule,
			'  Haiku 5.5 M · /project', '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n');
		const child = nativePlan('s-claude', before, nativePairReads);
		try {
			expect((await change('s-claude', 'claude-sonnet-5-6', 'medium')).body.entry)
				.toMatchObject({ state: 'done' });
			expect(nativeWrites()).toEqual(['/model', 'up', 's', 'enter', '/effort', 'right', 's']);
		} finally {
			child.kill();
			await child.exited;
		}
	}, 25_000);
}

test.each(['listing', 'hcom listing', 'link', 'stale roster', 'missing roster'])(
	'native model switch: Claude recovers from one %s fault before every read of a pair', async (kind) => {
		const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, nativePairReads);
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		plan.nativeReadFault = { kind, pane: pane('s-claude'), steps: nativePairReads.length };
		writeFileSync(file, JSON.stringify(plan));
		try {
			expect((await change('s-claude', 'claude-sonnet-5-6', 'medium')).body.entry).toMatchObject({ state: 'done' });
			expect(nativeWrites())
				.toEqual(['/model', 'up', 's', 'enter', '/effort', 'right', 's']);
			const checks: { active: boolean; remaining: number }[] = lines(join(fixture.dir, 'native-read-checks.jsonl')).slice(0, 26);
			expect(checks.filter((check) => check.active).map((check) => check.remaining))
				.toEqual(checks.filter((check) => !check.active).map((check) => check.remaining));
			expect(checks.filter((check) => check.active).length).toBe(13);
		} finally {
			child.kill();
			await child.exited;
		}
	}, 25_000);

const writesAtNativeRead = [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7];
test.each(['pane', 'session', 'name', 'process', 'draft', 'dialog'].flatMap((kind) =>
	writesAtNativeRead.map((count, after) => ({ kind, count, after }))))(
	'native model switch: Claude withholds further keys for a fault during a pair, %j', async ({ kind, count, after }) => {
		const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, nativePairReads);
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		const screen = kind === 'draft' ? claudeIdle.replace(/^❯$/m, '❯ typed draft')
			: kind === 'dialog' ? 'Do you want to proceed?\n❯ 1. Yes\n  2. No' : undefined;
		plan.nativeReadFault = { kind, pane: pane('s-claude'), steps: nativePairReads.length,
			...(screen ? { screen, skipReads: after, durationMs: 20_000 } : { after }) };
		writeFileSync(file, JSON.stringify(plan));
		try {
			expect((await change('s-claude', 'claude-sonnet-5-6', 'medium')).body.entry).toMatchObject({ state: 'sent' });
			expect(nativeWrites())
				.toEqual(['/model', 'up', 's', 'enter', '/effort', 'right', 's'].slice(0, count));
			const checks: { active: boolean }[] = lines(join(fixture.dir, 'native-read-checks.jsonl'));
			expect(checks.slice(0, after + 1).map((check) => check.active)).toEqual([...Array(after).fill(false), true]);
		} finally {
			child.kill();
			await child.exited;
		}
	}, 25_000);

test('native model switch: Claude stops at the switch deadline with a persistent listing failure', async () => {
	const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, nativePairReads);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.nativeReadFault = { kind: 'listing', pane: pane('s-claude'), steps: nativePairReads.length, persistent: true };
	writeFileSync(file, JSON.stringify(plan));
	try {
		const started = performance.now();
		expect((await change('s-claude', 'claude-sonnet-5-6', 'medium')).body.entry).toMatchObject({ state: 'sent' });
		expect(performance.now() - started).toBeGreaterThanOrEqual(14_500);
		expect(nativeWrites())
			.toEqual(['/model']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test.each(['footer', 'native result'])('native model switch: live Codex manual model wins over an older turn, %s', async (evidence) => {
	const box = ['› Ask Codex to do anything', '', '  GPT 6.1 Terra M · /project', '  ? for shortcuts'].join('\n');
	const rule = '─'.repeat(47);
	const hidden = [rule, '› Ask Codex to do anything', rule, '  ? for shortcuts'].join('\n');
	const before = '• Model changed to gpt-6.1-terra medium for this session only\n\n' + (evidence === 'footer' ? box : hidden);
	const child = nativePlan('s-codex', before, [{
		action: 'agent prompt /model gpt-6.1-terra --reasoning=low',
		screen: '• Model changed to gpt-6.1-terra medium for this session only\n\n' +
			'• Model changed to gpt-6.1-terra low for this session only\n\n' + box.replace('Terra M', 'Terra L')
	}]);
	lastTurn('s-codex', 'gpt-6.1-sol');
	try {
		const status: AgentModelStatus = await (await fixture.fetch('/api/agents/model?session=s-codex', { cookie })).json();
		expect(status.resumeCommand).toContain('model="gpt-6.1-terra"');
		expect((await change('s-codex', null, 'low')).body.entry).toMatchObject({
			state: 'done', nativePair: { model: 'gpt-6.1-terra', effort: 'low' }
		});
		expect(nativeWrites()).toEqual(['/model gpt-6.1-terra --reasoning=low']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test('native model switch: Claude keeps the manually selected effort on a model-only request', async () => {
	const before = '❯ /effort\n  ⎿ Set effort level to high (this session only)\n\n     ● high · /effort\n' +
		[divider, '❯', divider, '  ⏵⏵ auto mode on'].join('\n');
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /model', screen: 'Do you want to proceed?\n❯ 1. Yes\n  2. No' }
	]);
	try {
		expect((await change('s-claude', 'claude-haiku-5-5', null)).body.entry).toMatchObject({
			state: 'sent', nativePair: { model: 'claude-haiku-5-5', effort: 'high' }
		});
		expect(nativeWrites()).toEqual(['/model']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test.each([true, false])('native model switch: a confirmed effort alone survives into the copied Claude resume command, known model %s', async (knownModel) => {
	const picker = captured('claude-effort-picker.txt');
	const child = nativePlan('s-claude', claudeIdle, [
		{ action: 'agent prompt /effort', screen: picker },
		{ action: 'pane send-keys right', screen: picker.replace('─▲────────────────────────────────────────', '──────────▲───────────────────────────────') },
		{ action: 'pane send-text s', screen: acknowledged(claudeIdle, effortAck) }
	]);
	const current = join(fixture.dir, 'transcripts', 's-claude.current.json');
	if (knownModel) writeFileSync(current,
		JSON.stringify({ model: 'claude-sonnet-5-6', effort: 'low', time: '2026-10-19T09:00:00Z' }));
	else rmSync(current, { force: true });
	try {
		expect((await change('s-claude', null, 'medium')).body.entry).toMatchObject({ state: 'done' });
		const status: AgentModelStatus = await (await fixture.fetch('/api/agents/model?session=s-claude', { cookie })).json();
		if (knownModel) expect(status.resumeCommand).toContain('--model claude-sonnet-5-6');
		else expect(status.resumeCommand).not.toContain('--model');
		expect(status.resumeCommand).toContain('--effort medium');
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test('native model switch: Codex carries the model from the final input check', async () => {
	const sol = '› Ask Codex to do anything\n\n  GPT 6.1 Sol M · /project\n  ? for shortcuts';
	const terra = sol.replace('Sol M', 'Terra M');
	const child = nativePlan('s-codex', sol, [{
		action: 'agent prompt /model gpt-6.1-terra --reasoning=low',
		screen: '• Model changed to gpt-6.1-terra low for this session only\n\n' + terra.replace('Terra M', 'Terra L')
	}]);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.afterRead = { screen: sol, next: terra };
	writeFileSync(file, JSON.stringify(plan));
	try {
		const result = await change('s-codex', null, 'low');
		expect(nativeWrites()).toEqual(['/model gpt-6.1-terra --reasoning=low']);
		expect(result.body.entry).toMatchObject({ state: 'done', nativePair: { model: 'gpt-6.1-terra', effort: 'low' } });
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test('native model switch: an effort-only receipt carries into a model-only switch with no visible footer', async () => {
	const picker = captured('claude-effort-picker.txt');
	const commandAck = acknowledged(claudeIdle, effortAck);
	const child = nativePlan('s-claude', claudeIdle, [
		{ action: 'agent prompt /effort', screen: picker },
		{ action: 'pane send-keys right', screen: nativeCaptures.claudeNarrowEffortMedium },
		{ action: 'pane send-text s', screen: commandAck },
		...nativePairReads.slice(0, 4),
		{ action: 'agent prompt /effort', screen: nativeCaptures.claudeNarrowEffortMedium },
		{ action: 'pane send-text s', screen: nativeCaptures.claudeNarrowEffortAck }
	]);
	writeFileSync(join(fixture.dir, 'transcripts', 's-claude.current.json'),
		JSON.stringify({ model: 'claude-haiku-5-5', effort: 'low', time: '2026-10-19T09:00:00Z' }));
	try {
		expect((await change('s-claude', null, 'medium')).body.entry).toMatchObject({ state: 'done' });
		const result = await change('s-claude', 'claude-sonnet-5-6', null);
		expect(result.body.entry).toMatchObject({ state: 'done', nativePair: { model: 'claude-sonnet-5-6', effort: 'medium' } });
		expect(nativeWrites()).toEqual(['/effort', 'right', 's', '/model', 'up', 's', 'enter', '/effort', 's']);
		const status: AgentModelStatus = await (await fixture.fetch('/api/agents/model?session=s-claude', { cookie })).json();
		expect(status.resumeCommand).toContain('--model claude-sonnet-5-6 --effort medium');
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

type SettingChange = 'model' | 'effort' | 'pair';
const settingChanges: SettingChange[] = ['model', 'effort', 'pair'];
const settingOrders = settingChanges.flatMap((first) => settingChanges.filter((second) => second !== first)
	.flatMap((second) => [[first, second], [first, second, settingChanges.find((third) => third !== first && third !== second)!]]));

for (const client of ['claude', 'codex'] as const) for (const turn of [false, true]) for (const footer of [false, true]) {
	for (const order of settingOrders) test(`sequential native settings: ${client} turn=${turn} footer=${footer} ${order.join(' then ')}`, async () => {
		const session = 's-' + client;
		const models = client === 'claude' ? ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']
			: ['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra'];
		const levels = ['low', 'medium', 'high'];
		let model = 0;
		let effort = 0;
		const history: string[] = [];
		const idle = () => {
			const name = modelShort(models[model]);
			const status = footer ? [`  ${name} ${levels[effort]} · /project`] : [];
			const box = client === 'claude' ? [divider, '❯', divider, ...status, '  ⏵⏵ auto mode on']
				: [divider, '› Ask Codex to do anything', divider, ...status, '  ? for shortcuts'];
			return [...history, ...box].join('\n');
		};
		const steps: { action: string; screen: string }[] = [];
		const requests: { model: string | null; effort: string | null; expectedModel: string; expectedEffort: string; writes: number }[] = [];
		const modelPicker = (selected: number) => ['  Select model',
			...models.map((id, index) => `  ${selected === index ? '❯' : ' '} ${index + 1}. ${modelShort(id)}`),
			'  s to use this session only · enter to save · esc to cancel'].join('\n');
		const rail = '─'.repeat(44);
		const effortPicker = (selected: number) => ['  Effort',
			'  ' + rail.slice(0, selected * 10 + 1) + '▲' + rail.slice(selected * 10 + 2),
			'  low     medium     high     xhigh      max',
			'  Ultracode  off', '  tab to toggle',
			'  ←/→ to adjust · s to use this session only · enter to save · esc to cancel'].join('\n');
		const initial = idle();
		for (const kind of order) {
			const nextModel = kind === 'effort' ? model : (model + 1) % models.length;
			const nextEffort = kind === 'model' ? effort : (effort + 1) % levels.length;
			const chosenModel = kind === 'effort' ? null : models[nextModel];
			const chosenEffort = kind === 'model' ? null : levels[nextEffort];
			if (client === 'codex') {
				model = nextModel;
				effort = nextEffort;
				history.push(`• Model changed to ${models[model]} ${levels[effort]} for this session only`);
				steps.push({ action: `agent prompt /model ${models[model]} --reasoning=${levels[effort]}`, screen: idle() });
			} else {
				if (chosenModel) {
					steps.push({ action: 'agent prompt /model', screen: modelPicker(model) });
					while (model !== nextModel) {
						const key = model < nextModel ? 'down' : 'up';
						model += key === 'down' ? 1 : -1;
						steps.push({ action: 'pane send-keys ' + key, screen: modelPicker(model) });
					}
					history.push('❯ /model', `  ⎿ Set model to ${modelShort(models[model])} for this session only`);
					steps.push({ action: 'pane send-text s', screen: idle() });
				}
				steps.push({ action: 'agent prompt /effort', screen: effortPicker(effort) });
				while (effort !== nextEffort) {
					const key = effort < nextEffort ? 'right' : 'left';
					effort += key === 'right' ? 1 : -1;
					steps.push({ action: 'pane send-keys ' + key, screen: effortPicker(effort) });
				}
				history.push('❯ /effort', `  ⎿ Set effort level to ${levels[effort]} (this session only)`);
				steps.push({ action: 'pane send-text s', screen: idle() });
			}
			requests.push({ model: chosenModel, effort: chosenEffort, expectedModel: models[model], expectedEffort: levels[effort], writes: steps.length });
		}
		const child = nativePlan(session, initial, steps);
		const setTurn = (model: string, effort: string, time: string) =>
			writeFileSync(join(fixture.dir, 'transcripts', `${session}.current.json`), JSON.stringify({ model, effort, time }));
		setTurn(models[0], levels[0], '2026-10-19T09:00:00Z');
		try {
			for (const [index, request] of requests.entries()) {
				expect((await change(session, request.model, request.effort)).body.entry).toMatchObject({ state: 'done' });
				expect(nativeWrites()).toEqual(steps.slice(0, request.writes).map(({ action }) => action.replace(/^(?:agent prompt|pane send-keys|pane send-text) /, '')));
				const status: AgentModelStatus = await (await fixture.fetch('/api/agents/model?session=' + session, { cookie })).json();
				expect(status.currentSettings).toEqual({ model: request.expectedModel, effort: request.expectedEffort });
				if (client === 'claude') expect(status.resumeCommand).toContain(`--model ${request.expectedModel} --effort ${request.expectedEffort}`);
				else {
					expect(status.resumeCommand).toContain(`model="${request.expectedModel}"`);
					expect(status.resumeCommand).toContain(`model_reasoning_effort="${request.expectedEffort}"`);
				}
				if (turn && index < requests.length - 1)
					setTurn(request.expectedModel, request.expectedEffort, new Date().toISOString());
			}
		} finally {
			child.kill();
			await child.exited;
		}
	}, 40_000);
}

test('native model switch: Claude waits for a client-like child of the pinned process', async () => {
	const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, nativePairReads);
	const dir = mkdtempSync(join(fixture.dir, 'client-child-'));
	const binary = join(dir, 'claude', 'versions', '2.1.999');
	mkdirSync(join(dir, 'claude', 'versions'), { recursive: true });
	copyFileSync('/bin/bash', binary);
	const parent = Bun.spawn(['bash', '-c', 'exec -a claude "$1" -c "$2" fixture "$3"', 'launch', binary, [
		"trap 'if [[ -n ${worker:-} ]]; then kill \"$worker\" 2>/dev/null; fi' EXIT",
		'while [[ ! -e "$1/go" ]]; do sleep .05; done',
		'(exec -a claude /bin/sleep 60) & worker=$!',
		'while [[ $(cat "/proc/$worker/comm") != sleep ]]; do :; done',
		'touch "$1/child-ready"',
		'while [[ ! -e "$1/release-child" ]]; do sleep .05; done',
		'kill "$worker"; wait "$worker"; worker=',
		'while [[ ! -e "$1/finish" ]]; do sleep .05; done'
	].join('\n'), dir], { stdout: 'ignore', stderr: 'ignore' });
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.processes[pane('s-claude')].foreground_processes = [{ pid: parent.pid, name: 'claude', argv: ['claude'] }];
	const barrier = { ready: join(dir, 'read-prompt'), release: join(dir, 'release-prompt') };
	plan.barriers = { 'agent prompt': barrier };
	writeFileSync(file, JSON.stringify(plan));
	let pending: ReturnType<typeof change> | undefined;
	try {
		await until(() => existsSync('/proc/' + parent.pid + '/exe') && realpathSync('/proc/' + parent.pid + '/exe') === binary,
			5_000, 'the pinned Claude fixture has executed');
		pending = change('s-claude', 'claude-sonnet-5-6', 'medium');
		await until(() => existsSync(barrier.ready), 5_000, 'the Claude model command has been sent');
		writeFileSync(join(dir, 'go'), '');
		await until(() => existsSync(join(dir, 'child-ready')), 1_000, 'the pinned process has a live client-like child');
		const reads = () => lines(join(fixture.dir, 'herdr-list-calls.jsonl'))
			.filter((args: string[]) => args[0] === 'pane' && args[1] === 'read' && args[2] === pane('s-claude')).length;
		const before = reads();
		writeFileSync(barrier.release, '');
		await until(() => reads() >= before + 2, 5_000, 'the picker is reread while the child exists');
		expect(herdrActs().filter((args) => args[1].startsWith('send'))).toEqual([]);
		writeFileSync(join(dir, 'release-child'), '');
		expect((await pending).body.entry).toMatchObject({ state: 'done' });
	} finally {
		writeFileSync(barrier.release, '');
		writeFileSync(join(dir, 'release-child'), '');
		writeFileSync(join(dir, 'finish'), '');
		child.kill();
		if (pending) await pending.catch(() => {});
		parent.kill();
		await Promise.all([child.exited, parent.exited]);
	}
}, 25_000);

test.each(['shortcuts', 'wrapped title after applying', 'foreign footer'])(
	'native model switch: Codex handles its unframed composer footer, %s', async (outcome) => {
		const allowed = outcome !== 'foreign footer';
		const footer = allowed ? '  ← for agents · ? for shortcuts   ⚠ 1 warning · f2 to view'
			: '  Are you sure you want to proceed?';
		const composer = ['› Ask Codex to do anything', '', '  gpt-5.4-mini low · /project · Local test', footer].join('\n');
		const ack = '• Model changed to gpt-6.1-sol high for this session only';
		const next = composer.replace('gpt-5.4-mini low', 'GPT-6.1 Sol high fast');
		const applied = ack + '\n\n' + (outcome === 'wrapped title after applying'
			? next.replace(footer, '  title continued…\n' + footer) : next);
		const child = nativePlan('s-codex', composer, [{ action: 'agent prompt /model gpt-6.1-sol --reasoning=high', screen: applied }]);
		try {
			const result = await change('s-codex', 'gpt-6.1-sol', 'high');
			expect(result.body.entry).toMatchObject({ state: allowed ? 'done' : 'refused' });
			expect(herdrActs().filter((args) => args[0] === 'agent').map((args) => args.at(-1)))
				.toEqual(allowed ? ['/model gpt-6.1-sol --reasoning=high'] : []);
		} finally {
			child.kill();
			await child.exited;
		}
	}, 25_000);

test('native model switch: work before the first prompt gets the short refusal', async () => {
	const child = nativePlan('s-claude', nativeCaptures.claudeEffortBefore, []);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	writeFileSync(join(fixture.dir, 'external-calls.jsonl'), '');
	plan.workingBeforeModelWrite = { pane: pane('s-claude'), moment: 'prompt' };
	writeFileSync(file, JSON.stringify(plan));
	try {
		const started = performance.now();
		const { body } = await change('s-claude', null, 'medium');
		expect(performance.now() - started).toBeLessThan(5_000);
		expect(body.entry).toMatchObject({ state: 'refused' });
		expect(body.reason).toContain('它正在工作');
		expect(nativeWrites()).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

const workAfterDispatch = [
	{ stage: 'after /model', commands: 1, skipReads: 0 },
	{ stage: 'after the cached dialog', commands: 4, skipReads: 0 },
	{ stage: 'before /effort', commands: 4, skipReads: 1 }
];
const staleWorkCases = ['stale roster', 'link'].flatMap((kind) => [
	...workAfterDispatch.flatMap((boundary) => [3_000, 6_000].map((durationMs) => ({ kind, ...boundary, durationMs }))),
	{ kind, ...workAfterDispatch[0], durationMs: 20_000 }
]);
test.each(staleWorkCases)(
	'native model switch: single working source after dispatch, %j', async ({ kind, commands, skipReads, durationMs }) => {
		const child = nativePlan('s-claude', nativeCaptures.claudeNarrowBefore, nativePairReads);
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		plan.nativeReadFault = {
			kind, pane: pane('s-claude'), steps: nativePairReads.length,
			remaining: nativePairReads.length - commands, skipReads, durationMs
		};
		writeFileSync(file, JSON.stringify(plan));
		try {
			const { body } = await change('s-claude', 'claude-sonnet-5-6', 'medium');
			const elapsedAtReply = Date.now();
			const samples: { active: boolean; time: number }[] = lines(join(fixture.dir, 'native-read-checks.jsonl'));
			const firstBusy = samples.find((sample) => sample.active);
			expect(firstBusy).toBeDefined();
			const persistent = durationMs === 20_000;
			const expected = ['/model', 'up', 's', 'enter', '/effort', 'right', 's'];
			expect(body.entry).toMatchObject({ state: persistent ? 'sent' : 'done' });
			expect(nativeWrites()).toEqual(persistent ? expected.slice(0, commands) : expected);
			if (persistent) {
				expect(elapsedAtReply - firstBusy!.time).toBeGreaterThanOrEqual(7_750);
				expect(elapsedAtReply - firstBusy!.time).toBeLessThan(10_000);
				expect(body.entry?.error).toContain('請到 Herdr 查看設定是否生效');
			} else {
				expect(samples.find((sample) => !sample.active && sample.time > firstBusy!.time)?.time).toBeGreaterThanOrEqual(firstBusy!.time + durationMs);
			}
		} finally {
			child.kill();
			await child.exited;
		}
	}, 25_000);

test('native model switch: fresh board carries Codex live model into effort-only after a pair', async () => {
	const before = ['› Ask Codex to do anything', '', '  GPT 6.1 Sol M ·…', '  ← for agents      ⚠ 2 warnings · f2 to view'].join('\n');
	const applied = '• Model changed to gpt-6.1-sol low for this\nsession only\n\n' + before.replace('Sol M', 'Sol L');
	const child = nativePlan('s-codex', before, [
		{ action: 'agent prompt /model gpt-6.1-sol --reasoning=low', screen: applied }
	]);
	const dir = join(fixture.dir, 'transcripts');
	rmSync(join(dir, 's-codex.current.json'), { force: true });
	try {
		expect((await change('s-codex', null, 'low')).body.entry).toMatchObject({ state: 'done', nativePair: { model: 'gpt-6.1-sol', effort: 'low' } });
		expect(nativeWrites()).toEqual(['/model gpt-6.1-sol --reasoning=low']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test('Claude closes its owned effort menu after a stalled move, without changing settings', async () => {
	const menu = captured('claude-effort-picker.txt');
	const before = claudeIdle + '\n  Sonnet 5.6 low · /project';
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /effort', screen: menu },
		{ action: 'pane send-keys right', screen: menu },
		{ action: 'pane send-keys esc', screen: before }
	]);
	try {
		const result = await change('s-claude', null, 'medium');
		expect(nativeWrites()).toEqual(['/effort', 'right', 'esc']);
		expect(result).toMatchObject({ status: 409, body: { ok: false, reason: expect.stringContaining('設定未變更'), entry: { state: 'failed' } } });
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test.each([
	['collapsed model', 'claude-model-picker-more-57.txt'],
	['cached-model confirmation', 'claude-switch-cached-recent-53.txt'],
	['expanded model', 'claude-model-picker-expanded-47.txt'],
	['effort', 'claude-effort-picker.txt'],
	['max effort', 'claude-effort-picker-max-47.txt']
])('Claude refuses a page message while its %s menu is open', async (_kind, frame) => {
	const child = nativePlan('s-claude', captured(frame), []);
	try {
		const result = await post('/api/agents/send', { session: 's-claude', text: 'Keep this draft' });
		expect(result.body).toMatchObject({ ok: false, reason: expect.stringContaining('選單') });
		expect(lines(join(fixture.dir, 'inject-calls.jsonl'))).toEqual([]);
		expect(nativeWrites()).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
});

test('Claude turns back from the collapsed model group in the recorded 57-column picker', async () => {
	const model = 'claude-opus-5-6';
	const menu = (name: string) => captured('claude-model-picker-57-' + name + '.txt');
	const before = claudeIdle + '\n  Sonnet 5.6 low · /project';
	const after = acknowledged(claudeIdle, '❯ /model\n  ⎿  Set model to Opus 5.6 for this session only') + '\n  Opus 5.6 low · /project';
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /model', screen: menu('open') },
		{ action: 'pane send-keys down', screen: menu('down1') },
		{ action: 'pane send-keys down', screen: captured('claude-model-picker-more-57.txt') },
		{ action: 'pane send-keys up', screen: menu('down1') },
		{ action: 'pane send-keys up', screen: menu('open') },
		{ action: 'pane send-keys up', screen: menu('up7') },
		{ action: 'pane send-keys up', screen: menu('up8') },
		{ action: 'pane send-text s', screen: after },
		{ action: 'agent prompt /effort', screen: captured('claude-effort-picker.txt') },
		{ action: 'pane send-text s', screen: acknowledged(after, '❯ /effort\n  ⎿ Set effort level to low (this session only)') }
	]);
	try {
		const result = await change('s-claude', model, null);
		expect(nativeWrites()).toEqual(['/model', 'down', 'down', 'up', 'up', 'up', 'up', 's', '/effort', 's']);
		expect(result.body.entry).toMatchObject({ route: 'in-place', state: 'done', nativePair: { model, effort: 'low' } });
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('Claude refuses controller and unlinked Agent messages when the terminal picker is open', async () => {
	const child = nativePlan('s-claude', captured('claude-model-picker-expanded-47.txt'), []);
	try {
		fixture.list([fixture.bound('ctl', 'clio', { session_id: 's-claude' })]);
		await fixture.refresh(cookie);
		const controller = await post('/api/messages', { controllerId: 's-claude', text: 'Keep this draft' });
		expect(controller.body).toMatchObject({ ok: false, reason: expect.stringContaining('選單') });
		hcomPlan({ agents: [hcomAgent('coxa', 's-codex')] });
		await fixture.refresh(cookie);
		const agent = await post('/api/agents/send', { session: 's-claude', text: 'Keep this draft' });
		expect(agent.body).toMatchObject({ ok: false, reason: expect.stringContaining('選單') });
		expect(lines(join(fixture.dir, 'inject-calls.jsonl'))).toEqual([]);
		expect(nativeWrites()).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
});

test('Claude proves an unlisted model after traversing the recorded narrow picker to both ends', async () => {
	const model = 'claude-opus-5-5';
	const menu = (name: string) => captured('claude-model-picker-57-' + name + '.txt');
	const before = claudeIdle + '\n  Sonnet 5.6 low · /project';
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /model', screen: menu('open') },
		{ action: 'pane send-keys down', screen: menu('down1') },
		{ action: 'pane send-keys down', screen: captured('claude-model-picker-more-57.txt') },
		{ action: 'pane send-keys up', screen: menu('down1') },
		{ action: 'pane send-keys up', screen: menu('open') },
		{ action: 'pane send-keys up', screen: menu('up7') },
		{ action: 'pane send-keys up', screen: menu('up8') },
		{ action: 'pane send-keys up', screen: menu('up9') },
		{ action: 'pane send-keys esc', screen: before }
	]);
	try {
		hcomPlan({ resumed: hcomAgent('clio', 's-claude', 'listening', 'wA:p-back'), resumedHerdr: herdrAgent('s-claude', 'wA:p-back') });
		const result = await change('s-claude', model, null);
		expect(nativeWrites()).toEqual(['/model', 'down', 'down', 'up', 'up', 'up', 'up', 'up', 'esc']);
		expect(result.body.entry).toMatchObject({ route: 'restart' });
		expect(hcomCalls().find((args) => args[0] === 'r')?.join(' ')).toContain('--model claude-opus-5-5 --effort low');
	} finally {
		child.kill();
		await child.exited;
	}
}, 30_000);

test('Claude closes the just-opened model picker when the short pane omits its model list', async () => {
	const menu = captured('claude-model-picker-clipped-53.txt');
	const before = claudeIdle + '\n  Sonnet 5.6 medium · /project';
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /model', screen: menu },
		{ action: 'pane send-keys esc', screen: before }
	]);
	try {
		const result = await change('s-claude', 'claude-opus-5-6', null);
		expect(nativeWrites()).toEqual(['/model', 'esc']);
		expect(result).toMatchObject({ status: 409, body: { ok: false, reason: expect.stringContaining('設定未變更'), entry: { state: 'failed' } } });
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test('Claude applies compact low effort and refuses a message while the endpoint is already open', async () => {
	const low = captured('claude-effort-picker-compact-low-44.txt');
	const medium = low.replace('low ›', '‹ medium ›');
	const before = claudeIdle + '\n  Haiku 5.5 medium · /project';
	const after = acknowledged(claudeIdle, '❯ /effort\n  ⎿ Set effort level to low (this session only)') + '\n  Haiku 5.5 low · /project';
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /effort', screen: medium },
		{ action: 'pane send-keys left', screen: low },
		{ action: 'pane send-text s', screen: after }
	]);
	try {
		expect((await change('s-claude', null, 'low')).body.entry).toMatchObject({ state: 'done', nativePair: { effort: 'low' } });
		expect(nativeWrites()).toEqual(['/effort', 'left', 's']);
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		plan.screens[pane('s-claude')] = [low];
		writeFileSync(file, JSON.stringify(plan));
		const result = await post('/api/agents/send', { session: 's-claude', text: 'Keep this draft' });
		expect(result.body).toMatchObject({ ok: false, reason: expect.stringContaining('選單') });
		expect(lines(join(fixture.dir, 'inject-calls.jsonl'))).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test.each([
	['session-only', 'enter'],
	['save footer', 's']
])('Claude uses the selected max effort picker’s %s action', async (kind, key) => {
	const max = captured('claude-effort-picker-compact-max-44.txt');
	const standard = max.replace(/enter to use this\s+session only/, 's to use this session\n  only · enter to save');
	const xhigh = standard.replace('‹ max', '‹ xhigh ›');
	const before = claudeIdle + '\n  Opus 5.6 xhigh · /project';
	const after = acknowledged(claudeIdle, '❯ /effort\n  ⎿ Set effort level to max (this session only)') + '\n  Opus 5.6 max · /project';
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /effort', screen: xhigh },
		{ action: 'pane send-keys right', screen: kind === 'session-only' ? max : standard },
		{ action: key === 'enter' ? 'pane send-keys enter' : 'pane send-text s', screen: after }
	]);
	try {
		expect((await change('s-claude', null, 'max')).body.entry).toMatchObject({ state: 'done', nativePair: { effort: 'max' } });
		expect(nativeWrites()).toEqual(['/effort', 'right', key]);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test('Claude does not press Enter if max acquires a save footer before input', async () => {
	const max = captured('claude-effort-picker-compact-max-44.txt');
	const standard = max.replace(/enter to use this\s+session only/, 's to use this session\n  only · enter to save');
	const before = claudeIdle + '\n  Opus 5.6 xhigh · /project';
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /effort', screen: standard.replace('‹ max', '‹ xhigh ›') },
		{ action: 'pane send-keys right', screen: max },
		{ action: 'pane send-keys esc', screen: before }
	]);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.afterRead = { screen: max, next: standard };
	writeFileSync(file, JSON.stringify(plan));
	try {
		expect((await change('s-claude', null, 'max')).body.entry).toMatchObject({ state: 'failed' });
		expect(nativeWrites()).toEqual(['/effort', 'right', 'esc']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test.each(['initially', 'before apply'])('Claude closes unchanged if Ultracode is on %s', async (when) => {
	const low = captured('claude-effort-picker-compact-low-44.txt');
	const medium = low.replace('low ›', '‹ medium ›');
	const enabledLow = captured('claude-effort-picker-ultracode-compact-low-44.txt');
	const enabledMedium = captured('claude-effort-picker-ultracode-compact-medium-44.txt');
	const before = claudeIdle + '\n  Opus 5.6 medium · /project';
	const initial = when === 'initially';
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /effort', screen: initial ? enabledMedium : medium },
		...(!initial ? [{ action: 'pane send-keys left', screen: low }] : []),
		{ action: 'pane send-keys esc', screen: before }
	]);
	if (!initial) {
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		plan.afterRead = { screen: low, next: enabledLow };
		writeFileSync(file, JSON.stringify(plan));
	}
	try {
		expect((await change('s-claude', null, 'low')).body.entry).toMatchObject({ state: 'failed' });
		expect(nativeWrites()).toEqual(initial ? ['/effort', 'esc'] : ['/effort', 'left', 'esc']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test.each([
	['max', 'on'],
	['xhigh', 'on'],
	['max', 'missing'],
	['xhigh', 'partial'],
	['max', 'changes before apply'],
])('Claude closes the wide %s picker unchanged when Ultracode is %s', async (effort, state) => {
	const off = captured(`claude-effort-picker-wide-off-${effort}-80.txt`);
	const on = captured(`claude-effort-picker-wide-on-${effort}-80.txt`);
	const before = claudeIdle + '\n  Opus 5.6 medium · /project';
	const opening = state === 'on' ? on : state === 'missing' ? off.replace(/ {2,}Ultracode  off/, '')
		: state === 'partial' ? off.replace('Ultracode  off', 'Ultracode  o') : off;
	const child = nativePlan('s-claude', before, [
		{ action: 'agent prompt /effort', screen: opening },
		{ action: 'pane send-keys esc', screen: before },
	]);
	if (state === 'changes before apply') {
		const file = join(fixture.dir, 'herdr.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		plan.afterRead = { screen: off, next: on };
		writeFileSync(file, JSON.stringify(plan));
	}
	try {
		expect((await change('s-claude', null, effort)).body.entry).toMatchObject({ state: 'failed' });
		expect(nativeWrites()).toEqual(['/effort', 'esc']);
	} finally {
		child.kill();
		await child.exited;
	}
}, 25_000);

test.each(['on', 'unreadable'])('Claude refuses a page message while the wide effort toggle is %s', async (state) => {
	const on = captured('claude-effort-picker-wide-on-low-80.txt');
	const picker = state === 'on' ? on : on.replace('Ultracode  on', 'Ultracode  o');
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	(plan.screens ??= {})[pane('s-claude')] = [picker];
	writeFileSync(file, JSON.stringify(plan));
	const result = await post('/api/agents/send', { session: 's-claude', text: 'Keep this draft' });
	expect(result.body).toMatchObject({ ok: false, reason: expect.stringContaining('選單') });
	expect(lines(join(fixture.dir, 'inject-calls.jsonl'))).toEqual([]);
});
