// Starts the built board against a temporary workspace: temporary state, report and registry
// directories and a fake helper command. Nothing here reads or writes real LAT data.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { runHerdr } from './fake-herdr.mjs';
import { freshFetch } from './fresh-fetch.ts';
import { withOwner } from './with-owner.ts';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ArchivePage } from '../src/lib/board/archive.ts';
import type { AutomationSnapshot } from '../src/lib/board/automation.ts';
import { connectBoard, type LinkState } from '../src/lib/board/client.ts';
import type { PdSnapshot } from '../src/lib/board/pd.ts';
import type { ProposalsSnapshot } from '../src/lib/board/task-proposals.ts';
import type { QuotaSnapshot } from '../src/lib/board/quota.ts';
import type { TranslateMode } from '../src/lib/board/translate-mode.ts';

export function versionedModelProcess(dir: string, client: 'claude' | 'codex', version: string | null) {
	const file = version ? join(dir, client, 'versions', version) : '/bin/sleep';
	if (version && !existsSync(file)) {
		mkdirSync(dirname(file), { recursive: true });
		copyFileSync('/bin/sleep', file);
	}
	return Bun.spawn(['bash', '-c', 'exec -a "$1" "$2" 600', 'fixture', client, file], {
		env: { ...process.env, HCOM_PROCESS_ID: 'model-version-fixture' }, stdout: 'ignore', stderr: 'ignore'
	});
}

/** The older-client fixture proves its process version independently of terminal banners. */
export function legacyModelProcesses(dir: string) {
	const claude = versionedModelProcess(dir, 'claude', '2.1.250');
	const codex = versionedModelProcess(dir, 'codex', '0.179.0');
	writeFileSync(join(dir, 'legacy-model-processes.json'), JSON.stringify({ claude: claude.pid, codex: codex.pid }));
	return async () => {
		claude.kill();
		codex.kill();
		await Promise.all([claude.exited, codex.exited]);
	};
}
import type { UsageStyle } from '../src/lib/board/usage.ts';
import { LINE_PASS, PASS_HEADER } from '../src/lib/server/morari-pass.ts';
import { saveTotp, totpCode } from '../src/lib/server/totp.ts';
import type { PassUse } from '../src/lib/board/morari-pass.ts';
import type {
	BoardSnapshot,
	Controller,
	HelperController,
	HelperQuestion,
	InboxItem,
	InboxReport,
	Report
} from '../src/lib/board/types.ts';
import { allowHangUp } from './hang-up.ts';

/** A running process with hcom's environment, as a client hcom started has, and what the fake
 *  Herdr's `processes` says of a pane it runs in. For the test to stop, by its PID. */
export function hcomStartedProcess(pane: string) {
	const child = spawn('sleep', ['600'], { env: { PATH: process.env.PATH ?? '', HCOM_PROCESS_ID: 'some-process' }, stdio: 'ignore' });
	const pid = child.pid!;
	return { child, info: { pane_id: pane, shell_pid: 4242, foreground_process_group_id: pid, foreground_processes: [{ pid, name: 'hcom', argv: ['hcom', 'pty', 'claude'] }] } };
}

/** Answer list and scroll requests from the exact same plan and failure controls as the fake CLI. */
export async function answerHerdrList(dir: string, request: { id: string; method: string; params?: { tab_id?: string; insert_index?: number; pane_id?: string; offset_from_bottom?: number } }, moves = false): Promise<string | null> {
	if (!['agent.list', 'workspace.list', 'tab.list', 'pane.scroll', 'pane.process_info', 'pane.get', 'pane.read', 'pane.send_text', 'pane.send_keys', ...(moves ? ['tab.move'] : [])].includes(request.method)) return null;
	const params = request.params as { pane_id?: string; source?: string; format?: string; lines?: number; text?: string; keys?: string[] } | undefined;
	if (request.method === 'pane.send_text' || request.method === 'pane.send_keys') {
		// Logged with the CLI's calls, as the same call, and answered as the CLI fares.
		const run = await runHerdr(dir, request.method === 'pane.send_text' ? ['pane', 'send-text', params?.pane_id ?? '', params?.text ?? ''] : ['pane', 'send-keys', params?.pane_id ?? '', ...(params?.keys ?? [])], 'input');
		// Killed: the connection ends without an answer.
		if (run.code === 137) return '';
		let error = run.code ? { message: run.stderr.trim() } : undefined;
		try {
			if (run.code) error = JSON.parse(run.stderr).error ?? error;
		} catch {
			// Not Herdr's own words: the text is the message.
		}
		return JSON.stringify({ id: request.id, ...(error ? { error } : { result: { type: 'ok' } }) }) + '\n';
	}
	// A screen read is logged as the CLI's words for it, and answered with the text the CLI prints.
	const readArgs = () => ['pane', 'read', params?.pane_id ?? '', '--source', (params?.source ?? '').replace('_', '-'), ...(params?.lines === undefined ? [] : ['--lines', String(params.lines)]), ...(params?.format === 'ansi' ? ['--format', 'ansi'] : [])];
	// As Herdr's socket: a pane is named, and a read names its source and a known format.
	const badRead = request.method === 'pane.read' && (!['visible', 'recent', 'recent_unwrapped', 'detection'].includes(params?.source ?? '') || !['ansi', 'text'].includes(params?.format ?? ''));
	if ((request.method === 'pane.read' || request.method === 'pane.get') && (!params?.pane_id || badRead)) {
		return JSON.stringify({ id: request.id, error: { code: 'invalid_request', message: `unexpected herdr request: ${JSON.stringify(request)}` } }) + '\n';
	}
	if (request.method === 'pane.read' || request.method === 'pane.get') {
		const run = await runHerdr(dir, request.method === 'pane.read' ? readArgs() : ['pane', 'get', params?.pane_id ?? ''], 'socket');
		// Herdr's socket answers a refusal with the error the CLI prints as JSON on standard error.
		if (run.code) {
			let error = { message: run.stderr.trim() };
			try {
				error = JSON.parse(run.stderr).error ?? error;
			} catch {
				// Not Herdr's own words: the text is the message.
			}
			return JSON.stringify({ id: request.id, error }) + '\n';
		}
		if (request.method === 'pane.read') return JSON.stringify({ id: request.id, result: { type: 'pane_read', read: { text: run.stdout } } }) + '\n';
		try {
			return JSON.stringify({ id: request.id, result: JSON.parse(run.stdout).result }) + '\n';
		} catch {
			return run.stdout + '\n';
		}
	}
	const args =
		request.method === 'tab.move' ? ['tab', 'move', request.params?.tab_id ?? '', String(request.params?.insert_index ?? 0)]
		: request.method === 'pane.scroll' ? ['pane', 'scroll', request.params?.pane_id ?? '', String(request.params?.offset_from_bottom)]
		: request.method === 'pane.process_info' ? ['pane', 'process-info', request.params?.pane_id ?? '']
		: request.method.split('.');
	const run = await runHerdr(dir, args, 'socket');
	if (run.code) return JSON.stringify({ id: request.id, error: { message: run.stderr } }) + '\n';
	try {
		return JSON.stringify({ ...JSON.parse(run.stdout), id: request.id }) + '\n';
	} catch {
		return run.stdout + '\n';
	}
}

