// Switching and closing an agent hcom has no PID for (`hcom start --as` registered it again, #776).
// Herdr, hcom and the helper are fakes that behave as hcom 0.7.31 and Herdr 0.9.5 were seen to with
// disposable agents: the refusal's exact words, which leave out the tag; the pane's foreground,
// `hcom pty` with the client as its child on another terminal; the launch script turned into
// `bash -l` under the same PID after `/exit`; Herdr still listing the ended client. The processes
// are real children of this test, so "gone" is read from /proc; what the fakes stand in for was
// checked with real agents by hand. Nothing here touches a real agent.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentActionResponse } from '../../src/lib/board/agent-actions.ts';
import type { SwitchResponse } from '../../src/lib/board/models.ts';
import { appendSent } from '../../src/lib/server/sent-log.ts';
import { NODE, startFixture, until, type Fixture } from '../harness.ts';
import { withOwner } from '../with-owner.ts';

let fixture: Fixture;
let cookie: string;
/** The other board's state folder; its log is empty unless a test writes one. */
const peerDir = mkdtempSync(join(tmpdir(), 'lat-untracked-peer-'));
const OWN_PANE = 'wA:p-board';

// Each run's own: the board looks on the whole host for a client of this session or pane, so one
// another run started must not count as this run's.
const SESSION = randomUUID();
const PANE = `wA:p1${process.pid}`;
const HOLD = `${PANE}-split`;
const SHELL = 4242;
const NAME = 'lat-clio';
const REFUSAL = "Error: No tracked PID for 'clio' — use 'hcom stop clio' instead";

beforeAll(async () => {
	fixture = await startFixture({
		env: {
			HERDR_PANE_ID: OWN_PANE,
			LAT_BOARD_PEER_STATE_DIR: peerDir,
			LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2',
			LAT_BOARD_HCOM_TIMEOUT_SECONDS: '2',
			LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS: '2'
		}
	});
	cookie = await fixture.login();
	mkdirSync(join(fixture.dir, 'bin'));
	// Named as the real programs, so the board tells them by their command lines.
	for (const [client, version] of [['claude', '2.1.250'], ['codex', '0.179.0']]) {
		writeFileSync(join(fixture.dir, 'bin', client), 'setInterval(() => {}, 1e6);');
		const dir = join(fixture.dir, client, 'versions');
		mkdirSync(dir, { recursive: true });
		copyFileSync(NODE, join(dir, version), constants.COPYFILE_FICLONE);
	}
	writeFileSync(
		join(fixture.dir, 'bin', 'hcom'),
		`const client = process.argv[3];
		const version = client === 'claude' ? '2.1.250' : '0.179.0';
		const join = require('node:path').join;
		const binary = join(__dirname, '..', client, 'versions', version);
		const child = require('node:child_process').spawn(binary, [join(__dirname, client), ...process.argv.slice(4)], { argv0: 'node', stdio: 'ignore' });
		child.on('exit', () => process.exit());
		process.on('SIGTERM', () => child.kill());
		console.log(child.pid);`
	);
});
afterAll(async () => {
	await fixture.cleanup();
	rmSync(peerDir, { recursive: true, force: true });
});

const integrations = () => join(fixture.dir, 'home', '.hcom', 'integrations');
let ptys: ChildProcess[] = [];
/** A client under `hcom pty`, as hcom starts one: their PIDs. */
async function startClient(client: string, args: string[]): Promise<{ pty: number; client: number }> {
	const pty = spawn(...withOwner(['node', join(fixture.dir, 'bin', 'hcom'), 'pty', client, ...args], 'TERM'), {
		env: { PATH: process.env.PATH ?? '', HCOM_PROCESS_ID: 'some-process' },
		stdio: ['ignore', 'pipe', 'ignore']
	});
	ptys.push(pty);
	let printed = '';
	pty.stdout!.on('data', (chunk) => (printed += chunk));
	await until(() => printed.includes('\n'), 5_000, 'the stand-in client');
	const pid = Number(printed);
	await until(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(`/bin/${client}`), 5_000, 'its command line');
	return { pty: pty.pid!, client: pid };
}
/** A real process to stand in for a pane's shell; with a stand-in client under it when `job`. */
async function startShell(job = false): Promise<{ pid: number }> {
	const shell = job
		? spawn(...withOwner(['node', join(fixture.dir, 'bin', 'hcom'), 'pty', 'claude'], 'TERM'), { env: { PATH: process.env.PATH ?? '' }, stdio: ['ignore', 'pipe', 'ignore'] })
		: spawn('sleep', ['600'], { stdio: 'ignore' });
	ptys.push(shell);
	if (job) {
		let printed = '';
		shell.stdout!.on('data', (chunk) => (printed += chunk));
		await until(() => printed.includes('\n'), 5_000, 'the background client');
		await until(() => readFileSync(`/proc/${Number(printed)}/cmdline`, 'utf8').includes('/bin/claude'), 5_000, 'its command line');
	}
	return { pid: shell.pid! };
}
/** The recorded command line after the program, with this fixture's hcom folder, changed by `by`. */
const recorded = (real: string[], hcomDir: string, by: (words: string[]) => string[]) =>
	by(real.slice(real.indexOf('/usr/bin/codex') + 1).map((word) => word.replaceAll('/hcom-dir', hcomDir)));
/** Whether the process is the stand-in itself: `withOwner`'s steps before it name it in their arguments too. */
const runsClaude = (pid: number) => /^node\0[^\0]*\/bin\/claude\0/.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
const alive = (pid: number) => existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));

/** The settings file hcom writes for an ordinary Claude, as recorded (see its `about`). */
const { settings: recordedSettings } = JSON.parse(readFileSync(join(import.meta.dir, '../fixtures/hcom-claude-settings.json'), 'utf8')) as { settings: { permissions: { allow: string[] } } };
/** What hcom adds after a Claude's own arguments; `merged` is a `--settings` value it took in. */
function claudeTail(merged: object = {}) {
	mkdirSync(join(integrations(), 'claude', 'abc'), { recursive: true });
	const settings = join(integrations(), 'claude', 'abc', 'settings.json');
	writeFileSync(
		settings,
		JSON.stringify({
			...recordedSettings,
			...merged,
			// hcom's own rules with its usual settings (`auto_approve`), next to the agent's.
			permissions: {
				...(merged as { permissions?: object }).permissions,
				allow: [...((merged as { permissions?: { allow?: string[] } }).permissions?.allow ?? []), ...recordedSettings.permissions.allow]
			}
		})
	);
	return ['--plugin-dir', join(integrations(), 'claude-mod', 'x'), '--settings', settings];
}
const CODEX_TAIL = [
	...['-c', 'features.hooks=true', '-c', 'hooks.Stop=[{ "hooks" = [{ "command" = "hcom codex-stop", "type" = "command" }] }]'],
	// With hcom's usual settings (`auto_trust_workspace`).
	...['-c', 'projects={ "/projects/a" = { trust_level = "trusted" } }', 'Reply OK'],
	...['-c', 'developer_instructions="""\n<hcom_system_context>\nx\n</hcom_system_context>"""']
];

const claudeScreen = (draft = '') => ['╭', '─'.repeat(40), `❯ ${draft}`, '─'.repeat(40), '  ⏸ manual mode on'].join('\n');
const codexScreen = () => ['• OK', '', '› Ask Codex to do anything', '', '  GPT 6.1 Terra low · ~/x'].join('\n');
const rule = '─'.repeat(40);
const dialogScreen = [rule, '  Do you want to proceed?', '  ❯ 1. Yes', '    2. No'].join('\n');

let running: { pty: number; client: number };
let clientName: 'claude' | 'codex';
const herdrAgent = (fields: object = {}) => ({
	agent: clientName,
	agent_session: { kind: 'id', value: SESSION },
	agent_status: 'idle',
	cwd: '/projects/a',
	pane_id: PANE,
	tab_id: 'wA:t1',
	workspace_id: 'wA',
	...fields
});
const untracked = (fields: object = {}) => ({
	name: NAME,
	base_name: 'clio',
	tag: 'lat',
	session_id: SESSION,
	status: 'listening',
	tool: clientName,
	process_bound: true,
	launch_context: {},
	untracked: true,
	...fields
});
const plainPane = (id: string) => ({ pane_id: id, tab_id: 'wA:t1', workspace_id: 'wA', cwd: '/projects/a' });
/** Herdr's lists for the test. A pane the board split off stays, with its shell, whatever the test
 *  changes: Herdr would keep it. */
function setHerdr(fields: object = {}) {
	const script = running.pty + 100_000_000;
	const file = join(fixture.dir, 'herdr.json');
	const before = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
	const split = (before.panes ?? []).filter((pane: { pane_id: string }) => pane.pane_id.endsWith('-split'));
	const plan: Record<string, any> = {
		legacyModelSwitch: 'existing-screen',
		agents: [herdrAgent()],
		panes: [plainPane(PANE), { ...plainPane('wA:p9'), tab_id: 'wA:t9' }],
		workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
		tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: 'one' }, { tab_id: 'wA:t9', workspace_id: 'wA', label: 'nine' }],
		processes: {
			[PANE]: {
				pane_id: PANE,
				shell_pid: SHELL,
				foreground_process_group_id: script,
				foreground_processes: [
					{ pid: script, name: 'bash', argv: ['bash', '/x/launch/hcom_1.sh'] },
					{ pid: running.pty, name: 'hcom', argv: ['/x/bin/hcom', 'pty', clientName, '--hcom-tool-path', `/x/${clientName}`] }
				]
			}
		},
		screens: { [PANE]: [clientName === 'claude' ? claudeScreen() : codexScreen()] },
		exitOnPrompt: { [PANE]: { ends: running.client, foreground: [{ pid: script, name: 'bash', argv: ['bash', '-l'] }] } },
		...fields
	};
	for (const pane of split) {
		if (plan.panes.some((listed: { pane_id: string }) => listed.pane_id === pane.pane_id)) continue;
		plan.panes = [...plan.panes, pane];
		if (before.processes?.[pane.pane_id]) plan.processes = { ...plan.processes, [pane.pane_id]: before.processes[pane.pane_id] };
	}
	writeFileSync(file, JSON.stringify(plan));
}
const setHcom = (fields: object = {}) =>
	fixture.setHcom({
		holdTerminal: true,
		agents: [untracked()],
		mustBeGone: [running.client],
		resumed: { name: NAME, tag: 'lat', session_id: SESSION, status: 'listening', process_bound: true, launch_context: { pane_id: HOLD } },
		resumedHerdr: herdrAgent({ pane_id: HOLD }),
		names: ['clio'],
		...fields
	});
async function agent(client: 'claude' | 'codex', args: string[]) {
	clientName = client;
	running = await startClient(client, args);
	rmSync(join(fixture.dir, 'herdr.json'), { force: true });
	setHerdr();
	setHcom();
	const transcripts = join(fixture.dir, 'transcripts');
	mkdirSync(transcripts, { recursive: true });
	writeFileSync(join(transcripts, `${SESSION}.jsonl`), JSON.stringify({ kind: 'user', text: 'hi', time: '2026-01-01T00:00:00Z' }) + '\n');
	writeFileSync(join(transcripts, `${SESSION}.current.json`), JSON.stringify({ model: 'the-model', effort: 'medium', time: '2026-01-01T00:00:00Z' }));
	await fixture.refresh(cookie);
}
const claude = (args = ['--model', 'claude-sonnet-5-5', '--effort', 'low', '--append-system-prompt', 'Be brief.'], merged = {}) =>
	agent('claude', [...args, '--resume', SESSION, ...claudeTail(merged)]);
const codex = () => agent('codex', ['resume', SESSION, '--no-daemon', '--add-dir', '/shared', ...CODEX_TAIL]);

beforeEach(async () => {
	for (const file of ['herdr-calls.jsonl', 'hcom.json', 'hcom-calls.jsonl', 'hcom-added.json', 'hcom-events.jsonl']) rmSync(join(fixture.dir, file), { force: true });
	rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
	rmSync(join(fixture.dir, 'hcom-paused'), { recursive: true, force: true });
	// hcom keeps no launch arguments for an agent registered again.
	writeFileSync(join(fixture.dir, 'launch-args.json'), JSON.stringify({ [SESSION]: [] }));
	fixture.list([]);
});
afterEach(() => {
	// By PID: only what this test started.
	for (const pty of ptys) pty.kill();
	ptys = [];
});

const lines = (file: string): any[] => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const hcomCalls = (): string[][] => lines(join(fixture.dir, 'hcom-calls.jsonl')).map((call: { args: string[] }) => call.args);
const resumes = () => hcomCalls().filter((args) => args[0] === 'r');
const herdrActs = (): string[][] => lines(join(fixture.dir, 'herdr-calls.jsonl')).filter((call: string[]) => !['pane list', 'workspace list'].includes(call.slice(0, 2).join(' ')));
const exits = () => herdrActs().filter((call) => call[1] === 'prompt');
const herdrPlan = () => JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
const panes = (): string[] => herdrPlan().panes.map((pane: { pane_id: string }) => pane.pane_id);
const pauseKept = () => existsSync(join(fixture.dir, 'hcom-paused', `${SESSION}.json`));

