// Closing a controller whose agent the board cannot find on Herdr's list by its session (#1008): its
// client ended, or it runs in a pane Herdr reports no session for. Seen live with agy: Herdr gives no
// session for it, and its pane, moved to another workspace, has another ID than the one hcom and the
// LAT binding keep. Herdr, hcom and the helper are fakes; the clients are real children of this test
// that hold their conversation as the real ones were seen to: agy (1.x) keeps
// `presence/<conversation>.lock` open, Codex its rollout file, and Claude writes `sessions/<pid>.json`.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentActionResponse } from '../../src/lib/board/agent-actions.ts';
import { WAKE_RUNNING_CHOICE_REASON } from '../../src/lib/board/models.ts';
import type { HelperController } from '../../src/lib/board/types.ts';
import { agySaid } from '../agy-fixture.ts';
import { BOARD_DIR, BUILD_DIR, NODE, startFixture, until, type Fixture } from '../harness.ts';
import { withOwner } from '../with-owner.ts';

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
let helperDir: string;

beforeAll(async () => {
	helperDir = mkdtempSync(join(tmpdir(), 'lat-close-helper-'));
	const arm = join(helperDir, 'changed-ticks');
	const helper = join(helperDir, 'changed-ticks.py');
	const uv = Bun.which('uv')!;
	writeFileSync(join(helperDir, 'uv'), `#!/bin/sh
if [ "$#" = 12 ] && [ "$7" = -c ] && [ -f "${arm}" ] && [ "$9" = "$(cat "${arm}")" ]; then
	shift 7
	exec /usr/bin/python3 "${helper}" "$@"
fi
exec "${uv}" "$@"
`, { mode: 0o700 });
	// Use the real pidfd helper, changing only the target's observed start time at its final /proc read.
	writeFileSync(helper, `import builtins, io, sys
source, pid, ticks, board, wait_ms = sys.argv[1:]
sys.argv = ['-c', pid, ticks, board, wait_ms]
real_open = builtins.open
def read_stat(path, *args, **kwargs):
    if path != f'/proc/{pid}/stat':
        return real_open(path, *args, **kwargs)
    with real_open(path, *args, **kwargs) as file:
        prefix, stat = file.read().rsplit(')', 1)
    fields = stat.split()
    fields[19] = str(int(fields[19]) + 1)
    return io.StringIO(prefix + ') ' + ' '.join(fields))
builtins.open = read_stat
exec(source)
`);
	fixture = await startFixture({ env: { PATH: `${helperDir}:${process.env.PATH ?? ''}`, HERDR_PANE_ID: OWN_PANE, LAT_BOARD_HERDR_TIMEOUT_SECONDS: '2', LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS: '2' } });
	cookie = await fixture.login();
	mkdirSync(join(fixture.dir, 'bin'));
	// Named as the real programs; each keeps the files in HOLD open, when given.
	for (const client of CLIENTS) {
		writeFileSync(join(fixture.dir, 'bin', client), `
			for (const file of (process.env.HOLD ?? '').split(':').filter(Boolean)) require('node:fs').openSync(file, 'a');
			if (+process.env.EXIT_DELAY_MS) process.once('SIGTERM', () => setTimeout(() => process.exit(), +process.env.EXIT_DELAY_MS));
			console.log(process.pid);
			setInterval(() => {}, 1e6);
		`);
	}
	// As Codex's own: a Node program whose one child is the native program, with the same arguments
	// (EXTRA: one more). The agy one stands for an agy with another under it.
	mkdirSync(join(fixture.dir, 'bin', 'launch'));
	for (const client of ['codex', 'agy']) {
		writeFileSync(
			join(fixture.dir, 'bin', 'launch', client),
			`const child = require('node:child_process').spawn(process.execPath, [...process.argv.slice(2), ...(process.env.EXTRA ? [process.env.EXTRA] : [])], { argv0: '${client}', stdio: ['ignore', 'inherit', 'ignore'] });
			child.on('exit', () => process.exit());
			process.on('SIGTERM', () => child.kill());`
		);
	}
	writeFileSync(
		join(fixture.dir, 'bin', 'hcom'),
		`const child = require('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, process.argv[3]), ...process.argv.slice(4)], { stdio: ['ignore', 'inherit', 'ignore'] });
		child.on('exit', () => process.exit());
		process.on('SIGTERM', () => child.kill());`
	);
});
afterAll(async () => {
	await fixture?.cleanup();
	if (helperDir) rmSync(helperDir, { recursive: true, force: true });
});
beforeEach(() => {
	rmSync(processes(), { recursive: true, force: true });
	mkdirSync(processes());
	for (const file of ['herdr.json', 'hcom.json', 'herdr-calls.jsonl', 'hcom-calls.jsonl', 'hcom-events.jsonl', 'board-state/sent-log.jsonl', 'swap-holder-reads']) rmSync(join(fixture.dir, file), { force: true });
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
/** A client started with `args` and running `conversation` (null: nothing tells which), with
 *  `files` open too; `hidden`: the board does not see it yet. */
async function startClient(client: Client, args: string[], conversation: string | null, { files = [] as string[], hidden = false, exitDelayMs = 0, wrapped = true } = {}): Promise<{ pty: number; client: number }> {
	const held = [conversation && heldFile(client, conversation), ...files].filter(Boolean).join(':');
	const command = wrapped ? [join(fixture.dir, 'bin', 'hcom'), 'pty', client] : [join(fixture.dir, 'bin', client)];
	const pty = spawn(...withOwner([NODE, ...command, ...args], wrapped ? 'TERM' : 'KILL'), { env: { PATH: process.env.PATH ?? '', HOLD: held, EXIT_DELAY_MS: String(exitDelayMs) }, stdio: ['ignore', 'pipe', 'ignore'] });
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
interface Shown { pane: string; client: Client; pty: number; session?: string; also?: number[]; status?: 'idle' | 'working' }
const agyScreen = (input = '') => ['─'.repeat(45), `> ${input}`, '─'.repeat(45), 'Gemini Helium L · /tmp · 5h 100% · 7d 26%'].join('\n');
/** Herdr lists these agents, with no session unless given, all under the same title. */
function setHerdr(shown: Shown[], extra: object = {}) {
	const ids = [...shown.map(({ pane }) => pane), 'wB:p9'];
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: shown.map(({ pane, client, session, status = 'idle' }) => ({ agent: client, agent_status: status, cwd: controller.workspace, pane_id: pane, tab_id: `t-${pane}`, workspace_id: 'wB', terminal_title_stripped: 'hcom: mimi', ...(session && { agent_session: { value: session } }) })),
			panes: ids.map((pane) => ({ pane_id: pane, tab_id: `t-${pane}`, workspace_id: 'wB', cwd: controller.workspace })),
			workspaces: [{ workspace_id: 'wB', number: 1, label: 'Beta' }],
			tabs: ids.map((pane) => ({ tab_id: `t-${pane}`, workspace_id: 'wB', label: 'mimi' })),
			processes: Object.fromEntries(shown.map(({ pane, client, pty, also = [] }) => [pane, { pane_id: pane, shell_pid: 1, foreground_process_group_id: pty, foreground_processes: [{ pid: pty, name: 'hcom', argv: ['/x/bin/hcom', 'pty', client] }, ...also.map((pid) => ({ pid, name: 'x', argv: ['x'] }))] }])),
			endOnClose: Object.fromEntries(shown.map(({ pane, pty }) => [pane, pty])),
			screens: Object.fromEntries(shown.filter(({ client }) => client === 'agy').map(({ pane }) => [pane, [agyScreen()]])),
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
	// Whatever stops it, the user is told how to get the card closed, and never to end something by PID.
	expect(result.body.reason).toMatch(/再(?:回看板)?按一次關閉|再關閉一次/);
	expect(result.body.reason).not.toMatch(/kill|分不出來就都留著/);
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

	for (const linked of [false, true]) test(`a ${client} controller outside Herdr ${linked ? 'with' : 'without'} HCOM ${client === 'agy' ? 'is kept when its input cannot be checked' : 'closes and leaves the roster'}`, async () => {
		await delivered(client);
		const own = await startClient(client, resuming(client, controller.session_id), controller.session_id, { wrapped: linked });
		const otherId = randomUUID();
		const other = await startClient(client, resuming(client, otherId), otherId);
		setHerdr([], { processes: { 'wB:p9': { shell_pid: other.pty, foreground_processes: [] } } });
		if (linked) {
			const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
			fixture.setHcom({ agents: [{
				name: 'vabo', session_id: controller.session_id, tool: client === 'agy' ? 'antigravity' : client, status: 'listening',
				process_bound: true, launch_context: { pid_identity: `linux:${boot}:${ticksOf(own.client)}` }
			}] });
		}
		const result = await close();
		expect(alive(other.pty)).toBe(true);
		expect(alive(other.client)).toBe(true);
		if (client === 'agy') {
			await expectRefused(result, own.client);
			expect(result.body.reason).toContain('等工作完成後自己結束它，再回看板按一次關閉');
		} else {
			expect(result.body.reason).toBeNull();
			expect(result.status).toBe(200);
			expect(alive(own.client)).toBe(false);
			if (linked) await until(() => !alive(own.pty), 2_000, 'the client wrapper exited with its child');
			expect(closes()).toEqual([]);
			expect(lines('hcom-calls.jsonl')).toEqual([]);
			expect(await onRoster()).toBe(false);
		}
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

test('an unreadable plain terminal pane prevents closing a client outside Herdr', async () => {
	await delivered('claude');
	const own = await startClient('claude', [], controller.session_id);
	setHerdr([]);
	const result = await close();
	await expectRefused(result, own.client, own.pty);
	expect(result.body.reason).toContain('有窗格讀不到');
});

test('a client in a plain terminal pane is not closed by the outside-Herdr path', async () => {
	await delivered('claude');
	const own = await startClient('claude', [], controller.session_id);
	setHerdr([], { processes: { 'wB:p9': { shell_pid: own.pty, foreground_processes: [] } } });
	const result = await close();
	await expectRefused(result, own.client, own.pty);
	expect(result.body.reason).toContain('它還在 Herdr 的窗格裡');
});

test('a different holder appears during the first pane check: neither holder is signalled', async () => {
	await delivered('claude');
	const own = await startClient('claude', [], controller.session_id);
	const next = await startClient('claude', [], controller.session_id, { hidden: true });
	setHerdr([], {
		processes: { 'wB:p9': { foreground_processes: [] } },
		swapHolderOnProcessInfo: { pane: 'wB:p9', remove: join(processes(), String(own.client)), add: [`/proc/${next.client}`, join(processes(), String(next.client))] }
	});
	const result = await close();
	await expectRefused(result, own.client, next.client);
	expect(result.body.reason).toContain('它的程序或所在位置剛剛變了');
});

test('a duplicate holder appears during the second pane check: the close is refused before either holder is signalled', async () => {
	await delivered('codex');
	const own = await startClient('codex', [], controller.session_id);
	const duplicate = await startClient('codex', [], controller.session_id, { hidden: true });
	const link = join(processes(), String(duplicate.client));
	setHerdr([], {
		processes: { 'wB:p9': { foreground_processes: [] } },
		swapHolderOnProcessInfo: { pane: 'wB:p9', read: 2, add: [`/proc/${duplicate.client}`, link] }
	});
	const result = await close();
	expect(existsSync(link)).toBe(true);
	expect(alive(own.client)).toBe(true);
	await expectRefused(result, own.client, duplicate.client);
	expect(result.body.reason).toContain('這段對話同時有 2 個程序在跑');
});

test('outside-Herdr close refuses a Codex background daemon that holds the conversation', async () => {
	await delivered('codex');
	const daemon = await startClient('codex', ['app-server', '--listen', 'unix://'], controller.session_id, { wrapped: false });
	setHerdr([], { panes: [] });
	const result = await close();
	expect(alive(daemon.client)).toBe(true);
	await expectRefused(result, daemon.client);
	expect(result.body.reason).toContain('Codex 的背景服務');
});

test('outside-Herdr close refuses when the same PID reports different start ticks at signal time', async () => {
	await delivered('claude');
	const own = await startClient('claude', [], controller.session_id, { wrapped: false });
	setHerdr([], { panes: [] });
	const arm = join(helperDir, 'changed-ticks');
	writeFileSync(arm, String(own.client));
	try {
		const result = await close();
		expect(alive(own.client)).toBe(true);
		await expectRefused(result, own.client);
		expect(result.body.reason).toContain('程序或所在位置剛剛變了');
	} finally {
		rmSync(arm, { force: true });
	}
});

test('outside-Herdr close refuses when the real board runs under the holder', async () => {
	await delivered('claude');
	setHerdr([], { panes: [] });
	const host = join(fixture.dir, 'bin', 'claude');
	const setup = join(fixture.dir, 'bin', 'claude-board');
	const term = join(fixture.dir, 'board-parent-signalled');
	writeFileSync(setup, `
		const fs = require('node:fs');
		const path = require('node:path');
		const pid = process.pid;
		const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
		const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
		const records = path.join(process.env.HOME, '.claude', 'sessions');
		fs.mkdirSync(records, { recursive: true });
		fs.writeFileSync(path.join(records, pid + '.json'), JSON.stringify({ sessionId: ${JSON.stringify(controller.session_id)}, procStart }));
		fs.symlinkSync('/proc/' + pid, path.join(process.env.LAT_BOARD_PROCESSES_DIR, String(pid)));
		process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(term)}, 'signal'));
		const board = require('node:child_process').spawn('/usr/bin/setpriv', ['--pdeathsig', 'KILL', process.execPath, ${JSON.stringify(join(BOARD_DIR, BUILD_DIR, 'index.js'))}], { stdio: 'inherit' });
		board.once('exit', (code) => process.exit(code ?? 1));
	`);
	// Keep the usual client program for later cases. Node identifies the board's ancestor by argv.
	const original = readFileSync(host, 'utf8');
	await fixture.stop();
	writeFileSync(host, `require(${JSON.stringify(setup)});`);
	try {
		await fixture.start({ build: host });
		const result = await close();
		expect(existsSync(term)).toBe(false);
		expect(result.body.ok).toBe(false);
		expect(result.body.reason).toContain('看板是在這個程序底下啟動的');
		expect(closes()).toEqual([]);
		expect(await onRoster()).toBe(true);
	} finally {
		await fixture.stop();
		writeFileSync(host, original);
		await fixture.start();
	}
}, 30_000);

test('a client outside Herdr still running at the deadline is reported by PID and stays on the roster', async () => {
	await delivered('claude');
	const own = await startClient('claude', [], controller.session_id, { exitDelayMs: 60_000 });
	setHerdr([], { panes: [] });
	const pending = close();
	expect(await onRoster()).toBe(true);
	const { body } = await pending;
	expect(body.ok).toBe(false);
	expect(body.reason).toContain(`程序仍在執行（PID ${own.client}）`);
	expect(alive(own.client)).toBe(true);
	expect(await onRoster()).toBe(true);
}, 30_000);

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
}, 30_000);

test('a moved agy closes successfully when it takes three seconds to leave its closed pane', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id, { exitDelayMs: 3_000 });
	setHerdr([{ pane: PANE, client: 'agy', pty: own.pty }]);
	const pending = close();
	await until(() => closes().some((call) => call[2] === PANE), 8_000, 'the pane close request');
	expect(alive(own.client)).toBe(true);
	expect(fixture.listed().some((binding) => binding.session_id === controller.session_id)).toBe(true);
	const result = await pending;
	expect(result.status).toBe(200);
	expect(result.body.entry).toMatchObject({ route: 'herdr', pane: PANE, ok: true, controllerClosed: true });
	expect(alive(own.client)).toBe(false);
	expect(fixture.listed().some((binding) => binding.session_id === controller.session_id)).toBe(false);
}, 25_000);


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

/** A client under a parent of its own kind that names the controller's conversation; the client has `conversation` open. */
async function nested(client: 'codex' | 'agy', conversation: string, extra = ''): Promise<{ parent: number; child: number }> {
	const parent = spawn(...withOwner([NODE, join(fixture.dir, 'bin', 'launch', client), join(fixture.dir, 'bin', client), ...resuming(client, controller.session_id)], 'TERM'), { env: { PATH: process.env.PATH ?? '', HOLD: heldFile(client, conversation)!, EXTRA: extra }, stdio: ['ignore', 'pipe', 'ignore'] });
	ptys.push(parent);
	let printed = '';
	parent.stdout!.on('data', (chunk) => (printed += chunk));
	await until(() => printed.includes('\n'), 5_000, 'the client under its parent');
	for (const pid of [parent.pid!, Number(printed)]) show(pid);
	return { parent: parent.pid!, child: Number(printed) };
}

test('a Codex under its launcher, which names the conversation and holds nothing, is closed', async () => {
	await delivered('codex');
	const { parent, child } = await nested('codex', controller.session_id);
	setHerdr([{ pane: PANE, client: 'codex', pty: parent }]);
	const { body } = await close();
	expect(body.reason).toBeNull();
	expect(closes()).toEqual([['pane', 'close', PANE]]);
	expect(alive(child)).toBe(false);
});

for (const [what, client, extra] of [
	['an agy', 'agy', ''],
	['a Codex that is not the launcher of the one under it', 'codex', '--other']
] as const) {
	for (const holds of ['another conversation', 'this conversation']) {
		test(`${what} names the conversation and one under it has ${holds} open: the outer one still counts, nothing is closed`, async () => {
			await delivered(client);
			const { parent, child } = await nested(client, holds === 'this conversation' ? controller.session_id : randomUUID(), extra);
			setHerdr([{ pane: PANE, client, pty: parent }]);
			const refused = await close();
			await expectRefused(refused, parent, child);
			expect(refused.body.reason).toContain(`PID ${parent}`);
		});
	}
}

/** Ends a client as its user would, and waits until it is gone. */
async function endNormally(own: { pty: number; client: number }) {
	process.kill(own.pty, 'SIGTERM');
	await until(() => !alive(own.client) && !alive(own.pty), 5_000, 'the client to end');
}

test('one client with several conversations: its tab is named, and once the user closed it in Herdr the card closes', async () => {
	await delivered('codex');
	const both = await startClient('codex', [], controller.session_id, { files: [heldFile('codex', randomUUID())!] });
	setHerdr([{ pane: PANE, client: 'codex', pty: both.pty }]);
	const refused = await close();
	expect(refused.body.reason).toBe(`Herdr 工作區「Beta」的分頁「mimi」（PID ${both.client}）除了這段對話，還開著別的對話，所以沒有關閉。等裡面的對話都做完，請自己在 Herdr 關掉那個分頁，再按一次關閉。`);
	await expectRefused(refused, both.client);

	await endNormally(both);
	setHerdr([]);
	expect((await close()).body.reason).toBeNull();
	expect(await onRoster()).toBe(false);
});

for (const inHerdr of [true, false]) {
	test(`a client nothing tells the conversation of, ${inHerdr ? 'in a Herdr tab' : 'outside Herdr'}: it is described, and once it ended the card closes`, async () => {
		await delivered('agy');
		const unknown = await startClient('agy', [], null);
		setHerdr(inHerdr ? [{ pane: PANE, client: 'agy', pty: unknown.pty }] : []);
		const refused = await close();
		const [, started] = /，(\d+\/\d+ \d\d:\d\d) 啟動/.exec(refused.body.reason!)!;
		const taipei = (ago: number) => {
			const at = new Date(Date.now() + 8 * 3_600_000 - ago * 60_000);
			return `${at.getUTCMonth() + 1}/${at.getUTCDate()} ${String(at.getUTCHours()).padStart(2, '0')}:${String(at.getUTCMinutes()).padStart(2, '0')}`;
		};
		expect([taipei(0), taipei(1)]).toContain(started);
		expect(refused.body.reason).toBe(
			`有 1 個 Agy 看不出在跑哪段對話，可能就是它，所以沒有關閉：資料夾 ${process.cwd()}，${started} 啟動，${inHerdr ? '在 Herdr 工作區「Beta」的分頁「mimi」' : '不在 Herdr 的分頁裡'}（PID ${unknown.client}）。是你開的，就讓它正常結束，再按一次關閉；不確定就別動它，卡片先留著。`
		);
		await expectRefused(refused, unknown.client);

		await endNormally(unknown);
		setHerdr([]);
		expect((await close()).body.reason).toBeNull();
		expect(await onRoster()).toBe(false);
	});
}

test('an unknown client does not stop the close of a controller whose own client is found', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id);
	const unknown = await startClient('agy', [], null);
	setHerdr([{ pane: PANE, client: 'agy', pty: own.pty }]);
	expect((await close()).body.reason).toBeNull();
	expect(closes()).toEqual([['pane', 'close', PANE]]);
	expect(alive(unknown.client)).toBe(true);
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

test('a codex exec --ephemeral, which saves no conversation, does not stop closing a controller whose client ended, nor one that runs', async () => {
	const ephemeral = () => startClient('codex', ['exec', '--ephemeral', '--skip-git-repo-check', '-'], null);
	await delivered('codex');
	const one = await ephemeral();
	setHerdr([]);
	const { status, body } = await close();
	expect(body.reason).toBeNull();
	expect(status).toBe(200);
	expect(await onRoster()).toBe(false);
	expect(alive(one.client)).toBe(true);

	await delivered('codex');
	const own = await startClient('codex', resuming('codex', controller.session_id), controller.session_id);
	setHerdr([{ pane: PANE, client: 'codex', pty: own.pty }]);
	expect((await close()).body.reason).toBeNull();
	expect(alive(own.client)).toBe(false);
	expect(alive(one.client)).toBe(true);
});

for (const args of [[], ['exec', 'say --ephemeral'], ['exec', 'resume', '--last', '--ephemeral'], ['exec', '--ephemeral', 'fork', 'x'], ['tell', 'exec', '--ephemeral']]) {
	test(`codex ${args.join(' ')}: may have the conversation, so it stops a close and a resume`, async () => {
		await delivered('codex');
		const unknown = await startClient('codex', args, null);
		setHerdr([]);
		await expectRefused(await close(), unknown.client);
		expectNotSent(await wake());
	});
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
	expect(refused.body.reason).toContain('它剛剛換了分頁或程序，所以沒有關閉。請再按一次關閉。');
	expect(closes().filter((call) => call[2] === PANE)).toEqual([]);
	expect(panesNow()).toContain(PANE);
	expect(panesNow()).not.toContain('wC:p-new3');
	expect(alive(next.client)).toBe(true);
	expect(await onRoster()).toBe(true);
});

// A message to such a controller (#1014): it goes to the client that has the conversation open, and the
// conversation is not resumed beside it.
async function wake(text = '再改一下', choice: object = {}) {
	await fixture.refresh(cookie);
	const response = await fixture.fetch('/api/wake', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId: controller.session_id, text, ...choice }), cookie });
	return { status: response.status, body: await response.json() };
}
const prompts = () => lines('herdr-calls.jsonl').filter((call) => call[1] === 'prompt');
const resumes = () => lines('hcom-calls.jsonl').filter((call) => (call.args ?? call)[0] === 'r');
/** Neither typed nor resumed, and said so. */
function expectNotSent({ status, body }: Awaited<ReturnType<typeof wake>>) {
	expect(body.ok).toBe(false);
	expect(status).toBe(409);
	expect(body.reason).toContain('沒有送出');
	expect(body.reason).not.toContain('關閉');
	expect(prompts()).toEqual([]);
	expect(resumes()).toEqual([]);
}

