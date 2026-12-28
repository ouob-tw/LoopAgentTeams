// Starting agents through hcom, in a Herdr tab of a workspace the board picks.
import type { LaunchClient, LaunchOutcome } from '../board/launch.ts';
import type { BoardConfig } from './config.ts';
import { ensureFolderTrust, folderIsTrusted } from './trust-gate.ts';
import { FOLDER_UNTRUSTED_REASON } from '../board/launch.ts';
import { parseJsonOutput, runCommand, type ExternalResult } from './external.ts';
import { randomUUID } from 'node:crypto';
import { planNativeResume, recordedModelChoice, settingsInArgs, type NativeLaunchBaseline } from './model-resume.ts';
import { readLaunchArgs } from './helper.ts';
import { appendStep } from './switch-record.ts';
import { appendTo } from './sent-log.ts';
import type { ModelChoice } from '../board/models.ts';

export interface LaunchResult {
	outcome: LaunchOutcome;
	hcomName: string | null;
	/** Why it failed, or what is not known about a launch that did not report ready. */
	reason: string | null;
	/** The first message was held back and never went out, though the client may still come up. */
	unsent?: true;
	/** The still-unresolved agy launch the user may explicitly abandon. */
	abandon?: string;
}

/** The one agent name the launch output's `Names:` line gives, or null. */
function launchedName(stdout: string): string | null {
	const names = /^Names:[ \t]*(.*)$/m.exec(stdout)?.[1].split(/[\s,]+/).filter(Boolean) ?? [];
	return names.length === 1 ? names[0] : null;
}

/**
 * Whether a variable carries the identity of an agent the board may have been started from. hcom
 * treats the caller as that agent: it would make the new agent its child and end the first message
 * with a line asking to report back to it. Only HCOM_DIR, where hcom keeps its data, is kept; that
 * also drops HCOM_TAG, so the name hcom prints is the agent's whole name. CODEX_HOME is the
 * client's settings folder, not a session, so it is kept.
 *
 * A board started inside a Herdr pane also carries that pane's own place (HERDR_PANE_ID,
 * HERDR_TAB_ID, HERDR_ENV and the like): hcom's herdr terminal would record the new agent as
 * running in the caller's pane, so stopping the agent later would close it. Only how Herdr is
 * reached is kept: its socket and, when set, its config file.
 */
const HERDR_KEPT = new Set(['HERDR_SOCKET_PATH', 'HERDR_CONFIG_PATH']);

function agentIdentity(name: string): boolean {
	if (name.startsWith('HCOM_')) return name !== 'HCOM_DIR';
	if (name.startsWith('CODEX_')) return name !== 'CODEX_HOME';
	if (name.startsWith('HERDR_')) return !HERDR_KEPT.has(name);
	return name === 'CLAUDECODE' || name === 'CLAUDE_PID' || name === 'CLAUDE_EFFORT' || name === 'AI_AGENT' || name.startsWith('CLAUDE_CODE_');
}

/** The board's own environment without the identity of an agent or pane it was started from. */
export function ownEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(process.env)) if (!agentIdentity(name)) env[name] = value;
	return env;
}

/** The environment hcom starts or resumes an agent in: the board's own, as the background service
 *  has it even when the board was started from inside an agent's shell or a Herdr pane, with
 *  Herdr's tab opening in this workspace. */
function hcomEnv(herdrWorkspace: string, intoPane?: string): NodeJS.ProcessEnv {
	const env = ownEnv();
	env.HERDR_WORKSPACE_ID = herdrWorkspace;
	if (intoPane) env.HCOM_REUSE_PANE = intoPane;
	return env;
}

/** What one hcom run that opens a client ended as: ready, still starting (exit 2 or out of time) or
 *  failed. `action` names the run in the reasons: 啟動 or 接回. */
function launchResult(run: ExternalResult, action = '啟動'): LaunchResult {
	const hcomName = launchedName(run.stdout);
	if (run.code === 0) return { outcome: 'started', hcomName, reason: null };
	if (run.code === 2) return { outcome: 'pending', hcomName, reason: 'hcom 回報主控仍在啟動，或在等你到 Herdr 分頁處理' };
	if (run.timedOut) return { outcome: 'pending', hcomName, reason: `hcom ${action}指令${run.failure}，分頁可能已經開了` };
	// A caller hcom waits for gets the reason on standard output, after the launch's own lines.
	const said = /^Launch failed:[ \t]*(.+)$/m.exec(run.stdout)?.[1];
	return { outcome: 'failed', hcomName, reason: `hcom ${action}失敗：${said ?? run.failure}` };
}

