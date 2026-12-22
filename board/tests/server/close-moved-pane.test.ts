// Closing a controller whose agent the board cannot find on Herdr's list by its session (#1008): its
// client ended, or it runs in a pane Herdr reports no session for. Seen live with agy: Herdr gives no
// session for it, and its pane, moved to another workspace, has another ID than the one hcom and the
// LAT binding keep. Herdr, hcom and the helper are fakes; the clients are real children of this test
// that hold their conversation as the real ones were seen to: agy (1.x) keeps
// `presence/<conversation>.lock` open, Codex its rollout file, and Claude writes `sessions/<pid>.json`.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentActionResponse } from '../../src/lib/board/agent-actions.ts';
import type { HelperController } from '../../src/lib/board/types.ts';
import { NODE, startFixture, until, type Fixture } from '../harness.ts';

type Client = 'claude' | 'codex' | 'agy';
const CLIENTS: Client[] = ['claude', 'codex', 'agy'];
const OWN_PANE = 'wB:p-board';
/** The pane ID hcom and the binding have, from before the pane was moved; Herdr knows it no more. */
const OLD_PANE = 'wA:p1';
const PANE = 'wB:p2';
const OTHER_PANE = 'wB:p3';

let fixture: Fixture;
let cookie: string;
let controller: HelperController;
let ptys: ChildProcess[] = [];

beforeAll(async () => {
	fixture = await startFixture({ env: { HERDR_PANE_ID: OWN_PANE, LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2', LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS: '2' } });
	cookie = await fixture.login();
	mkdirSync(join(fixture.dir, 'bin'));
	// Named as the real programs; each keeps the files in HOLD open, when given.
	for (const client of CLIENTS) {
		writeFileSync(join(fixture.dir, 'bin', client), `for (const file of (process.env.HOLD ?? '').split(':').filter(Boolean)) require('node:fs').openSync(file, 'a'); console.log(process.pid); setInterval(() => {}, 1e6);`);
	}
	mkdirSync(join(fixture.dir, 'bin', 'launch'));
	writeFileSync(
		join(fixture.dir, 'bin', 'launch', 'codex'),
		`const child = require('node:child_process').spawn(process.execPath, process.argv.slice(2), { stdio: ['ignore', 'inherit', 'ignore'] });
		child.on('exit', () => process.exit());
		process.on('SIGTERM', () => child.kill());`
	);
	writeFileSync(
		join(fixture.dir, 'bin', 'hcom'),
		`const child = require('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, process.argv[3]), ...process.argv.slice(4)], { stdio: ['ignore', 'inherit', 'ignore'] });
		child.on('exit', () => process.exit());
		process.on('SIGTERM', () => child.kill());`
	);
});
afterAll(() => fixture.cleanup());
beforeEach(() => {
	rmSync(processes(), { recursive: true, force: true });
	mkdirSync(processes());
	for (const file of ['herdr.json', 'hcom.json', 'herdr-calls.jsonl', 'hcom-calls.jsonl', 'hcom-events.jsonl', 'board-state/sent-log.jsonl']) rmSync(join(fixture.dir, file), { force: true });
	rmSync(fixture.reportsDir, { recursive: true, force: true });
	mkdirSync(fixture.reportsDir);
});
afterEach(() => {
	// By PID: only what this test started.
	for (const pty of ptys) pty.kill();
	ptys = [];
});

/** The processes this board sees: only those started here. */
const processes = () => join(fixture.dir, 'processes');
const show = (pid: number) => symlinkSync(`/proc/${pid}`, join(processes(), String(pid)));
const alive = (pid: number) => existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));

/** The file a client keeps open while it runs this conversation; Claude keeps none. */
function heldFile(client: Client, conversation: string): string | null {
	if (client === 'claude') return null;
	const dir = join(fixture.dir, client === 'agy' ? 'presence' : 'rollouts');
	mkdirSync(dir, { recursive: true });
	return join(dir, client === 'agy' ? `${conversation}.lock` : `rollout-2026-12-22T14-16-58-${conversation}.jsonl`);
}
const ticksOf = (pid: number) => {
	const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
	return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
};
/** What Claude writes of a running process; `fields` as an unknown version would. */
function claudeRecord(pid: number, fields: object) {
	const sessions = join(fixture.dir, 'home', '.claude', 'sessions');
	mkdirSync(sessions, { recursive: true });
	writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({ pid, ...fields }));
}
/** A client under `hcom pty`, started with `args` and running `conversation` (null: nothing tells
 *  which), with `files` open too; `hidden`: the board does not see it yet. */
