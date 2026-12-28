// Bringing an agy (Antigravity) conversation back without widening what it may do (#1096). Every path
// that resumes one goes through `prepareAgyResume` and `resumeAgy`: a wake, 接回 of a closed agent and
// an automation's fix round today. A path that stops one first asks `findAgy`, then `agyGone`.
//
// What a conversation may do is two things, kept apart: its mode, which Shift+Tab changes, and whether
// it skips approvals, which only its launch arguments give. agy 1.6.4 forgets the mode on a resume and
// starts in the settings' one (`auto` unless set), and its screen shows the mode only until something
// is typed. So both come from the status line recorder (`scripts/usage-recorder.sh`), which writes them
// under the conversation's ID with the PID of the agy that said so.
//
// The resume goes without the user's text: that is typed in only after the new process was seen to hold
// the conversation, in one pane, with the same mode and the same skip as before. Until that was seen,
// however late, nothing the board types reaches it (`agyHeld`), from this board or the other.
import { spokenPaneRefusal } from './voice-terminal.ts';
import { readFileSync, readlinkSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { chose, offered, NOT_OFFERED_REASON, type ModelChoice } from '../board/models.ts';
import { AGY_MODE_LABEL as MODES, isAgyMode, type AgyMode } from '../board/permissions.ts';
import { agyPermissionUnconfirmed, reconcileAgyPress, reserveAgyInput, settleAgyPermissions } from './agy-input.ts';
import { modelOptionsNow } from './model-config.ts';
import { AGY_CONFIRM_LABEL } from '../board/agy-confirm.ts';
import { EVENT_WAIT_REASON } from '../board/event-tasks.ts';
import { RESUME_UNCONFIRMED_REASON } from '../board/wake.ts';
import { agyOperation, endPlans, finishAgyPermissions, markAgyLaunch, openPlan, plansOf, settleObservedAgyLaunch, type AgyDispatchPair, type AgyLimits } from './agy-plan.ts';
import { markUnderWay } from './peer-records.ts';
import type { Board } from './board.ts';
import type { BoardConfig } from './config.ts';
import { agyGuarded } from './agy-guard.ts';
import { EXIT_WAIT_MS, notEmptyNow, ONE_AGENT_NAME, POLL_MS, startedAt } from './client-exit.ts';
import type { EventAttempt } from './automation-agent.ts';
import { eventRecordNow } from './event-wait.ts';
import { findResumingAgent, inactiveAgy, killAgent, listAgents, resumeAgent, stopAgent, storedLaunchArgs, type HcomAgent, type LaunchResult } from './hcom.ts';
import { agyStatusInPane, listHerdrAgents, paneExists } from './herdr.ts';
import { agyHoldsSession, findRunning } from './held-conversation.ts';
import { readTranscript } from './helper.ts';
import { isConnected } from './paused.ts';
import { queued, tryInject } from './send.ts';
import { AGY_OUTSIDE_HOME_REASON, insideHome } from './trust-gate.ts';
import { argvOf, stillRuns, type ProcessRun } from './untracked-stop.ts';
import { usagePath } from './usage.ts';

export type { AgyMode } from '../board/permissions.ts';

/** How long a resumed agy gets to show that it is what was asked for. */
export const AGY_RESUME_CONFIRM_MS = 30_000;
/** How long a client that cannot be told is given: one that is ending looks so for a moment. */
const UNSURE_MS = 3_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** `command` keeps a shell's alias out, which may turn approvals off. */
const byHand = (sessionId: string) => `在終端機執行 command agy --conversation ${sessionId} 接回`;
const unread = (sessionId: string) => `看板讀不到這段對話最後的權限模式，沒有接回；請確認已裝狀態列記錄程式，再${byHand(sessionId)}。`;
const conflicting = (sessionId: string) => `這段對話是否跳過權限確認，紀錄互相矛盾，沒有接回；請${byHand(sessionId)}。`;
export const AGY_UNGUARDED_RESUME_REASON = '這段對話會跳過權限確認，但危險指令防護（host-guard）沒有啟用，沒有接回；請重新安裝 agy 的防護後再試。';

/** What an agy last said of a conversation; null for what it did not tell. */
interface AgyState {
	mode: AgyMode | null;
	skip: boolean | null;
	sandbox: boolean | null;
	settings: boolean | null;
	pid: number | null;
	/** Milliseconds. */
	at: number;
}

export function readAgyState(config: Pick<BoardConfig, 'usageDir'>, sessionId: string): AgyState | null {
	try {
		const { session_id, observed_at, agy } = JSON.parse(readFileSync(usagePath(config as BoardConfig, sessionId), 'utf8'));
		if (session_id !== sessionId || !Number.isFinite(observed_at) || typeof agy !== 'object' || agy === null) return null;
		return {
			mode: isAgyMode(agy.mode) ? agy.mode : null,
			skip: typeof agy.skip === 'boolean' ? agy.skip : null,
			sandbox: typeof agy.sandbox === 'boolean' ? agy.sandbox : null,
			settings: typeof agy.settings === 'boolean' ? agy.settings : null,
			pid: typeof agy.pid === 'number' ? agy.pid : null,
			at: observed_at * 1000
		};
	} catch {
		return null;
	}
}

/** agy's flags that take no value of their own (1.6.4): every other one takes the next argument, even one
 *  that looks like a flag. */
const BOOLEANS: ReadonlySet<string> = new Set(['c', 'continue', 'dangerously-skip-permissions', 'disable-slash-commands', 'h', 'help', 'hub', 'new-project', 'no-server', 'remote-agent', 'remote-control', 'sandbox', 'server', 'version']);

/** The flags as agy reads them: one or two dashes, the last of each counts, and nothing after `--` or a
 *  plain word (agy does not start with one). `scripts/usage-recorder.sh` reads them the same way. */
function flagsOf(args: readonly string[]): Map<string, string> {
	const flags = new Map<string, string>();
	for (let at = 0; at < args.length; at++) {
		const [, name, value] = /^--?([^-=][^=]*)(?:=([^]*))?$/.exec(args[at]) ?? [];
		if (name === undefined) break;
		flags.set(name, value ?? (BOOLEANS.has(name) ? 'true' : (args[++at] ?? '')));
	}
	return flags;
}

/** A switch's value; null for one that is neither true nor false. */
function isOn(flags: Map<string, string>, name: string): boolean | null {
	const value = flags.get(name) ?? 'false';
	if (/^(?:1|t|T|true|TRUE|True)$/.test(value)) return true;
	return /^(?:0|f|F|false|FALSE|False)$/.test(value) ? false : null;
}

/** A running agy's own arguments, after the program and, for one an interpreter runs, its script: agy
 *  itself takes no path there. */
function argsOf(pid: number): string[] {
	const argv = argvOf(pid);
	return argv.slice(argv[1]?.startsWith('/') ? 2 : 1);
}

/** Whether these arguments skip approvals; null when that cannot be told. */
export const agySkips = (args: readonly string[]) => isOn(flagsOf(args), 'dangerously-skip-permissions');

/** What these arguments limit besides the mode; the board's own `--settings` for the mode are not told. */
function limitsOf(args: readonly string[]) {
	const flags = flagsOf(args);
	return { skip: isOn(flags, 'dangerously-skip-permissions'), sandbox: isOn(flags, 'sandbox'), settings: flags.has('settings') && flags.get('settings') !== ASKS_SETTINGS };
}

/** Only an empty agent mode in the settings starts agy asking before every change: `--mode` has no name
 *  for it, and takes one it does not know for the settings' own. */
const ASKS_SETTINGS = '{"agentMode":""}';

/** What to add to the stored arguments so agy starts in `mode`; null when stored settings would be lost
 *  by it, as agy takes the last `--settings` alone. */
export function agyModeArgs(stored: readonly string[], mode: AgyMode): string[] | null {
	const flags = flagsOf(stored);
	const given = flags.get('mode') ?? null;
	if (mode !== 'request-review') return given === mode ? [] : ['--mode', mode];
	const settings = flags.get('settings') ?? null;
	if (settings !== null && settings !== ASKS_SETTINGS) return null;
	return [...(given ? ['--mode='] : []), ...(settings === null ? ['--settings', ASKS_SETTINGS] : [])];
}

/** The one agy that has the conversation open, told by its process, its pane and hcom's entry alike. */
interface RunningAgy extends ProcessRun {
	pane: string;
	workspace: string;
	name: string | null;
}
export interface AgyClient extends RunningAgy {
	name: string;
}
type AgyMissing = { gone: true } | { unsure: string; runs?: true };
type ControlCheck = { reclaimName?: string; expected?: RunningAgy; requireGuard?: boolean; requireListening?: boolean; permissionPress?: boolean; inputPrefix?: string; beforeExit?: boolean };

function uniqueInactiveAgy(agent: HcomAgent, agents: HcomAgent[]): boolean {
	return inactiveAgy(agent) && ONE_AGENT_NAME.test(agent.name) && !agents.some((other) => other !== agent && other.name === agent.name);
}

/** That client; `gone` when none runs it; or why it cannot be told. What a stop must ask first: nothing
 *  may be ended on an `unsure`. */
export function findAgy(board: Board, sessionId: string): Promise<AgyClient | AgyMissing>;
export function findAgy(board: Board, sessionId: string, allowUnlinked: true, control?: ControlCheck): Promise<RunningAgy | AgyMissing>;
export async function findAgy(board: Board, sessionId: string, allowUnlinked = false, control?: ControlCheck): Promise<RunningAgy | AgyMissing> {
	const running = await findRunning(board, { id: sessionId, client: 'agy' }, control?.beforeExit ? { refuseUnknown: true } : undefined);
	if (!('pane' in running)) return running;
	// Identify a moved pane against the same HCOM registration we are checking. The
	// roster's cached registrations may still predate a just-completed reconnect.
	const began = Date.now();
	const listed = listAgents(board.config);
	const [list, herdr] = await Promise.all([listed, listHerdrAgents(board.config, { began, list: listed })]);
	if (!list.ok) return { unsure: list.reason };
	if (!herdr.ok) return { unsure: herdr.reason };
	if (control?.reclaimName && list.agents.some((agent) => agent.name === control.reclaimName && (agent.client !== 'agy' || agent.sessionId !== sessionId) && isConnected(agent)))
		return { unsure: `@${control.reclaimName} 已被另一段對話使用` };
	const shown = herdr.agents.find(({ pane, client, sessionId: id }) => pane === running.pane && client === 'agy' && (id === null || id === sessionId));
	const claims = list.agents.filter((agent) => agent.client === 'agy' && agent.sessionId === sessionId);
	const [claim] = claims;
	const link = claim && isConnected(claim) ? claim : null;
	if ((control?.requireListening && link?.status !== 'listening') ||
		(control?.permissionPress && link?.status === 'active' && !board.agyHcomBehind(sessionId, running.pane, link.name)))
		return { unsure: 'agy 尚未閒置，請等這回合結束再切換', runs: true };
	const inactive = allowUnlinked && claims.length === 1 && uniqueInactiveAgy(claim, list.agents);
	// Use the fresh claim and pane list for a disconnected client. A stale link alone
	// cannot prove a move, and a pane ID that still exists may belong to somebody else.
	const oldPane = inactive && claim.pane && claim.pane !== running.pane ? await paneExists(board.config, claim.pane) : null;
	const vanished = oldPane && 'exists' in oldPane && !oldPane.exists;
	const matches = claim && (
		claim.pane === running.pane || (claim.pane === null) ||
		(inactive && vanished) || (link && allowUnlinked && claim.pane === shown?.agyMovedFrom)
	);
	if (!shown || running.processes.length !== 1 || claims.length > 1 || (claim && !matches) ||
		(!link && (!allowUnlinked || (claim && !inactive))) ||
		list.agents.some((entry) => entry.pane === running.pane && (entry.client !== 'agy' || entry.sessionId !== sessionId) && isConnected(entry)))
		return { unsure: 'agy 的程序、窗格與 hcom 的紀錄對不起來', runs: true };
	return { ...running.processes[0], pane: running.pane, workspace: shown.workspace, name: link?.name ?? null };
}

/** Reconcile a late launch only after its owner has stopped acting. A deadline is never evidence. */
export async function reconcileAgyOperation(board: Board, sessionId: string, markId?: string, switchId?: string): Promise<ReturnType<typeof agyOperation>> {
	const { config } = board;
	const own = { markId, switchId };
	const blocked = agyOperation(config, sessionId, own);
	if (!blocked || blocked.active || (!blocked.pending && !blocked.wake)) return blocked;
	try {
		const running = await findRunning(board, { id: sessionId, client: 'agy' });
		if ('pane' in running && running.processes.length === 1)
			settleObservedAgyLaunch(config, sessionId, blocked, own, running.processes[0]);
	} catch {
		return { refuse: '無法確認前一次接回。請先到 Herdr 查看，並檢查看板的紀錄目錄。' };
	}
	return agyOperation(config, sessionId, own);
}

export async function blockingAgyResume(board: Board, sessionId: string, markId?: string, switchId?: string): Promise<{ refuse: string; abandon?: string } | null> {
	try {
		const blocked = await reconcileAgyOperation(board, sessionId, markId, switchId);
		// The wake route can reconcile its own old wake record and offer its abandon action.
		if (!blocked || blocked.wake) return null;
		return blocked.pending ? { refuse: RESUME_UNCONFIRMED_REASON, abandon: blocked.pending } : { refuse: blocked.refuse };
	} catch {
		return { refuse: '讀不到接回紀錄，無法確認前一次接回的結果。請先到 Herdr 查看，等看板能讀取紀錄後再試。' };
	}
}

type AgyInputRefusal = { refuse: string; starting?: true };

async function terminalInputRefusal(board: Board, sessionId: string, pane: string, prefix?: string): Promise<AgyInputRefusal | null> {
	const status = await agyStatusInPane(board.config, pane, sessionId);
	if (status === 'blocked') return { refuse: '它停在需要你到終端機確認的畫面' };
	if (status === 'working') return { refuse: '它正在工作' };
	if (status !== 'idle' && status !== 'done') return { refuse: '無法判斷它有沒有在工作', starting: true };
	const input = await notEmptyNow(board, 'agy', pane, prefix);
	return input ? { refuse: input.why, ...(input.kind !== 'draft' && { starting: true }) } : null;
}

/** A control action must reach the idle, empty agy input in the pane identified by its process. */
export async function agyAtInput(board: Board, sessionId: string, control?: ControlCheck): Promise<RunningAgy | AgyInputRefusal> {
	const found = await findAgy(board, sessionId, true, control);
	if (!('pane' in found)) return { refuse: agyPermissionUnconfirmed(board.config, sessionId)
		? agyPermissionRecovery(sessionId) : 'unsure' in found ? found.unsure : '找不到開著這段對話的 agy' };
	const { expected } = control ?? {};
	if (expected && (found.pid !== expected.pid || found.ticks !== expected.ticks || found.pane !== expected.pane || found.name !== expected.name))
		return { refuse: '它的程序、窗格或通訊狀態已變更，請查看後再試' };
	if (!control?.permissionPress && !(await recoverAgyPermission(board.config, sessionId, found))) return { refuse: agyPermissionRecovery(sessionId) };
	const first = await terminalInputRefusal(board, sessionId, found.pane, control?.inputPrefix);
	if (first) return first;
	if (control?.requireListening || control?.permissionPress) {
		const final = await findAgy(board, sessionId, true, control);
		if ('unsure' in final) return { refuse: final.unsure };
		if (!('pane' in final) || final.pid !== found.pid || final.ticks !== found.ticks || final.name !== found.name || final.pane !== found.pane)
			return { refuse: '它的程序、窗格或通訊狀態已變更，請查看後再試' };
		// HCOM can still say listening while this terminal has a draft, work, or an approval.
		const refusal = await terminalInputRefusal(board, sessionId, found.pane, control.inputPrefix);
		if (refusal) return refusal;
	}
	if (control?.requireGuard) {
		try {
			const skip = agySkips(argsOf(found.pid));
			if (skip === null) return { refuse: '無法確認它是否跳過權限確認' };
			if (skip && !agyGuarded(board.config.agyHooksFile)) return { refuse: '它會跳過權限確認，但危險指令防護（host-guard）沒有啟用' };
		} catch {
			return { refuse: '讀不到 agy 的啟動參數' };
		}
	}
	if (!stillRuns(found)) return { refuse: '原本的 agy 已結束' };
	if (!control?.permissionPress && agyPermissionUnconfirmed(board.config, sessionId)) return { refuse: agyPermissionRecovery(sessionId) };
	return found;
}

/** agy adoption by session ID can otherwise fall back to the board daemon's own folder. */
export function agyWorkingFolder(run: ProcessRun): string | null {
	try {
		const folder = readlinkSync(`/proc/${run.pid}/cwd`);
		return isAbsolute(folder) && !folder.endsWith(' (deleted)') && stillRuns(run) ? folder : null;
	} catch {
		return null;
	}
}

/** The state the restart is about to leave behind, after its final asynchronous input read. */
export function agyRestartRefusal(config: BoardConfig, plan: AgyPlan, run: ProcessRun, folder: string): string | null {
	if (agyWorkingFolder(run) !== folder) return '它的工作資料夾已變更，請查看後再試。';
	if (!insideHome(folder, config.trustFiles.home)) return AGY_OUTSIDE_HOME_REASON;
	return agyLimitsRefusal(config, plan, run, readAgyState(config, plan.sessionId));
}

function agyLimitsRefusal(config: BoardConfig, plan: AgyPlan, run: ProcessRun, state: AgyState | null): string | null {
	if (state?.pid !== run.pid || state.mode !== plan.mode || state.skip !== plan.skip || state.sandbox !== plan.sandbox || state.settings !== plan.settings)
		return '它的權限模式或限制已變更，請查看後再試。';
	return plan.skip && !agyGuarded(config.agyHooksFile) ? AGY_UNGUARDED_RESUME_REASON : null;
}

/** Wait until no process has the conversation open; why that cannot be said, or null. */
export async function agyGone(board: Board, sessionId: string, old?: ProcessRun): Promise<string | null> {
	const started = Date.now();
	for (;;) {
		if (old && stillRuns(old)) {
			if (Date.now() - started >= EXIT_WAIT_MS) return '原本的 agy 還在執行，請到 Herdr 查看。';
			await sleep(POLL_MS);
			continue;
		}
		const running = await findRunning(board, { id: sessionId, client: 'agy' });
		if ('gone' in running) return null;
		if (Date.now() - started >= ('pane' in running ? EXIT_WAIT_MS : UNSURE_MS)) {
			return 'pane' in running ? '這段對話的 agy 還在執行，沒有接回；請到 Herdr 分頁結束它後再試。' : `無法確認這段對話的 agy 已經結束，沒有接回：${running.unsure}`;
		}
		await sleep(POLL_MS);
	}
}

/** What a resume must come back as, and the arguments that do it. */
export interface AgyPlan extends AgyLimits {
	sessionId: string;
	args: string[];
}

/** Whether the conversation went on after its last record: then that is not what it was left in. */
async function outdated(config: BoardConfig, sessionId: string, at: number): Promise<boolean> {
	const read = await readTranscript(config, 'agy', sessionId);
	if (!read.ok) return !read.missing;
	return read.page.items.some((item) => item.time !== null && Date.parse(item.time) > at + 60_000);
}

/** What the conversation was left in: its client's last word, except that of a client the board resumed
 *  and never saw to be right. One that was closed as wrong leaves the plan standing; after one that was
 *  never settled, a word that differs from the plan may be its own or the user's, which nobody can tell. */
function leftIn(config: BoardConfig, sessionId: string): Omit<AgyState, 'pid'> | null | { refuse: string } {
	const state = readAgyState(config, sessionId);
	let plans: ReturnType<typeof plansOf>;
	try {
		plans = plansOf(config, sessionId);
	} catch (error) {
		return { refuse: `讀不到送出紀錄，沒有接回：${(error as Error).message}` };
	}
	const { open, last, end } = plans;
	if (last && end?.by === 'closed' && (!state || state.at <= Date.parse(end.time))) return { ...last, at: Date.parse(end.time) };
	if (!last || !open.length || !state || state.at < Date.parse(last.time) - 1_000) return state;
	if (state.mode === last.mode && state.skip === last.skip && state.sandbox === last.sandbox && state.settings === last.settings) return state;
	return { refuse: `上次接回沒有確認成功，之後的權限模式又和原本不同，沒有接回；請${byHand(sessionId)}，看過權限模式後在看板按「${AGY_CONFIRM_LABEL}」。` };
}

export const agyPermissionRecovery = (sessionId: string) =>
	`上次切換權限的結果不明。請先在終端機確認模式。若原程序已關閉，請${byHand(sessionId)}，並確認權限模式後再使用看板。`;

/** Verify the replacement's own recorded limits before letting it supersede an unresolved press. */
export async function recoverAgyPermission(config: BoardConfig, sessionId: string, holder: ProcessRun): Promise<boolean> {
	if (!agyPermissionUnconfirmed(config, sessionId)) return true;
	if (!agyHoldsSession(holder, sessionId)) return false;
	const same = await reconcileAgyPress(config, sessionId, holder, () => currentAgyState(config, sessionId, holder));
	if (!agyPermissionUnconfirmed(config, sessionId)) return true;
	if (same === 'pending') return false;
	const state = currentAgyState(config, sessionId, holder);
	if (!state || state.sandbox === null || state.settings === null) return false;
	try {
		const live = limitsOf(argsOf(holder.pid));
		return live.skip === state.skip && live.sandbox === state.sandbox && live.settings === state.settings &&
			(!state.skip || agyGuarded(config.agyHooksFile)) && agyHoldsSession(holder, sessionId) && settleAgyPermissions(config, sessionId, holder);
	} catch {
		return false;
	}
}

/** Everything that must hold before hcom resumes an agy conversation. Nothing is started or ended here. */
export async function prepareAgyResume(board: Board, sessionId: string, beforeExit?: RunningAgy): Promise<AgyPlan | { refuse: string }> {
	const { config } = board;
	if (beforeExit ? !(await recoverAgyPermission(config, sessionId, beforeExit)) : agyPermissionUnconfirmed(config, sessionId))
		return { refuse: agyPermissionRecovery(sessionId) };
	const runs = beforeExit ? await otherAgyRefusal(board, sessionId, beforeExit) : await agyGone(board, sessionId);
	if (runs) return { refuse: runs };
	const state = leftIn(config, sessionId);
	if (state && 'refuse' in state) return state;
	if (!state || state.mode === null || state.skip === null || state.sandbox === null || state.settings === null || (await outdated(config, sessionId, state.at))) return { refuse: unread(sessionId) };
	const modelArgs: string[] = [];
	if (beforeExit) {
		try {
			const latest = readAgyState(config, sessionId);
			const args = argsOf(beforeExit.pid);
			const live = limitsOf(args);
			if (latest?.pid !== beforeExit.pid || latest.at + 1_000 < startedAt(beforeExit.pid) || !stillRuns(beforeExit) || latest.mode !== state.mode)
				return { refuse: unread(sessionId) };
			if (live.skip !== state.skip || live.sandbox !== state.sandbox || live.settings !== state.settings)
				return { refuse: conflicting(sessionId) };
			const flags = flagsOf(args);
			for (const flag of ['model', 'effort']) {
				const value = flags.get(flag);
				if (value) modelArgs.push(`--${flag}=${value}`);
			}
		} catch {
			return { refuse: unread(sessionId) };
		}
	}
	const stored = await storedLaunchArgs(config, sessionId, 'agy');
	const told = stored && limitsOf(stored);
	// Without any stored argument hcom repeats none, and the client's own word stands.
	if (stored === null || told === null || told.skip === null || told.sandbox === null || (stored.length > 0 && told.skip !== state.skip)) return { refuse: conflicting(sessionId) };
	const lost = (['sandbox', 'settings'] as const).filter((limit) => told[limit] !== state[limit]);
	if (lost.length) return { refuse: `這段對話上次的 ${lost.map((limit) => `--${limit}`).join('、')} 和 hcom 會重複的啟動參數不同，接回會改變它的限制，沒有接回；請在終端機用原本的參數執行 command agy --conversation ${sessionId} 接回。` };
	if (state.skip && !agyGuarded(config.agyHooksFile)) return { refuse: AGY_UNGUARDED_RESUME_REASON };
	const mode = agyModeArgs(stored, state.mode);
	if (mode === null) return { refuse: `看板無法還原這段對話的權限模式（啟動時另外給了 --settings），沒有接回；請${byHand(sessionId)}。` };
	return { sessionId, mode: state.mode, skip: state.skip, sandbox: state.sandbox, settings: state.settings, args: [...(state.skip && !told.skip ? ['--dangerously-skip-permissions'] : []), ...mode, ...modelArgs] };
}

async function otherAgyRefusal(board: Board, sessionId: string, ending: ProcessRun): Promise<string | null> {
	const other = await findRunning(board, { id: sessionId, client: 'agy' }, { ending });
	if ('gone' in other) return null;
	return 'unsure' in other ? other.unsure : '這段對話已在另一個 agy 執行，沒有接回。';
}

/** The record from this launch, allowing the recorder's one-second timestamp precision. */
export function agyStateForRun(config: BoardConfig, sessionId: string, run: ProcessRun): AgyState | null {
	const state = readAgyState(config, sessionId);
	try {
		return state?.pid === run.pid && stillRuns(run) && state.at + 1_000 >= startedAt(run.pid) ? state : null;
	} catch {
		return null;
	}
}

export function currentAgyState(config: BoardConfig, sessionId: string, run: ProcessRun): (AgyState & { mode: AgyMode; skip: boolean }) | null {
	const state = agyStateForRun(config, sessionId, run);
	return state && state.mode !== null && state.skip !== null ? { ...state, mode: state.mode, skip: state.skip } : null;
}

/** Whether the resumed agy is what the plan says: its client, how it differs, or what is still not told;
 *  `runs` once its process was seen all the same. */
async function look(board: Board, plan: AgyLimits & { sessionId: string }, beforeText = false): Promise<{ client: AgyClient } | { client: AgyClient; wrong: string } | { unsure: string; runs?: true; occupied?: true }> {
	const found = await findAgy(board, plan.sessionId);
	if ('gone' in found) return { unsure: '找不到它的程序' };
	if ('unsure' in found) return found;
	// Finish the terminal read before checking the holder and its permission limits.
	const shown = await agyStatusInPane(board.config, found.pane, plan.sessionId);
	if (shown === 'blocked') return { unsure: beforeText ? '它停在需要你到終端機確認的畫面' : '它停在需要你回答的畫面', runs: true, occupied: true };
	if (shown === 'working' && beforeText) return { unsure: '它正在工作', runs: true, occupied: true };
	if (!shown) return { unsure: 'Herdr 看不到它的狀態', runs: true };
	if (!stillRuns(found)) return { unsure: '找不到它的程序' };
	const state = currentAgyState(board.config, plan.sessionId, found);
	if (!state) return { unsure: '讀不到它的權限模式', runs: true };
	let live: ReturnType<typeof limitsOf>;
	try {
		live = limitsOf(argsOf(found.pid));
	} catch {
		return { unsure: '讀不到它的啟動參數', runs: true };
	}
	if (live.sandbox !== plan.sandbox || live.settings !== plan.settings) return { client: found, wrong: '接回後的 --sandbox 或 --settings 和原本不同' };
	if (live.skip !== plan.skip || state.skip !== plan.skip) return { client: found, wrong: `接回後${live.skip || state.skip ? '會' : '不會'}跳過權限確認，和原本不同` };
	if (state.mode !== plan.mode) return { client: found, wrong: `接回後的權限模式是「${MODES[state.mode]}」，原本是「${MODES[plan.mode]}」` };
	if (plan.skip && !agyGuarded(board.config.agyHooksFile)) return { client: found, wrong: '危險指令防護（host-guard）剛剛失效' };
	return { client: found };
}

function dispatchPair(args: Map<string, string>): AgyDispatchPair {
	return { model: args.get('model') ?? null, effort: args.get('effort') ?? null };
}

function agyHasModelArgs(run: ProcessRun, expected: AgyDispatchPair): boolean {
	try {
		const { model, effort } = dispatchPair(flagsOf(argsOf(run.pid)));
		return stillRuns(run) && model === expected.model && effort === expected.effort;
	} catch {
		return false;
	}
}

/** Read only the same living process that the completed switch verified. */
export async function agyAlreadySet(board: Board, sessionId: string, prior: ProcessRun, choice: ModelChoice): Promise<boolean> {
	const run = await findAgy(board, sessionId, true);
	if (!('pid' in run) || run.pid !== prior.pid || run.ticks !== prior.ticks) return false;
	try {
		const actual = dispatchPair(flagsOf(argsOf(run.pid)));
		return (choice.model === null || choice.model === actual.model) &&
			(choice.effort === null || choice.effort === actual.effort) && stillRuns(run);
	} catch {
		return false;
	}
}

function matchesModelArgs(actual: Map<string, string>, expected: Map<string, string>): boolean {
	return ['model', 'effort'].every((flag) => !expected.has(flag) || expected.get(flag) === actual.get(flag));
}

async function checkAgyReplay(config: BoardConfig, plan: AgyPlan, extraArgs: readonly string[], choice: ModelChoice): Promise<AgyDispatchPair | { refuse: string }> {
	if (!offered((await modelOptionsNow(config)).options.agy, choice, 'agy')) return { refuse: NOT_OFFERED_REASON };
	const stored = await storedLaunchArgs(config, plan.sessionId, 'agy');
	const replay = [...(stored ?? []), ...extraArgs];
	const args = flagsOf(replay);
	if (!stored || !matchesModelArgs(args, flagsOf(extraArgs))) return { refuse: '無法確認 HCOM 會套用所選模型與思考強度，沒有接回。' };
	const { skip, sandbox, settings } = limitsOf(replay);
	if (skip !== plan.skip || sandbox !== plan.sandbox || settings !== plan.settings || agyModeArgs(replay, plan.mode)?.length !== 0)
		return { refuse: '接回的權限設定有變更，沒有啟動 agy。' };
	return dispatchPair(args);
}

/** After HCOM disconnects, use the same checks as dispatch while the original process still runs. */
export async function agyBeforeRestartExit(board: Board, sessionId: string, old: RunningAgy, extraArgs: string[], choice?: ModelChoice): Promise<string | null> {
	const checked = await prepareAgyResume(board, sessionId, old);
	if ('refuse' in checked) return checked.refuse;
	if (chose(choice)) {
		const replay = await checkAgyReplay(board.config, checked, [...checked.args, ...extraArgs], choice);
		if ('refuse' in replay) return replay.refuse;
	}
	return null;
}

export async function checkAgyChoice(
	board: Board, plan: AgyLimits & { sessionId: string }, expected: AgyDispatchPair, folder: string
): Promise<string | null> {
	const seen = await look(board, plan);
	if ('wrong' in seen) return seen.wrong;
	if ('unsure' in seen) return seen.unsure;
	if (agyWorkingFolder(seen.client) !== folder) return 'agy 的工作資料夾和原本不同';
	return agyHasModelArgs(seen.client, expected) ? null : '無法確認 agy 的模型與思考強度符合切換設定';
}

/** End the client this resume started, which has been given no work; what to say of it. */
async function takeBack(board: Board, { sessionId }: AgyPlan, name: string): Promise<string> {
	if (ONE_AGENT_NAME.test(name)) await killAgent(board.config, name);
	if ((await agyGone(board, sessionId)) !== null) return '訊息沒有送出；請到 Herdr 分頁關閉它。';
	try {
		endPlans(board.config, sessionId, 'closed');
	} catch {
		// Left open: the next resume then finds what it said and refuses.
	}
	return `已關閉它，訊息沒有送出；請${byHand(sessionId)}。`;
}

/** End the plans; one that cannot be ended only means a check more. */
function settle(config: BoardConfig, sessionId: string, by: 'checked' | 'failed', only?: string): void {
	try {
		endPlans(config, sessionId, by, only);
	} catch {
		// Asked again at the next message.
	}
}

/**
 * Why nothing may be typed into this conversation now, or null: the board, or the other one, resumed it
 * and its client was not yet seen to be what it was. Looked at again here, for as long as an answer may
 * take to settle. Null at once for every conversation no board resumed, another client's included.
 */
export async function agyHeld(board: Board, sessionId: string, switchId?: string, markId?: string): Promise<string | null> {
	const { config } = board;
	const state = readAgyState(config, sessionId);
	const peer = state ? board.peerBusy(sessionId, null, true) : null;
	if (peer) return peer;
	if (state) {
		const blocked = agyOperation(config, sessionId, { switchId, markId });
		if (blocked?.switchId) return blocked.refuse;
	}
	let plan;
	try {
		plan = plansOf(config, sessionId).open.at(-1);
	} catch (error) {
		// Only an agy's has such a record: for any other client a log that cannot be read says nothing.
		return readAgyState(config, sessionId) ? `讀不到送出紀錄，無法確認它接回後的權限模式，沒有送出：${(error as Error).message}` : null;
	}
	if (!plan) return null;
	const operation = agyOperation(config, sessionId);
	if (operation?.active) return operation.refuse;
	const deadline = Date.now() + UNSURE_MS;
	for (;;) {
		const seen = await look(board, plan);
		if ('client' in seen && !('wrong' in seen)) {
			try {
				if (finishAgyPermissions(config, sessionId, plan.id, seen.client, 'checked')) return null;
			} catch {
				return '寫不進 agy 的權限確認紀錄，沒有送出。';
			}
			return 'agy 的接回狀態已變更，請重新整理並確認後再送。';
		}
		if (Date.now() >= deadline) {
			const [why, first] = 'wrong' in seen ? [seen.wrong, '在終端機改回原本的模式再送一次，或'] : [`無法確認它接回後的權限模式（${seen.unsure}）`, ''];
			return `${why}，沒有送出；請${first}看過它的 Herdr 分頁後按「${AGY_CONFIRM_LABEL}」。`;
		}
		await sleep(POLL_MS);
	}
}

/** The user lets a resumed agy be given messages as it is now. Only for one client that runs, so a
 *  later one is not let through with it, and never one that skips approvals unguarded. Why not, or null. */
export function confirmAgy(board: Board, sessionId: string): Promise<string | null> {
	return queued(sessionId, async () => {
		const { config } = board;
		try {
			const plan = plansOf(config, sessionId).open.at(-1);
			if (!plan) return null;
			const operation = agyOperation(config, sessionId);
			if (operation?.active) return operation.refuse;
			const running = await findRunning(board, { id: sessionId, client: 'agy' });
			if (!('pane' in running) || running.processes.length !== 1) return `找不到唯一一個開著這段對話的 agy，沒有確認${'unsure' in running ? `：${running.unsure}` : '；請先到 Herdr 查看'}。`;
			if (agySkips(argsOf(running.processes[0].pid)) !== false && !agyGuarded(config.agyHooksFile)) return '它會跳過權限確認，但危險指令防護（host-guard）沒有啟用，不能確認；請關閉它，重新安裝 agy 的防護後再接回。';
			const held = await spokenPaneRefusal(config, running.pane);
			if (held) return held;
			return finishAgyPermissions(config, sessionId, plan.id, running.processes[0], 'user')
				? null : 'agy 的接回狀態已變更，請重新整理並確認後再試。';
		} catch (error) {
			return `沒有確認：${(error as Error).message}`;
		}
	});
}

/**
 * Resume the conversation as planned, and type `prompt` in once it is confirmed. One whose process was
 * not seen in time is `pending`, whatever hcom said, as it may still come up: the attempt stays open, so
 * no second one is started beside it. Input that ran out of time counts as started: only the
 * conversation tells whether it arrived (`wake-message.ts`), and it is never typed again.
 */
type AgyResumeRequest = { herdrWorkspace: string; prompt: string; extraArgs: string[]; intoPane?: string; folder?: string; wakeId?: string; markId?: string; switchId?: string; modelChoice?: ModelChoice; verifiedSwitch?: (run: ProcessRun) => void; event?: EventAttempt };

export async function resumeAgy(board: Board, plan: AgyPlan, resume: AgyResumeRequest): Promise<LaunchResult> {
	if (resume.markId) return dispatchAgyResume(board, plan, resume);
	let done: ReturnType<typeof markUnderWay>;
	try {
		done = markUnderWay(board.config, plan.sessionId, 'resume', true);
	} catch {
		return { outcome: 'failed', hcomName: null, reason: '無法留下操作紀錄，沒有接回。' };
	}
	try {
		return await dispatchAgyResume(board, plan, { ...resume, markId: done.id });
	} finally {
		done();
	}
}

/** Limit the caller's wait for a readiness read. A late reader can finish without claiming input. */
async function beforeDeadline<T>(deadline: number, read: () => Promise<T>): Promise<T | undefined> {
	const remaining = deadline - Date.now();
	if (remaining <= 0) return undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const expired = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), remaining); });
		const result = await Promise.race([expired, read()]);
		return Date.now() < deadline ? result : undefined;
	} finally {
		clearTimeout(timer);
	}
}

