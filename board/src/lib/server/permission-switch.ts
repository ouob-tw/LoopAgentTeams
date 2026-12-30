// Switching the permission mode of an agent of the Herdr 分頁 (see `../board/permissions.ts`).
// Claude: its pane scrolled to the bottom, then Shift+Tab pressed there through Herdr, its screen
// read after each press; logged as an agent action, queued like a send. Bypass permissions that a
// session cannot reach (turned off at its start, or a whole round went by without it) is had by a
// restart instead, at once (the user chose that): a model switch that resumes the conversation with
// what turns it on, or for a session without hcom hooks the board's restart (`relink.ts`). Codex: a
// model switch that carries the mode (`agent-switch.ts`), which resumes the same conversation in a
// fresh launch.
import type { PermissionSwitch } from '../board/agent-actions.ts';
import type { SwitchResponse } from '../board/models.ts';
import {
	AGY_MODE_LABEL,
	AGY_MODES,
	AGY_OFFERED_MODES,
	AGY_SKIP,
	AGY_SKIP_LABEL,
	AGY_SKIP_RESTART_NOTE,
	AGY_SKIP_UNGUARDED_REASON,
	AGY_SKIP_UNLINKED_REASON,
	AGY_TERMINAL_WAIT,
	AGY_TERMINAL_UNKNOWN,
	CLAUDE_MODE_LABEL,
	CLAUDE_MODES,
	CODEX_MODE_LABEL,
	CODEX_MODES,
	codexMode,
	BYPASS_TURNED_OFF_REASON,
	cycleTo,
	leftOutReason,
	notOfferedReason,
	readClaudeScreen,
	BYPASS_RESTART_NOTE,
	type AgyMode,
	type PermissionClient,
	type ClaudeMode,
	type ClaudeScreenMode,
	type CodexMode,
	type PermissionStatus,
	type ScreenRead
} from '../board/permissions.ts';
import type { Agent, KnownAgent } from '../board/types.ts';
import { AGENT_GONE_REASON, attempt } from './agent-control.ts';
import { agyPermissionUnconfirmed, agyPressResult, reconcileAgyPress, reserveAgyInput } from './agy-input.ts';
import { agyAtInput, agyPermissionRecovery, agyStateForRun, currentAgyState, findAgy, recoverAgyPermission } from './agy-resume.ts';
import { agyOperation } from './agy-plan.ts';
import { relinkAgent } from './relink.ts';
import { switchAgentModel } from './agent-switch.ts';
import type { Board } from './board.ts';
import { isOwnPane } from './config.ts';
import { readLaunchArgs, readTranscript } from './helper.ts';
import { agyGuarded } from './agy-guard.ts';
import { bypassTurnedOff } from './permission.ts';
import { agentCommand, agyTerminalInPane, readScreen, scrollToBottom, type ScreenSource } from './herdr.ts';
import { queued } from './send.ts';
import { reserveTerminalInput } from './peer-records.ts';
import { readLines } from './sent-log.ts';
import { readAgentActions } from './sent-views.ts';

/** How long, and how often, the screen is read for a press to show. */
const SHOW_WAIT_MS = 2_000;
const SHOW_POLL_MS = 150;

const OWN_PANE_REASON = '這個 Agent 所在的 Herdr 窗格就是看板自己所在的窗格，看板不替它切換權限。';
const BLOCKED_REASON = 'Herdr 說這個 Agent 正停在確認畫面，沒有按鍵。';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The screen of this pane read now. */
async function screenOf(board: Board, pane: string, source: ScreenSource = 'visible'): Promise<ScreenRead> {
	const read = await readScreen(board.config, pane, source);
	return 'reason' in read ? { mode: null, reason: `${read.reason}，沒有按鍵` } : readClaudeScreen(read.text);
}

/** The screen once a press has shown: read until its mode is not `previous`, or the wait is over. */
async function shown(board: Board, pane: string, previous: ClaudeScreenMode): Promise<ScreenRead> {
	const deadline = Date.now() + SHOW_WAIT_MS;
	for (;;) {
		const read = await screenOf(board, pane);
		if ((read.mode !== null && read.mode !== previous) || Date.now() >= deadline) return read;
		await sleep(SHOW_POLL_MS);
	}
}