/**
 * Where hcom puts the agent: always a new Herdr tab. hcom does not go by `--terminal` when it
 * decides whether to run a single agent inside the calling process; from a shell that is not an
 * agent's (the background service, or the board with the caller's identity removed) it would run
 * it inside the board's own child process, with no tab, until the board gave up waiting.
 * `--no-run-here` is accepted although `hcom <client> --help` does not list it.
 */
const IN_A_HERDR_TAB = ['--terminal', 'herdr', '--no-run-here'];

/**
 * The hcom terminal preset that runs the client in a pane that is already open, named by
 * HCOM_REUSE_PANE, instead of a new tab: a model switch keeps the old tab, and its place, with a
 * shell left in it (`splitPane`). It lives in hcom's config.toml, which the board does not write
 * (see the board's README); without it a switch opens a new tab as before.
 */
export const HOLD_TERMINAL = 'herdr-reuse';

/** Where hcom puts the agent: in this pane when one is given, else a new Herdr tab. */
const terminalArgs = (intoPane?: string) => (intoPane ? ['--terminal', HOLD_TERMINAL, '--no-run-here'] : IN_A_HERDR_TAB);

// Hcom places the initial prompt before its injected client flags. A leading
// dash is parsed as a Codex option even when shell-quoted; a leading newline
// keeps it positional without swallowing the flags after it (as `--` would).
const promptArgs = (text: string): string[] => text ? ['--hcom-prompt', text.startsWith('-') ? `\n${text}` : text] : [];

/** Whether hcom has the `HOLD_TERMINAL` preset, its program found: `hcom config terminal --info`
 *  lists it marked `[+]`. Not known counts as no. */
export async function hasHoldTerminal(config: BoardConfig): Promise<boolean> {
	return (await holdTerminal(config)) === true;
}

/** The same, telling a list that cannot be read from one without `HOLD_TERMINAL`. */
export async function holdTerminal(config: BoardConfig): Promise<boolean | { reason: string }> {
	const run = await runCommand(config.hcomCommand, ['config', 'terminal', '--info'], { timeoutMs: config.hcomListTimeoutMs });
	if (run.failure) return { reason: `讀不到 hcom 的終端設定（${run.failure}）` };
	return new RegExp(`^\\s*\\[\\+\\]\\s+${HOLD_TERMINAL}\\s`, 'm').test(run.stdout);
}

/** Start one agent of this client in the folder, with this first message (none when it is
 *  empty), in a new Herdr tab of the workspace, or in `intoPane`. `extraArgs` go to the client, after hcom's own flags.
 *  hcom prints the agent's name at once, then waits until the client is ready: `onName` gets the
 *  name as soon as it is printed. */
export async function launchAgent(
	config: BoardConfig,
	launch: { client: LaunchClient; folder: string; herdrWorkspace: string; prompt: string; extraArgs: string[]; intoPane?: string; tag?: string; onName?: (name: string) => void; /** Start only in a folder the client trusts already: nothing is trusted or asked (the LINE agent pass, ADR 0018). */ noTrust?: boolean }
): Promise<LaunchResult> {
	if (launch.noTrust) {
		// Looked at here, right before the client starts, and never through the step that writes trust.
		if (!folderIsTrusted(config, launch.client, launch.folder)) return { outcome: 'failed', hcomName: null, reason: FOLDER_UNTRUSTED_REASON };
	} else {
		// Before any client starts: the folder's trust, or the user's answer about what it holds (#775).
		const trusted = await ensureFolderTrust(config, launch.client, launch.folder);
		if (!trusted.ok) return { outcome: 'failed', hcomName: null, reason: trusted.reason };
	}
	const prompt = promptArgs(launch.prompt);
	const tag = launch.tag ? ['--tag', launch.tag] : [];
	const args = [launch.client, '--dir', launch.folder, ...tag, ...terminalArgs(launch.intoPane), '--go', ...prompt, ...launch.extraArgs];
	// hcom prints a tagged agent's own name, but lists it, and answers to it, as `<tag>-<name>`.
	const full = (name: string) => (launch.tag && !name.startsWith(`${launch.tag}-`) ? `${launch.tag}-${name}` : name);
	const onName = launch.onName && ((name: string) => launch.onName!(full(name)));
	const run = await runCommand(config.hcomCommand, args, {
		timeoutMs: config.hcomTimeoutMs,
		env: hcomEnv(launch.herdrWorkspace, launch.intoPane),
		// Whole lines only: a name cut off in the middle is not the agent's.
		onStdout: onName && ((stdout) => {
			const name = launchedName(stdout.slice(0, stdout.lastIndexOf('\n') + 1));
			if (name) onName(name);
		})
	});
	const result = launchResult(run);
	return result.hcomName ? { ...result, hcomName: full(result.hcomName) } : result;
}