async function post<T>(path: string, body: object): Promise<{ status: number; body: T }> {
	const response = await fixture.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: SESSION, ...body }), cookie });
	return { status: response.status, body: await response.json() };
}
const change = (model: string | null, effort: string | null) => post<SwitchResponse>('/api/agents/model', { model, effort });
const carryOn = () => change(null, null);
const close = () => post<AgentActionResponse>('/api/agents/close', {});

/** The switch went through: stopped in order, its old pane closed, one resume with these arguments. */
function expectSwitched(args: string[]) {
	expect(alive(running.client)).toBe(false);
	expect(hcomCalls().map((call) => call[0])).toEqual(['kill', 'stop', 'r']);
	expect(exits()).toEqual([['agent', 'prompt', PANE, '/exit']]);
	expect(resumes()).toEqual([['r', SESSION, '--terminal', 'herdr-reuse', '--no-run-here', '--go', ...args]]);
	expect(panes()).not.toContain(PANE);
	expect(panes()).toContain(HOLD);
	expect(pauseKept()).toBe(false);
}
/** Nothing was done to the agent, and the reason does not send the user to a bare `hcom stop`. */
function expectUntouched(reason: string | null, checkedKill = true) {
	expect(alive(running.client)).toBe(true);
	expect(hcomCalls()).toEqual(checkedKill ? [['kill', NAME]] : []);
	expect(exits()).toEqual([]);
	expect(panes()).toEqual([PANE, 'wA:p9']);
	expect(pauseKept()).toBe(false);
	expect(reason).not.toContain('hcom stop');
}

for (const [what, model, effort, args] of [
	['effort', null, 'high', ['--effort', 'high']],
	['model', 'claude-opus-5-6', null, ['--model', 'claude-opus-5-6', '--effort', 'medium']],
	['model and effort', 'claude-opus-5-6', 'high', ['--model', 'claude-opus-5-6', '--effort', 'high']]
] as const) {
	test(`a Claude agent with no tracked PID: switching its ${what} ends it first, then resumes it once with its own arguments and the new ones`, async () => {
		await claude();
		const { status, body } = await change(model, effort);
		expect(body.reason).toBeNull();
		expect(status).toBe(200);
		expectSwitched(['--model', 'claude-sonnet-5-5', '--effort', 'low', '--append-system-prompt', 'Be brief.', ...args]);
	}, 20_000);
}

test('a Codex agent with no tracked PID keeps its own arguments when its effort is switched', async () => {
	await codex();
	const { status, body } = await change(null, 'high');
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expectSwitched(['--no-daemon', '--add-dir', '/shared', '-c', 'model_reasoning_effort="high"']);
}, 20_000);

for (const [what, model, effort, given] of [
	['its model', 'gpt-6-astra', null, ['-c', 'model="gpt-6-astra"', '-c', 'model_reasoning_effort="medium"']],
	['its model and effort', 'gpt-6-astra', 'high', ['-c', 'model="gpt-6-astra"', '-c', 'model_reasoning_effort="high"']]
] as const) {
	test(`a Codex agent with no tracked PID, started without --model, has ${what} switched: one resume, after its old process is gone`, async () => {
		// As a real one was seen after `hcom r` (codex-cli 0.164.0): its session, then its own arguments.
		// What hcom adds after them is as recorded from another Codex (`hcom-codex-command-line.json`).
		const { codex: real } = JSON.parse(readFileSync(join(import.meta.dir, '../fixtures/hcom-codex-command-line.json'), 'utf8')) as { codex: string[] };
		const added = recorded(real, join(fixture.dir, 'home', '.hcom'), (words) => words.slice(words.indexOf('features.hooks=true') - 1));
		await agent('codex', ['resume', SESSION, '-c', 'model_reasoning_effort="low"', ...added]);
		const { status, body } = await change(model, effort);
		expect(body.reason).toBeNull();
		expect(status).toBe(200);
		// The fake refuses a resume while the old client runs (`mustBeGone`), so it was gone by then.
		expectSwitched(['-c', 'model_reasoning_effort="low"', ...given]);
		const [resume] = resumes();
		expect(resume.filter((word) => word === SESSION)).toHaveLength(1);
		expect(resume.filter((word) => word === 'resume' || word === 'model_reasoning_effort="low"')).toEqual(['model_reasoning_effort="low"']);
		expect(resume.filter((word) => word === 'model="gpt-6-astra"')).toHaveLength(1);
		expect(resume.join(' ')).not.toMatch(/features\.hooks|hooks\.|projects=|writable_roots|developer_instructions|Reply OK/);
	}, 20_000);
}

test('a Codex relaunched by a permission switch, in a mode the board does not know, gives its session once', async () => {
	// As seen live: hcom's default option comes before the conversation such a launch resumes.
	await agent('codex', ['--no-daemon', 'resume', SESSION, '--add-dir', '/shared', ...CODEX_TAIL]);
	const { body } = await change(null, 'high');
	expect(body.reason).toBeNull();
	expectSwitched(['--no-daemon', '--add-dir', '/shared', '-c', 'model_reasoning_effort="high"']);
}, 20_000);

test('switching to bypass permissions restarts it with bypass on, though its own settings turned it off', async () => {
	await claude(['--model', 'claude-sonnet-5-5', '--permission-mode', 'default'], { permissions: { disableBypassPermissionsMode: 'disable' } });
	// Its screen never reaches bypass permissions: a whole round of Shift+Tab leads to the restart.
	setHerdr({ screens: { [PANE]: [claudeScreen(), claudeScreen().replace('⏸ manual mode', '⏵⏵ auto mode')] } });
	const { status, body } = await post<SwitchResponse>('/api/agents/permission', { mode: 'bypassPermissions' });
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expectSwitched([
		...['--model', 'claude-sonnet-5-5', '--permission-mode', 'default', '--settings', '{"permissions":{"disableBypassPermissionsMode":"disable"}}'],
		...['--settings', '{"permissions":{}}', '--dangerously-skip-permissions']
	]);
}, 30_000);

test('a Codex permission switch launches its conversation afresh with its own arguments, which hcom lost', async () => {
	await codex();
	setHcom({ launched: [null, null, { name: 'clio', session_id: null, status: 'listening', launch_context: { pane_id: HOLD } }], names: [null, null, 'clio'] });
	const { body } = await post<SwitchResponse>('/api/agents/permission', { mode: 'full-access' });
	expect(body.reason).toBeNull();
	expect(alive(running.client)).toBe(false);
	const launch = hcomCalls().at(-1)!;
	expect(hcomCalls().map((call) => call[0])).toEqual(['kill', 'stop', 'codex']);
	expect(launch.slice(launch.indexOf('resume'))).toEqual([
		...['resume', SESSION, '--no-daemon', '--add-dir', '/shared'],
		...['-c', 'model="the-model"', '-c', 'model_reasoning_effort="medium"'],
		...launch.slice(launch.indexOf('model_reasoning_effort="medium"') + 1)
	]);
}, 20_000);

test('a Codex permission switch replays the pending native pair along with recovered process arguments', async () => {
	await codex();
	appendSent(join(fixture.dir, 'board-state'), {
		kind: 'switch', id: randomUUID(), time: new Date().toISOString(), controllerId: SESSION,
		client: 'codex', hcomName: NAME, pane: PANE, from: null, to: { model: 'gpt-6-astra', effort: 'high' },
		route: 'in-place', state: 'sent', error: null, nativePair: { model: 'gpt-6-astra', effort: 'high' }
	});
	setHcom({ launched: [null, null, { name: 'clio', session_id: null, status: 'listening', launch_context: { pane_id: HOLD } }], names: [null, null, 'clio'] });
	const { body } = await post<SwitchResponse>('/api/agents/permission', { mode: 'full-access' });
	expect(body.reason).toBeNull();
	const launch = hcomCalls().at(-1)!;
	expect(launch.slice(launch.indexOf('resume'), launch.indexOf('model_reasoning_effort="high"') + 1)).toEqual([
		'resume', SESSION, '--no-daemon', '--add-dir', '/shared', '-c', 'model="gpt-6-astra"', '-c', 'model_reasoning_effort="high"'
	]);
}, 20_000);

test('an agent with no conversation yet starts afresh with its own arguments, which hcom lost', async () => {
	await claude();
	for (const file of [`${SESSION}.jsonl`, `${SESSION}.current.json`]) rmSync(join(fixture.dir, 'transcripts', file));
	setHcom({ launched: [null, null, { name: 'nova', session_id: 'new', status: 'listening', launch_context: { pane_id: HOLD } }], names: [null, null, 'nova'] });
	const { body } = await change(null, 'high');
	expect(body.reason).toBeNull();
	expect(alive(running.client)).toBe(false);
	expect(hcomCalls().map((call) => call[0])).toEqual(['kill', 'stop', 'claude']);
	expect(hcomCalls().at(-1)!.slice(-8)).toEqual(['--model', 'claude-sonnet-5-5', '--effort', 'low', '--append-system-prompt', 'Be brief.', '--effort', 'high']);
}, 20_000);

test('a Codex started with --model, which hcom forgot, is not ended for a model it could not take', async () => {
	await agent('codex', ['--model', 'gpt-6.1-terra', ...CODEX_TAIL]);
	const { status, body } = await change('gpt-6.1-sol', null);
	expect(status).toBe(409);
	expect(body.reason).toContain('只能改思考強度');
	expectUntouched(body.reason);
}, 20_000);

/** The log line of a switch the board left `stop-failed` before this fix. */
function oldEntry() {
	return {
		id: 'ada44c6f', kind: 'switch', time: new Date().toISOString(), controllerId: SESSION, hcomName: NAME, client: clientName, from: null,
		to: { model: null, effort: 'high' }, route: 'restart', state: 'stop-failed', error: `停止失敗，沒有接回：${REFUSAL}`, pane: PANE,
		agent: { name: NAME, folder: '/projects/a', workspace: 'wA', workspaceLabel: 'Alpha', workspaceNumber: 1 }
	};
}
function writeSwitch(entry: object) {
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	writeFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), JSON.stringify(entry) + '\n');
}
const oldFailure = () => writeSwitch(oldEntry());

test('繼續切換 recovers a switch an earlier board left stop-failed, also after a restart', async () => {
	await claude();
	oldFailure();
	await fixture.stop();
	await fixture.start();
	cookie = await fixture.login();
	const { status, body } = await carryOn();
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ id: 'ada44c6f' });
	expectSwitched(['--model', 'claude-sonnet-5-5', '--effort', 'low', '--append-system-prompt', 'Be brief.', '--effort', 'high']);
}, 30_000);

test('放棄切換 closes a restart switch kept by an earlier board without touching the client', async () => {
	await claude();
	oldFailure();
	await fixture.stop();
	await fixture.start();
	cookie = await fixture.login();

	const { status, body } = await post<SwitchResponse>('/api/agents/model/abandon', {});
	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ id: 'ada44c6f', route: 'restart', state: 'abandoned', open: false });
	expect(alive(running.client)).toBe(true);
	expect(hcomCalls()).toEqual([]);
	const mutations = ['pane split', 'tab create', 'pane move', 'pane run', 'pane close', 'pane send-keys', 'pane send-text', 'agent prompt', 'agent send-keys'];
	expect(herdrActs().filter((call) => mutations.includes(call.slice(0, 2).join(' ')))).toEqual([]);
}, 30_000);

test('繼續切換 after the user ran hcom stop by hand ends the client still running, and only then resumes', async () => {
	await claude();
	oldFailure();
	setHcom({ agents: [] });
	const { status, body } = await carryOn();
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expect(alive(running.client)).toBe(false);
	expect(hcomCalls().map((call) => call[0])).toEqual(['r']);
	expect(exits()).toHaveLength(1);
	expect(panes()).not.toContain(PANE);
}, 20_000);

test('繼續切換 does not end a client the other board has begun to wake while it was being checked', async () => {
	await claude();
	oldFailure();
	setHcom({ agents: [] });
	// Holds the reading of its screen: only the checks of the client still running read it, after the
	// board's first look at the other board.
	setHerdr({ slowMs: { 'pane read': 1_000 } });
	const checks = join(fixture.dir, 'external-calls.jsonl');
	rmSync(checks, { force: true });
	try {
		const carrying = carryOn();
		await until(() => existsSync(checks) && readFileSync(checks, 'utf8').includes('"pane","read"'), 5_000, 'the reading of its screen');
		appendSent(peerDir, { id: 'peer-wake', kind: 'wake', time: new Date().toISOString(), controllerId: SESSION, hcomName: NAME, text: '', route: 'resume', herdrWorkspace: 'wA', herdrWorkspaceLabel: 'Alpha', workspaceCreated: false, resumedName: null, pane: null, extraArgs: [], switchId: null, outcome: 'pending', error: null });
		expect((await carrying).body.reason).toContain('另一個看板正在喚醒它');
		expect(alive(running.client)).toBe(true);
		expect(exits()).toEqual([]);
		expect(hcomCalls()).toEqual([]);
	} finally {
		rmSync(join(peerDir, 'sent-log.jsonl'), { force: true });
	}
}, 20_000);