/** The modes the latest whole round of this session left out, but for those its screen has shown
 *  since (a resume can bring one back) and the one it shows now. */
function leftOut(board: Board, agentId: string, now: string | null): Set<string> {
	let actions;
	try {
		actions = readAgentActions(readLines(board.config.stateDir, board.config.now()), agentId);
	} catch {
		return new Set();
	}
	const at = actions.findIndex((action) => action.permission?.outcome === 'back');
	if (at < 0) return new Set();
	const shownSince = new Set([now, ...actions.slice(0, at).flatMap((action) => action.permission?.seen ?? [])]);
	return new Set(CLAUDE_MODES.filter((mode) => !actions[at].permission!.seen.includes(mode) && !shownSince.has(mode)));
}

/** Whether the arguments hcom started this session with turn bypass permissions off; false when
 *  they cannot be read (a whole round then tells). */
async function bypassOff(board: Board, agentId: string): Promise<boolean> {
	const read = await readLaunchArgs(board.config, agentId);
	return read.ok && bypassTurnedOff(read.args);
}

/** What the agent page offers for a permission switch now; null when the agent is not listed. */
export async function agentPermissionStatus(board: Board, agentId: string, client?: PermissionClient): Promise<PermissionStatus | null> {
	const matches = (await board.current()).agents.filter((candidate) => candidate.id === agentId && (!client || candidate.client === client));
	const agent = matches.length === 1 ? matches[0] : null;
	if (!agent) return null;
	const blocked = agent.inHerdr && isOwnPane(board.config, agent.herdr.pane) ? OWN_PANE_REASON : null;
	if (agent.client === 'claude') {
		// Its bottom: the page reads this whenever it opens, which must not move a pane being read.
		const screen = agent.inHerdr ? await screenOf(board, agent.herdr.pane, 'detection') : { mode: null, reason: AGENT_GONE_REASON };
		const missing = leftOut(board, agentId, screen.mode);
		const off = agent.hcom === 'linked' && (await bypassOff(board, agentId));
		const restart = restartable(agent) && (off || missing.has('bypassPermissions'));
		return {
			client: 'claude',
			current: screen.mode,
			reason: screen.mode === null ? screen.reason : null,
			blocked,
			modes: CLAUDE_MODES.map((mode) => ({
				id: mode,
				label: CLAUDE_MODE_LABEL[mode],
				...(mode === 'bypassPermissions' && restart
					? { reason: null, restart: BYPASS_RESTART_NOTE }
					: { reason: off && mode === 'bypassPermissions' ? BYPASS_TURNED_OFF_REASON : missing.has(mode) ? leftOutReason(mode) : null })
			}))
		};
	}
	if (agent.client === 'codex') {
		const read = await readTranscript(board.config, 'codex', agentId);
		const permission = read.ok ? read.page.usage?.permission : null;
		return {
			client: 'codex',
			current: permission && 'approval' in permission ? codexMode(permission) : null,
			reason: read.ok ? null : '讀不到它的對話紀錄，不知道目前的權限',
			blocked,
			modes: CODEX_MODES.map((mode) => ({ id: mode, label: CODEX_MODE_LABEL[mode], reason: null }))
		};
	}
	if (agent.client === 'agy') {
		const run = agent.inHerdr ? await findAgy(board, agentId, true) : null;
		const found = run && 'pane' in run && run.pane === agent.herdr.pane ? run : null;
		const terminal = found ? await agyTerminalInPane(board.config, found.pane) : 'unknown';
		const state = found && agyStateForRun(board.config, agentId, found);
		const unconfirmed = agyPermissionUnconfirmed(board.config, agentId);
		const reason = !state || state.mode === null ? '無法判斷權限模式，請到終端機查看。' :
			state.skip === null ? '無法判斷是否跳過確認，請到終端機查看。' : null;
		return {
			client: 'agy', current: state && !unconfirmed ? state.mode : null, skip: state ? state.skip : null, terminal,
			reason: unconfirmed ? null : reason,
			...(unconfirmed && { lastSwitch: state && state.mode
				? `上次讀到「${AGY_MODE_LABEL[state.mode]}」，尚未確認。請到終端機查看。`
				: '權限模式未確認，請到終端機查看。' }),
			blocked: blocked ?? (terminal === 'waiting' ? AGY_TERMINAL_WAIT : terminal === 'unknown' ? AGY_TERMINAL_UNKNOWN : null),
			modes: [
				...AGY_OFFERED_MODES.map((id) => ({ id, label: AGY_MODE_LABEL[id], reason: null })),
				// Always listed, so one that skips already shows it. Nothing turns it off again: hcom repeats the flag on every resume.
				...(state && state.skip !== null ? [{ id: AGY_SKIP, label: AGY_SKIP_LABEL, ...(state.skip ? { reason: null } : skipOffer(board, agent)) }] : [])
			]
		};
	}
	return { client: null, current: null, reason: `看板不會切換 ${agent.client || '這個 client'} 的權限模式`, blocked: null, modes: [] };
}