type NativeResume = NonNullable<Awaited<ReturnType<typeof planNativeResume>>>;

/** Resolve the native pair before the caller's final check for a competing resume or event. */
export async function prepareNativeResume(
	config: BoardConfig, client: string, sessionId: string, extraArgs: string[], choice?: ModelChoice
): Promise<NativeResume | null> {
	const plan = await planNativeResume(config, client, sessionId, () => nativeLaunchBaseline(config, sessionId, client), extraArgs, choice);
	return plan?.args.length ? plan : null;
}

/** Resume the conversation with this session ID in a new Herdr tab of the workspace, or in
 *  `intoPane`, with this first message (none when it is empty). `extraArgs` go to the client,
 *  after hcom's own flags. An agy one is resumed by `resumeAgy` only, once its checks are done. */
export async function resumeAgent(
	config: BoardConfig,
	resume: { client: string; sessionId: string; herdrWorkspace: string; prompt: string; extraArgs: string[]; native?: NativeResume | null;
		intoPane?: string; folder?: string; agyChecked?: true; recordedByWake?: true }
): Promise<LaunchResult> {
	if (resume.client === 'agy' && !resume.agyChecked) return { outcome: 'failed', hcomName: null, reason: '看板還沒檢查這段 agy 對話的權限，沒有接回' };
	const prompt = promptArgs(resume.prompt);
	const folder = resume.folder ? ['--dir', resume.folder] : [];
	const resolved = resume.native?.resolved;
	const carried = resume.native?.args ?? [];
	const pair = resume.client === 'claude' || resume.client === 'codex'
		? resolved?.pair ?? settingsInArgs(resume.client, resume.extraArgs) : null;
	const dispatched = pair?.model || pair?.effort ? config.now() : null;
	const args = ['r', resume.sessionId, ...terminalArgs(resume.intoPane), ...folder, '--go', ...prompt, ...resume.extraArgs, ...carried];
	const run = await runCommand(config.hcomCommand, args, {
		timeoutMs: config.hcomTimeoutMs,
		env: hcomEnv(resume.herdrWorkspace, resume.intoPane)
	});
	const result = launchResult(run, '接回');
	if (result.outcome !== 'started' || dispatched === null || !pair ||
		(resume.client !== 'claude' && resume.client !== 'codex')) return result;
	try {
		const fresh = recordedModelChoice(config, resume.client, resume.sessionId);
		const time = new Date(dispatched).toISOString();
		const append = appendTo(config.stateDir);
		if (fresh?.pending && fresh.switchId && fresh.switchId === resolved?.recorded?.switchId && fresh.time === resolved.recorded.time)
			appendStep(append, fresh.switchId, { state: 'done', error: null }, config.now());
		if (!resume.recordedByWake) append({ kind: 'native-resume-settings', id: randomUUID(), time,
			sessionId: resume.sessionId, client: resume.client, pair: { model: pair.model, effort: pair.effort } });
	} catch { /* The client still started, but the old switch record could not be updated. */ }
	return result;
}

/** One agent in hcom's list: the running ones and those still starting, bound or not. */
export interface HcomAgent {
	name: string;
	baseName?: string | null;
	/** The client from hcom's roster. Older records and partial agent descriptions can omit it. */
	client?: string | null;
	tool?: string;
	/** Null while the client has not reported its session yet. */
	sessionId: string | null;
	/** The Herdr pane it runs in, when hcom knows it. */
	pane: string | null;
	/** hcom's status, e.g. `listening` or `active`; null when it gave none. */
	status: string | null;
	/** Its group tag, the prefix of its name; null or missing when it has none. */
	tag?: string | null;
	/** hcom holds the client's process, which only a launch through hcom gives. */
	processBound?: boolean;
	/** `blocked` only because hcom's launch wait saw the screen settle before the client said it was
	 *  ready; agy answers a short first message that fast, and hcom keeps the status until its next turn. */
	launchBlocked?: boolean;
	/** Why hcom gave this launch up (`launch_failed`), in its words: its client does not run. */
	launchFailed?: string;
	/** hcom recorded the client's process: the client was started. */
	processStarted?: boolean;
	processIdentity?: string;
	/** When this run of it was launched or resumed (milliseconds); missing when hcom gave none. */
	createdAt?: number;
}