test('繼續切換 after the client ended but its pane stayed resumes without typing /exit; while Herdr still lists it, it waits', async () => {
	await claude();
	oldFailure();
	setHcom({ agents: [] });
	process.kill(running.client, 'SIGTERM');
	await until(() => !alive(running.client), 5_000, 'the client to end');
	const shell = await startShell();
	const shellOnly = { [PANE]: { pane_id: PANE, shell_pid: shell.pid, foreground_process_group_id: 7, foreground_processes: [{ pid: 7, name: 'bash', argv: ['bash', '-l'] }] } };
	setHerdr({ processes: shellOnly });
	const early = await carryOn();
	expect(early.status).toBe(409);
	expect(early.body.entry).toMatchObject({ state: 'stop-failed', open: true });
	expect(hcomCalls()).toEqual([]);

	// A client put in the background is under the pane's shell, not in front: not taken for ended.
	const job = await startShell(true);
	setHerdr({ processes: { [PANE]: { ...shellOnly[PANE], shell_pid: job.pid } }, agents: [] });
	const background = await carryOn();
	expect(background.status).toBe(409);
	expect(background.body.reason).toBe('無法確認它已經結束（原本的窗格裡還有 client 的程序（可能在背景）），沒有切換；先不要結束或關閉任何窗格，到 Herdr 確認它結束後再按「繼續切換」。');
	expect(resumes()).toEqual([]);

	// One whose launcher ended is not under the shell any more: told by the pane it was started in.
	const orphan = spawn(...withOwner(['node', join(fixture.dir, 'bin', 'claude')]), { env: { PATH: process.env.PATH ?? '', HERDR_PANE_ID: PANE }, stdio: 'ignore' });
	ptys.push(orphan);
	await until(() => runsClaude(orphan.pid!), 5_000, 'the orphan client');
	setHerdr({ processes: shellOnly, agents: [] });
	for (let press = 0; press < 2; press++) {
		expect((await carryOn()).status).toBe(409);
		expect(resumes()).toEqual([]);
	}
	orphan.kill();
	await until(() => !alive(orphan.pid!), 5_000, 'the orphan client to end');
	// The same pane ID on another Herdr server is another pane: it does not stand in the way below.
	const elsewhere = join(fixture.dir, 'other-herdr.sock');
	writeFileSync(elsewhere, '');
	const unrelated = spawn(...withOwner(['node', join(fixture.dir, 'bin', 'claude')]), { env: { PATH: process.env.PATH ?? '', HERDR_PANE_ID: PANE, HERDR_SOCKET_PATH: elsewhere }, stdio: 'ignore' });
	ptys.push(unrelated);
	await until(() => runsClaude(unrelated.pid!), 5_000, 'the unrelated client');

	// A shell whose processes cannot be read shows nothing.
	setHerdr({ processes: { [PANE]: { ...shellOnly[PANE], shell_pid: 2 ** 30 } }, agents: [] });
	expect((await carryOn()).status).toBe(409);
	expect(resumes()).toEqual([]);

	setHerdr({ processes: shellOnly, agents: [] });
	const { status, body } = await carryOn();
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expect(exits()).toEqual([]);
	// Its command line is gone with it: the latest turn's model and effort are kept, not the defaults.
	expect(resumes().map((args) => args.slice(6))).toEqual([['--model', 'the-model', '--effort', 'medium', '--effort', 'high']]);
}, 20_000);

test('繼續切換 from the controller page after hcom stop by hand, as in the incident, ends the client and resumes it once', async () => {
	await claude();
	const { agent: _, ...controllerSwitch } = oldEntry();
	writeSwitch(controllerSwitch);
	fixture.list([fixture.bound('alpha', NAME, { session_id: SESSION })]);
	setHcom({ agents: [] });
	await fixture.refresh(cookie);
	const response = await fixture.fetch('/api/model', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId: SESSION, model: null, effort: null }), cookie });
	const body: SwitchResponse = await response.json();
	expect(body.reason).toBeNull();
	expect(response.status).toBe(200);
	expect(alive(running.client)).toBe(false);
	expect(exits()).toHaveLength(1);
	expect(resumes()).toHaveLength(1);
}, 20_000);

test('繼續切換 when another session runs in its old pane needs its recorded processes gone, and never touches that pane', async () => {
	await claude(['--model', 'x']);
	const { startTicks } = await import('../../src/lib/server/client-exit.ts');
	const ending = { shellPid: SHELL, processes: [{ pid: running.client, ticks: startTicks(running.client).ticks }] };
	const someoneElse = { agents: [herdrAgent({ agent_session: { kind: 'id', value: 'other' } })] };
	const off = { agents: [{ name: 'kasu', session_id: 'other', status: 'listening', launch_context: { pane_id: PANE } }] };
	setHcom(off);
	setHerdr(someoneElse);
	// As in the incident: an old entry recorded no process, so it cannot be told from a background job.
	oldFailure();
	const old = await carryOn();
	expect(old.status).toBe(409);
	expect(old.body.reason).toBe(
		'無法確認它已經結束（原本的窗格現在跑的是另一段對話，看板也沒有記下它的舊程序），沒有切換；不要關那個窗格；確定這段對話沒有在別處執行後，按「放棄切換」，再從看板接回（原本的啟動參數已經找不到，不會保留）。'
	);
	// Recorded, and still running.
	writeSwitch({ ...oldEntry(), state: 'stop-unknown', untracked: true, ending, keptArgs: ['--model', 'x'] });
	expect((await carryOn()).status).toBe(409);
	expect(resumes()).toEqual([]);

	process.kill(running.client, 'SIGTERM');
	await until(() => !alive(running.client), 5_000, 'the old client to end');
	const { status, body } = await carryOn();
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expect(resumes()).toHaveLength(1);
	expect(exits()).toEqual([]);
	expect(herdrActs().filter((call) => call[1] === 'close')).toEqual([]);
	expect(panes()).toContain(PANE);
}, 20_000);

test('a session resumed by hand right after its client ended is not resumed a second time', async () => {
	await claude();
	setHerdr({ onClose: { [PANE]: [herdrAgent({ pane_id: 'wA:p9', tab_id: 'wA:t9' })] } });
	const { status, body } = await change(null, 'high');
	expect(status).toBe(502);
	expect(body.reason).toContain('又在執行');
	expect(body.entry).toMatchObject({ state: 'resume-failed', open: true });
	expect(alive(running.client)).toBe(false);
	expect(resumes()).toEqual([]);
}, 20_000);

test('a name another session took meanwhile is not stopped, for a switch or a close', async () => {
	const taken = [{ name: NAME, tag: 'lat', session_id: 'other', status: 'listening', launch_context: { pane_id: 'wA:p9' } }];
	await claude();
	for (const act of [() => change(null, 'high'), close]) {
		setHcom({ kill: { exit: 1, stderr: `${REFUSAL}\n`, then: taken } });
		rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
		const { status, body } = await act();
		expect(status).toBe(409);
		expectUntouched(body.reason);
	}
}, 20_000);

test('arguments the board cannot fully account for are refused before anything is done, for both clients', async () => {
	await claude(['--model', 'x', 'a message']);
	const first = await change(null, 'high');
	expect(first.status).toBe(409);
	expect(first.body.reason).toContain('啟動參數');
	expectUntouched(first.body.reason);

	rmSync(join(fixture.dir, 'hcom-calls.jsonl'));
	await agent('codex', ['-sread-only', 'resume', SESSION, ...CODEX_TAIL]);
	const second = await change(null, 'high');
	expect(second.status).toBe(409);
	expect(second.body.reason).toContain('啟動參數');
	expectUntouched(second.body.reason);
}, 20_000);

test('a form of hcom\'s own part that a newer hcom changed is refused before anything is done, with a way that keeps the settings', async () => {
	const { codex: real } = JSON.parse(readFileSync(join(import.meta.dir, '../fixtures/hcom-codex-command-line.json'), 'utf8')) as { codex: string[] };
	const hcomDir = join(fixture.dir, 'home', '.hcom');
	const changed = [
		(words: string[]) => words.map((word) => (word.startsWith('projects=') ? word.replace('trust_level', 'trust') : word)),
		(words: string[]) => [...words, '-c', 'hcom_new_option=true']
	];
	for (const by of changed) {
		await agent('codex', recorded(real, hcomDir, by));
		const { status, body } = await change(null, 'high');
		expect(status).toBe(409);
		expect(body.reason).toContain(`hcom r ${SESSION}`);
		// What to write down while it still runs, what may be missing, and to see it gone before the resume.
		expect(body.reason).toContain(`herdr pane process-info --pane ${PANE} `);
		expect(body.reason).toContain('有一項找不齊就不要結束它');
		expect(body.reason!.indexOf('/exit')).toBeGreaterThan(body.reason!.indexOf('不要結束它'));
		expect(body.reason!.indexOf(`ps -p ${running.client} `)).toBeGreaterThan(body.reason!.indexOf('/exit'));
		// Without `--go`, hcom only previews a resume with arguments.
		expect(body.reason!.indexOf(`hcom r ${SESSION} --go`)).toBeGreaterThan(body.reason!.indexOf(`ps -p ${running.client} `));
		expectUntouched(body.reason);
		rmSync(join(fixture.dir, 'hcom-calls.jsonl'));
	}
	// The same command line as it is goes through, with its own arguments kept.
	await agent('codex', recorded(real, hcomDir, (words) => words));
	expect((await change(null, 'high')).body.reason).toBeNull();
	expectSwitched(['--no-daemon', '--model', 'gpt-6.1-sol', '-c', 'model_reasoning_effort="medium"', '--yolo', '-c', 'model_reasoning_effort="high"']);
}, 30_000);

test('keeping a mode that is not bypass permissions keeps the settings hcom merged too', async () => {
	await claude(['--dangerously-skip-permissions'], { permissions: { allow: ['Read'] }, model: 'x' });
	writeFileSync(join(fixture.dir, 'transcripts', `${SESSION}.permission.json`), JSON.stringify({ mode: 'auto' }));
	try {
		expect((await change(null, 'high')).body.reason).toBeNull();
	} finally {
		rmSync(join(fixture.dir, 'transcripts', `${SESSION}.permission.json`));
	}
	const args = resumes()[0];
	// Claude takes the last one alone.
	expect(JSON.parse(args[args.lastIndexOf('--settings') + 1])).toEqual({ permissions: { allow: ['Read'], disableBypassPermissionsMode: 'disable' }, model: 'x' });
	expect(args.slice(-4)).toEqual(['--permission-mode', 'auto', '--effort', 'high']);
}, 20_000);

test('a close that finds it working once it is off hcom leaves it running, and a close pressed again makes the same checks', async () => {
	await claude();
	setHcom({ stop: { herdrStatus: 'working' } });
	const { status, body } = await close();
	expect(status).toBe(502);
	expect(body.reason).toContain('正在工作');
	expect(alive(running.client)).toBe(true);
	expect(panes()).toEqual([PANE, 'wA:p9']);
	expect(pauseKept()).toBe(true);

	// Pressed again, it is paused: the same checks, also after a restart, not its pane closed at once.
	await fixture.stop();
	await fixture.start();
	cookie = await fixture.login();
	const again = await close();
	expect(again.status).toBe(409);
	expect(again.body.reason).toContain('正在工作');
	expect(alive(running.client)).toBe(true);
	expect(panes()).toEqual([PANE, 'wA:p9']);
	expect(exits()).toEqual([]);

	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdrPlan(), agents: [herdrAgent()] }));
	const done = await close();
	expect(done.body.reason).toBeNull();
	expect(alive(running.client)).toBe(false);
	expect(panes()).toEqual(['wA:p9']);
	expect(pauseKept()).toBe(false);
}, 30_000);

test('an agent paused by hand is closed with its pane, as before', async () => {
	await claude();
	setHcom({ agents: [] });
	mkdirSync(join(fixture.dir, 'hcom-paused'), { recursive: true });
	writeFileSync(join(fixture.dir, 'hcom-paused', `${SESSION}.json`), JSON.stringify({ session_id: SESSION, hcom_name: NAME, client: 'claude', pane: PANE, paused_at: new Date().toISOString() }));
	const { status } = await close();
	expect(status).toBe(200);
	expect(herdrActs()).toEqual([['pane', 'close', PANE]]);
});

/** The whole reason of one state, as each action gives it: why, what was not done, the next step. */
type Next = (again: string) => string;
const wait: Next = (again) => `等它停下${again}`;
const decide: Next = (again) => `請到 Herdr 看它在等什麼，由你決定並回應，等它閒置後${again}`;
const lookFirst: Next = (again) => `先不要輸入或結束它；請到 Herdr 看它的畫面，需要你決定就自己處理，等它閒置後${again}`;
const retry: Next = (again) => `先不要結束它，稍後${again}`;
/** Nothing in it may answer for the user, end it by a bare `hcom stop`, or end or close anything. */
const harmless = (reason: string) => expect(reason).not.toMatch(/hcom stop|\/exit|hcom r |再關掉|按 ?(Enter|Esc|[yn1-9]\b)|選(是|否|允許|拒絕)/i);