/** Why this agy cannot be restarted with its approvals off, or that a pick restarts it. */
function skipOffer(board: Board, agent: Agent): { reason: string | null; restart?: string } {
	if (!agyGuarded(board.config.agyHooksFile)) return { reason: AGY_SKIP_UNGUARDED_REASON };
	return agent.hcom === 'linked' ? { reason: null, restart: AGY_SKIP_RESTART_NOTE } : { reason: AGY_SKIP_UNLINKED_REASON };
}

/** Restart an agy with its approvals off: a model switch that carries it, so the same checks of its
 *  input, process and limits hold, and one cut short is continued or given up like any switch. */
export function skipAgyApprovals(board: Board, agentId: string): Promise<{ status: number; body: SwitchResponse }> {
	return switchAgentModel(board, agentId, { model: null, effort: null, permission: AGY_SKIP }, 'agy');
}

/** Whether a restart can bring this agent back in bypass permissions: one linked to hcom by a model
 *  switch, one without hcom hooks by the board's restart. */
const restartable = (agent: Agent) => agent.client === 'claude' && agent.inHerdr && (agent.hcom === 'linked' || agent.noHooks);

/** Restart a Claude agent into bypass permissions (see the top of this file). */
function restartIntoBypass(board: Board, agent: KnownAgent) {
	return agent.hcom === 'linked' ? switchAgentModel(board, agent.id, { model: null, effort: null, permission: 'bypassPermissions' }, 'claude') : relinkAgent(board, agent.id, 'claude');
}

/** Pick a Claude mode: Shift+Tab, but bypass permissions that it cannot reach by a restart, when
 *  its launch settings tell that before or the presses find it (see the top of this file). */
export async function pickClaudePermission(board: Board, agentId: string, target: ClaudeMode, client?: 'claude') {
	if (target !== 'bypassPermissions') return switchClaudePermission(board, agentId, target, client);
	const agent = (await board.current()).agents.find((candidate) => candidate.id === agentId && (!client || candidate.client === client));
	const known = agent?.id && restartable(agent) ? { ...agent, id: agent.id } : null;
	// Known for sure only from the launch settings; a round that left it out may be from before a
	// restart that added it, so a round is pressed again first.
	if (known && known.hcom === 'linked' && (await bypassOff(board, agentId))) return restartIntoBypass(board, known);
	const pressed = await switchClaudePermission(board, agentId, target, client);
	if (known && !pressed.body.ok && pressed.body.reason === notOfferedReason(target)) return restartIntoBypass(board, known);
	return pressed;
}