async function startClient(client: Client, args: string[], conversation: string | null, { files = [] as string[], hidden = false } = {}): Promise<{ pty: number; client: number }> {
	const held = [conversation && heldFile(client, conversation), ...files].filter(Boolean).join(':');
	const pty = spawn(NODE, [join(fixture.dir, 'bin', 'hcom'), 'pty', client, ...args], { env: { PATH: process.env.PATH ?? '', HOLD: held }, stdio: ['ignore', 'pipe', 'ignore'] });
	ptys.push(pty);
	let printed = '';
	pty.stdout!.on('data', (chunk) => (printed += chunk));
	await until(() => printed.includes('\n'), 5_000, 'the stand-in client');
	const pid = Number(printed);
	if (client === 'claude' && conversation) claudeRecord(pid, { sessionId: conversation, procStart: ticksOf(pid) });
	if (!hidden) show(pid);
	return { pty: pty.pid!, client: pid };
}
/** The arguments that resume a conversation, as hcom gives them. */
const resuming = (client: Client, id: string) => ({ claude: ['--resume', id], codex: ['resume', id], agy: ['--conversation', id] })[client];

/** A delivered controller with its report on the roster; `bound` false: its LAT binding is gone too. */
async function delivered(client: Client, bound = true) {
	controller = fixture.bound('proj', 'mimi', { client, session_id: randomUUID(), session_status: 'inactive', herdr_pane: OLD_PANE } as Partial<HelperController>);
	fixture.report(controller.session_id, { tag: 'DONE', summary: '做完了', hcom_name: 'mimi', client, workspace: controller.workspace });
	fixture.list(bound ? [controller] : []);
	fixture.setHcom({ agents: [] });
}
interface Shown { pane: string; client: Client; pty: number; session?: string; also?: number[] }
/** Herdr lists these agents, with no session unless given, all under the same title. */
function setHerdr(shown: Shown[], extra: object = {}) {
	const ids = [...shown.map(({ pane }) => pane), 'wB:p9'];
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: shown.map(({ pane, client, session }) => ({ agent: client, agent_status: 'idle', cwd: controller.workspace, pane_id: pane, tab_id: `t-${pane}`, workspace_id: 'wB', terminal_title_stripped: 'hcom: mimi', ...(session && { agent_session: { value: session } }) })),
			panes: ids.map((pane) => ({ pane_id: pane, tab_id: `t-${pane}`, workspace_id: 'wB', cwd: controller.workspace })),
			workspaces: [{ workspace_id: 'wB', number: 1, label: 'Beta' }],
			tabs: ids.map((pane) => ({ tab_id: `t-${pane}`, workspace_id: 'wB', label: 'mimi' })),
			processes: Object.fromEntries(shown.map(({ pane, client, pty, also = [] }) => [pane, { pane_id: pane, shell_pid: 1, foreground_process_group_id: pty, foreground_processes: [{ pid: pty, name: 'hcom', argv: ['/x/bin/hcom', 'pty', client] }, ...also.map((pid) => ({ pid, name: 'x', argv: ['x'] }))] }])),
			endOnClose: Object.fromEntries(shown.map(({ pane, pty }) => [pane, pty])),
			...extra
		})
	);
}
/** hcom has the conversation on its link, under another name than the controller's, in the pane it was started in. */
const listedElsewhere = () => fixture.setHcom({ agents: [{ name: 'vabo', session_id: controller.session_id, status: 'active', launch_context: { pane_id: OLD_PANE } }] });