/** `act` refused with nothing done to the agent, and with this reason in full. */
async function refusesWith(act: () => Promise<{ status: number; body: { reason: string | null } }>, expected: string) {
	const { status, body } = await act();
	expect(body.reason).toBe(expected);
	expect(status).toBe(409);
	expect(alive(running.client)).toBe(true);
	expect(hcomCalls().filter((call) => call[0] !== 'kill')).toEqual([]);
	expect(exits()).toEqual([]);
	expect(pauseKept()).toBe(false);
	rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
}
/** The same for a first switch, 繼續切換 and a close. */
async function eachRefusesWith(why: string, next: Next) {
	await refusesWith(() => change(null, 'high'), `${why}，沒有切換；${next('再切換一次')}。`);
	oldFailure();
	await refusesWith(carryOn, `${why}，沒有切換；${next('再按「繼續切換」')}。`);
	await refusesWith(close, `${why}，沒有關閉；${next('再關閉一次')}。`);
}

/** Codex's screens here are written by hand, not recorded: none of a real Codex dialog is at hand. */
const codexBox = (...box: string[]) => ['• OK', '', ...box].join('\n');
const UNSURE_BOX = '看不出它的輸入框是不是空的（可能有草稿，也可能在等你決定）';
const unsureBox: Next = (again) => `先不要輸入；請到 Herdr 看它的畫面，在等你決定就自己處理，有草稿就先存好再清空，然後${again}`;
const atScreen = (screen: string) => () => setHerdr({ screens: { [PANE]: [screen] } });
const atStatus = (agent_status: string) => () => setHerdr({ agents: [herdrAgent({ agent_status })] });
const NO_BOX = '畫面上沒有 Claude 的輸入框，可能正在顯示確認視窗或選單';
const STATES: [string, 'claude' | 'codex', () => void, string, Next][] = [
	['it works', 'codex', atStatus('working'), '它正在工作', wait],
	['it waits for an approval, by Herdr', 'claude', atStatus('blocked'), '它停在需要核准的確認畫面', decide],
	['it waits for an approval, by Herdr', 'codex', atStatus('blocked'), '它停在需要核准的確認畫面', decide],
	['its state is unknown to Herdr', 'codex', atStatus('unknown'), 'Herdr 說不出它現在的狀態，不確定它有沒有在工作', lookFirst],
	['a dialog is on its screen (written by hand)', 'claude', atScreen(dialogScreen), '畫面正在顯示選項（確認視窗或選單）', decide],
	['no input box is on its screen', 'claude', atScreen('loading'), NO_BOX, lookFirst],
	['a draft is in its input box', 'claude', atScreen(claudeScreen('half a thought')), '它的輸入框裡有還沒送出的文字，或讀不出輸入框是不是空的；這些字不能被送出去', (again) => `清空輸入框${again}`],
	['choices are on its screen though Herdr has it idle (written by hand)', 'codex', atScreen(codexBox('  Would you like to run this?', '› 1. Yes', '  2. No')), UNSURE_BOX, unsureBox],
	['text is in its input box', 'codex', atScreen(codexBox('› half a thought', '', '  GPT 6.1 Terra low · ~/x')), UNSURE_BOX, unsureBox]
];
for (const [what, client, arrange, why, next] of STATES) {
	test(`no tracked PID, ${client}, ${what}: each action says what can be done about it`, async () => {
		await (client === 'claude' ? claude() : codex());
		arrange();
		await eachRefusesWith(why, next);
		for (const again of ['再切換一次', '再按「繼續切換」', '再關閉一次']) harmless(next(again));
	}, 30_000);
}

test('no tracked PID and a screen that cannot be read: each action says to try again and not to end it', async () => {
	for (const start of [claude, codex]) {
		await start();
		setHerdr({ screens: {} });
		for (const [act, name, again] of [[() => change(null, 'high'), '切換', '再切換一次'], [() => (oldFailure(), carryOn()), '切換', '再按「繼續切換」'], [close, '關閉', '再關閉一次']] as const) {
			const { status, body } = await act();
			expect(status).toBe(409);
			const unsure = start === claude ? '不知道它是不是停在輸入框' : '不知道它的輸入框是不是空的';
			expect(body.reason).toEndWith(`，${unsure}，沒有${name}；先不要結束它，稍後${again}。`);
			harmless(body.reason!);
			expect(alive(running.client)).toBe(true);
			expect(exits()).toEqual([]);
			rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
		}
	}
}, 30_000);

test('no tracked PID and hcom no longer has it waiting: a close says what its state needs', async () => {
	for (const [status, why, next] of [
		['active', '它正在工作', wait],
		['blocked', '它停在需要核准的確認畫面', decide],
		['inactive', 'hcom 說不出它現在的狀態，不確定它有沒有在工作', lookFirst]
	] as const) {
		await claude();
		setHcom({ agents: [untracked({ status })] });
		await refusesWith(close, `${why}，沒有關閉；${next('再關閉一次')}。`);
	}
}, 30_000);

test('no tracked PID and something changed right before hcom stop: a switch and a close say what it needs, with nothing done', async () => {
	const kept = '（它的程序和連線都沒有動）';
	const taken = { name: NAME, tag: 'lat', session_id: 'other', status: 'listening', launch_context: { pane_id: 'wA:p9' } };
	for (const [listed, why, next] of [
		[{ status: 'active' }, '它正在工作', wait],
		[{ status: 'blocked' }, '它停在需要核准的確認畫面', decide],
		[taken, `@${NAME} 剛剛不是這段對話了`, (again: string) => `先不要結束它，重新整理後${again}`]
	] as [object, string, Next][]) {
		await claude();
		for (const [act, name, again] of [[() => change(null, 'high'), '切換', '再切換一次'], [close, '關閉', '再關閉一次']] as const) {
			setHcom({ kill: { exit: 1, stderr: `${REFUSAL}\n`, then: [untracked(listed)] } });
			await refusesWith(act, `${why}${kept}，沒有${name}；${next(again)}。`);
		}
	}
}, 30_000);

/** What a switch adds once the agent is off hcom: the pane it split off stays for 「繼續切換」. */
const heldFor = (name: string) => (name === '切換' ? `看板為切換開的窗格 ${HOLD} 先留著，「繼續切換」會用它。` : '');
const unsurePlace: Next = (again) => `先不要結束或關閉任何窗格；稍後${again}，還是一樣就到 Herdr 比對對話內容，分不出來就都留著`;
const twoPlaces: Next = (again) => `先不要輸入，也不要結束或關閉任何一個；稍後${again}，還是一樣就到 Herdr 比對對話內容，分不出來就都留著`;
const other = { agent_session: { kind: 'id', value: 'other' } };
const PLACES: [string, () => void, string, Next][] = [
	['two panes have the session', () => setHerdr({ agents: [herdrAgent(), herdrAgent({ pane_id: 'wA:p9', tab_id: 'wA:t9' })] }), `Herdr 有 2 個窗格在跑這段對話（${PANE}、wA:p9）`, twoPlaces],
	['Herdr has another agent in its pane', () => setHerdr({ agents: [herdrAgent(), herdrAgent(other)] }), `Herdr 說這段對話在窗格 ${PANE}，但那裡還有別的 Agent`, unsurePlace],
	[
		'hcom has another session in its pane',
		() => setHcom({ agents: [untracked(), { name: 'kasu', session_id: 'other', status: 'listening', launch_context: { pane_id: PANE } }] }),
		`Herdr 說這段對話在窗格 ${PANE}，但那裡還有別的 Agent`,
		unsurePlace
	],
	[
		'its pane runs no such client',
		() => setHerdr({ processes: { [PANE]: { pane_id: PANE, shell_pid: SHELL, foreground_process_group_id: 7, foreground_processes: [{ pid: 7, name: 'vim', argv: ['vim'] }] } } }),
		`Herdr 說這段對話在窗格 ${PANE}，但那裡找不到它的程序`,
		unsurePlace
	]
];
for (const [what, arrange, why, next] of PLACES) {
	test(`no tracked PID and ${what}: each action names the panes it knows, none as the one, and has nothing ended or closed`, async () => {
		await claude();
		arrange();
		await eachRefusesWith(why, next);
		harmless(why + next('再關閉一次'));
	}, 30_000);
}

test('no tracked PID and where it runs changes while hcom kill refuses: each action has nothing ended or closed', async () => {
	const acts = [
		[() => change(null, 'high'), '切換', '再切換一次'],
		[() => (oldFailure(), carryOn()), '切換', '再按「繼續切換」'],
		[close, '關閉', '再關閉一次']
	] as const;
	for (const [arrange, why, whyMoved, next] of [
		[() => setHerdr({ agents: [] }), 'Herdr 的清單上沒有這段對話，找不到它的窗格', null, unsurePlace],
		[() => setHerdr({ agents: [herdrAgent({ agent: 'codex' })] }), `Herdr 說這段對話在窗格 ${PANE}，但那裡跑的是 codex`, null, unsurePlace],
		[() => setHerdr({ processes: {} }), null, null, retry]
	] as [() => void, string | null, null, Next][]) {
		for (const [act, name, again] of acts) {
			await claude();
			rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
			const { status, body } = await whileKilling<{ status: number; body: { reason: string | null } }>(act, arrange);
			expect(status).toBe(409);
			if (why !== null) expect(body.reason).toBe(`${why}，沒有${name}；${next(again)}。`);
			else expect(body.reason).toEndWith(`，沒有${name}；${next(again)}。`);
			expect(whyMoved).toBeNull();
			harmless(body.reason!);
			expect(exits()).toEqual([]);
			expect(alive(running.client)).toBe(true);
			rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
		}
	}
}, 60_000);

test('no tracked PID, off hcom by then, and where it runs or its state is not as it was: the reason says what to do and no more than is known', async () => {
	const off = '它已經離開 hcom，收不到別的 Agent 的訊息。';
	const moved = () => setHerdr({ agents: [herdrAgent({ pane_id: 'wA:p9' })] });
	for (const [arrange, why, next] of [
		[moved, `查到的窗格剛剛變了（${PANE}、wA:p9）`, unsurePlace],
		[PLACES[0][1], PLACES[0][2], twoPlaces],
		[atStatus('blocked'), '它停在需要核准的確認畫面', decide],
		[atScreen(dialogScreen), '畫面正在顯示選項（確認視窗或選單）', decide]
	] as [() => void, string, Next][]) {
		for (const [act, name, again] of [[() => change(null, 'high'), '切換', '再按「繼續切換」'], [close, '關閉', '再關閉一次']] as const) {
			await claude();
			rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
			setHcom({ stop: { sleepMs: 1_500 } });
			const acting: Promise<{ status: number; body: { reason: string | null } }> = act();
			await until(() => hcomCalls().some((call) => call[0] === 'stop'), 5_000, 'hcom stop');
			arrange();
			const { status, body } = await acting;
			expect(status).toBe(502);
			expect(body.reason).toBe(`${why}，沒有${name}；${next(again)}。${off}${heldFor(name)}`);
			harmless(body.reason!);
			expect(exits()).toEqual([]);
			expect(alive(running.client)).toBe(true);
			rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
			rmSync(join(fixture.dir, 'hcom-paused'), { recursive: true, force: true });
		}
	}
}, 90_000);

test('a close whose client did not end, or left something else in its pane, says when that pane may be closed', async () => {
	const ending = `請到 Herdr 看窗格 ${PANE}，確定它結束後，裡面沒有別的程式才把它關掉，有就留著。`;
	await claude();
	setHerdr({ exitOnPrompt: {} });
	const { status, body } = await close();
	expect(status).toBe(502);
	expect(body.reason).toEndWith(`它的程序還在，沒有啟動新程序；${ending}`);
	expect(panes()).toContain(PANE);
}, 40_000);

test('a model Codex was started with, and bypass its own arguments rule out, say what to choose instead, also on 繼續切換', async () => {
	await agent('codex', ['resume', SESSION, '--model', 'gpt-6.1-terra', ...CODEX_TAIL]);
	const fixed = '只能改思考強度，沒有切換；';
	expect((await change('gpt-6.1-sol', null)).body.reason).toEndWith(`${fixed}請改成只換思考強度。`);
	writeSwitch({ ...oldEntry(), client: 'codex', to: { model: 'gpt-6.1-sol', effort: null } });
	expect((await carryOn()).body.reason).toEndWith(`${fixed}請按「放棄切換」，再改成只換思考強度。`);
	expect(alive(running.client)).toBe(true);
	rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'));
	rmSync(join(fixture.dir, 'hcom-calls.jsonl'));

	await claude(['--restricted']);
	// Its screen never reaches bypass permissions: a whole round of Shift+Tab leads to the restart.
	setHerdr({ screens: { [PANE]: [claudeScreen(), claudeScreen().replace('⏸ manual mode', '⏵⏵ auto mode')] } });
	const first = await post<SwitchResponse>('/api/agents/permission', { mode: 'bypassPermissions' });
	const told = '它現在的啟動參數有 --restricted，Claude 在這個模式下不允許 bypass permissions，沒有重新啟動；';
	expect(first.body.reason).toBe(`${told}請改選別的權限模式。`);
	writeSwitch({ ...oldEntry(), to: { model: null, effort: null, permission: 'bypassPermissions' } });
	expect((await carryOn()).body.reason).toBe(`${told}請按「放棄切換」，再改選別的權限模式。`);
	expect(alive(running.client)).toBe(true);
	expect(exits()).toEqual([]);
}, 30_000);