/** Switch a Claude agent's mode with Shift+Tab (see the top of this file). */
export function switchClaudePermission(board: Board, agentId: string, target: ClaudeMode, client?: 'claude') {
	return queued(agentId, () =>
		attempt(board, agentId, 'permission', CLAUDE_MODE_LABEL[target], async (agent) => {
			const record = (fields: Partial<PermissionSwitch>): PermissionSwitch => ({ from: null, to: target, mode: null, presses: 0, seen: [], outcome: 'refused', ...fields });
			const refuse = (reason: string, fields: Partial<PermissionSwitch> = {}) => ({ route: null, reason, permission: record(fields) });
			if (agent.client !== 'claude') return refuse(`這個 Agent 是 ${agent.client || '不明的 client'}，不是 Claude，沒有按鍵。`);
			const pane = agent.herdr.pane;
			if (isOwnPane(board.config, pane)) return refuse(OWN_PANE_REASON);
			if (agent.status === 'blocked') return refuse(BLOCKED_REASON);
			if (target === 'bypassPermissions' && agent.hcom === 'linked' && (await bypassOff(board, agentId))) return refuse(BYPASS_TURNED_OFF_REASON);
			const claim = reserveTerminalInput(board.config, agentId, agent.client);
			if ('reason' in claim) return refuse(claim.reason);
			try {
				// Not scrolled, the screen may be scrollback, and an old input box there would read as the mode now.
				const scrollFailure = await scrollToBottom(board.config, pane);
				if (scrollFailure) return refuse(`${scrollFailure}，沒有按鍵`);
				const start = await screenOf(board, pane);
				if (start.mode === null) return refuse(start.reason);
				if (start.mode === target) return { route: 'herdr', reason: null, permission: record({ from: start.mode, mode: start.mode, seen: [start.mode], outcome: 'already' }) };
				const press = async () => {
					const act = await agentCommand(board.config, ['send-keys', pane, 'shift+tab']);
					if (act.ok) return null;
					return act.timedOut ? `Herdr 的按鍵指令${act.reason}，不確定有沒有按下去` : `Herdr 沒有送出 Shift+Tab：${act.reason}`;
				};
				const result = await cycleTo(start.mode, target, press, (previous) => shown(board, pane, previous));
				const permission = record({ from: start.mode, mode: result.mode, presses: result.presses, seen: result.seen, outcome: result.outcome });
				const reason = result.outcome === 'reached' ? null : result.outcome === 'back' ? notOfferedReason(target) : result.reason;
				return { route: 'herdr', reason, permission };
			} finally { claim.release(); }
		}, undefined, client)
	);
}

/** Switch a Codex agent's mode: a model switch that carries it. */
export function switchCodexPermission(board: Board, agentId: string, mode: CodexMode, client?: 'codex'): Promise<{ status: number; body: SwitchResponse }> {
	return switchAgentModel(board, agentId, { model: null, effort: null, permission: mode }, client);
}

const AGY_SWITCH_MS = 20_000;
const AGY_UNREAD = '無法讀取 agy 的權限紀錄，請到終端機查看。';