/** Match lat_watch.locate: the name only breaks a tie between entries of one conversation. */
export function findAgent(agents: HcomAgent[], client: string, sessionId: string, names: (string | null)[]): HcomAgent | undefined {
	if (!client || !sessionId) return undefined;
	const byName = new Map(agents.map((agent) => [agent.name, agent]));
	const matching = [...byName.values()].filter((agent) => agent.client === client && agent.sessionId === sessionId);
	const running = matching.filter((agent) => agent.status !== 'inactive');
	const candidates = running.length ? running : matching;
	if (candidates.length === 1) return candidates[0];
	const named = candidates.filter((agent) => hasName(agent, names));
	return named.length === 1 ? named[0] : undefined;
}

function hasName(agent: HcomAgent, names: (string | null)[]): boolean {
	return names.includes(agent.name) || (!!agent.baseName && names.includes(agent.baseName));
}

/** Only a freshly resumed entry of the same client can stand in before it reports its session. */
export function findResumingAgent(agents: HcomAgent[], client: string, sessionId: string, names: (string | null)[]): HcomAgent | undefined {
	if (!client || !sessionId) return undefined;
	const found = findAgent(agents, client, sessionId, names);
	if (found || agents.some((agent) => agent.client === client && agent.sessionId === sessionId)) return found;
	const pending = agents.filter((agent) => agent.client === client && agent.sessionId === null && hasName(agent, names));
	return pending.length === 1 ? pending[0] : undefined;
}

export type AgentList = { ok: true; agents: HcomAgent[] } | { ok: false; reason: string };

export const inactiveAgy = (agent: HcomAgent): boolean => agent.status === 'inactive' && agent.tool === 'antigravity';

/** hcom's list of agents. Whether a client is still running is told by its session ID in it. */
export async function listAgents(config: Pick<BoardConfig, 'hcomCommand' | 'hcomListTimeoutMs'>): Promise<AgentList> {
	const run = await runCommand(config.hcomCommand, ['list', '--json'], { timeoutMs: config.hcomListTimeoutMs });
	if (run.failure) return { ok: false, reason: `hcom 的 Agent 清單讀不到：${run.failure}` };
	const read = parseJsonOutput<unknown>(run, 'hcom 的 Agent 清單不是預期的 JSON');
	if (!read.ok) return read;
	const parsed = read.value;
	const valid =
		Array.isArray(parsed) &&
		parsed.every(
			(agent) =>
				typeof agent?.name === 'string' &&
				(agent.session_id === null || agent.session_id === undefined || typeof agent.session_id === 'string')
		);
	if (!valid) return { ok: false, reason: 'hcom 的 Agent 清單不是預期的格式' };
	return {
		ok: true,
		agents: (parsed as { name: string; base_name?: unknown; tool?: unknown; session_id?: string | null; transcript_path?: unknown; status?: unknown; status_context?: unknown; status_detail?: unknown; tag?: unknown; process_bound?: unknown; created_at?: unknown; launch_context?: { pane_id?: unknown; pid_identity?: unknown } | null }[]).map((agent) => ({
			name: agent.name,
			baseName: textOf(agent.base_name),
			client: latClient(agent.tool),
			...(typeof agent.tool === 'string' && { tool: agent.tool }),
			sessionId: agent.session_id || (agent.tool === 'antigravity' && typeof agent.transcript_path === 'string'
				? /(?:^|\/)brain\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\//.exec(agent.transcript_path)?.[1] ?? null
				: null),
			pane: typeof agent.launch_context?.pane_id === 'string' ? agent.launch_context.pane_id : null,
			status: typeof agent.status === 'string' ? agent.status : null,
			...(agent.status === 'blocked' && agent.status_context === 'launch_blocked' ? { launchBlocked: true } : {}),
			...(agent.status_context === 'launch_failed' ? { launchFailed: (textOf(agent.status_detail) ?? 'launch_failed').replace(/\s*\n\s*/g, ' ') } : {}),
			...(agent.launch_context?.pid_identity ? { processStarted: true } : {}),
			...(typeof agent.launch_context?.pid_identity === 'string' ? { processIdentity: agent.launch_context.pid_identity } : {}),
			...(typeof agent.created_at === 'number' && Number.isFinite(agent.created_at) ? { createdAt: Math.round(agent.created_at * 1000) } : {}),
			tag: typeof agent.tag === 'string' && agent.tag ? agent.tag : null,
			processBound: agent.process_bound === true
		}))
	};
}