for (const client of CLIENTS) {
	test(`a message to a delivered ${client} controller running in a moved pane with no session told is typed there once, never resumed`, async () => {
		await delivered(client);
		const own = await startClient(client, resuming(client, controller.session_id), controller.session_id);
		const twin = randomUUID();
		const other = await startClient(client, resuming(client, twin), twin);
		setHerdr([{ pane: OTHER_PANE, client, pty: other.pty }, { pane: PANE, client, pty: own.pty }]);
		const { status, body } = await wake();
		expect(body.reason).toBeNull();
		expect(status).toBe(200);
		expect(body.entry).toMatchObject({ route: 'inject', outcome: 'sent' });
		expect(prompts()).toEqual([['agent', 'prompt', PANE, '再改一下']]);
		expect(resumes()).toEqual([]);
	});

	test(`a ${client} in a pane that nothing tells the conversation of: the message is neither typed nor resumed`, async () => {
		await delivered(client);
		const unknown = await startClient(client, [], null);
		setHerdr([{ pane: PANE, client, pty: unknown.pty }]);
		expectNotSent(await wake());
	});

	test(`a ${client} controller whose process runs in no pane Herdr lists gets no message and is not resumed`, async () => {
		await delivered(client);
		await startClient(client, resuming(client, controller.session_id), controller.session_id);
		setHerdr([]);
		expectNotSent(await wake());
	});

	test(`a ${client} controller whose client ended is resumed with the message, whatever others run`, async () => {
		await delivered(client);
		const twin = randomUUID();
		const other = await startClient(client, resuming(client, twin), twin);
		setHerdr([{ pane: OTHER_PANE, client, pty: other.pty }]);
		if (client === 'agy') {
			agySaid(fixture.dir, controller.session_id);
			fixture.setHcom({ agents: [], agyClient: {}, resumed: { name: 'mimi', session_id: controller.session_id, status: 'listening', launch_context: { pane_id: 'wB:p-again' } } });
		}
		const { body } = await wake();
		expect(body.reason).toBeNull();
		expect(body.entry.route).toBe('resume');
		expect(prompts()).toEqual([]);
		expect(resumes()).toHaveLength(1);
	});
}