async function dispatchAgyResume(board: Board, plan: AgyPlan, resume: AgyResumeRequest): Promise<LaunchResult> {
	const { config } = board;
	const refuse = (reason: string): LaunchResult => ({ outcome: 'failed', hcomName: null, reason });
	const waiting = () => {
		const park = eventRecordNow(board, plan.sessionId);
		return resume.event
			? !resume.event.current() || (!!park && park.taskId !== resume.event.taskId)
			: !!park;
	};
	if (resume.event && waiting()) return refuse(EVENT_WAIT_REASON);
	const running = await findRunning(board, { id: plan.sessionId, client: 'agy' });
	if (!('gone' in running)) return refuse('unsure' in running ? `無法確認 agy 已結束，沒有接回：${running.unsure}` : '這段對話已在 Herdr 執行，沒有再接回。');
	if (resume.folder && !insideHome(resume.folder, config.trustFiles.home)) return refuse(AGY_OUTSIDE_HOME_REASON);
	let id: string;
	try {
		const claimed = openPlan(config, plan.sessionId, plan, resume);
		if ('refuse' in claimed) return { ...refuse(claimed.refuse), abandon: claimed.pending };
		id = claimed.id;
	} catch (error) {
		return { outcome: 'failed', hcomName: null, reason: `寫不進送出紀錄，沒有接回：${(error as Error).message}` };
	}
	const preflightRefused = (reason: string) => {
		settle(config, plan.sessionId, 'failed', id);
		return refuse(reason);
	};
	const choice = resume.modelChoice;
	let extraArgs = resume.extraArgs;
	let expectedModelArgs: AgyDispatchPair | undefined;
	const listed = await listAgents(config);
	if (!listed.ok) return preflightRefused(listed.reason);
	const claims = listed.agents.filter((agent) => agent.client === 'agy' && agent.sessionId === plan.sessionId);
	if (claims.length) {
		const [stale] = claims;
		if (claims.length !== 1 || !uniqueInactiveAgy(stale, listed.agents))
			return preflightRefused('HCOM 的登記仍在使用或互相矛盾，沒有接回。');
		// Remove only this inactive registration, after the native client has exited.
		const stopped = await stopAgent(config, stale.name);
		const after = await listAgents(config);
		if (!after.ok || after.agents.some((agent) => agent.client === 'agy' && agent.sessionId === plan.sessionId))
			return preflightRefused(`無法確認 HCOM 已清除這段對話的停用登記，沒有接回。${stopped.failure ?? ''}`);
		// hcom stop can update the arguments hcom will replay.
		const refreshed = await prepareAgyResume(board, plan.sessionId);
		if ('refuse' in refreshed) return preflightRefused(refreshed.refuse);
		if (refreshed.mode !== plan.mode || refreshed.skip !== plan.skip || refreshed.sandbox !== plan.sandbox || refreshed.settings !== plan.settings)
			return preflightRefused('清除停用登記後，接回的權限設定有變更，沒有啟動 agy。');
		extraArgs = [...refreshed.args, ...extraArgs.slice(plan.args.length)];
	}
	if (chose(choice)) {
		const checked = await checkAgyReplay(config, plan, extraArgs, choice);
		if ('refuse' in checked) return preflightRefused(checked.refuse);
		expectedModelArgs = checked;
	}
	const beforeDispatch = await findRunning(board, { id: plan.sessionId, client: 'agy' });
	if (!('gone' in beforeDispatch)) return preflightRefused('無法確認這段對話的 agy 已經結束，沒有接回。');
	if (agyPermissionUnconfirmed(config, plan.sessionId)) return preflightRefused(agyPermissionRecovery(plan.sessionId));

	if ((expectedModelArgs || resume.event) && waiting()) return preflightRefused(EVENT_WAIT_REASON);
	if (plansOf(config, plan.sessionId).abandoned.has(id)) return preflightRefused('已放棄這次接回，沒有啟動。');
	// The last HCOM read can finish after the guard has gone away. The remaining
	// argument and environment operations before dispatch are synchronous.
	if (plan.skip && !agyGuarded(config.agyHooksFile)) return preflightRefused(AGY_UNGUARDED_RESUME_REASON);
	if (resume.switchId && (!expectedModelArgs || !markAgyLaunch(config, plan.sessionId, id, 'dispatching', expectedModelArgs)))
		return preflightRefused('無法留下接回紀錄，沒有啟動 agy。');
	const resumed = await resumeAgent(config, { ...resume, extraArgs, client: 'agy', sessionId: plan.sessionId, prompt: '', agyChecked: true });
	if (resumed.outcome === 'failed') {
		if (chose(choice)) return { ...resumed, outcome: 'pending', unsent: true };
		const [after, list] = await Promise.all([findRunning(board, { id: plan.sessionId, client: 'agy' }), listAgents(config)]);
		if (!('gone' in after) || !list.ok)
			return { ...resumed, outcome: 'pending', unsent: true };
		const active = list.agents.filter((agent) => !inactiveAgy(agent));
		if (active.some((agent) => agent.client === 'agy' && agent.sessionId === plan.sessionId) ||
			findResumingAgent(active, 'agy', plan.sessionId, [resumed.hcomName]))
			return { ...resumed, outcome: 'pending', unsent: true };
		settle(config, plan.sessionId, 'failed', id);
		return resumed;
	}
	const failed = (reason: string): LaunchResult => ({ outcome: 'failed', hcomName: resumed.hcomName, reason });
	const hasPrompt = resume.prompt.trim() !== '';
	const deadline = Date.now() + Math.min(AGY_RESUME_CONFIRM_MS, config.launchWaitMs);
	let wrongs = 0;
	let ran = false;
	let firstHolder: AgyClient | undefined;
	let waitReason = '無法確認 agy 已準備好';
	const unsent = (reason: string): LaunchResult => ({ ...failed(`${reason}，訊息沒有送出。`), unsent: true });
	const expired = (): LaunchResult => ran
		? unsent(waitReason)
		: { outcome: 'pending', hcomName: resumed.hcomName, reason: '無法確認 agy 是否已啟動，訊息沒有送出；請到 Herdr 查看有沒有新分頁', unsent: true };
	for (;;) {
		const seen = hasPrompt ? await beforeDeadline(deadline, () => look(board, plan, true)) : await look(board, plan);
		if (!seen) return expired();
		if (hasPrompt && 'unsure' in seen && seen.occupied) return unsent(seen.unsure);
		if ('unsure' in seen) waitReason = `已接回，但無法確認它的權限模式（${seen.unsure}）`;
		if ('client' in seen) markAgyLaunch(config, plan.sessionId, id, 'seen');
		if ('client' in seen && !('wrong' in seen)) {
			ran = true;
			wrongs = 0;
			const folder = agyWorkingFolder(seen.client);
			if (resume.folder && folder !== resume.folder)
				return failed('agy 已啟動，但工作資料夾和原本不同；請到 Herdr 查看。');
			if (expectedModelArgs && !agyHasModelArgs(seen.client, expectedModelArgs))
				return { ...failed('agy 接回後的模型或思考強度與選擇不同。請到終端機確認。'), unsent: true };
			let abandoned = plansOf(config, plan.sessionId).abandoned.has(id);
			firstHolder ??= seen.client;
			const readInput = async (inputPrefix?: string): Promise<AgyInputRefusal | null> => {
				const ready = await agyAtInput(board, plan.sessionId, { expected: firstHolder, requireGuard: true, requireListening: true, inputPrefix });
				if ('refuse' in ready) return ready;
				if (waiting()) return { refuse: EVENT_WAIT_REASON };
				const state = currentAgyState(config, plan.sessionId, ready);
				if (!state) return { refuse: '讀不到新程序的權限模式', starting: true };
				if (!folder || agyWorkingFolder(ready) !== folder) return { refuse: '它的工作資料夾已變更，請查看後再試。' };
				if (resume.folder && !insideHome(folder, config.trustFiles.home)) return { refuse: AGY_OUTSIDE_HOME_REASON };
				const reason = agyLimitsRefusal(config, plan, ready, state) ??
					(expectedModelArgs && !agyHasModelArgs(ready, expectedModelArgs) ? '無法確認模型與思考強度' : null);
				return reason ? { refuse: reason } : null;
			};
			if (hasPrompt && !abandoned) {
				const readiness = await beforeDeadline(deadline, readInput);
				if (readiness === undefined) return expired();
				if (readiness) {
					if (!readiness.starting) return unsent(readiness.refuse);
					waitReason = readiness.refuse;
					const remaining = deadline - Date.now();
					if (remaining <= 0) return expired();
					await sleep(Math.min(POLL_MS, remaining));
					continue;
				}
				abandoned = plansOf(config, plan.sessionId).abandoned.has(id);
			}
			settle(config, plan.sessionId, 'checked');
			if (abandoned) return { outcome: 'started', hcomName: seen.client.name, reason: '已放棄前一次接回，沒有送出訊息。', unsent: true };
			if (hasPrompt && Date.now() >= deadline) return expired();
			if (hasPrompt && waiting()) return unsent(EVENT_WAIT_REASON);
			const input = hasPrompt ? reserveAgyInput(config, plan.sessionId, seen.client, 'message', resume.event?.id ?? resume.wakeId) : null;
			if (input && ('refuse' in input || !input.sending())) return unsent('無法留下送出紀錄');
			if (input && Date.now() >= deadline) {
				input.release();
				return expired();
			}
			if (input && resume.event && !resume.event.sending()) {
				input.release();
				return unsent(EVENT_WAIT_REASON);
			}
			const typed = hasPrompt ? await tryInject(config, seen.client.name, resume.prompt, async (prefix) => (await readInput(prefix))?.refuse ?? null) : null;
			if (typed?.unsure) input?.unknown();
			else input?.release();
			if (typed?.unsure && resume.event)
				return { outcome: 'pending', hcomName: seen.client.name, reason: typed.reason };
			if (typed && !typed.unsure) return { ...failed(`已接回，但訊息沒有送出：${typed.reason}`), unsent: true };
			resume.verifiedSwitch?.(seen.client);
			return { outcome: 'started', hcomName: seen.client.name, reason: null };
		}
		// Seen twice in a row: its first words may be from before it was ready.
		wrongs = 'wrong' in seen ? wrongs + 1 : 0;
		if ('wrong' in seen && wrongs > 1) return failed(`${seen.wrong}；${await takeBack(board, plan, seen.client.name)}`);
		ran ||= 'client' in seen || seen.runs === true;
		if (Date.now() >= deadline && !ran) {
			const reason = `無法確認 agy 是否已啟動，${resume.prompt.trim() ? '訊息沒有送出；' : ''}請到 Herdr 查看有沒有新分頁`;
			return { outcome: 'pending', hcomName: resumed.hcomName, reason, unsent: true };
		}
		if (Date.now() >= deadline) {
			const why = 'wrong' in seen ? seen.wrong : seen.unsure;
			return failed(`已接回，但無法確認它的權限模式（${why}），訊息沒有送出；請到 Herdr 分頁看過它的權限模式，再送一次。`);
		}
		await sleep(POLL_MS);
	}
}