function latClient(tool: unknown): string | null {
	return tool === 'antigravity' ? 'agy' : textOf(tool);
}

/** Stop one agent's process; hcom closes its terminal pane too. Whether it is gone is for the
 *  caller to check: the command's own answer does not say. */
export function killAgent(config: BoardConfig, name: string): Promise<ExternalResult> {
	return runCommand(config.hcomCommand, ['kill', name], { timeoutMs: config.hcomListTimeoutMs });
}

/** Send one HCOM message as `from` to the agent with this exact name, the text on standard input;
 *  hcom's receipt (`--json`) gives the message's event ID, the evidence it was sent. A send whose
 *  receipt has no ID did go out, so it is not taken for a failure: `messageId` is null then. */
export async function sendMessage(config: Pick<BoardConfig, 'hcomCommand' | 'hcomListTimeoutMs'>, name: string, text: string, from: string): Promise<{ ok: true; messageId: string | null } | { ok: false; reason: string; timedOut: boolean }> {
	const run = await runCommand(config.hcomCommand, ['send', `@${name}`, '--json', '--intent', 'inform', '--from', from], { input: text, env: ownEnv(), timeoutMs: config.hcomListTimeoutMs });
	if (run.failure) return { ok: false, reason: `hcom 傳送失敗：${run.failure}`, timedOut: run.timedOut };
	let id: unknown = null;
	try {
		id = (JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as { event_id?: unknown })?.event_id;
	} catch {
		// No receipt to read: sent all the same.
	}
	return { ok: true, messageId: typeof id === 'number' || (typeof id === 'string' && id) ? String(id) : null };
}

/** Take one agent off hcom without closing it: its process and Herdr pane stay. Whether it left
 *  hcom's list is for the caller to check. */
export function stopAgent(config: BoardConfig, name: string): Promise<ExternalResult> {
	return runCommand(config.hcomCommand, ['stop', name], { timeoutMs: config.hcomListTimeoutMs });
}

/** The arguments hcom repeats when it resumes this session: those its latest `stopped` event kept
 *  of the launch before. An empty list when hcom never stopped it (a session started outside hcom
 *  has none to repeat); null when they cannot be read. */
export async function storedLaunchArgs(config: BoardConfig, sessionId: string, client?: string): Promise<string[] | null> {
	return (await stoppedLaunch(config, sessionId, client))?.args ?? null;
}

async function stoppedLaunch(config: BoardConfig, sessionId: string, client?: string): Promise<NativeLaunchBaseline | null> {
	// Only the session's own events. The ID goes into hcom's SQL: nothing but letters, digits, underscores and dashes.
	if (!/^[\w-]+$/.test(sessionId)) return null;
	const sql = `data like '%${sessionId}%'`;
	const args = ['events', '--type', 'life', '--action', 'stopped', '--full', '--last', '20', '--sql', sql];
	const run = await runCommand(config.hcomCommand, args, { timeoutMs: config.hcomListTimeoutMs });
	if (run.failure) return null;
	let latest: { id: number; args: string[] | null; at: number | null } | null = null;
	for (const line of run.stdout.split('\n')) {
		if (!line.trim()) continue;
		let event: { id?: unknown; data?: { snapshot?: { session_id?: unknown; tool?: unknown; launch_args?: unknown; created_at?: unknown } } };
		try {
			event = JSON.parse(line);
		} catch {
			return null;
		}
		const snapshot = event?.data?.snapshot;
		if (typeof event?.id !== 'number' || snapshot?.session_id !== sessionId || (latest && latest.id > event.id)) continue;
		if (client && latClient(snapshot.tool) !== client) continue;
		const at = typeof snapshot.created_at === 'number' && Number.isFinite(snapshot.created_at)
			? Math.round(snapshot.created_at * 1000) : null;
		latest = { id: event.id, args: launchArgsOf(snapshot.launch_args), at };
	}
	if (!latest) return { args: [], at: null };
	return latest.args ? { args: latest.args, at: latest.at } : null;
}