async function close(): Promise<{ status: number; body: AgentActionResponse }> {
	await fixture.refresh(cookie);
	const response = await fixture.fetch('/api/agents/close', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: controller.session_id }), cookie });
	return { status: response.status, body: await response.json() };
}
const onRoster = async () => (await fixture.refresh(cookie)).controllers.some((listed) => listed.id === controller.session_id);
const lines = (file: string): any[] => (existsSync(join(fixture.dir, file)) ? readFileSync(join(fixture.dir, file), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const closes = () => lines('herdr-calls.jsonl').filter((call) => call[1] === 'close');
/** Nothing was closed or ended, no success was told, and the card is still there. */
async function expectRefused(result: Awaited<ReturnType<typeof close>>, ...pids: number[]) {
	expect(result.body.ok).toBe(false);
	expect(result.body.reason).toContain('沒有關閉');
	expect(closes()).toEqual([]);
	expect(lines('hcom-calls.jsonl')).toEqual([]);
	for (const pid of pids) expect(alive(pid)).toBe(true);
	expect(await onRoster()).toBe(true);
}

for (const client of CLIENTS) {
	for (const bound of [true, false]) {
		test(`a delivered ${client} controller ${bound ? 'still bound' : 'no longer bound'} whose client ended: closing it succeeds and its card leaves`, async () => {
			await delivered(client, bound);
			setHerdr([]);
			const { status, body } = await close();
			expect(body.reason).toBeNull();
			expect(status).toBe(200);
			expect(closes()).toEqual([]);
			expect(await onRoster()).toBe(false);
		});
	}

	test(`a delivered ${client} controller running in a moved pane under another HCOM name: that client and pane are closed, one with the same title is not`, async () => {
		await delivered(client);
		const own = await startClient(client, resuming(client, controller.session_id), controller.session_id);
		const twin = randomUUID();
		const other = await startClient(client, resuming(client, twin), twin);
		setHerdr([{ pane: OTHER_PANE, client, pty: other.pty }, { pane: PANE, client, pty: own.pty }]);
		listedElsewhere();
		const { status, body } = await close();
		expect(body.reason).toBeNull();
		expect(status).toBe(200);
		expect(body.entry).toMatchObject({ action: 'close', route: 'herdr', pane: PANE, ok: true });
		expect(closes()).toEqual([['pane', 'close', PANE]]);
		expect(alive(own.client)).toBe(false);
		expect(alive(other.client)).toBe(true);
		expect(await onRoster()).toBe(false);
	});

	test(`a ${client} controller whose process runs in no pane Herdr lists is not closed`, async () => {
		await delivered(client);
		const own = await startClient(client, resuming(client, controller.session_id), controller.session_id);
		setHerdr([]);
		const refused = await close();
		await expectRefused(refused, own.client);
		expect(refused.body.reason).toContain(String(own.client));
	});

	test(`a ${client} process started for the conversation but running another one now is left alone: the controller's client is gone`, async () => {
		await delivered(client);
		const moved = await startClient(client, resuming(client, controller.session_id), randomUUID());
		setHerdr([{ pane: PANE, client, pty: moved.pty }]);
		const { body } = await close();
		expect(body.reason).toBeNull();
		expect(closes()).toEqual([]);
		expect(alive(moved.client)).toBe(true);
		expect(await onRoster()).toBe(false);
	});
}

test('one started without naming its conversation is found by what it holds, off hcom\'s list', async () => {
	await delivered('agy');
	const own = await startClient('agy', ['--model', 'x'], controller.session_id);
	setHerdr([{ pane: PANE, client: 'agy', pty: own.pty }]);
	const { body } = await close();
	expect(body.reason).toBeNull();
	expect(closes()).toEqual([['pane', 'close', PANE]]);
	expect(alive(own.client)).toBe(false);
});

test('a process only its command line ties to the conversation is no proof: nothing is closed', async () => {
	await delivered('agy');
	const unsure = await startClient('agy', resuming('agy', controller.session_id), null);
	setHerdr([{ pane: PANE, client: 'agy', pty: unsure.pty }]);
	await expectRefused(await close(), unsure.client);
});

test('two processes with the conversation in two panes: neither is closed', async () => {
	await delivered('agy');
	const one = await startClient('agy', [], controller.session_id);
	const two = await startClient('agy', [], controller.session_id);
	setHerdr([{ pane: PANE, client: 'agy', pty: one.pty }, { pane: OTHER_PANE, client: 'agy', pty: two.pty }]);
	await expectRefused(await close(), one.client, two.client);
});

test('the board\'s own pane is not closed', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id);
	setHerdr([{ pane: OWN_PANE, client: 'agy', pty: own.pty }]);
	const refused = await close();
	await expectRefused(refused, own.client);
	expect(refused.body.reason).toContain('看板');
});

test('hcom has it on its link but no process of it is found, or hcom cannot be read: no success is told', async () => {
	await delivered('agy');
	setHerdr([]);
	listedElsewhere();
	const linked = await close();
	await expectRefused(linked);
	expect(linked.body.reason).toContain('hcom');
	fixture.setHcom({ listFail: { exit: 1, stderr: 'database locked' } });
	const unread = await close();
	await expectRefused(unread);
	expect(unread.body.reason).toContain('database locked');
});

