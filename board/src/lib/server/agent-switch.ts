// Switching the model and effort of an agent of the Herdr 分頁: only one linked to hcom, and the
// way a controller's is switched (ADR 0004 decision 2, `switch.ts`), keyed by its session ID. An
// open switch keeps the agent listed while Herdr does not list it (`agents.ts`); from there it is
// only continued or given up. Giving it up writes the sent log and runs nothing.
import { abandonAgyLaunch, agyOperation, recordAgyExit } from './agy-plan.ts';
import { EVENT_WAIT_REASON } from '../board/event-tasks.ts';
import { isLaunchClient } from '../board/launch.ts';
import {
	AGENT_HCOM_UNKNOWN_SWITCH_REASON,
	AGENT_NO_OPEN_SWITCH_REASON,
	AGENT_NO_HOOKS_SWITCH_REASON,
	AGENT_NOT_LINKED_SWITCH_REASON,
	AGENT_PAUSED_SWITCH_REASON,
	AGENT_SWITCH_OWN_PANE_REASON,
	NOT_OFFERED_REASON,
	offered,
	type AgentModelStatus,
	type ModelChoice,
	type SwitchResponse,
	type SwitchView
} from '../board/models.ts';
import type { PermissionClient } from '../board/permissions.ts';
import type { Agent } from '../board/types.ts';
import { AGENT_GONE_REASON, listedNow } from './agent-control.ts';
import type { SwitchPress } from './agy-switch-request.ts';
import type { Board } from './board.ts';
import { agyAbsent } from './held-conversation.ts';
import { stillRuns } from './untracked-stop.ts';
import { clearOrdinaryPause, readPause } from './paused.ts';
import { eventWaitRead } from './event-wait.ts';
import { isOwnPane } from './config.ts';
import { switchPlace } from './agents.ts';
import { modelLock } from './helper.ts';
import { queued } from './send.ts';
import { appendTo, readLines } from './sent-log.ts';
import { appendStep, openSwitch, switchView } from './switch-record.ts';
import { closeResume, openResume } from './resume-record.ts';
import { nativeResumeSnapshot } from './model-resume.ts';
import { nativeModelAvailable } from './native-model-switch.ts';
import { storedLaunchArgs } from './hcom.ts';
import { modelOptionsNow } from './model-config.ts';
import { completedAgySwitch, continueSwitch, finish, newEntry, peerAgySwitch, startSwitch, step, type SwitchTarget } from './switch.ts';

type Result<T> = { status: number; body: T };

/** A listed agent as a switch takes it, with where Herdr lists it kept on the switch. */
const targetOf = (agent: Agent & { id: string }): SwitchTarget => ({
	id: agent.id,
	hcomName: agent.hcomName ?? '',
	client: agent.client,
	workspace: agent.folder,
	agent: switchPlace(agent),
	onAgentTab: true
});

/** What the agent page offers for a switch: the lists, and for Codex whether its model can change.
 *  Null when the agent is not listed. Aborting `signal` ends the helper read. */
export async function agentModelStatus(board: Board, agentId: string, signal?: AbortSignal): Promise<AgentModelStatus | null> {
	const agent = (await board.current()).agents.find((candidate) => candidate.id === agentId);
	if (!agent) return null;
	const client = agent.client;
	const offer = isLaunchClient(client) ? await modelOptionsNow(board.config) : null;
	const status: AgentModelStatus = { options: offer && isLaunchClient(client) ? offer.options[client] : null, notice: offer?.notice ?? null, lock: null, lockReason: null };
	if (client === 'codex' && agent.hcom === 'linked') ({ lock: status.lock, reason: status.lockReason } = await modelLock(board.config, agentId, signal));
	Object.assign(status, await nativeResumeSnapshot(board.config, client, agentId, () => storedLaunchArgs(board.config, agentId, client),
		agent.inHerdr ? agent.herdr.pane : null));
	if (status.lock === 'fixed' && await nativeModelAvailable(board, 'codex', agent.herdr.pane)) {
		status.lock = 'free';
		status.lockReason = null;
	}
	return status;
}

/**
 * Switch the agent's model and effort, or continue its open switch. A new switch needs the agent
 * in Herdr's list as read now and linked to hcom; continuing one does not, since the switch itself
 * may have taken it out. Queued with everything else done to the same session.
 */
export function switchAgentModel(board: Board, agentId: string, choice: ModelChoice, permissionClient?: PermissionClient, press?: SwitchPress): Promise<Result<SwitchResponse>> {
	const requestedAt = board.config.now();
	return queued(agentId, async () => {
		const peer = peerAgySwitch(board, agentId);
		if (peer) return peer;
		const answer = await board.withRestartActivity(agentId, 'switch', () => attempt(board, agentId, choice, requestedAt, permissionClient, press));
		board.agentActed(agentId);
		return answer;
	});
}

/** Give up the agent's open switch as a whole, once the user confirmed it: a line in the sent log,
 *  no hcom or Herdr command. Queued, so a stop or resume of it that is running ends first. */
export function abandonAgentSwitch(board: Board, agentId: string): Promise<Result<SwitchResponse>> {
	return queued(agentId, async () => peerAgySwitch(board, agentId) ?? announced(board, agentId, abandon(board, agentId)));
}

/** Read the lists again once the switch answered, so the tab shows where it stands, and tell open
 *  pages that the agent's record grew. */
async function announced<T>(board: Board, agentId: string, result: Promise<T>): Promise<T> {
	const answer = await result;
	await board.refresh();
	board.agentActed(agentId);
	return answer;
}