/** While copying from a running session, read the flags that its own stop would preserve. */
export async function nativeLaunchBaseline(
	config: BoardConfig, sessionId: string, client: string, pane?: string | null
): Promise<NativeLaunchBaseline | null> {
	if (pane) {
		const roster = await listAgents(config);
		const active = roster.ok ? findAgent(roster.agents, client, sessionId, []) : undefined;
		if (active?.pane === pane && active.status !== 'inactive') {
			const launch = await readLaunchArgs(config, sessionId);
			if (launch.ok) return { args: launch.args, at: active.createdAt ?? null };
		}
	}
	return stoppedLaunch(config, sessionId, client);
}

/** hcom keeps the arguments as a JSON list in a string; null when they are in another shape. */
function launchArgsOf(value: unknown): string[] | null {
	if (value === null || value === undefined || value === '') return [];
	try {
		const args: unknown = typeof value === 'string' ? JSON.parse(value) : null;
		return Array.isArray(args) && args.every((arg) => typeof arg === 'string') ? args : null;
	} catch {
		return null;
	}
}

/** One `stopped` life event of hcom: who stopped which session, and when. */
export interface HcomStop {
	/** hcom's event ID: a later stop has a higher one. */
	id: number;
	/** The HCOM name it ran under. */
	name: string;
	/** Who stopped it: `cli`, `pty`, `session`, `system`, `subagent`, or another agent's name. */
	by: string;
	reason: string;
	/** Board clock milliseconds. */
	time: number;
	/** From the event's snapshot of the agent; null when it has none. */
	sessionId: string | null;
	client: string | null;
	folder: string | null;
	/** When this run of it was launched or resumed (board clock milliseconds); null when unknown. */
	createdAt: number | null;
}

/** One `batch_launched` life event of hcom: who launched (or resumed) which agents, and when. */
export interface HcomLaunch {
	id: number;
	/** `user`, or the name of the agent that launched them. */
	by: string;
	/** Their HCOM names, without a tag. */
	names: string[];
	/** Board clock milliseconds. */
	time: number;
}

export type StopList = { ok: true; stops: HcomStop[]; launches: HcomLaunch[] } | { ok: false; reason: string };

const textOf = (value: unknown) => (typeof value === 'string' && value ? value : null);

/** hcom's `stopped` events since this time (board clock milliseconds), oldest first, and in the same
 *  read its `batch_launched` ones: who launched each agent. Only the full form of an event carries
 *  the agent's session; its time without a zone is UTC. */