test('codex exec --ephemeral keeps no conversation, so one running somewhere does not stop a resume', async () => {
	await delivered('codex');
	await startClient('codex', ['exec', '--ephemeral', '--skip-git-repo-check'], null);
	setHerdr([]);
	const { body } = await wake();
	expect(body.reason).toBeNull();
	expect(resumes()).toHaveLength(1);
});

test('a message that also chooses an effort is refused for a client running in a moved pane, as for any running one', async () => {
	await delivered('claude');
	const own = await startClient('claude', [], controller.session_id);
	setHerdr([{ pane: PANE, client: 'claude', pty: own.pty }]);
	const { body } = await wake('再改一下', { effort: 'low' });
	expect(body.ok).toBe(false);
	expect(body.reason).toBe(WAKE_RUNNING_CHOICE_REASON);
	expect(prompts()).toEqual([]);
	expect(resumes()).toEqual([]);
});

test.each([
	['working with an active claim in another pane', 'working', 'active', OLD_PANE, true],
	['a draft with a listening claim in another pane', 'idle', 'listening', OLD_PANE, true],
	['a draft with a same-pane claim that has no status', 'idle', undefined, PANE, false],
	['a draft with a listening claim that has no pane', 'idle', 'listening', undefined, true]
] as const)('R5 refuses to close agy in this state: %s', async (_scenario, status, hcomStatus, hcomPane, hasSession) => {
	controller = fixture.bound('proj', 'mimi', { client: 'agy', session_id: randomUUID(), herdr_pane: OLD_PANE });
	fixture.list([]);
	const otherSession = randomUUID();
	const own = await startClient('agy', [], controller.session_id);
	const other = await startClient('agy', [], otherSession);
	setHerdr([
		{ pane: PANE, client: 'agy', pty: own.pty, status, session: hasSession ? controller.session_id : undefined },
		{ pane: OLD_PANE, client: 'agy', pty: other.pty, session: otherSession }
	], { screens: { [PANE]: [agyScreen(status === 'idle' ? 'unsent draft' : '')] } });
	fixture.setHelper({ output: { controllers: [] }, trackedPid: { [controller.session_id]: ['none', 'none'] } });
	fixture.setHcom({ agents: [{
		name: 'vabo', tool: 'antigravity', session_id: controller.session_id, status: hcomStatus,
		...(hcomPane && { launch_context: { pane_id: hcomPane } })
	}] });
	const result = await close();
	expect(result.status).toBe(409);
	expect(result.body.ok).toBe(false);
	expect(result.body.reason).toContain(status === 'working' ? '正在工作' : '還沒送出的文字');
	expect(result.body.reason).toContain('再按一次關閉');
	expect(closes()).toEqual([]);
	expect(lines('herdr-calls.jsonl').some((call) => call[0] === 'tab' && call[1] === 'create')).toBe(false);
	expect(lines('hcom-calls.jsonl')).toEqual([]);
	expect(alive(own.client)).toBe(true);
	expect(alive(other.client)).toBe(true);
});