/** One agy input claim covers the whole cycle on both boards. Each key is confirmed by the recorder. */
export function switchAgyPermission(board: Board, sessionId: string, target: AgyMode, signal?: AbortSignal) {
	const deadline = Date.now() + AGY_SWITCH_MS;
	const { config } = board;
	const timedOut = () => Date.now() >= deadline || signal?.aborted;
	return queued(sessionId, () => attempt(board, sessionId, 'permission', AGY_MODE_LABEL[target], async (agent) => {
		let mode: AgyMode | null = null;
		const seen: AgyMode[] = [];
		let presses = 0;
		const result = (reason: string | null, outcome: PermissionSwitch['outcome']) => ({
			route: presses || !reason ? 'herdr' as const : null, reason,
			permission: { from: seen[0] ?? null, to: target, mode, presses, seen, outcome }
		});
		const stop = (reason: string) => result(reason, presses ? 'stopped' : 'refused');
		if (timedOut()) return stop('等待切換逾時，請重新選擇。');
		if (isOwnPane(config, agent.herdr.pane)) return stop(OWN_PANE_REASON);
		const run = await findAgy(board, sessionId, true);
		if (!('pane' in run)) return stop('unsure' in run ? run.unsure : AGENT_GONE_REASON);
		if (run.pane !== agent.herdr.pane || isOwnPane(config, run.pane)) return stop('agy 的窗格已變更，請重新選擇。');
		const read = () => currentAgyState(config, sessionId, run);
		const settled = await reconcileAgyPress(config, sessionId, run, read);
		if (settled === 'expected') return stop('已確認上次按鍵的結果，請重新選擇要切換的模式。');
		if (settled === 'unexpected') return stop('上次按鍵切到了其他模式，請重新選擇。');
		if (settled === 'pending' || !(await recoverAgyPermission(config, sessionId, run))) return stop(agyPermissionRecovery(sessionId));
		const state = read();
		if (!state || timedOut()) return stop(AGY_UNREAD);
		mode = state.mode;
		seen.push(mode);
		const claim = reserveAgyInput(config, sessionId, run, 'permission');
		if ('refuse' in claim) return stop(claim.refuse);
		let unconfirmed = false;
		try {
			if (mode === target) return result(null, 'already');
			while (mode !== target) {
				const next: AgyMode = AGY_MODES[(AGY_MODES.indexOf(mode) + 1) % AGY_MODES.length];
				const before = currentAgyState(config, sessionId, run);
				if (!before || before.mode !== mode || before.skip !== state.skip) return stop(AGY_UNREAD);
				if (timedOut()) return stop('等待切換逾時，請重新選擇。');
				const ready = await agyAtInput(board, sessionId, { expected: run, permissionPress: true, requireGuard: true });
				if ('refuse' in ready) return stop(`${ready.refuse}，已停止切換。`);
				const remaining = deadline - Date.now();
				if (remaining <= 0 || signal?.aborted) return stop('等待切換逾時，請重新選擇。');
				const latest = currentAgyState(config, sessionId, run);
				if (!latest || latest.mode !== mode || latest.skip !== state.skip || latest.at < before.at) return stop(AGY_UNREAD);
				const blocked = agyOperation(config, sessionId);
				if (blocked) return stop(blocked.refuse);
				const expected = { mode: next, skip: state.skip, at: Date.now() };
				if (!claim.sending(expected)) return stop('無法寫入按鍵紀錄，請檢查看板的紀錄目錄。');
				unconfirmed = true;
				presses++;
				const act = await agentCommand({ ...config, herdrTimeoutMs: Math.min(config.herdrTimeoutMs, remaining) }, ['send-keys', run.pane, 'shift+tab']);
				if (!act.ok) {
					unconfirmed = act.code !== 'agent_blocked';
					return stop(unconfirmed ? '無法確認 Shift+Tab 是否送達，請到終端機查看。' : AGY_TERMINAL_WAIT);
				}
				const until = Math.min(deadline, Date.now() + SHOW_WAIT_MS);
				let previous: ReturnType<typeof read> = null;
				for (;;) {
					const observed = read();
					if (!observed || observed.skip !== state.skip || observed.at < latest.at) {
						mode = null;
						return stop(AGY_UNREAD);
					}
					const outcome = agyPressResult(expected, observed, previous ?? undefined);
					if (outcome) {
						mode = observed.mode;
						seen.push(mode);
						if (!claim.confirmed()) return stop('已讀到新模式，但無法更新按鍵紀錄，請到終端機查看。');
						unconfirmed = false;
						if (outcome === 'unexpected') return stop(`切換後讀到「${AGY_MODE_LABEL[mode]}」，請重新選擇要切換的模式。`);
						break;
					}
					previous = observed;
					if (Date.now() >= until) return stop('無法確認切換結果，請到終端機確認目前的模式。');
					await sleep(Math.min(SHOW_POLL_MS, until - Date.now()));
				}
			}
			return result(null, 'reached');
		} catch {
			return stop('無法確認切換結果，請到終端機查看。');
		} finally {
			if (unconfirmed) claim.unknown();
			else claim.release();
		}
	}, undefined, 'agy'));
}