type Acted = { status: number; body: { reason: string | null } };
const byUser: Next = () => '先不要結束或關閉任何窗格；到 Herdr 比對對話內容，確認是它才自己處理，分不出來就留著';
const ACTS: [() => Promise<Acted>, string, string][] = [
	[() => change(null, 'high'), '切換', '再切換一次'],
	[() => (oldFailure(), carryOn()), '切換', '再按「繼續切換」'],
	[close, '關閉', '再關閉一次']
];
function clean() {
	for (const file of ['hcom-calls.jsonl', 'herdr-calls.jsonl', 'board-state/sent-log.jsonl']) rmSync(join(fixture.dir, file), { force: true });
	rmSync(join(fixture.dir, 'hcom-paused'), { recursive: true, force: true });
}
/** The client still runs, and nothing was typed or resumed. */
function stillThere() {
	expect(alive(running.client)).toBe(true);
	expect(resumes()).toEqual([]);
}

test('no tracked PID and something cannot be read once hcom kill refused: each action says to try again and not to end it', async () => {
	const failed = { exit: 1, stderr: 'read failed' };
	const noRecord = join(fixture.dir, 'transcripts', `${SESSION}.fail`);
	for (const [arrange, told] of [
		[() => setHcom({ listFail: failed }), 'hcom 的 Agent 清單讀不到'],
		[() => setHerdr({ fail: { 'agent list': failed } }), 'read failed'],
		[() => writeFileSync(noRecord, 'record failed'), '讀不到它的對話紀錄（']
	] as [() => void, string][]) {
		for (const [act, name, again] of ACTS) {
			await claude();
			clean();
			const { status, body } = await whileKilling(act, arrange);
			rmSync(noRecord, { force: true });
			expect(status).toBe(409);
			expect(body.reason).toContain(told);
			expect(body.reason).toEndWith(`，沒有${name}；${retry(again)}。`);
			harmless(body.reason!);
			expect(exits()).toEqual([]);
			stillThere();
		}
	}
}, 90_000);

test('no tracked PID and background subagents that cannot be counted: each action says to try again and not to end it', async () => {
	for (const [act, name, again] of ACTS) {
		await claude();
		clean();
		let removed: Promise<void> | undefined;
		// The helper has read the record and answers late: it is gone when the board opens it itself.
		const { status, body } = await whileKilling(act, () => {
			const before = fixture.helperArgs('transcript').length;
			fixture.setHelper({ output: { controllers: fixture.listed() }, transcriptDelayMs: 1_500 } as never);
			removed = until(() => fixture.helperArgs('transcript').length > before, 10_000, 'the record read')
				.then(() => new Promise((resolve) => setTimeout(resolve, 700)))
				.then(() => rmSync(join(fixture.dir, 'transcripts', `${SESSION}.jsonl`)));
		});
		await removed;
		fixture.list([]);
		expect(status).toBe(409);
		expect(body.reason).toStartWith('讀不到它的對話紀錄（ENOENT');
		expect(body.reason).toEndWith(`），不知道有沒有背景 subagent 在跑，沒有${name}；${retry(again)}。`);
		harmless(body.reason!);
		expect(exits()).toEqual([]);
		stillThere();
	}
}, 60_000);

test('no tracked PID and a client, name or session the board does not end: the reason leaves it to the user, with nothing ended', async () => {
	await claude();
	setHerdr({ agents: [herdrAgent({ agent: 'gemini' })] });
	await fixture.refresh(cookie);
	await refusesWith(close, `看板不會結束 gemini，沒有關閉；${byUser('')}。`);

	const odd = { name: 'lat.clio', base_name: 'lat.clio', tag: null };
	for (const [act, name] of ACTS) {
		await claude();
		clean();
		setHcom({ agents: [untracked(odd)], kill: { exit: 1, stderr: "Error: No tracked PID for 'lat.clio' — use 'hcom stop lat.clio' instead\n" } });
		await fixture.refresh(cookie);
		await refusesWith(act, `HCOM 名稱 lat.clio 會被 hcom 當成多個 Agent，沒有${name}；${byUser('')}。`);
	}
	harmless(byUser(''));
}, 40_000);

test('no tracked PID and hcom has another session under its name right before a close: nothing is ended or closed', async () => {
	await claude();
	// Its own in the lists up to the one right before the kill.
	setHcom({ listSeries: [[untracked()], [untracked()]], agents: [untracked({ session_id: 'other' })] });
	await refusesWith(close, `hcom 記的是另一段對話，沒有關閉；${unsurePlace('再關閉一次')}。`);
	expect(panes()).toEqual([PANE, 'wA:p9']);
});

test('繼續切換 of one off hcom that is back on it, or whose state cannot be read, has nothing ended or closed', async () => {
	await claude();
	oldFailure();
	let body: Acted['body'] | undefined;
	// Off hcom for the first lists, back for the one its pane is checked with.
	for (let off = 1; off <= 5 && !body?.reason?.includes('又接上 hcom'); off++) {
		oldFailure();
		setHcom({ listSeries: Array.from({ length: off }, () => []), agents: [untracked()], kill: { sleepMs: 0, exit: 1, stderr: 'not this one\n' } });
		({ body } = await carryOn());
		expect(exits()).toEqual([]);
		stillThere();
	}
	expect(body!.reason).toBe(`它剛剛又接上 hcom，程序可能換了，沒有切換；${unsurePlace('再按「繼續切換」')}。`);

	clean();
	oldFailure();
	setHcom({ agents: [] });
	setHerdr({ fail: { 'agent list': { exit: 1, stderr: 'read failed' } } });
	const unread = await carryOn();
	expect(unread.status).toBe(409);
	expect(unread.body.reason).toStartWith('無法確認它有沒有在執行（');
	expect(unread.body.reason).toEndWith('），沒有切換；先不要結束它，稍後再按「繼續切換」。');
	stillThere();
}, 30_000);

test('no tracked PID, off hcom, and its process changed: the reason has nothing ended or closed', async () => {
	for (const [act, name, again] of [[() => change(null, 'high'), '切換', '再按「繼續切換」'], [close, '關閉', '再關閉一次']] as const) {
		await claude();
		clean();
		const newer = await startClient('claude', []);
		setHcom({ stop: { sleepMs: 1_500 } });
		const acting: Promise<Acted> = act();
		await until(() => hcomCalls().some((call) => call[0] === 'stop'), 5_000, 'hcom stop');
		const plan = herdrPlan();
		plan.processes[PANE].foreground_processes[1].pid = newer.pty;
		writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(plan));
		const { status, body } = await acting;
		expect(status).toBe(502);
		expect(body.reason).toBe(`它的程序剛剛換了，沒有${name}；${unsurePlace(again)}。它已經離開 hcom，收不到別的 Agent 的訊息。${heldFor(name)}`);
		expect(exits()).toEqual([]);
		stillThere();
	}
}, 30_000);

test('a close that finds it in another pane than the one it was asked for ends nothing', async () => {
	await claude();
	const info = herdrPlan().processes[PANE];
	const { status, body } = await whileKilling(close, () =>
		setHerdr({ agents: [herdrAgent({ pane_id: 'wA:p9' })], processes: { 'wA:p9': { ...info, pane_id: 'wA:p9' } }, screens: { 'wA:p9': [claudeScreen()] } })
	);
	expect(status).toBe(409);
	expect(body.reason).toBe(`查到的窗格剛剛變了（${PANE}、wA:p9），沒有關閉；先不要結束或關閉任何窗格，重新整理後再關閉一次。`);
	expect(exits()).toEqual([]);
	stillThere();
}, 20_000);

test('a pause record or a switch log that cannot be written: the reason says to put that right first, with nothing done', async () => {
	for (const [act, name, again] of ACTS) {
		await claude();
		clean();
		// Fail the pause write after admission through the shared terminal reservation.
		const pauseDir = join(fixture.dir, 'hcom-paused');
		const { status, body } = await whileKilling(act, () => {
			mkdirSync(pauseDir, { recursive: true });
			chmodSync(pauseDir, 0o500);
		}).finally(() => chmodSync(pauseDir, 0o700));
		expect(status).toBe(409);
		expect(body.reason).toStartWith('暫停紀錄寫不進去（');
		expect(body.reason).toEndWith(`），沒有${name}；先不要結束它，修好後${again}。`);
		expect(hcomCalls().map((call) => call[0])).toEqual(['kill']);
		stillThere();
	}
	for (const [act, name, again] of ACTS.slice(0, 2)) {
		await claude();
		clean();
		const log = join(fixture.dir, 'board-state', 'sent-log.jsonl');
		const { status, body } = await whileKilling(act, () => chmodSync(log, 0o444));
		chmodSync(log, 0o644);
		expect(status).toBe(500);
		expect(body.reason).toStartWith('寫不進送出紀錄（');
		expect(body.reason).toEndWith(`），沒有${name}；先不要結束它，修好後${again}。`);
		expect(hcomCalls().map((call) => call[0])).toEqual(['kill']);
		stillThere();
	}
}, 60_000);

test('no tracked PID and an ending that stops halfway: each reason has a next step, and none ends or closes what is not sure', async () => {
	const failed = { exit: 1, stderr: 'not now' };
	for (const [act, name, again, closing] of [
		[() => change(null, 'high'), '切換', '再按「繼續切換」', '再按「繼續切換」'],
		[close, '關閉', '再關閉一次', '，裡面沒有別的程式才把它關掉，有就留著']
	] as const) {
		await claude();
		clean();
		setHcom({ stop: { breaksList: failed } });
		const left: Acted = await act();
		expect(left.status).toBe(502);
		expect(left.body.reason).toStartWith('無法確認它有沒有離開 hcom（');
		expect(left.body.reason).toEndWith(`），它的程序沒有動，沒有${name}；先不要結束它，等 hcom 的清單讀得到${again}。${heldFor(name)}`);
		stillThere();

		await claude();
		clean();
		setHerdr({ fail: { 'agent prompt': failed } });
		const unsent: Acted = await act();
		expect(unsent.status).toBe(502);
		expect(unsent.body.reason).toStartWith('Herdr 沒有送出 /exit（');
		expect(unsent.body.reason).toEndWith(`），沒有${name}。它已經離開 hcom，但還在原窗格執行；請到 Herdr 看它的畫面，需要你決定就自己處理，等它停在空的輸入框${again}。${heldFor(name)}`);
		stillThere();

		await claude();
		clean();
		setHerdr({ fail: { 'pane close': failed } });
		const kept: Acted = await act();
		expect(kept.status).toBe(502);
		expect(kept.body.reason).toStartWith('它已經結束，但原本的窗格沒有關掉：');
		expect(kept.body.reason).toEndWith(`，沒有啟動新程序；請到 Herdr 看窗格 ${PANE}，確定沒有在跑它後${closing}。${heldFor(name)}`);
		expect(resumes()).toEqual([]);
		expect(panes()).toContain(PANE);
	}
}, 60_000);

const REFUSALS: [string, () => void, string][] = [
	['it works, by Herdr', () => setHerdr({ agents: [herdrAgent({ agent_status: 'working' })] }), '正在工作'],
	['it waits at a confirmation, by Herdr', () => setHerdr({ agents: [herdrAgent({ agent_status: 'blocked' })] }), '確認畫面'],
	['a dialog is open', () => setHerdr({ screens: { [PANE]: [dialogScreen] } }), '確認視窗'],
	['a draft is in its input box', () => setHerdr({ screens: { [PANE]: [claudeScreen('half a thought')] } }), '還沒送出的文字'],
	['its screen cannot be read', () => setHerdr({ screens: {} }), '畫面'],
	['two panes have the session', () => setHerdr({ agents: [herdrAgent(), herdrAgent({ pane_id: 'wA:p9', tab_id: 'wA:t9' })] }), '窗格'],
	['another agent shares its pane', () => setHerdr({ agents: [herdrAgent(), herdrAgent({ agent_session: { kind: 'id', value: 'other' } })] }), '窗格'],
	['hcom has another session in its pane', () => setHcom({ agents: [untracked(), { name: 'kasu', session_id: 'other', status: 'listening', launch_context: { pane_id: PANE } }] }), '窗格'],
	['its pane runs no such client', () => setHerdr({ processes: { [PANE]: { pane_id: PANE, shell_pid: SHELL, foreground_process_group_id: 7, foreground_processes: [{ pid: 7, name: 'vim', argv: ['vim'] }] } } }), '程序']
];
for (const [what, arrange, why] of REFUSALS) {
	test(`no tracked PID and ${what}: neither a switch nor a close changes anything, and both say why`, async () => {
		await claude();
		arrange();
		const switched = await change(null, 'high');
		expect(switched.status).toBe(409);
		expect(switched.body.reason).toContain(why);
		// Never the board's own resume, which would lose the launch arguments.
		expect(switched.body.reason).not.toContain('從看板接回');
		// Over, not left unfinished: nothing is blocked by it.
		expect(switched.body.entry).toMatchObject({ state: 'refused', open: false });
		expectUntouched(switched.body.reason, what === 'hcom has another session in its pane');

		rmSync(join(fixture.dir, 'hcom-calls.jsonl'), { force: true });
		const closed = await close();
		expect(closed.status).toBe(409);
		expect(closed.body.reason).toContain(why);
		expectUntouched(closed.body.reason);
	}, 20_000);
}