/** Move a workspace in the fake Herdr's list as Herdr 0.9.5 does: before the one at `index` in the
 *  list as it is, itself still counted, and the numbers follow the new order. */
export function moveFakeWorkspace(planFile: string, id: string, index: number) {
	const plan = JSON.parse(readFileSync(planFile, 'utf8'));
	const inOrder: { workspace_id: string; number: number }[] = [...plan.workspaces].sort((a, b) => a.number - b.number);
	const moved = inOrder.find((workspace) => workspace.workspace_id === id)!;
	const before = inOrder[index];
	const others = inOrder.filter((workspace) => workspace !== moved);
	const at = before === moved ? inOrder.indexOf(moved) : before ? others.indexOf(before) : others.length;
	plan.workspaces = [...others.slice(0, at), moved, ...others.slice(at)].map((workspace, place) => ({ ...workspace, number: place + 1 }));
	writeFileSync(planFile, JSON.stringify(plan));
}

const ROOT = join(import.meta.dir, '..');
/** The directory the test boards run in, which nothing served before login may name. */
export const BOARD_DIR = ROOT;
/** The build the test servers run: `bun run build:test` writes it, never the `build/` the running board serves.
 * LAT_BOARD_BUILD_DIR (the variable `build:test` honours) names another one, so runs that overlap each use their own. */
export const BUILD_DIR = process.env.LAT_BOARD_BUILD_DIR ?? 'build-test';
const BUILD = join(ROOT, BUILD_DIR, 'index.js');
// Where the test servers' output is echoed. A full-suite run once found `process.stderr` undefined
// in the test worker (ouob-tw/LoopAgentTeams-work#637), and echoing then threw in the child's data
// event in place of the board's own output; the streams this file loaded with are the fallback.
const LOADED_STDIO = { stdout: process.stdout, stderr: process.stderr };
const echo = (name: 'stdout' | 'stderr', chunk: unknown) => (process[name] ?? LOADED_STDIO[name]).write(chunk as Uint8Array);
// Test servers and Chrome bind port 0, so the system picks a free port; the server says which one
// on its standard output (`Listening on http://host:port`), Chrome in its profile's DevToolsActivePort.

/** What runs the server and the fake commands: Node when the host has it, otherwise the Bun that
 *  runs the tests, so the same tests pass on a host that has only Bun. */
export const NODE = Bun.which('node') ?? process.execPath;

export const DAY = 24 * 60 * 60 * 1000;

/** What a board started from inside an agent's shell in a Herdr pane inherits (the names a QA
 *  board really had): that agent's hcom and client identity, the pane's own place in Herdr, plus
 *  the settings that are not identity. Test values only, but for `HCOM_PROCESS_ID`: the LAT
 *  reaper stops processes whose agent by that ID is no longer running, so the test server carries
 *  the ID of the agent running the tests, or none outside one. */
export const AGENT_SHELL_ENV: Record<string, string> = {
	HCOM_INSTANCE_NAME: 'rape',
	...(process.env.HCOM_PROCESS_ID ? { HCOM_PROCESS_ID: process.env.HCOM_PROCESS_ID } : {}),
	HCOM_LAUNCHED: '1',
	HCOM_LAUNCHED_BY: 'nabo',
	HCOM_LAUNCHED_PRESET: 'herdr',
	HCOM_LAUNCH_BATCH_ID: 'batch-of-the-caller',
	HCOM_LAUNCH_EVENT_ID: '1',
	HCOM_TAG: 'nabo-qa',
	HCOM_TOOL: 'codex',
	HERDR_AGENT: 'codex',
	HERDR_BIN_PATH: '/nonexistent/herdr',
	HERDR_ENV: '1',
	HERDR_PANE_ID: 'wQ:pCaller',
	HERDR_TAB_ID: 'wQ:tCaller',
	HERDR_WORKSPACE_ID: 'wQ',
	CLAUDECODE: '1',
	CLAUDE_CODE_SESSION_ID: 'session-of-the-caller',
	CLAUDE_CODE_ENTRYPOINT: 'cli',
	CLAUDE_PID: '1',
	CLAUDE_EFFORT: 'high',
	CODEX_THREAD_ID: 'thread-of-the-caller',
	AI_AGENT: 'claude-code',
	HCOM_DIR: '/nonexistent/hcom-dir',
	CODEX_HOME: '/nonexistent/codex-home',
	HERDR_SOCKET_PATH: '/nonexistent/herdr.sock'
};

/** What the fake hcom must have been given when it starts or resumes an agent (`command`: `r` or
 *  the client) for a board started with AGENT_SHELL_ENV: none of the agent's identity or pane, the
 *  board's own HERDR_WORKSPACE_ID (checked by the calls' `workspace`), and the settings it needs. */