test('R5 preserves a draft that appears after the CMD tab opens', async () => {
	await delivered('agy');
	const own = await startClient('agy', [], controller.session_id);
	alone(own.pty, () => ({ screens: { [PANE]: [agyScreen('unsent draft')] } }));
	const result = await close();
	expect(result.status).toBe(409);
	expect(result.body.reason).toContain('還沒送出的文字');
	expect(lines('herdr-calls.jsonl').some((call) => call[0] === 'tab' && call[1] === 'create')).toBe(true);
	expect(closes().filter((call) => call[2] === PANE)).toEqual([]);
	expect(panesNow()).toContain(PANE);
	expect(panesNow()).not.toContain('wC:p-new3');
	expect(alive(own.client)).toBe(true);
});

test('once closed outside Herdr, the conversation is on the 已關閉 list and can be brought back', async () => {
	await delivered('claude');
	const own = await startClient('claude', [], controller.session_id);
	setHerdr([], { panes: [] });
	fixture.setHcom({ agents: [{ name: 'vabo', session_id: controller.session_id, tool: 'claude', status: 'listening' }] });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${controller.session_id}.jsonl`), JSON.stringify({ kind: 'user', text: 'hi', time: '2026-12-22T00:00:00Z' }) + '\n');
	expect((await close()).body.reason).toBeNull();
	expect(alive(own.client)).toBe(false);
	// As hcom does once its client exits: off its list, with a stop of its own.
	fixture.setHcom({ agents: [], resumed: { name: 'vabo', session_id: controller.session_id, status: 'listening', launch_context: { pane_id: 'wB:p-back' } } });
	const stop = { action: 'stopped', by: 'pty', reason: 'closed', snapshot: { name: 'vabo', session_id: controller.session_id, tool: 'claude', directory: controller.workspace } };
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ data: stop, id: 1, instance: 'vabo', ts: new Date().toISOString(), type: 'life' }) + '\n');
	expect((await fixture.refresh(cookie)).closed.agents.map((agent) => agent.id)).toContain(controller.session_id);
	const response = await fixture.fetch('/api/agents/closed/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: controller.session_id }), cookie });
	expect((await response.json()).reason).toBeNull();
	expect(lines('hcom-calls.jsonl').map((call) => call.args.slice(0, 2))).toContainEqual(['r', controller.session_id]);
});