export async function listStops(config: BoardConfig, since: number): Promise<StopList> {
	const args = ['events', '--type', 'life', '--action', 'stopped', '--full', '--action', 'batch_launched', '--after', new Date(since).toISOString(), '--last', '100000'];
	const run = await runCommand(config.hcomCommand, args, { timeoutMs: config.hcomListTimeoutMs });
	if (run.failure) return { ok: false, reason: `hcom 的停止紀錄讀不到：${run.failure}` };
	const stops: HcomStop[] = [];
	const launches: HcomLaunch[] = [];
	for (const line of run.stdout.split('\n')) {
		if (!line.trim()) continue;
		let event: { id?: unknown; instance?: unknown; ts?: unknown; data?: Record<string, unknown> };
		try {
			event = JSON.parse(line);
		} catch {
			return { ok: false, reason: 'hcom 的停止紀錄不是預期的 JSON' };
		}
		const data = event?.data;
		const ts = textOf(event?.ts);
		const time = ts ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts}Z`) : Number.NaN;
		if (data?.action === 'batch_launched') {
			// Who launched an agent only sorts the list: one hard to read is left out, not the list.
			const names = Array.isArray(data.instances) ? data.instances.filter((name): name is string => typeof name === 'string' && name !== '') : [];
			if (typeof event?.id === 'number' && typeof data.by === 'string' && data.by && names.length && !Number.isNaN(time)) launches.push({ id: event.id, by: data.by, names, time });
			continue;
		}
		if (typeof event?.id !== 'number' || typeof event.instance !== 'string' || !ts || data?.action !== 'stopped' || typeof data.by !== 'string') {
			return { ok: false, reason: 'hcom 的停止紀錄不是預期的格式' };
		}
		if (Number.isNaN(time)) return { ok: false, reason: 'hcom 的停止紀錄時間不是預期的格式' };
		const snapshot = (typeof data.snapshot === 'object' && data.snapshot !== null ? data.snapshot : {}) as Record<string, unknown>;
		stops.push({
			id: event.id,
			name: event.instance,
			by: data.by,
			reason: typeof data.reason === 'string' ? data.reason : '',
			time,
			sessionId: textOf(snapshot.session_id),
			// hcom names agy `antigravity`; Herdr and the board name it `agy` (#944).
			client: latClient(snapshot.tool),
			folder: textOf(snapshot.directory),
			createdAt: typeof snapshot.created_at === 'number' && Number.isFinite(snapshot.created_at) ? Math.round(snapshot.created_at * 1000) : null
		});
	}
	return { ok: true, stops, launches };
}

/** One status change of an agent, as hcom recorded it. */
export interface HcomStatus {
	status: string;
	/** What it did, e.g. `prompt`, `tool:Bash`; `start` when its client started, empty at a turn's end. */
	context: string;
	sessionId: string | null;
	/** Board clock milliseconds. */
	time: number;
}

/** hcom's last status changes of this agent since this time, oldest first; null when they cannot be
 *  read. In full form: only that has the time to the millisecond. */
export async function statusesSince(config: Pick<BoardConfig, 'hcomCommand' | 'hcomListTimeoutMs'>, name: string, since: number): Promise<HcomStatus[] | null> {
	const args = ['events', '--type', 'status', '--agent', name, '--full', '--after', new Date(since).toISOString(), '--last', '200'];
	const run = await runCommand(config.hcomCommand, args, { timeoutMs: config.hcomListTimeoutMs });
	if (run.failure) return null;
	const statuses: HcomStatus[] = [];
	for (const line of run.stdout.split('\n')) {
		if (!line.trim()) continue;
		let event: { ts?: unknown; data?: Record<string, unknown> };
		try {
			event = JSON.parse(line);
		} catch {
			return null;
		}
		const ts = textOf(event?.ts);
		const status = textOf(event?.data?.status);
		const time = ts ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts}Z`) : Number.NaN;
		if (status && time >= since) statuses.push({ status, context: textOf(event.data?.context) ?? '', sessionId: textOf(event.data?.session), time });
	}
	return statuses;
}

/** Whether these status changes of a session, since a message went to it, show a turn that is over:
 *  at work, then listening. agy records no start of a turn, only its tools (hcom 0.7.31), but nothing
 *  else than a turn's end makes it listen with no context; Claude repeats that while idle. */
export function turnEnded(client: string, session: string, statuses: HcomStatus[]): boolean {
	const own = statuses.filter((status) => status.sessionId === session);
	const began = client === 'agy' ? 0 : own.findIndex((status) => status.status === 'active');
	return began >= 0 && own.slice(began).some((status) => status.status === 'listening' && status.context !== 'start');
}

/** What hcom recorded when it gave up waiting for this agent's launch (`launch_blocked`, #702): the
 *  screen it settled on, such as Claude Code's folder trust prompt. Null when it recorded none since
 *  `since` (board clock milliseconds), or the record cannot be read: nothing is assumed then. */
export async function launchBlocked(config: BoardConfig, name: string, since: number): Promise<string | null> {
	// hcom's times are whole seconds: an event in the same second as `since` still counts.
	const from = since - 1000;
	const args = ['events', '--type', 'life', '--action', 'launch_blocked', '--agent', name, '--full', '--after', new Date(from).toISOString(), '--last', '5'];
	const run = await runCommand(config.hcomCommand, args, { timeoutMs: config.hcomListTimeoutMs });
	if (run.failure) return null;
	for (const line of run.stdout.split('\n').reverse()) {
		if (!line.trim()) continue;
		let event: { instance?: unknown; ts?: unknown; data?: Record<string, unknown> };
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		const data = event?.data;
		const instance = textOf(event?.instance);
		const ts = textOf(event?.ts);
		if (data?.action !== 'launch_blocked' || !instance || (instance !== name && !name.endsWith(`-${instance}`))) continue;
		const time = ts ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts}Z`) : Number.NaN;
		if (!(time >= from)) continue;
		return textOf(data.detail) ?? textOf(data.reason) ?? 'launch_blocked';
	}
	return null;
}