export function keptAgentShellEnv(fixture: Fixture, command: string) {
	return {
		command,
		agentLike: ['CODEX_HOME', 'HCOM_DIR', 'HERDR_SOCKET_PATH', 'HERDR_WORKSPACE_ID'],
		kept: {
			HCOM_DIR: AGENT_SHELL_ENV.HCOM_DIR,
			CODEX_HOME: AGENT_SHELL_ENV.CODEX_HOME,
			HERDR_SOCKET_PATH: join(fixture.dir, 'herdr.sock'),
			HOME: join(fixture.dir, 'home'),
			PATH: process.env.PATH ?? ''
		}
	};
}
/**
 * Every call the fake commands in `commandDir` logged: hcom starts and resumes (a client name or
 * `r`) carry `--no-run-here`, so hcom opens a Herdr tab instead of running the agent inside the
 * board; nothing else does (`kill`, `list`, the input command). Throws on the first that breaks it.
 */
export function checkRunHere(commandDir: string): void {
	const lines = (name: string): string[][] => {
		const file = join(commandDir, name);
		if (!existsSync(file)) return [];
		return readFileSync(file, 'utf8').trim().split('\n').map((line) => {
			const value = JSON.parse(line);
			return Array.isArray(value) ? value : value.args;
		});
	};
	for (const args of lines('hcom-calls.jsonl')) {
		const starts = args[0] === 'r' || args[0] === 'claude' || args[0] === 'codex' || args[0] === 'agy';
		if (args.includes('--no-run-here') !== starts) throw new Error(`--no-run-here ${starts ? 'missing from' : 'given to'} hcom ${args.join(' ')}`);
	}
	for (const args of [...lines('hcom-list-calls.jsonl'), ...lines('inject-calls.jsonl')]) {
		if (args.includes('--no-run-here')) throw new Error(`--no-run-here given to ${args.join(' ')}`);
	}
}

/** The interpreter `uv run --no-project python` picks, found with the test's own home directory:
 *  the board's helper runs with a temporary one. */
export function uvPython(): string {
	if (foundPython) return foundPython;
	const found = spawnSync('uv', ['run', '--no-project', 'python', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
	if (found.status !== 0) throw new Error(`uv cannot run Python: ${found.stderr}`);
	return (foundPython = found.stdout.trim());
}
let foundPython = '';

/** The board's task-proposal acceptor (hooks/task-proposal-acceptor.py). */
export const PROPOSAL_ACCEPTOR = join(ROOT, 'hooks/task-proposal-acceptor.py');

/** hcom-spawn's model settings reader. */
export const MODEL_CONFIG = join(ROOT, '../skills/local/hcom-spawn/scripts/model_config.py');
/** The setting that makes a board built in the test itself read the model settings of `home`, never the host's. */
export const modelConfigEnv = (home: string) => ({
	LAT_BOARD_MODEL_CONFIG_COMMAND: JSON.stringify(['env', `HOME=${home}`, `XDG_CONFIG_HOME=${home}/.config`, `XDG_STATE_HOME=${home}/.local/state`, uvPython(), MODEL_CONFIG])
});

/** Puts one of the fake clients of fake-model-clients.mjs, whose files are in `dir`, into the folder `bin`. */
export function fakeModelClient(bin: string, client: 'claude' | 'codex' | 'agy', dir: string): void {
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, client), `#!/bin/sh\nexec '${NODE}' '${join(ROOT, 'tests/fake-model-clients.mjs')}' '${dir}' ${client} "$@"\n`, { mode: 0o755 });
}

/** The setting that makes a fixture's board change model settings with fake clients
 *  (fake-model-clients.mjs), whose files are in `dir`: a trial never reaches a real one. */
export function fakeModelClients(dir: string): Record<string, string> {
	const bin = join(dir, 'model-clients');
	for (const client of ['claude', 'codex', 'agy'] as const) fakeModelClient(bin, client, dir);
	// The agy models the menus offer come from this board's own read of `agy models`.
	const LAT_BOARD_AGY_COMMAND = JSON.stringify([join(bin, 'agy')]);
	return { LAT_BOARD_AGY_COMMAND, LAT_BOARD_MODEL_CONFIG_COMMAND: JSON.stringify(['env', `PATH=${bin}:/usr/bin:/bin`, uvPython(), MODEL_CONFIG]) };
}

/** Write the host's model settings of a fixture's board; null takes the file away. */
export function setModels(fixture: Pick<Fixture, 'dir'>, text: string | null): void {
	const file = join(fixture.dir, 'home/.config/lat/models.toml');
	mkdirSync(dirname(file), { recursive: true });
	if (text === null) rmSync(file, { force: true });
	else writeFileSync(file, text);
}

/** The board password every fixture sets unless told not to. A test value, not a real password. */
export const PASSWORD = 'test-password-一二三';
/** The TOTP secret every fixture sets unless told not to. A test value, not a real secret. */
export const TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
/** The JSON lines of a file a fake command appends to while the test reads it: nothing for a file
 *  that is missing or created but not yet written, and not the line still being written. */
export function jsonLines(file: string): any[] {
	if (!existsSync(file)) return [];
	const text = readFileSync(file, 'utf8');
	return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type CliResult = { code: number; stdout: string; stderr: string };
/** How long one host command may run before the test fails; below the suites' 30 s test timeout so this message, not a bare timeout, explains it (#482: a synchronous spawn once spun a worker for hours). */
export const CLI_TIME_LIMIT_MS = 20_000;

/**
 * Run a command without blocking the test worker: write `input` to its standard input, collect its output
 * and resolve when it closes. A command still running after `timeoutMs` has its process group killed and the
 * call rejects with a message naming the command.
 */
export function runCli(
	command: string,
	args: string[],
	options: { env?: Record<string, string | undefined>; input?: string; timeoutMs?: number } = {}
): Promise<CliResult> {
	const timeoutMs = options.timeoutMs ?? CLI_TIME_LIMIT_MS;
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { env: options.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
		let stdout = '';
		let stderr = '';
		child.stdout!.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
		child.stderr!.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
		const timer = setTimeout(() => {
			try {
				process.kill(-child.pid!, 'SIGKILL');
			} catch {
				child.kill('SIGKILL');
			}
			reject(new Error(`\`${[command, ...args].join(' ')}\` did not finish within ${timeoutMs} ms and was killed; output so far:\n${stdout}${stderr}`));
		}, timeoutMs);
		child.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? -1, stdout, stderr });
		});
		child.stdin!.on('error', () => {});
		child.stdin!.end(options.input ?? '');
	});
}