test('a client that outlives its closed pane is told, and its card stays', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id);
	setHerdr([{ pane: PANE, client: 'agy', pty: own.pty }], { endOnClose: {} });
	const { body } = await close();
	expect(body.ok).toBe(false);
	expect(body.reason).toContain(String(own.client));
	expect(body.entry).toMatchObject({ route: 'herdr', pane: PANE, ok: false });
	expect(closes()).toEqual([['pane', 'close', PANE]]);
	expect(await onRoster()).toBe(true);
}, 15_000);

test('once closed, the conversation is on the 已關閉 list and can be brought back', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id);
	setHerdr([{ pane: PANE, client: 'agy', pty: own.pty }]);
	listedElsewhere();
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`), JSON.stringify({ kind: 'user', text: 'hi', time: '2026-12-22T00:00:00Z' }) + '\n');
	expect((await close()).body.reason).toBeNull();
	// As hcom does once the pane is closed: off its list, with a stop of its own.
	fixture.setHcom({ agents: [] });
	const stop = { action: 'stopped', by: 'pty', reason: 'closed', snapshot: { name: 'vabo', session_id: controller.session_id, tool: 'antigravity', directory: controller.workspace } };
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ data: stop, id: 1, instance: 'vabo', ts: new Date().toISOString(), type: 'life' }) + '\n');
	expect((await fixture.refresh(cookie)).closed.agents.map((agent) => agent.id)).toContain(controller.session_id);
	const response = await fixture.fetch('/api/agents/closed/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: controller.session_id }), cookie });
	expect((await response.json()).reason).toBeNull();
	expect(lines('hcom-calls.jsonl').map((call) => call.args.slice(0, 2))).toContainEqual(['r', controller.session_id]);
});

// What the review of #1008 asked for: whatever cannot be shown is refused, and nothing is closed.
test('one Codex with this conversation and another one open: its pane is not closed', async () => {
	await delivered('codex');
	const both = await startClient('codex', [], controller.session_id, { files: [heldFile('codex', randomUUID())!] });
	setHerdr([{ pane: PANE, client: 'codex', pty: both.pty }]);
	await expectRefused(await close(), both.client);
});

test('two processes with the conversation in one pane: it is not closed', async () => {
	await delivered('agy');
	const one = await startClient('agy', [], controller.session_id);
	const two = await startClient('agy', [], controller.session_id);
	setHerdr([{ pane: PANE, client: 'agy', pty: one.pty, also: [two.pty] }]);
	await expectRefused(await close(), one.client, two.client);
});

test('a client of another kind beside it in the pane: it is not closed', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id);
	const beside = await startClient('claude', [], randomUUID());
	setHerdr([{ pane: PANE, client: 'agy', pty: own.pty, also: [beside.pty] }]);
	await expectRefused(await close(), own.client, beside.client);
});

test('a Codex under its launcher, which names the conversation and holds nothing, is closed', async () => {
	await delivered('codex');
	// The launcher is a `codex` of its own that starts the client under it, as `node …/bin/codex` does.
	const launcher = spawn(NODE, [join(fixture.dir, 'bin', 'launch', 'codex'), join(fixture.dir, 'bin', 'codex'), 'resume', controller.session_id], { env: { PATH: process.env.PATH ?? '', HOLD: heldFile('codex', controller.session_id)! }, stdio: ['ignore', 'pipe', 'ignore'] });
	ptys.push(launcher);
	let printed = '';
	launcher.stdout!.on('data', (chunk) => (printed += chunk));
	await until(() => printed.includes('\n'), 5_000, 'the client under its launcher');
	show(launcher.pid!);
	show(Number(printed));
	setHerdr([{ pane: PANE, client: 'codex', pty: launcher.pid! }]);
	const { body } = await close();
	expect(body.reason).toBeNull();
	expect(closes()).toEqual([['pane', 'close', PANE]]);
	expect(alive(Number(printed))).toBe(false);
});

for (const [what, client, start] of [
	['a Codex with an unknown file that names the conversation', 'codex', () => startClient('codex', [], null, { files: [other(`${controller.session_id}.log`)] })],
	['a Codex with a rollout named in an unknown way', 'codex', () => startClient('codex', [], null, { files: [other('rollout-new-layout.jsonl')] })],
	['an agy with a lock named in an unknown way', 'agy', () => startClient('agy', [], null, { files: [other('v2-lock', 'presence')] })],
	['an agy with none of the known files', 'agy', () => startClient('agy', [], null)],
	['a Claude whose record lacks the known fields', 'claude', async () => {
		const own = await startClient('claude', [], null);
		claudeRecord(own.client, { conversation: controller.session_id });
		return own;
	}],
	['a Claude with no record', 'claude', () => startClient('claude', [], null)]
] as const) {
	test(`${what}: it cannot be told whether the client ended, so no success is told`, async () => {
		await delivered(client);
		const own = await start();
		setHerdr([{ pane: PANE, client, pty: own.pty }]);
		const refused = await close();
		await expectRefused(refused, own.client);
		expect(refused.body.reason).toContain(String(own.client));
	});
}
/** A file in the fixture that no known client version keeps. */
function other(name: string, dir = 'other'): string {
	mkdirSync(join(fixture.dir, dir), { recursive: true });
	return join(fixture.dir, dir, name);
}

test('Codex\'s background service, which runs no conversation, does not stop a close', async () => {
	await delivered('codex');
	const service = await startClient('codex', ['app-server', '--listen', 'x'], null);
	setHerdr([]);
	expect((await close()).body.reason).toBeNull();
	expect(alive(service.client)).toBe(true);
	expect(await onRoster()).toBe(false);
});

test('the conversation resumed elsewhere while its pane closes: the controller is not marked closed, its binding stays', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id);
	const resumed = await startClient('agy', [], controller.session_id, { hidden: true });
	setHerdr([{ pane: PANE, client: 'agy', pty: own.pty }], { linkOnClose: { [PANE]: [`/proc/${resumed.client}`, join(processes(), String(resumed.client))] } });
	const { body } = await close();
	expect(body.ok).toBe(false);
	expect(body.reason).toContain(String(resumed.client));
	expect(body.entry).toMatchObject({ route: 'herdr', pane: PANE });
	expect(fixture.listed().map((binding) => binding.session_id)).toContain(controller.session_id);
	expect(await onRoster()).toBe(true);
	expect(alive(resumed.client)).toBe(true);
});

/** The controller's client alone in workspace wC; `after` is what Herdr has once the CMD tab was opened. */
function alone(pty: number, after: (plan: any) => object) {
	setHerdr([{ pane: PANE, client: 'agy', pty }]);
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	plan.workspaces.push({ workspace_id: 'wC', number: 2, label: 'Gamma' });
	for (const list of [plan.agents, plan.panes]) for (const entry of list) if (entry.pane_id === PANE) entry.workspace_id = 'wC';
	for (const tab of plan.tabs) if (tab.tab_id === `t-${PANE}`) tab.workspace_id = 'wC';
	plan.processes['wC:p-new3'] = { pane_id: 'wC:p-new3', shell_pid: 1, foreground_process_group_id: 1, foreground_processes: [{ pid: 1, name: 'bash', argv: ['bash'] }] };
	writeFileSync(file, JSON.stringify({ ...plan, afterTabCreate: { panes: plan.panes, ...after(structuredClone(plan)) } }));
}
const panesNow = (): string[] => JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8')).panes.map((pane: { pane_id: string }) => pane.pane_id);

test('its pane moved away once the CMD tab was opened: refused, and the CMD tab stays as the workspace\'s last', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id);
	const moved = 'wB:p7';
	alone(own.pty, (plan) => {
		for (const list of [plan.agents, plan.panes]) for (const entry of list) if (entry.pane_id === PANE) Object.assign(entry, { pane_id: moved, workspace_id: 'wB' });
		plan.processes[moved] = { ...plan.processes[PANE], pane_id: moved };
		return { agents: plan.agents, panes: plan.panes, processes: plan.processes };
	});
	const refused = await close();
	await expectRefused(refused, own.client);
	expect(refused.body.reason).toContain('CMD');
	expect(panesNow()).toContain('wC:p-new3');
});

test('another run took its place in the same pane between the two looks: refused, and the CMD tab is taken back', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id);
	const next = await startClient('agy', [], controller.session_id, { hidden: true });
	alone(own.pty, (plan) => {
		plan.processes[PANE].foreground_processes[0].pid = next.pty;
		return { panes: plan.panes, processes: plan.processes };
	});
	const file = join(fixture.dir, 'herdr.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	writeFileSync(file, JSON.stringify({ ...plan, swapLinks: { remove: join(processes(), String(own.client)), add: [`/proc/${next.client}`, join(processes(), String(next.client))] } }));
	const refused = await close();
	expect(refused.body.reason).toContain('剛剛換了');
	expect(closes().filter((call) => call[2] === PANE)).toEqual([]);
	expect(panesNow()).toContain(PANE);
	expect(panesNow()).not.toContain('wC:p-new3');
	expect(alive(next.client)).toBe(true);
	expect(await onRoster()).toBe(true);
});