async function attempt(board: Board, agentId: string, choice: ModelChoice, requestedAt: number, permissionClient?: PermissionClient, press?: SwitchPress): Promise<Result<SwitchResponse>> {
	const { config } = board;
	const listed = await listedNow(board, agentId, permissionClient);
	// Herdr's list as read now has it; a row kept from an earlier list does not count.
	const agent = 'reason' in listed ? undefined : (listed.agent as Agent & { id: string });
	const makeEntry = () => newEntry(board, agentId, agent && targetOf(agent), choice, press?.switchId);
	const busy = board.peerBusy(agentId, agent?.hcomName ?? null);
	if (busy) return finish(board, makeEntry(), { reason: busy });
	let open: SwitchView | null;
	try {
		const now = config.now();
		open = openSwitch(readLines(config.stateDir, now), agentId, now, config.launchWaitMs);
	} catch (error) {
		return finish(board, makeEntry(), { reason: `讀不到送出紀錄，沒有切換：${(error as Error).message}` });
	}
	if (permissionClient && (!agent || (open && open.client !== permissionClient))) {
		return finish(board, makeEntry(), { reason: '無法確認所選 Agent，沒有切換權限。' });
	}
	if (open) {
		// Where Herdr lists it now, or where the switch kept it while Herdr does not.
		const target: SwitchTarget | null = open.client === 'agy'
			? { id: agentId, hcomName: open.hcomName, client: open.client, workspace: open.agyRun?.folder ?? open.agent?.folder ?? '', agent: open.agent, onAgentTab: true }
			: agent
			? targetOf(agent)
			: open.agent
				? { id: agentId, hcomName: open.hcomName, client: open.client, workspace: open.agent.folder, agent: open.agent, onAgentTab: true }
				: null;
		const refused = (reason: string) => ({ status: 409, body: { ok: false, reason, entry: open, abandon: null, logError: null } });
		if (!target) return refused(AGENT_GONE_REASON);
		if (!isLaunchClient(target.client) || !offered((await modelOptionsNow(config)).options[target.client], choice, target.client)) return refused(NOT_OFFERED_REASON);
		try { press?.bind(open.id); } catch { return refused('寫不進送出紀錄，沒有繼續切換。'); }
		return continueSwitch(board, target, open, choice);
	}

	const duplicate = !press && completedAgySwitch(board, agentId, choice, requestedAt);
	if (duplicate) return duplicate;
	const entry = makeEntry();
	const refused = (reason: string) => finish(board, entry, { reason });
	if (await eventWaitRead(board, agentId)) return refused(EVENT_WAIT_REASON);
	if (!agent) return refused('reason' in listed ? listed.reason : AGENT_GONE_REASON);
	if (agent.hcom === 'unknown') return refused(AGENT_HCOM_UNKNOWN_SWITCH_REASON);
	if (agent.hcom === 'none') return refused(AGENT_NOT_LINKED_SWITCH_REASON);
	if (agent.hcom === 'paused') return refused(agent.noHooks ? AGENT_NO_HOOKS_SWITCH_REASON : AGENT_PAUSED_SWITCH_REASON);
	// Stopping closes its pane; never the one the board itself runs in (hcom's is checked before the stop).
	if (isOwnPane(config, agent.herdr.pane)) return refused(AGENT_SWITCH_OWN_PANE_REASON);
	const client = agent.client;
	if (!isLaunchClient(client)) return refused(`看板不會切換 ${client || '這個 client'} 的模型與思考強度。`);
	if (!offered((await modelOptionsNow(config)).options[client], choice, client)) return refused(NOT_OFFERED_REASON);
	return startSwitch(board, targetOf(agent), entry, requestedAt, !!press);
}

async function abandon(board: Board, agentId: string): Promise<Result<SwitchResponse>> {
	const { stateDir, launchWaitMs } = board.config;
	const now = board.config.now();
	const fail = (status: number, reason: string, logError: string | null, entry: SwitchView | null = null) => ({
		status,
		body: { ok: false, reason, entry, abandon: null, logError }
	});
	let open: SwitchView | null;
	try {
		open = openSwitch(readLines(stateDir, now), agentId, now, launchWaitMs);
	} catch (error) {
		return fail(500, '讀不到送出紀錄，沒有放棄。', (error as Error).message);
	}
	if (!open) return fail(409, AGENT_NO_OPEN_SWITCH_REASON, null);
	try {
		// Its resume first: one left open would hold up the next wake or switch of the session. A
		// failure after it leaves the switch open as `resume-failed`, to give up again.
		const resume = openResume(readLines(stateDir, now), agentId, now, launchWaitMs, open.client === 'agy' ? open.client : undefined);
		if (open.client === 'agy') {
			const operation = agyOperation(board.config, agentId, { switchId: open.id });
			if (operation?.active) return fail(409, operation.refuse, null, open);
			const attempt = operation?.pending ?? operation?.wake;
			if (attempt && !abandonAgyLaunch(board.config, agentId, attempt, open.id))
				return fail(409, operation!.refuse, null, open);
			const old = open.agyRun;
			if (old && !stillRuns(old) && agyAbsent(board.config, agentId)) {
				recordAgyExit(board.config, agentId, old.name, old.folder);
				const pause = readPause(board.config.pausedDir, agentId);
				if (pause?.client === 'agy' && pause.agy_process?.pid === old.pid && pause.agy_process.ticks === old.ticks)
					clearOrdinaryPause(board.config.pausedDir, agentId, pause);
			}
		}
		if (resume?.switchId === open.id) closeResume(appendTo(stateDir), resume.id, 'abandoned', now);
		appendStep(appendTo(stateDir), open.id, { state: 'abandoned' }, now);
	} catch (error) {
		return fail(500, '寫不進送出紀錄，沒有放棄。', (error as Error).message, open);
	}
	return { status: 200, body: { ok: true, reason: null, entry: switchView(readLines(stateDir, now), open.id, now, launchWaitMs), abandon: null, logError: null } };
}