for (const client of ['claude', 'codex'] as const) {
	test(`${client}: a foreground PID now belonging to a different program cannot select a restart`, async () => {
		await (client === 'claude' ? claude() : codex());
		setHerdr({ processes: { [PANE]: {
			pane_id: PANE, shell_pid: SHELL, foreground_process_group_id: running.pty,
			foreground_processes: [{ pid: running.pty, name: 'vim', argv: ['vim'] }]
		} } });
		const switched = await change(null, 'high');
		expect(hcomCalls()).toEqual([]);
		expect(switched.status).toBe(409);
		expect(switched.body.reason).toContain('程序');
		expectUntouched(switched.body.reason, false);
	}, 20_000);
}

test('arguments that cannot be told: a switch and 繼續切換 give the steps only for the pane and processes they found, and first not to end it', async () => {
	await agent('claude', ['--model', 'claude-sonnet-5-5']);
	const steps = (orGiveUp = '', thenGiveUp = '') =>
		`沒有切換；先用 herdr pane process-info --pane ${PANE} 找齊它自己的啟動參數（Claude 的 --settings 在命令列上 --settings 指的檔案裡），有一項找不齊就不要結束它${orGiveUp}。` +
		`找齊了才在它的輸入框輸入 /exit，用 ps -p ${running.client} 確認它結束、也沒有別的窗格在跑這段對話，再到窗格 ${PANE} 執行 hcom r ${SESSION} --go，後面加上那些參數（值用引號包好）和新設定${thenGiveUp}。`;
	expect((await change(null, 'high')).body.reason).toEndWith(`，${steps()}`);
	oldFailure();
	expect((await carryOn()).body.reason).toEndWith(`，${steps('，並按「放棄切換」', '，再按「放棄切換」')}`);
	expect(alive(running.client)).toBe(true);
	expect(exits()).toEqual([]);
}, 20_000);

test('a switch whose running arguments cannot be told from hcom\'s own changes nothing', async () => {
	await agent('claude', ['--model', 'claude-sonnet-5-5']);
	const { status, body } = await change(null, 'high');
	expect(status).toBe(409);
	expect(body.reason).toContain('啟動參數');
	expectUntouched(body.reason);
}, 20_000);

test('繼續切換 that is refused leaves the switch open to continue again', async () => {
	await claude();
	oldFailure();
	setHerdr({ screens: { [PANE]: [claudeScreen('half a thought')] } });
	const refused = await carryOn();
	expect(refused.status).toBe(409);
	expect(refused.body.entry).toMatchObject({ state: 'stop-failed', open: true });
	expect(refused.body.reason).not.toContain('hcom stop');
	expect(alive(running.client)).toBe(true);
	expect(exits()).toEqual([]);
});

test('an agent that starts working while hcom takes it off is not ended; the switch says so and 繼續切換 goes on once it stops', async () => {
	await claude();
	setHcom({ stop: { herdrStatus: 'working' } });
	const first = await change(null, 'high');
	expect(first.status).toBe(502);
	expect(first.body.reason).toContain('正在工作');
	expect(first.body.entry).toMatchObject({ state: 'stop-failed', open: true });
	expect(alive(running.client)).toBe(true);
	expect(exits()).toEqual([]);
	expect(resumes()).toEqual([]);
	// The way back to its name, if the switch is given up instead.
	expect(pauseKept()).toBe(true);

	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdrPlan(), agents: [herdrAgent()] }));
	const { status, body } = await carryOn();
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expectSwitched(['--model', 'claude-sonnet-5-5', '--effort', 'low', '--append-system-prompt', 'Be brief.', '--effort', 'high']);
}, 20_000);

test('a client that does not end after /exit is never joined by a second one', async () => {
	await claude();
	setHerdr({ exitOnPrompt: {} });
	const { status, body } = await change(null, 'high');
	expect(status).toBe(502);
	expect(body.entry).toMatchObject({ state: 'stop-unknown', open: true });
	expect(exits()).toHaveLength(1);
	expect(resumes()).toEqual([]);
	expect(panes()).toContain(PANE);
}, 40_000);

test('a pane back at a shell while the client itself still runs does not count as ended', async () => {
	await claude();
	const { exitOnPrompt } = herdrPlan();
	// The pane looks done, but the process `/exit` ends is another one.
	const other = await startClient('claude', []);
	setHerdr({ exitOnPrompt: { [PANE]: { ...exitOnPrompt[PANE], ends: other.client } } });
	const { body } = await change(null, 'high');
	expect(body.entry).toMatchObject({ state: 'stop-unknown', open: true });
	expect(alive(running.client)).toBe(true);
	expect(resumes()).toEqual([]);
	expect(panes()).toContain(PANE);
}, 40_000);

test('something else started in the pane after the client ended: the pane is left alone and nothing is resumed', async () => {
	await claude();
	const { exitOnPrompt } = herdrPlan();
	setHerdr({ exitOnPrompt: { [PANE]: { ...exitOnPrompt[PANE], foreground: [{ pid: 9, name: 'claude', argv: ['claude', '--resume', SESSION] }] } } });
	const { body } = await change(null, 'high');
	expect(body.entry).toMatchObject({ state: 'stop-unknown', open: true });
	expect(panes()).toContain(PANE);
	expect(resumes()).toEqual([]);
}, 40_000);

for (const [what, kill] of [
	['another failure', { exit: 1, stderr: "Error: No agent named 'lat-clio'\n" }],
	['the same words for another agent', { exit: 1, stderr: "Error: No tracked PID for 'mira' — use 'hcom stop mira' instead\n" }],
	['the same words with a time-out', { sleepMs: 4_000, exit: 1, stderr: `${REFUSAL}\n` }]
] as const) {
	test(`hcom kill answering with ${what} starts no fallback, for a switch or a close`, async () => {
		await claude();
		setHcom({ kill });
		const switched = await change(null, 'high');
		expect(switched.status).toBe(502);
		expect(switched.body.entry!.open).toBe(true);
		rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'));
		const closed = await close();
		expect(closed.status).toBe(502);
		expect(hcomCalls()).toEqual([['kill', NAME], ['kill', NAME]]);
		expect(exits()).toEqual([]);
		expect(alive(running.client)).toBe(true);
	}, 30_000);
}

test('closing an agent with no tracked PID ends its own client and closes its own pane only', async () => {
	await claude();
	const { status, body } = await close();
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expect(alive(running.client)).toBe(false);
	expect(hcomCalls()).toEqual([['kill', NAME], ['stop', NAME]]);
	expect(herdrActs()).toEqual([['agent', 'prompt', PANE, '/exit'], ['pane', 'close', PANE]]);
	expect(panes()).toEqual(['wA:p9']);
	expect(pauseKept()).toBe(false);
}, 20_000);

test('a refused close of a workspace\'s last pane takes back the CMD tab it opened', async () => {
	await claude();
	const cmd = { pane_id: 'wA:p-new2', shell_pid: 5, foreground_process_group_id: 5, foreground_processes: [{ pid: 5, name: 'bash', argv: ['/bin/bash'] }] };
	const { processes } = herdrPlan();
	setHerdr({ processes: { ...processes, 'wA:p-new2': cmd }, panes: [plainPane(PANE)], tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: 'one' }], screens: { [PANE]: [claudeScreen('half a thought')] } });
	const { status, body } = await close();
	expect(status).toBe(409);
	expect(body.reason).not.toContain('CMD');
	expect(panes()).toEqual([PANE]);
	expect(alive(running.client)).toBe(true);
}, 20_000);

/** `hcom kill` refuses slowly; `change_` is made while it does, so only the checks after it see it. */
async function whileKilling<T>(act: () => Promise<T>, change_: () => void): Promise<T> {
	setHcom({ kill: { sleepMs: 1_500, exit: 1, stderr: `${REFUSAL}\n` } });
	const acting = act();
	await until(() => hcomCalls().some((call) => call[0] === 'kill'), 5_000, 'hcom kill');
	change_();
	return acting;
}
const intoOwnPane = () => setHerdr({ agents: [herdrAgent({ pane_id: OWN_PANE })], panes: [plainPane(PANE), plainPane(OWN_PANE), { ...plainPane('wA:p9'), tab_id: 'wA:t9' }] });

const IN_OWN = '它在看板自己所在的窗格裡';
const ownReason = (why: string, name: string, again: string) =>
	`${why}，沒有${name}；${why === IN_OWN ? '不要結束它或關掉看板的窗格，看板會一起停' : '先不要輸入，也不要結束或關閉任何窗格，看板可能會一起停'}。請先把看板改到別的窗格執行，${again}。`;
for (const [what, act, why, name, again] of [
	// The pane Herdr had for it before the kill stands for hcom's, which has none.
	['a first switch', () => whileKilling(() => change(null, 'high'), intoOwnPane), `查到的窗格不一致（${PANE}、${OWN_PANE}），而且牽涉到看板自己的窗格`, '切換', '再切換一次'],
	['繼續切換', () => (oldFailure(), setHcom({ agents: [] }), intoOwnPane(), carryOn()), IN_OWN, '切換', '再按「繼續切換」'],
	['a close', () => whileKilling(close, intoOwnPane), IN_OWN, '關閉', '再關閉一次'],
	[
		'a close with a second pane for the session',
		() => whileKilling(close, () => setHerdr({ agents: [herdrAgent(), herdrAgent({ pane_id: OWN_PANE })], panes: [plainPane(PANE), plainPane(OWN_PANE)] })),
		`Herdr 有 2 個窗格在跑這段對話（${PANE}、${OWN_PANE}），而且牽涉到看板自己的窗格`,
		'關閉',
		'再關閉一次'
	]
] as [string, () => Promise<{ status: number; body: { reason: string | null } }>, string, string, string][]) {
	test(`${what} that finds the agent in the board's own pane never says to end it or close that pane`, async () => {
		await claude();
		const { status, body } = await act();
		expect(status).toBe(409);
		expect(body.reason).toBe(ownReason(why, name, again));
		expect(alive(running.client)).toBe(true);
		expect(exits()).toEqual([]);
		expect(hcomCalls().filter((call) => call[0] === 'stop' || call[0] === 'r')).toEqual([]);
		expect(herdrActs().filter((call) => call[1] === 'close' && call[2] === OWN_PANE)).toEqual([]);
	}, 20_000);
}

test('an agent that moves into the board\'s own pane once it is off hcom: the reason never says to end it or close that pane', async () => {
	for (const [act, name, again] of [[() => change(null, 'high'), '切換', '再按「繼續切換」'], [close, '關閉', '再關閉一次']] as const) {
		await claude();
		setHcom({ stop: { sleepMs: 1_500 } });
		const acting = act();
		await until(() => hcomCalls().some((call) => call[0] === 'stop'), 5_000, 'hcom stop');
		intoOwnPane();
		const { status, body } = await acting;
		expect(status).toBe(502);
		expect(body.reason).toStartWith(ownReason(`查到的窗格剛剛變了（${PANE}、${OWN_PANE}），而且牽涉到看板自己的窗格`, name, again));
		expect(alive(running.client)).toBe(true);
		expect(exits()).toEqual([]);
		expect(herdrActs().filter((call) => call[1] === 'close' && call[2] === OWN_PANE)).toEqual([]);
		for (const file of ['hcom-calls.jsonl', 'herdr-calls.jsonl', 'board-state/sent-log.jsonl']) rmSync(join(fixture.dir, file), { force: true });
		rmSync(join(fixture.dir, 'hcom-paused'), { recursive: true, force: true });
	}
}, 30_000);

test('an agent in the board\'s own pane is never ended, whatever hcom says', async () => {
	await claude();
	setHerdr({ agents: [herdrAgent({ pane_id: OWN_PANE })], panes: [plainPane(OWN_PANE)] });
	expect((await change(null, 'high')).status).toBe(409);
	expect((await close()).status).toBe(409);
	expect(exits()).toEqual([]);
	expect(alive(running.client)).toBe(true);
});

test('a switch and a close sent together end the client once, and never leave two', async () => {
	await claude();
	await Promise.all([change(null, 'high'), close()]);
	expect(exits()).toHaveLength(1);
	expect(resumes().length).toBeLessThanOrEqual(1);
	expect(alive(running.client)).toBe(false);
}, 30_000);