export async function until<T>(read: () => T | undefined | false | null, timeoutMs: number, what: string): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
		await sleep(25);
	}
}

/** A LINE agent pass made in the logged-in device's settings, and requests sent with it as the
 *  LINE agent sends them: the pass, no cookie. `post` answers with the `x-lat-replayed` header too. */
export async function linePass(fixture: Fixture, cookie: string) {
	const made = await fixture.fetch('/api/line-agent-pass', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', cookie });
	if (!made.ok) throw new Error(`linePass: ${made.status}`);
	const { pass } = (await made.json()) as { pass: string };
	const get = (path: string) => fixture.fetch(path, { headers: { [LINE_PASS.header]: pass } });
	return {
		pass,
		fetch: get,
		post: async (path: string, body: object) => {
			const response = await fixture.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', [LINE_PASS.header]: pass }, body: JSON.stringify(body) });
			return { status: response.status, body: await response.json(), replayed: response.headers.get('x-lat-replayed') === '1' };
		},
		/** What became of the request sent with this ID. */
		lookup: async (id: string) => {
			const response = await get(`/api/line-agent/requests?id=${encodeURIComponent(id)}`);
			return { status: response.status, body: await response.json() };
		},
		lastUse: async (): Promise<PassUse | null> => (await (await fixture.fetch('/api/line-agent-pass', { cookie })).json()).lastUse
	};
}

/** `until` for a check that has to ask the board. */
export async function untilTold(check: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
		await sleep(100);
	}
}

/** A Morari pass made in the logged-in device's settings, and requests sent with it as the assistant
 *  sends them: the pass, no cookie. `uses` are the pass's uses the server logged since it was made. */