// ── hcom's PID record, read first (P1643) ────────────────────────────────────────────────────────
// The board reads `instances.pid` through the helper (`board tracked-pid`, faked) before a switch or a
// close. With no PID there, every check that can refuse comes before a pane is held or a CMD tab
// opened, and a refusal while the record still has none changes nothing. A PID, or a record that
// cannot be read (an older helper too), goes the way it always went; only `hcom kill`'s own refusal
// ends a client. The record can be wrong: those cases are tested as the limits the user accepted.

/** What hcom's record answers about the session's PID, one answer per read, the last one staying. */
const pidRecord = (...answers: ('none' | 'set' | 'unknown')[]) => fixture.setHelper({ output: { controllers: [] }, trackedPid: { [SESSION]: answers } });
const looks = () => fixture.helperArgs('tracked-pid').length;
const HERDR_LOGS = ['herdr-calls.jsonl', 'herdr-list-calls.jsonl', 'herdr-socket-calls.jsonl'];
/** Herdr's reads: nothing else may run while nothing is to change. */
const READS = ['agent list', 'workspace list', 'tab list', 'pane list', 'pane read', 'pane get', 'pane process-info'];
/** Start the logs afresh, so what they hold next is one action's. */
function freshLogs() {
	for (const file of [...HERDR_LOGS, 'hcom-calls.jsonl', 'external-calls.jsonl']) rmSync(join(fixture.dir, file), { force: true });
}
/** Every Herdr call since `freshLogs` that is not a read. */
const herdrChanges = (): string[][] => HERDR_LOGS.flatMap((file) => lines(join(fixture.dir, file))).filter((call: string[]) => !READS.includes(call.slice(0, 2).join(' ')));
/** Only the agent's pane is left in its workspace: it is the workspace's last. */
function lastPane() {
	const plan = herdrPlan();
	plan.panes = plan.panes.filter((pane: { pane_id: string }) => pane.pane_id === PANE);
	plan.tabs = plan.tabs.filter((tab: { tab_id: string }) => tab.tab_id === 'wA:t1');
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(plan));
}
const SPLIT = [
	['tab', 'create', '--workspace', 'wA', '--cwd', '/projects/a', '--label', '看板暫用', '--no-focus'],
	['pane', 'move', expect.any(String), '--tab', 'wA:t1', '--split', 'right', '--target-pane', PANE, '--no-focus'],
	['pane', 'run', `${PANE}-split`, `export HERDR_PANE_ID=${PANE}-split`]
];
/** A draft typed into its input box, with Herdr's panes as they are now. */
function typeDraft() {
	const plan = herdrPlan();
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...plan, screens: { [PANE]: [claudeScreen('half a thought')] } }));
}
const sentLog = () => join(fixture.dir, 'board-state', 'sent-log.jsonl');

/** `act` refused with this reason, the record read `reads` times, and nothing changed: no Herdr call
 *  but its reads, no hcom command, the same panes. */
async function refusedUnchanged<T extends Acted>(act: () => Promise<T>, expected: string | ((reason: string) => void), reads: number | null = 2): Promise<T> {
	freshLogs();
	const before = panes();
	const read = looks();
	const done = await act();
	if (typeof expected === 'string') expect(done.body.reason).toBe(expected);
	else expected(done.body.reason!);
	expect(done.status).toBe(409);
	expect(herdrChanges()).toEqual([]);
	expect(hcomCalls()).toEqual([]);
	expect(panes()).toEqual(before);
	if (reads !== null) expect(looks() - read).toBe(reads);
	expect(alive(running.client)).toBe(true);
	rmSync(sentLog(), { force: true });
	return done;
}
/** The same for a first switch, 繼續切換 with no pane held and with one an earlier try held, and a
 *  close, also of the workspace's last pane. */
async function eachRefusedUnchanged(why: string, next: Next) {
	pidRecord('none');
	const first = await refusedUnchanged(() => change(null, 'high'), `${why}，沒有切換；${next('再切換一次')}。`, null);
	expect(first.body.entry).toMatchObject({ state: 'refused', open: false });
	oldFailure();
	await refusedUnchanged(carryOn, `${why}，沒有切換；${next('再按「繼續切換」')}。`);
	writeSwitch({ ...oldEntry(), holdPane: 'wA:p9' });
	const held = await refusedUnchanged(carryOn, `${why}，沒有切換；${next('再按「繼續切換」')}。`);
	expect(held.body.entry).toMatchObject({ holdPane: 'wA:p9', open: true });
	await refusedUnchanged(close, `${why}，沒有關閉；${next('再關閉一次')}。`);
	lastPane();
	await refusedUnchanged(close, `${why}，沒有關閉；${next('再關閉一次')}。`);
}

for (const [what, client, arrange, why, next] of [...STATES, ...PLACES.map(([what, arrange, why, next]) => [what, 'claude', arrange, why, next] as const)]) {
	test(`no PID in hcom's record, ${client}, ${what}: refused before any pane is held or tab opened, with nothing run`, async () => {
		await (client === 'claude' ? claude() : codex());
		arrange();
		await eachRefusedUnchanged(why, next);
	}, 40_000);
}

test('no PID in hcom\'s record and a name or client the board does not end: refused with nothing run', async () => {
	const odd = { name: 'lat.clio', base_name: 'lat.clio', tag: null };
	await claude();
	setHcom({ agents: [untracked(odd)], kill: { exit: 1, stderr: "Error: No tracked PID for 'lat.clio' — use 'hcom stop lat.clio' instead\n" } });
	await fixture.refresh(cookie);
	await eachRefusedUnchanged('HCOM 名稱 lat.clio 會被 hcom 當成多個 Agent', byUser);
	await claude();
	setHerdr({ agents: [herdrAgent({ agent: 'gemini' })] });
	await fixture.refresh(cookie);
	pidRecord('none');
	await refusedUnchanged(close, `看板不會結束 gemini，沒有關閉；${byUser('')}。`);
}, 40_000);

test('no PID in hcom\'s record and its pane\'s processes or its record cannot be read: refused before anything is held', async () => {
	for (const [arrange, starts] of [
		[() => setHerdr({ processes: {} }), '讀不到它的 Herdr 窗格程序：'],
		[() => writeFileSync(join(fixture.dir, 'transcripts', `${SESSION}.fail`), 'record failed'), '讀不到它的對話紀錄（']
	] as const) {
		for (const [act, name, again] of ACTS) {
			await claude();
			arrange();
			pidRecord('none');
			// The first switch refuses missing Herdr process evidence before querying HCOM's stored PID.
			const early = starts === '讀不到它的 Herdr 窗格程序：' && again === '再切換一次';
			await refusedUnchanged(act, (reason) => {
				expect(reason).toStartWith(starts);
				expect(reason).toEndWith(`，沒有${name}；${retry(again)}。`);
			}, early ? 0 : 2);
			rmSync(join(fixture.dir, 'transcripts', `${SESSION}.fail`), { force: true });
		}
	}
}, 60_000);

test('no PID in hcom\'s record and arguments the board cannot account for, a model it could not take or bypass its arguments rule out: refused before anything is held', async () => {
	await agent('claude', ['--model', 'claude-sonnet-5-5']);
	pidRecord('none');
	await refusedUnchanged(() => change(null, 'high'), (reason) => expect(reason).toContain(`，有一項找不齊就不要結束它。找齊了才在它的輸入框輸入 /exit`));
	oldFailure();
	await refusedUnchanged(carryOn, (reason) => expect(reason).toEndWith('和新設定，再按「放棄切換」。'));

	await agent('codex', ['resume', SESSION, '--model', 'gpt-6.1-terra', ...CODEX_TAIL]);
	pidRecord('none');
	await refusedUnchanged(() => change('gpt-6.1-sol', null), (reason) => expect(reason).toEndWith('只能改思考強度，沒有切換；請改成只換思考強度。'));
	writeSwitch({ ...oldEntry(), client: 'codex', to: { model: 'gpt-6.1-sol', effort: null } });
	await refusedUnchanged(carryOn, (reason) => expect(reason).toEndWith('只能改思考強度，沒有切換；請按「放棄切換」，再改成只換思考強度。'));

	await claude(['--restricted']);
	setHerdr({ screens: { [PANE]: [claudeScreen(), claudeScreen().replace('⏸ manual mode', '⏵⏵ auto mode')] } });
	pidRecord('none');
	freshLogs();
	const { status, body } = await post<SwitchResponse>('/api/agents/permission', { mode: 'bypassPermissions' });
	expect(status).toBe(409);
	expect(body.reason).toBe('它現在的啟動參數有 --restricted，Claude 在這個模式下不允許 bypass permissions，沒有重新啟動；請改選別的權限模式。');
	// Its permission is tried with Shift+Tab first, as for any agent, its screen scrolled down to be read; nothing else is run.
	expect(herdrChanges().filter((call) => call[1] !== 'send-keys' && call[1] !== 'scroll')).toEqual([]);
	expect(hcomCalls()).toEqual([]);
	expect(panes()).toEqual([PANE, 'wA:p9']);
}, 40_000);

test('no PID in hcom\'s record and hcom has it not waiting: a switch and 繼續切換 say what its state needs; with a PID, or none known, the words stay', async () => {
	for (const [status, why, next] of [
		['active', '它正在工作', wait],
		['blocked', '它停在需要核准的確認畫面', decide],
		['inactive', 'hcom 說不出它現在的狀態，不確定它有沒有在工作', lookFirst]
	] as const) {
		await claude();
		setHcom({ agents: [untracked({ status })] });
		pidRecord('none');
		await refusedUnchanged(() => change(null, 'high'), `${why}，沒有切換；${next('再切換一次')}。`, 1);
		oldFailure();
		await refusedUnchanged(carryOn, `${why}，沒有切換；${next('再按「繼續切換」')}。`, 1);
		for (const record of ['set', 'unknown'] as const) {
			pidRecord(record);
			await refusedUnchanged(() => change(null, 'high'), 'Agent 正在工作或狀態不明，要等它這一回合做完才能切換', 1);
			oldFailure();
			await refusedUnchanged(carryOn, 'Agent還在跑，而且不是等待狀態，沒有繼續切換。Agent 正在工作或狀態不明，要等它這一回合做完才能切換', 1);
		}
	}
}, 60_000);

test('no PID in hcom\'s record and a switch log that cannot be written: refused before any pane is held', async () => {
	await claude();
	pidRecord('none');
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	writeFileSync(sentLog(), '');
	chmodSync(sentLog(), 0o444);
	freshLogs();
	const { status, body } = await change(null, 'high');
	chmodSync(sentLog(), 0o644);
	expect(status).toBe(500);
	expect(body.reason).toStartWith('寫不進送出紀錄（');
	expect(body.reason).toEndWith('），沒有切換；先不要結束它，修好後再切換一次。');
	expect(herdrChanges()).toEqual([]);
	expect(hcomCalls()).toEqual([]);
	expect(alive(running.client)).toBe(true);
}, 20_000);

/** The board's acting calls to hcom and Herdr in the order they came, and the reads that decide
 *  where a pane is held or a tab opened; the lists every refresh reads are left out, as the board's
 *  own refresh may come between them at any time, and so is moving the resumed tab, which may come
 *  after the answer. */
const acting = (): string[] =>
	lines(join(fixture.dir, 'external-calls.jsonl'))
		.filter((call: string[]) => !(call[0] === 'hcom' && ['list', 'events'].includes(call[1])) && !(call[0] === 'herdr' && READS.includes(call.slice(1, 3).join(' ')) && call[2] !== 'process-info'))
		.filter((call: string[]) => call.slice(1, 3).join(' ') !== 'tab move')
		.map((call: string[]) => call.slice(0, 3).join(' '));