export async function morariPass(fixture: Fixture, cookie: string) {
	const made = await fixture.fetch('/api/morari-pass', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', cookie });
	if (!made.ok) throw new Error(`morariPass: ${made.status}`);
	const { pass } = (await made.json()) as { pass: string };
	const loggedBefore = fixture.serverOutput().length;
	return {
		pass,
		fetch: (path: string, init: RequestInit = {}) => fixture.fetch(path, { ...init, headers: { ...(init.headers as Record<string, string>), [PASS_HEADER]: pass } }),
		post: async (path: string, body: object) => {
			const response = await fixture.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', [PASS_HEADER]: pass }, body: JSON.stringify(body) });
			return { status: response.status, body: await response.json() };
		},
		lastUse: async (): Promise<PassUse | null> => (await (await fixture.fetch('/api/morari-pass', { cookie })).json()).lastUse,
		/** The `pass_used` lines of the server's log since the pass was made, oldest first. */
		uses: (): { action: string; result: string; status: number; route: string }[] =>
			fixture
				.serverOutput()
				.slice(loggedBefore)
				.split('\n')
				.flatMap((line) => {
					try {
						const entry = JSON.parse(line);
						return entry.message === 'pass_used' ? [entry] : [];
					} catch {
						return [];
					}
				})
	};
}

export function question(overrides: Partial<HelperQuestion> = {}): HelperQuestion {
	return {
		id: 'Q-1',
		revision: 1,
		title: '要用哪個做法',
		status: 'pending',
		context: '',
		kind: 'text',
		options: [],
		recommendation: '',
		answer: '',
		note: '',
		asked_at: null,
		recorded_at: null,
		section_sha256: 'a'.repeat(64),
		...overrides
	};
}

interface FixedOutput {
	output?: unknown;
	raw?: string;
	exit?: number;
	sleepMs?: number;
	/** Signal that this output was captured, then wait for the test to release it. */
	barrier?: { ready: string; release: string };
	/** Spaces written to standard error before the output. */
	stderrBytes?: number;
	/** Spaces written to standard output before the output. */
	padBytes?: number;
}

/** What the fake helper does: `board list` prints the plan's own output; `answer`, `notify` and
 *  `questions` act on the listed controllers unless a fixed output is given for them. */
export interface HelperPlan extends FixedOutput {
	answer?: FixedOutput;
	notify?: FixedOutput;
	questions?: FixedOutput;
	/** What `board questions` prints for question files no listed controller has, by path. */
	files?: Record<string, HelperQuestion[]>;
	/** What each question file's archive holds, by the question file's path: `board answered`
	 *  lists its answered questions before the file's own. */
	archives?: Record<string, HelperQuestion[]>;
	/** The error `board answered` gives a question file, by path. */
	answeredErrors?: Record<string, string>;
	answered?: FixedOutput;
	/** The Python interpreter that runs the real helper's `preauth-read` and `preauth-write`. */
	realPreauth?: string;
	/** A Python interpreter that runs the real helper's unattended commands; without it every controller reads as manual. */
	realUnattended?: string;
	/** Hold the first single-session `board unattended` read after it has read, until `release` exists (see fake-helper.mjs). */
	holdOneUnattended?: { claim: string; ready: string; release: string };
	/** Each session's `board unattended` entry, when not the real one. */
	unattended?: Record<string, unknown>;
	/** Notifying the controller fails with this reason; the answer is still written. */
	notifyFails?: string;
	/** The answers kept under a request ID, as the decision records keep them: `answer --via`
	 *  adds to it, `find-answer` reads it. */
	requests?: Record<string, Record<string, unknown>>;
	/** The controllers `find-answer` could not look in. */
	requestsUnreadable?: string[];
	'find-answer'?: FixedOutput;
	/** `board transcript` waits this long on a child process instead of reading, writing the
	 *  child's PID to transcript-child.pid. */
	transcriptChildMs?: number;
	/** The same for `board launch-args`, writing launch-args-child.pid. */
	launchArgsChildMs?: number;
	/** The controller records an answer the moment it is written. */
	recordOnAnswer?: boolean;
	/** `board answer` prints its result at least this long after the answer is written (300 ms when
	 *  not given), and not before the board has read the question file it touched, as with the real
	 *  one, which records the answer and tells the controller first. 0 prints at once: a test that
	 *  needs the reply before the board reads again says so. */
	answerSleepMs?: number;
	/** The Python interpreter that runs the real helper's `board prune-reports` instead of
	 *  deleting nothing; see `uvPython`. */
	realPrune?: string;
	'prune-reports'?: FixedOutput;
	/** What `board ledger` prints for a session, by session ID: `status` with `ledger` or
	 *  `reason`, and `ledger_path`; a session not named has no ledger. */
	ledgers?: Record<string, Record<string, unknown>>;
	ledger?: FixedOutput;
	/** What `board ledger-rounds` prints for a session, by session ID: `current` and `earlier`;
	 *  a session not named is in its first round. */
	rounds?: Record<string, { current: { round: number; started_at: string | null }; earlier: Record<string, unknown>[] }>;
	'ledger-rounds'?: FixedOutput;
	/** What `board tracked-pid` answers for a session, by session ID: `none`, `set` or `unknown`, or
	 *  a list of these, one per call, the last one staying; a session not named gets the failure of an
	 *  older helper without the command. */
	trackedPid?: Record<string, 'none' | 'set' | 'unknown' | ('none' | 'set' | 'unknown')[]>;
	/** `board tracked-pid` leaves a child holding its output open this long (see fake-helper.mjs). */
	trackedPidChildMs?: number;
	'tracked-pid'?: FixedOutput & { lingerMs?: number };
}

export interface Fixture {
	url: string;
	dir: string;
	reportsDir: string;
	/** A bound controller as the helper would list it; its workspace directory is created. */
	bound(project: string, name: string, overrides?: Partial<HelperController>): HelperController;
	/** Change what the fake hcom does (see fake-hcom.mjs); without a plan, every controller ever
	 *  bound through `setHelper` or `list` is running. Not a watched file either. */
	setHcom(plan: object): void;
	/** Change what the helper prints. Not a watched file, so the board does not notice by itself. */
	setHelper(plan: HelperPlan): void;
	list(controllers: HelperController[]): void;
	/** The controllers the helper lists right now, with whatever its answer command wrote. */
	listed(): HelperController[];
	helperCalls(): number;
	/** The argument list of every helper call so far that ran this `board` command. */
	helperArgs(command: 'list' | 'questions' | 'answered' | 'answer' | 'find-answer' | 'notify' | 'transcript' | 'provider' | 'launch-args' | 'tracked-pid' | 'prune-reports' | 'ledger' | 'ledger-rounds' | 'unattended'): string[][];
	/** Rewrite the binding registry file, the way a controller binding or unbinding does. */
	touchRegistry(): void;
	report(sessionId: string, fields: Partial<Report> & { tag: Report['tag'] }): void;
	appendRaw(sessionId: string, text: string): void;
	/** Run a host command; it fails the test if the command has not ended within CLI_TIME_LIMIT_MS. */
	cli(...args: string[]): Promise<CliResult>;
	/** Run a host command with this text on its standard input, under the same time limit as `cli`. */
	cliWithInput(input: string, ...args: string[]): Promise<CliResult>;
	/** Set the board password through the host command, typed twice. */
	setPassword(password: string): Promise<void>;
	/** Try the password, the first login step; the response as the server gave it. */
	tryLogin(password: string, userAgent?: string): Promise<Response>;
	/** Try a TOTP code, the second login step, with the step cookie the right password set. */
	tryCode(stepCookie: string, code: string, userAgent?: string): Promise<Response>;
	/** The code the fixture's TOTP secret gives at the board's clock, `offsetMs` from it. */
	totpCode(offsetMs?: number): string;
	/** Log a new device in with the fixture's password and TOTP secret and return its cookie header.
	 *  Each call can use the code of the moment again: it sets the secret afresh first. */
	login(userAgent?: string): Promise<string>;
	fetch(path: string, init?: RequestInit & { cookie?: string }): Promise<Response>;
	board(cookie: string): Promise<BoardSnapshot>;
	refresh(cookie: string): Promise<BoardSnapshot>;
	/** Set the board's clock; the board notices at its next read. */
	setClock(time: number): void;
	/** Write the user stylesheet in the board's config directory; null removes it. */
	userStyle(css: string | null): void;
	markRead(cookie: string, key: string): Promise<Response>;
	markUnread(cookie: string, key: string): Promise<Response>;
	/** Every processed item, newest first, read page by page. */
	archive(cookie: string): Promise<InboxItem[]>;
	/** One page of the archive as the server sends it: the newest, or the one after `before`. */
	archivePage(cookie: string, before?: string | null): Promise<Response>;
	watch(cookie: string): Watch;
	/** Start the server. A restart asks for the port it had, which a page open on it needs; with
	 *  `anyPort`, for any free one, as another process may take that port while the server is down.
	 *  `build` is another build's `index.js` to run instead of the tested one (a deploy, say). */
	start(options?: { anyPort?: boolean; build?: string }): Promise<void>;
	/** Stop the server: killed at once, or with `SIGTERM` as systemd stops it, waiting for it to exit. */
	stop(signal?: 'SIGKILL' | 'SIGTERM'): Promise<void>;
	cleanup(): Promise<void>;
	/** Everything the server has written to its standard output and error so far. */
	/** The environment the server runs with: every path in it points into `dir`. Other processes that act for the board take it too. */
	serverEnv(): Record<string, string>;
	serverOutput(): string;
}

export interface Watch {
	snapshots: BoardSnapshot[];
	states: LinkState[];
	unpaired: boolean;
	/** The agents the server announced an action on, in order. */
	agentActions: string[];
	/** The 額度 readings the server sent, in order. */
	quotas: QuotaSnapshot[];
	/** The pd readings the server sent, in order. */
	pds: PdSnapshot[];
	/** The 任務提案 lists the server sent, in order. */
	proposals: ProposalsSnapshot[];
	/** The 自動化 snapshots the server sent, in order. */
	automations: AutomationSnapshot[];
	/** The usage line styles the server sent, in order. */
	usageStyles: UsageStyle[];
	/** The translation modes the server sent, in order. */
	translateModes: TranslateMode[];
	/** How many times the server said an unattended setting or grant changed. */
	unattendedChanges: number;
	latest(): BoardSnapshot | undefined;
	close(): void;
}

export const named = (snapshot: BoardSnapshot | undefined, name: string): Controller | undefined =>
	snapshot?.controllers.find((controller) => controller.hcomName === name);

/** The inbox item with this title; titles are unique within a test. */
export const titled = (snapshot: BoardSnapshot | undefined, title: string): InboxItem | undefined =>
	snapshot?.inbox.find((item) => item.title === title);

export async function startFixture(
	options: {
		env?: Record<string, string>;
		password?: string | null;
		/** The TOTP secret to set; null for none. */
		totp?: string | null;
		/** What runs the server instead of `NODE`, such as the Bun that runs the tests. */
		runtime?: string;
		/** The port to listen on; 0 (the default) lets the system pick one. */
		port?: number;
		/** A fake CPA for the 額度 tab's Codex group: its key goes in `<dir>/cpa-key` (mode 600).
		 *  Without one the group reads as not set up; never the real CPA. */
		cpa?: { url: string; key: string };
		/** The board's clock from its first read on, as `setClock` sets it later. */
		clock?: number;
	} = {}
): Promise<Fixture> {
	if (!existsSync(BUILD)) throw new Error(`${BUILD_DIR}/ is missing: run \`LAT_BOARD_BUILD_DIR=${BUILD_DIR} bun run build:test\` first`);
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-test-'));
	if (options.cpa) writeFileSync(join(dir, 'cpa-key'), `${options.cpa.key}\n`, { mode: 0o600 });
	if (options.clock !== undefined) writeFileSync(join(dir, 'clock'), new Date(options.clock).toISOString());
	// Known once the server has said where it listens; a restart asks for the same port again.
	let port = options.port ?? 0;
	let url = '';
	const reportsDir = join(dir, 'reports');
	const configDir = join(dir, 'herdr-config');
	for (const name of ['reports', 'herdr-config', 'herdr-state', 'home', 'processes']) mkdirSync(join(dir, name));

	const socketPath = join(dir, 'herdr.sock');
	const herdrCommand = options.env?.LAT_BOARD_HERDR_COMMAND;
	const herdrDir = herdrCommand ? JSON.parse(herdrCommand).at(-1) as string : dir;
	const herdrSocket = createServer((connection) => {
		allowHangUp(connection);
		let buffer = '';
		connection.on('data', (chunk) => {
			buffer += chunk.toString();
			let end: number;
			while ((end = buffer.indexOf('\n')) >= 0) {
				const request = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
				void answerHerdrList(herdrDir, request, true).then((answer) => {
					if (!connection.destroyed) connection.end(answer ?? JSON.stringify({ id: request.id, result: { type: 'tab_moved' } }) + '\n');
				});
			}
		});
	});
	await new Promise<void>((resolve) => herdrSocket.listen(socketPath, resolve));
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? '',
		HOME: join(dir, 'home'),
		HOST: '127.0.0.1',
		PORT: '0',
		LAT_BOARD_STATE_DIR: join(dir, 'board-state'),
		LAT_REPORTS_DIR: reportsDir,
		LAT_USAGE_DIR: join(dir, 'usage'),
		LAT_BOARD_CLOCK_FILE: join(dir, 'clock'),
		LAT_BOARD_CONFIG_DIR: join(dir, 'board-config'),
		LAT_BOARD_UPLOAD_DIR: join(dir, 'uploads'),
		// Pause records go here; never the real folder LAT's watcher reads.
		LAT_HCOM_PAUSED_DIR: join(dir, 'hcom-paused'),
		// The board-ask folder and its heartbeat; never the real one the hook reads.
		LAT_BOARD_ASKS_DIR: join(dir, 'board-asks'),
		// No client of the host's, or of another test's, is this board's: a test links its own here.
		LAT_BOARD_PROCESSES_DIR: join(dir, 'processes'),
		LAT_BOARD_HELPER_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-helper.mjs'), dir]),
		// Every read asks hcom which clients still run; never the real one.
		LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-hcom.mjs'), dir]),
		// A call with the voice assistant speaks to a fake Codex (fake-voice-codex.mjs); never the real one.
		LAT_BOARD_VOICE_CALL_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-voice-codex.mjs'), dir]),
		// What is typed into a client goes to a log; never to the real hcom.
		LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-inject.mjs'), dir]),
		// Every read lists Herdr's agents too; never the real Herdr's.
		LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-herdr.mjs'), dir]),
		// The 額度 tab reads claude-swap's list and CPA's management API; never the real ones.
		LAT_BOARD_CSWAP_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-cswap.mjs'), dir]),
		...(options.cpa ? { LAT_BOARD_CPA_URL: options.cpa.url, LAT_BOARD_CPA_MANAGEMENT_KEY_FILE: join(dir, 'cpa-key') } : {}),
		// Translation and tidy fall back to Haiku through a fake Claude CLI; never the real one.
		LAT_BOARD_HAIKU_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-claude.mjs'), dir]),
		// The real reader of the model settings, on this board's own HOME; never the host's.
		LAT_BOARD_MODEL_CONFIG_COMMAND: JSON.stringify([uvPython(), MODEL_CONFIG]),
		// 任務提案: the folder, the socket agents send to and the acceptor on it; never the real ones.
		LAT_BOARD_PROPOSALS_DIR: join(dir, 'task-proposals'),
		LAT_BOARD_PROPOSAL_SOCKET: join(dir, 'task-proposal.sock'),
		LAT_BOARD_PROPOSAL_ACCEPTOR_COMMAND: JSON.stringify([uvPython(), PROPOSAL_ACCEPTOR]),
		// A tracker's newest ticket number comes from GitHub's CLI; never the real one.
		LAT_BOARD_GH_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-gh.mjs'), dir]),
		// The pd section reads and denies through pd; never the real one or its socket.
		LAT_BOARD_PD_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-pd.mjs'), dir]),
		HERDR_PLUGIN_CONFIG_DIR: configDir,
		HERDR_PLUGIN_STATE_DIR: join(dir, 'herdr-state'),
		...options.env,
		HERDR_SOCKET_PATH: options.env?.HERDR_SOCKET_PATH && options.env.HERDR_SOCKET_PATH !== AGENT_SHELL_ENV.HERDR_SOCKET_PATH ? options.env.HERDR_SOCKET_PATH : socketPath
	};
	let server: ChildProcess | undefined;
	let output = '';
	const totpSecret = options.totp === undefined ? TOTP_SECRET : options.totp;
	let logins: Promise<unknown> = Promise.resolve();
	let sessions = 0;
	const watches: Watch[] = [];

	const fixture: Fixture = {
		url,
		dir,
		reportsDir,
		bound(project, name, overrides = {}) {
			const workspace = join(dir, 'workspaces', project);
			mkdirSync(join(workspace, '.lat'), { recursive: true });
			return {
				hcom_name: name,
				client: 'claude',
				session_id: `session-${++sessions}-${name}`,
				workspace,
				questions_path: join(workspace, '.lat', `questions-${name}.md`),
				herdr_workspace: `ws-${project}`,
				herdr_tab: 'tab-1',
				herdr_pane: 'pane-1',
				notification_pending: false,
				error: null,
				questions: [],
				...overrides
			};
		},
		setHcom: (plan) => writeFileSync(join(dir, 'hcom.json'), JSON.stringify(plan)),
		setHelper(plan) {
			writeFileSync(join(dir, 'helper.json'), JSON.stringify(plan));
			// What the fake hcom lists unless a test plans otherwise: every controller ever bound runs.
			const runningFile = join(dir, 'hcom-running.json');
			const known: { name: string; session_id: string; tool: string }[] = existsSync(runningFile) ? JSON.parse(readFileSync(runningFile, 'utf8')) : [];
			const listed = (plan.output as { controllers?: unknown } | undefined)?.controllers;
			const controllers: HelperController[] = Array.isArray(listed) ? listed : [];
			for (const binding of controllers) {
				if (!known.some((agent) => agent.session_id === binding.session_id)) known.push({ name: binding.hcom_name, session_id: binding.session_id, tool: binding.client === 'agy' ? 'antigravity' : binding.client });
			}
			writeFileSync(runningFile, JSON.stringify(known));
		},
		list: (controllers) => fixture.setHelper({ output: { controllers } }),
		listed: () => JSON.parse(readFileSync(join(dir, 'helper.json'), 'utf8')).output.controllers,
		helperArgs(command) {
			const log = join(dir, 'helper-calls.jsonl');
			if (!existsSync(log)) return [];
			const calls: string[][] = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
			return calls.filter((args) => args[1] === command);
		},
		helperCalls: () => {
			const log = join(dir, 'helper-calls.log');
			return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0;
		},
		touchRegistry: () => writeFileSync(join(configDir, 'bindings.json'), `{"touched": ${Date.now()}}\n`),
		report(sessionId, fields) {
			const record: Report = {
				time: new Date().toISOString(),
				session_id: sessionId,
				hcom_name: 'unknown',
				client: 'claude',
				workspace: join(dir, 'workspaces', 'unknown'),
				round: 1,
				summary: '',
				message: '',
				final: false,
				...fields
			};
			appendFileSync(join(reportsDir, `${sessionId}.jsonl`), JSON.stringify(record) + '\n');
		},
		appendRaw: (sessionId, text) => appendFileSync(join(reportsDir, `${sessionId}.jsonl`), text),
		cli: (...args) => fixture.cliWithInput('', ...args),
		cliWithInput: (input, ...args) => runCli('bun', [join(ROOT, 'src/cli.ts'), ...args], { env, input }),
		async setPassword(password) {
			const result = await fixture.cliWithInput(`${password}\n${password}\n`, 'password');
			if (result.code !== 0) throw new Error(`setting the password failed: ${result.stderr}`);
		},
		tryLogin: (password, userAgent = 'test-device') =>
			fixture.fetch('/api/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'user-agent': userAgent },
				body: JSON.stringify({ password })
			}),
		tryCode: (stepCookie, code, userAgent = 'test-device') =>
			fixture.fetch('/api/login/totp', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'user-agent': userAgent },
				body: JSON.stringify({ code }),
				cookie: stepCookie
			}),
		totpCode(offsetMs = 0) {
			const clock = join(dir, 'clock');
			const now = existsSync(clock) ? Date.parse(readFileSync(clock, 'utf8')) : Date.now();
			return totpCode(totpSecret!, now + offsetMs);
		},
		login(userAgent = 'test-device') {
			// One at a time: each sets the secret afresh so the code of the moment works again.
			const done = logins.then(async () => {
				if (!totpSecret) throw new Error('login: this fixture has no TOTP secret');
				saveTotp(env.LAT_BOARD_STATE_DIR, totpSecret, Date.now());
				const first = await fixture.tryLogin(options.password || PASSWORD, userAgent);
				if (!first.ok) throw new Error(`login failed at the password: ${first.status}`);
				const second = await fixture.tryCode(first.headers.getSetCookie()[0].split(';')[0], fixture.totpCode(), userAgent);
				if (!second.ok) throw new Error(`login failed at the code: ${second.status}`);
				return second.headers.getSetCookie().find((cookie) => !cookie.includes('_step='))!.split(';')[0];
			});
			logins = done.catch(() => {});
			return done;
		},
		fetch(path, init = {}) {
			const { cookie, ...rest } = init;
			const headers = new Headers(rest.headers);
			if (cookie) headers.set('cookie', cookie);
			return freshFetch(url + path, { redirect: 'manual', ...rest, headers });
		},
		board: async (cookie) => (await fixture.fetch('/api/board', { cookie })).json(),
		refresh: async (cookie) => (await fixture.fetch('/api/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, cookie })).json(),
		// Written whole and renamed in place: a board reading it every 0.1 s never sees half of it.
		setClock(time) {
			writeFileSync(join(dir, 'clock.tmp'), new Date(time).toISOString());
			renameSync(join(dir, 'clock.tmp'), join(dir, 'clock'));
		},
		userStyle(css) {
			const file = join(dir, 'board-config/user.css');
			if (css === null) return rmSync(file, { force: true });
			mkdirSync(join(dir, 'board-config'), { recursive: true });
			writeFileSync(file, css);
		},
		markRead: (cookie, key) =>
			fixture.fetch('/api/inbox/read', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ key }),
				cookie
			}),
		markUnread: (cookie, key) =>
			fixture.fetch('/api/inbox/unread', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ key }),
				cookie
			}),
		archivePage: (cookie, before = null) =>
			fixture.fetch(before === null ? '/api/archive' : `/api/archive?before=${encodeURIComponent(before)}`, { cookie }),
		async archive(cookie) {
			const items: InboxItem[] = [];
			let before: string | null = null;
			do {
				const response = await fixture.archivePage(cookie, before);
				if (!response.ok) throw new Error(`archive page: HTTP ${response.status}`);
				const page: ArchivePage = await response.json();
				items.push(...page.items);
				before = page.before;
			} while (before !== null);
			return items;
		},
		watch(cookie) {
			const watch: Watch = {
				snapshots: [],
				states: [],
				unpaired: false,
				agentActions: [],
				quotas: [],
				pds: [],
				proposals: [],
				usageStyles: [],
				automations: [],
				translateModes: [],
				unattendedChanges: 0,
				latest: () => watch.snapshots.at(-1),
				close: () => connection.close()
			};
			const connection = connectBoard({
				fetch: ((path: string, init?: RequestInit) => fixture.fetch(path, { ...init, cookie })) as typeof fetch,
				onSnapshot: (snapshot) => watch.snapshots.push(snapshot),
				onState: (state) => watch.states.push(state),
				onUnpaired: () => (watch.unpaired = true),
				onAgentAction: (agentId) => watch.agentActions.push(agentId),
				onQuota: (quota) => watch.quotas.push(quota),
				onPd: (pd) => watch.pds.push(pd),
				onProposals: (proposals) => watch.proposals.push(proposals),
				onUsageStyle: (style) => watch.usageStyles.push(style),
				onAutomation: (automation) => watch.automations.push(automation),
				onTranslateMode: (mode) => watch.translateModes.push(mode),
				onUnattendedSettings: () => watch.unattendedChanges++,
				retryMs: 200
			});
			watches.push(watch);
			return watch;
		},
		async start({ anyPort = false, build = BUILD } = {}) {
			server = spawn(...withOwner([options.runtime ?? NODE, build]), { cwd: ROOT, env: { ...env, PORT: String(anyPort ? 0 : port) }, stdio: ['ignore', 'pipe', 'pipe'] });
			const child = server;
			let heard = '';
			child.stderr!.on('data', (chunk) => ((output += chunk), echo('stderr', chunk)));
			port = await new Promise<number>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('board server did not say where it listens')), 10_000);
				child.once('exit', (code) => (clearTimeout(timer), reject(new Error(`board server exited with ${code}`))));
				child.stdout!.on('data', (chunk) => {
					output += chunk;
					echo('stdout', chunk);
					heard += chunk;
					const match = /Listening on http:\/\/[^\s:]+:(\d+)/.exec(heard);
					if (match) (clearTimeout(timer), resolve(Number(match[1])));
				});
			});
			url = `http://127.0.0.1:${port}`;
			fixture.url = url;
			const deadline = Date.now() + 10_000;
			for (;;) {
				try {
					await freshFetch(`${url}/login`);
					return;
				} catch {
					if (server.exitCode !== null) throw new Error(`board server exited with ${server.exitCode}`);
					if (Date.now() > deadline) throw new Error('board server did not start');
					await sleep(50);
				}
			}
		},
		async stop(signal = 'SIGKILL') {
			// Ended by a signal it has no exit code, and its exit would not come again.
			if (!server || server.exitCode !== null || server.signalCode !== null) return;
			const exited = new Promise((resolve) => server!.once('exit', resolve));
			server.kill(signal);
			await exited;
		},
		serverEnv: () => ({ ...env }),
		serverOutput: () => output,
		async cleanup() {
			for (const watch of watches) watch.close();
			await fixture.stop();
			herdrSocket.close();
			rmSync(dir, { recursive: true, force: true });
		}
	};

	fixture.list([]);
	if (options.password !== null) await fixture.setPassword(options.password ?? PASSWORD);
	if (totpSecret) {
		// Preview tests may copy the original fixture state into a replacement directory.
		const fixtureState = join(dir, 'board-state');
		const now = Date.now();
		saveTotp(fixtureState, totpSecret, now);
		if (env.LAT_BOARD_STATE_DIR !== fixtureState) saveTotp(env.LAT_BOARD_STATE_DIR, totpSecret, now);
	}
	try {
		await fixture.start();
	} catch (error) {
		await fixture.cleanup();
		throw error;
	}
	return fixture;
}

/** The board's log lines (see src/lib/server/log.ts) in this output, with this event name. */
export function logged(output: string, message: string): Record<string, unknown>[] {
	return output
		.split('\n')
		.filter((line) => line.startsWith('{'))
		.map((line) => JSON.parse(line))
		.filter((line) => line.message === message);
}