/** The agent as hcom tracks it: started by hcom, its PID known, its own launch arguments stored. */
function tracked(fields: object = {}) {
	setHcom({ agents: [untracked({ untracked: false, launch_context: { pane_id: PANE } })], mustBeGone: [], ...fields });
	writeFileSync(join(fixture.dir, 'launch-args.json'), JSON.stringify({ [SESSION]: ['--model', 'claude-sonnet-5-5'] }));
}
const otherFailure = () => writeSwitch({ ...oldEntry(), error: '停止失敗，沒有接回：it was busy' });
const TRACKED: [string, () => void, () => Promise<Acted>, string[]][] = [
	['a switch', () => tracked(), () => change(null, 'high'), ['herdr pane process-info', 'hcom config terminal', 'herdr tab create', 'herdr pane move', 'herdr pane run', 'hcom kill lat-clio', 'hcom config terminal', 'hcom r ' + SESSION]],
	['繼續切換', () => (tracked(), otherFailure()), carryOn, ['hcom config terminal', 'herdr tab create', 'herdr pane move', 'herdr pane run', 'hcom kill lat-clio', 'hcom config terminal', 'hcom r ' + SESSION]],
	['a close of its workspace\'s last pane', () => (tracked(), lastPane()), close, ['herdr tab create', 'hcom kill lat-clio']],
	[
		'a switch with no pane in its launch context (#501)',
		() => tracked({ agents: [untracked({ untracked: false, launch_context: {} })], kill: { closes: [PANE] } }),
		() => change(null, 'high'),
		['herdr pane process-info', 'hcom config terminal', 'herdr tab create', 'herdr pane move', 'herdr pane run', 'hcom kill lat-clio', 'hcom config terminal', 'hcom r ' + SESSION]
	],
	[
		'a close with no pane in its launch context (#501)',
		() => (tracked({ agents: [untracked({ untracked: false, launch_context: {} })], kill: { closes: [PANE] } }), lastPane()),
		close,
		['herdr tab create', 'hcom kill lat-clio']
	],
	['a close with a dialog on its screen', () => (tracked(), setHerdr({ screens: { [PANE]: [dialogScreen] } }), lastPane()), close, ['herdr tab create', 'hcom kill lat-clio']]
];
for (const [what, arrange, act, expected] of TRACKED) {
	test(`a tracked agent, ${what}: with a PID in hcom's record, none known or an older helper, the same calls in the same order as before`, async () => {
		for (const record of ['set', 'unknown', null] as const) {
			await claude();
			arrange();
			if (record) pidRecord(record);
			freshLogs();
			const read = looks();
			const { status, body } = await act();
			expect(body.reason).toBeNull();
			expect(status).toBe(200);
			expect(acting()).toEqual(expected);
			expect(looks() - read).toBe(1);
			rmSync(sentLog(), { force: true });
		}
	}, 60_000);
}

test('a tracked agent with a draft is refused before any pane is held or the client is stopped', async () => {
	await claude();
	tracked();
	typeDraft();
	pidRecord('set');
	const result = await refusedUnchanged(() => change(null, 'high'), (reason) => expect(reason).toContain('還沒送出的文字'), 0);
	expect(result.body.entry).toMatchObject({ state: 'refused', open: false });
});

test('no PID in hcom\'s record but hcom kill works: the pane is held before the kill, and the agent comes back in it', async () => {
	await claude();
	tracked();
	pidRecord('none');
	freshLogs();
	const { status, body } = await change(null, 'high');
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expect(acting().filter((call) => !call.includes('process-info'))).toEqual(['hcom config terminal', 'herdr tab create', 'herdr pane move', 'herdr pane run', 'hcom kill lat-clio', 'hcom config terminal', 'hcom r ' + SESSION]);
	expect(resumes()[0]).toContain('herdr-reuse');
	expect(panes()).toContain(HOLD);
	expect(panes()).not.toContain(PANE);
}, 20_000);

test('a transcript read fails without a tracked PID and the second PID read lets an idle legacy agent switch', async () => {
	await claude();
	tracked();
	const failing = join(fixture.dir, 'transcripts', `${SESSION}.fail`);
	writeFileSync(failing, 'record failed');
	pidRecord('none', 'set');
	freshLogs();
	const read = looks();
	const { status, body } = await change(null, 'high').finally(() => rmSync(failing, { force: true }));
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expect(acting().filter((call) => !call.includes('process-info'))).toEqual(['hcom config terminal', 'herdr tab create', 'herdr pane move', 'herdr pane run', 'hcom kill lat-clio', 'hcom config terminal', 'hcom r ' + SESSION]);
	expect(looks() - read).toBe(2);
}, 20_000);

test('a PID in hcom\'s record, or none known, while hcom kill refuses: the held pane opens and is taken back (an accepted limit)', async () => {
	for (const record of ['set', 'unknown'] as const) {
		await claude();
		pidRecord(record);
		freshLogs();
		const { status, body } = await whileKilling(() => change(null, 'high'), typeDraft);
		expect(status).toBe(409);
		expect(body.reason).toContain('還沒送出的文字');
		expect(herdrChanges()).toEqual([...SPLIT, ['pane', 'close', HOLD]]);
		expect(hcomCalls()).toEqual([['kill', NAME]]);
		expect(panes()).toEqual([PANE, 'wA:p9']);
		expect(alive(running.client)).toBe(true);
		rmSync(sentLog(), { force: true });
	}
}, 30_000);

const NONE_PRINTED = { output: { status: 'ok', pid: 'none' } };
for (const [what, plan] of [
	['exits with an error after printing no PID', { 'tracked-pid': { ...NONE_PRINTED, exit: 1 } }],
	['runs out of time after printing no PID', { 'tracked-pid': { ...NONE_PRINTED, lingerMs: 10_000 } }],
	['leaves a child holding its output', { trackedPidChildMs: 20_000 }]
] as const) {
	test(`a read of hcom's record that ${what} counts as unknown and ends on time`, async () => {
		await claude();
		fixture.setHelper({ output: { controllers: [] }, ...plan });
		freshLogs();
		const started = Date.now();
		const { status, body } = await whileKilling(() => change(null, 'high'), typeDraft);
		// The read's own limit is 3 seconds; a child of the helper that holds its output is ended with it.
		expect(Date.now() - started).toBeLessThan(9_000);
		expect(status).toBe(409);
		expect(body.reason).toContain('還沒送出的文字');
		// As for a record not known: the pane held, hcom kill asked, then the pane taken back.
		expect(herdrChanges()).toEqual([...SPLIT, ['pane', 'close', HOLD]]);
		expect(hcomCalls()).toEqual([['kill', NAME]]);
		if ('trackedPidChildMs' in plan) expect(alive(Number(readFileSync(join(fixture.dir, 'tracked-pid-child.pid'), 'utf8')))).toBe(false);
	}, 30_000);
}

/** The split for the hold answers slowly; `change_` is made while it does, so only what comes after the hold sees it. */
async function whileHolding<T>(act: () => Promise<T>, change_: () => void): Promise<T> {
	const plan = herdrPlan();
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...plan, slowMs: { 'pane move': 1_500 } }));
	const done = act();
	await until(() => lines(join(fixture.dir, 'herdr-calls.jsonl')).some((call: string[]) => call[1] === 'move'), 5_000, 'the move');
	change_();
	return done;
}

test('no PID in hcom\'s record and a change once the pane is held: the pane this request split off is taken back, one held earlier is not (an accepted limit)', async () => {
	// Busy by hcom at the last look before the kill: nothing is killed.
	await claude();
	pidRecord('none');
	freshLogs();
	const busy = await whileHolding(() => change(null, 'high'), () => setHcom({ agents: [untracked({ status: 'active' })] }));
	expect(busy.status).toBe(409);
	expect(busy.body.reason).toBe(`它正在工作，沒有切換；${wait('再切換一次')}。`);
	expect(busy.body.entry).toMatchObject({ state: 'refused', open: false });
	expect(herdrChanges()).toEqual([...SPLIT, ['pane', 'close', HOLD]]);
	expect(hcomCalls()).toEqual([]);
	rmSync(sentLog(), { force: true });

	// A draft typed while hcom kill refuses: 繼續切換 takes back the pane it split off.
	for (const held of [undefined, 'wA:p9']) {
		await claude();
		pidRecord('none');
		writeSwitch({ ...oldEntry(), ...(held && { holdPane: held }) });
		freshLogs();
		const { status, body } = await whileKilling(carryOn, typeDraft);
		expect(status).toBe(409);
		expect(body.reason).toContain('還沒送出的文字');
		expect(herdrChanges()).toEqual(held ? [] : [...SPLIT, ['pane', 'close', HOLD]]);
		// The log names the pane held before again, never the one closed.
		expect(body.entry).toMatchObject({ open: true });
		expect(body.entry!.holdPane).toBe(held);
		expect(panes()).toEqual([PANE, 'wA:p9']);
		expect(hcomCalls()).toEqual([['kill', NAME]]);
		expect(alive(running.client)).toBe(true);
		rmSync(sentLog(), { force: true });
	}

	// A pane split off that runs something by then is left, and the reason says so.
	await claude();
	pidRecord('none');
	setHerdr({ splitBusy: [{ pid: 9, name: 'vim', argv: ['vim'] }] });
	freshLogs();
	const kept = await whileKilling(() => change(null, 'high'), typeDraft);
	expect(kept.status).toBe(409);
	expect(kept.body.reason).toEndWith(`看板為這次切換開的窗格 ${HOLD} 沒有關掉，裡面可能有別的程式；確認裡面沒有在跑東西才關掉它，有就留著。`);
	expect(panes()).toContain(HOLD);
}, 60_000);

test('no PID in hcom\'s record and a change once it is off hcom: the held pane stays for 繼續切換, and the reason says so', async () => {
	await claude();
	pidRecord('none');
	setHcom({ stop: { sleepMs: 1_500 } });
	const acting_ = change(null, 'high');
	await until(() => hcomCalls().some((call) => call[0] === 'stop'), 5_000, 'hcom stop');
	typeDraft();
	const { status, body } = await acting_;
	expect(status).toBe(502);
	expect(body.reason).toEndWith(`它已經離開 hcom，收不到別的 Agent 的訊息。看板為切換開的窗格 ${HOLD} 先留著，「繼續切換」會用它。`);
	expect(body.entry).toMatchObject({ open: true, holdPane: HOLD });
	expect(panes()).toContain(HOLD);
	expect(alive(running.client)).toBe(true);
}, 20_000);

test('no PID in hcom\'s record and the pane held earlier cannot be looked up: 繼續切換 splits off no other and keeps naming it, press after press', async () => {
	const unreadable = { exit: 1, stderr: 'list failed' };
	for (const [arrange, starts] of [
		[() => setHerdr({ fail: { 'pane list': unreadable } }), '讀不到 Herdr 的窗格清單：'],
		[() => setHcom({ configFail: [unreadable, unreadable] }), '讀不到 hcom 的終端設定（']
	] as const) {
		await claude();
		pidRecord('none');
		arrange();
		writeSwitch({ ...oldEntry(), holdPane: 'wA:p9' });
		for (let press = 0; press < 2; press++) {
			freshLogs();
			const read = looks();
			const { status, body } = await carryOn();
			expect(status).toBe(409);
			expect(body.reason).toStartWith(starts);
			expect(body.reason).toEndWith('，看不出前一次留下的窗格 wA:p9 還能不能用，沒有切換；先不要結束它，稍後再按「繼續切換」。');
			expect(body.entry).toMatchObject({ holdPane: 'wA:p9', open: true });
			expect(herdrChanges()).toEqual([]);
			expect(hcomCalls()).toEqual([]);
			expect(panes()).toEqual([PANE, 'wA:p9']);
			expect(looks() - read).toBe(1);
		}
		rmSync(sentLog(), { force: true });
	}
}, 40_000);

/** It was taken off hcom by an ending that did not finish: no kill is needed to close it. */
function leftOffHcom() {
	setHcom({ agents: [] });
	mkdirSync(join(fixture.dir, 'hcom-paused'), { recursive: true });
	writeFileSync(join(fixture.dir, 'hcom-paused', `${SESSION}.json`), JSON.stringify({ session_id: SESSION, hcom_name: NAME, client: 'claude', pane: PANE, paused_at: new Date().toISOString(), untracked: true }));
	lastPane();
}

test('a close that needs no kill opens its workspace\'s CMD tab only once the client has ended, right before its pane closes', async () => {
	await claude();
	leftOffHcom();
	setHerdr({ screens: { [PANE]: [claudeScreen('half a thought')] }, panes: herdrPlan().panes, tabs: herdrPlan().tabs });
	await fixture.refresh(cookie);
	freshLogs();
	const refused = await close();
	expect(refused.status).toBe(409);
	expect(refused.body.reason).toContain('還沒送出的文字');
	expect(herdrChanges()).toEqual([]);
	expect(panes()).toEqual([PANE]);

	setHerdr({ panes: herdrPlan().panes, tabs: herdrPlan().tabs });
	freshLogs();
	const closed = await close();
	expect(closed.body.reason).toBeNull();
	expect(closed.status).toBe(200);
	expect(alive(running.client)).toBe(false);
	expect(herdrChanges().map((call) => call.slice(0, 2).join(' '))).toEqual(['agent prompt', 'tab create', 'pane close']);
	expect(panes()).not.toContain(PANE);
	expect(panes()).toHaveLength(1);
}, 30_000);

test('a close that needs no kill and cannot open the CMD tab leaves the ended client\'s pane, and says so', async () => {
	await claude();
	leftOffHcom();
	setHerdr({ panes: herdrPlan().panes, tabs: herdrPlan().tabs, fail: { 'tab create': { exit: 1, stderr: 'no room' } } });
	await fixture.refresh(cookie);
	freshLogs();
	const { status, body } = await close();
	expect(status).toBe(502);
	expect(body.reason).toStartWith('它已經結束，但開 CMD 分頁失敗：');
	expect(body.reason).toEndWith(`，原本的窗格 ${PANE} 沒有關，以免工作區跟著關掉；請到 Herdr 看那個窗格，要關就先在同一個工作區開好別的分頁。`);
	expect(alive(running.client)).toBe(false);
	expect(panes()).toEqual([PANE]);
	expect(herdrChanges().filter((call) => call[1] === 'close')).toEqual([]);
}, 30_000);
