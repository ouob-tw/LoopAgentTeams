// Switching a controller's model and effort from its information page. Claude and Codex are
// switched the same way: only while hcom shows the client `listening`, the board stops it and
// resumes the same conversation with the new settings as client arguments (Claude `--model` and
// `--effort`, Codex `-c` overrides). Nothing is typed into the conversation: Claude's `/model` and
// `/effort` would also save the choice as the user's default for new sessions. A switch is in the
// sent log before the stop runs and stays open until the resumed session shows up in hcom's agent
// list and Herdr runs it; 「繼續切換」 checks where an open one got to and goes on from there.
// Switches share the per-controller queue of messages and wakes. Agents of the Herdr 分頁
// linked to hcom are switched the same way, keyed by their session ID like a controller
// (`agent-switch.ts`).
//
// A client that has had no turn yet has no saved conversation, and resuming it would only exit.
// It is started afresh instead (`relaunch`): with the arguments hcom started it with and the new
// settings, in its folder and workspace, its new tab named and placed like the old one. It comes
// back under a new HCOM name and session ID; nothing was in the old conversation to lose. That
// flow is in `relaunch.ts`.
//
// A controller closed for its event task is neither switched nor has an open switch continued
// (`event-wait.ts`). One with a 事件等待 record that still runs is switched as any other: its own
// stop does not make it one closed for its task, so the switch goes on to its resume.
import { randomUUID } from 'node:crypto';
import { EVENT_WAIT_REASON } from '../board/event-tasks.ts';
import { isLaunchClient, type LaunchClient } from '../board/launch.ts';
import { UNKNOWN_CONTROLLER_REASON } from '../board/messages.ts';
import {
	AGY_ALREADY_SET_TEXT,
	AGENT_BUSY_REASON,
	AGENT_FIXED_MODEL_REASON,
	AGENT_NOT_RUNNING_REASON,
	BUSY_REASON,
	chose,
	FIXED_MODEL_REASON,
	fixedModel,
	carriesEffort,
	modelArgs,
	switchResumeChoice,
	NO_CHOICE,
	NOT_OFFERED_REASON,
	NOT_RUNNING_REASON,
	OWN_PANE_REASON,
	offered,
	type ModelChoice,
	type ModelStatus,
	type SentSwitch,
	type SwitchAgent,
	type SwitchRequest,
	type SwitchResponse,
	type SwitchState,
	type SwitchView
} from '../board/models.ts';
import { addHcomDir, codexMode, withoutPermissionFlags } from '../board/permissions.ts';
import type { Controller } from '../board/types.ts';
import { WAKE_UNKNOWN_REASON, type SentWake } from '../board/wake.ts';
import { checkAgyChoice, reconcileAgyOperation } from './agy-resume.ts';
import { plansOf, retireUndispatchedSwitchResume } from './agy-plan.ts';
import { relinkAgy, type AgySwitchRestart } from './relink.ts';
import type { SwitchPress } from './agy-switch-request.ts';
import type { Board } from './board.ts';
import { eventWaitNow } from './event-wait.ts';
import { isOwnPane } from './config.ts';
import { nativeResumeSnapshot, pairForSwitch, pairForPermissionRelaunch, nativePairArgs, recordedModelChoice } from './model-resume.ts';
import { nativeModelAvailable, switchNative } from './native-model-switch.ts';
import { nativeComposerEmpty } from './native-model-screen.ts';
import type { ExternalResult } from './external.ts';
import { modelLock, readCurrent, readLaunchArgs, readTranscript } from './helper.ts';
import { findAgent, hasHoldTerminal, holdTerminal, inactiveAgy, killAgent, listAgents, storedLaunchArgs, type HcomAgent } from './hcom.ts';
import { bypassArgs } from './permission.ts';
import { closePane, listHerdrAgents, paneExists, paneTab, splitPane } from './herdr.ts';
import { readInputScreen } from './client-exit.ts';
import { switchPlace } from './agents.ts';
import { queued } from './send.ts';
import { appendSent, appendTo, readLines } from './sent-log.ts';
import { appendStep, appendSwitch, openSwitch, readSwitches, SWITCH, switchView, type SwitchStep } from './switch-record.ts';
import { appendWake, WAKE } from './wake-record.ts';
import { relaunchSwitch } from './relaunch.ts';
import { ownLaunchArgs } from './running-args.ts';
import {
	closeOpened,
	endedByNow,
	endUntracked,
	findUntracked,
	noTrackedPid,
	notListening,
	pidLook,
	RETRY,
	saysNoTrackedPid,
	tell,
	UNSURE_PLACE,
	type Act,
	type UntrackedClient
} from './untracked-stop.ts';
import { modelOptionsNow } from './model-config.ts';
import { check, findController, resume } from './wake.ts';

export type Result<T> = { status: number; body: T };

/**
 * Whose model is switched, by session ID: a controller from its information page, or an agent from
 * the Herdr 分頁 (`onAgentTab`), which names it 「Agent」 and resumes it in the Herdr workspace
 * kept for it. `workspace` is the folder whose Herdr workspace a resume goes to otherwise. `agent`
 * is where Herdr listed it when the switch was asked for, kept with the switch so the Herdr 分頁
 * lists it while the switch is open, wherever it was asked for.
 */
export type SwitchTarget = Pick<Controller, 'id' | 'hcomName' | 'client' | 'workspace'> & { agent?: SwitchAgent; onAgentTab?: boolean };

/** How the refusals name the target. */
const noun = (target: SwitchTarget) => (target.onAgentTab ? 'Agent' : '主控');
const busyReason = (target: SwitchTarget) => (target.onAgentTab ? AGENT_BUSY_REASON : BUSY_REASON);
const notRunningReason = (target: SwitchTarget) => (target.onAgentTab ? AGENT_NOT_RUNNING_REASON : NOT_RUNNING_REASON);
const fixedModelReason = (target: SwitchTarget) => (target.onAgentTab ? AGENT_FIXED_MODEL_REASON : FIXED_MODEL_REASON);

/** How many times, and how far apart, the board looks for a stopped client to be gone. */
const STOP_CHECKS = 5;
const STOP_CHECK_MS = 400;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the information page needs before offering a switch: the lists, whether the client runs,
 *  and for Codex whether its model can change. Aborting `signal` ends the helper read. */
export async function modelStatus(board: Board, controller: Controller, signal?: AbortSignal): Promise<ModelStatus> {
	const client = controller.client;
	const status: ModelStatus = {
		client,
		options: null,
		notice: null,
		running: null,
		status: null,
		reason: null,
		lock: null,
		lockReason: null
	};
	const [offer, list, lock] = await Promise.all([
		isLaunchClient(client) ? modelOptionsNow(board.config) : null,
		listAgents(board.config),
		client === 'codex' ? modelLock(board.config, controller.id, signal) : Promise.resolve(null)
	]);
	const pane = list.ok ? list.agents.find((candidate) => candidate.sessionId === controller.id)?.pane ?? null : null;
	Object.assign(status, await nativeResumeSnapshot(board.config, client, controller.id,
		() => storedLaunchArgs(board.config, controller.id, client), pane));
	if (offer && isLaunchClient(client)) {
		status.options = offer.options[client];
		status.notice = offer.notice;
	}
	if (list.ok) {
		const agent = client === 'agy'
			? findAgent(list.agents.filter((candidate) => !inactiveAgy(candidate)), client, controller.id, [controller.hcomName])
			: list.agents.find((candidate) => candidate.sessionId === controller.id);
		status.running = agent !== undefined;
		status.status = agent?.status ?? null;
	} else status.reason = list.reason;
	if (lock) {
		status.lock = lock.lock;
		status.lockReason = lock.reason;
		if (lock.lock === 'fixed' && (status.running ? await nativeModelAvailable(board, 'codex', pane) :
			recordedModelChoice(board.config, 'codex', controller.id)?.nativeSwitch)) {
			status.lock = 'free';
			status.lockReason = null;
		}
	}
	return status;
}

export function peerAgySwitch(board: Board, sessionId: string): Result<SwitchResponse> | null {
	const { config } = board;
	const open = openSwitch(board.peerLog.lines(), sessionId, config.now(), config.launchWaitMs);
	return open?.client === 'agy'
		? answer(open, { reason: '請回到開始這次切換的看板，再按「繼續切換」或「放棄切換」。' }, null)
		: null;
}

export function switchModel(board: Board, request: SwitchRequest, press?: SwitchPress): Promise<Result<SwitchResponse>> {
	const requestedAt = board.config.now();
	return queued(request.controllerId, () => board.withRestartActivity(request.controllerId, 'switch', () => attempt(board, request, requestedAt, press)));
}

/** What one step of a switch came to: the response's failure, if any, and an abandon offer. */
interface Outcome {
	reason: string | null;
	abandon?: string | null;
	status?: number;
}

async function attempt(board: Board, request: SwitchRequest, requestedAt: number, press?: SwitchPress): Promise<Result<SwitchResponse>> {
	const peer = peerAgySwitch(board, request.controllerId);
	if (peer) return peer;
	const config = board.config;
	const found = await findController(board, request.controllerId);
	// Where Herdr lists it, kept with the switch for the Herdr 分頁.
	const row = found && (await (found.client === 'agy' ? board.refresh() : board.current())).agents.find((agent) =>
		agent.id === found.id && agent.client === found.client && agent.inHerdr
	);
	const controller: SwitchTarget | undefined = found && (row ? { ...found, agent: switchPlace(row) } : found);
	const choice: ModelChoice = { model: request.model, effort: request.effort };
	const entry = newEntry(board, request.controllerId, controller, choice, press?.switchId);
	const refused = (reason: string) => finish(board, entry, { reason });

	if (!controller) return refused(UNKNOWN_CONTROLLER_REASON);
	const busy = board.peerBusy(controller.id, controller.hcomName);
	if (busy) return refused(busy);
	let open: SwitchView | null;
	try {
		const now = config.now();
		open = openSwitch(readLines(config.stateDir, now), controller.id, now, config.launchWaitMs);
	} catch (error) {
		return refused(`讀不到送出紀錄，沒有切換：${(error as Error).message}`);
	}
	const client = open?.client === 'agy' ? open.client : controller.client;
	if (!isLaunchClient(client)) return refused(`看板不會切換 ${client || '這個 client'} 的模型與思考強度。`);
	if (!offered((await modelOptionsNow(config)).options[client], choice)) return refused(NOT_OFFERED_REASON);
	if (open) {
		try { press?.bind(open.id); } catch { return refused('寫不進送出紀錄，沒有繼續切換。'); }
		return continueSwitch(board, controller, open, choice);
	}
	if (!press && client === 'agy' && !chose(choice)) {
		const done = completedAgySwitch(board, controller.id, choice, requestedAt);
		if (done) return done;
	}
	return startSwitch(board, controller, entry, requestedAt, !!press);
}

export function newEntry(board: Board, controllerId: string, controller: SwitchTarget | undefined, choice: ModelChoice, id: string = randomUUID()): SentSwitch {
	return {
		id,
		kind: SWITCH,
		time: new Date(board.config.now()).toISOString(),
		controllerId,
		hcomName: controller?.hcomName ?? '',
		client: controller?.client ?? '',
		from: null,
		to: choice,
		route: null,
		state: 'refused',
		error: null,
		pane: null,
		...(controller?.agent && { agent: controller.agent })
	};
}

const UNLISTED_MODEL_TEXT = '終端機選單沒有這個模型，沒有在原地切換，改用重開接回。';

/** Start a switch for a listening client, using its native session-only control when supported. */
export async function startSwitch(board: Board, controller: SwitchTarget, entry: SentSwitch, requestedAt = board.config.now(), explicitPress = false): Promise<Result<SwitchResponse>> {
	const refused = (reason: string) => finish(board, entry, { reason });
	if (!chose(entry.to)) return refused('沒有選要改的模型或思考強度。');
	if (await eventWaitNow(board, controller.id)) return refused(EVENT_WAIT_REASON);
	if (controller.client === 'agy') {
		const duplicate = !explicitPress && completedAgySwitch(board, controller.id, entry.to, requestedAt);
		if (duplicate) return duplicate;
		entry.from = await readCurrent(board.config, 'agy', controller.id);

		return switchAgy(board, controller, entry);
	}
	const list = await listAgents(board.config);
	if (!list.ok) return refused(`${WAKE_UNKNOWN_REASON}：${list.reason}`);
	const agent = list.agents.find((candidate) => candidate.sessionId === controller.id);
	if (!agent) return refused(notRunningReason(controller));
	// One hcom's record has no PID for is told what its state needs, as its own checks would.
	if (agent.status !== 'listening') return refused((await pidLook(board, controller.id, agent)) === 'none' ? notListening(agent.status, FIRST_ACT) : busyReason(controller));
	const record = await readTranscript(board.config, controller.client, controller.id);
	if (entry.to.permission && controller.client === 'codex') return permissionSwitch(board, controller, entry, agent, record);
	if (entry.to.permission) {
		// Claude's bypass permissions: resumed like a model switch, with what turns it on (`resume`).
		if (!record.ok) {
			return refused(
				record.missing ? `${noun(controller)}還沒有對話紀錄，沒有可接回的對話，沒有重新啟動；等它做完一回合再選。` : `讀不到${noun(controller)}的對話紀錄，沒有重新啟動：${record.reason}`
			);
		}
		// What hcom could repeat: its last stop's arguments and the running client's own, which the
		// stop records; read again for the resume (`bypassResumeArgs`), as `relink.ts` does.
		const stored = await storedLaunchArgs(board.config, controller.id);
		const own = await readLaunchArgs(board.config, controller.id);
		if (stored === null || !own.ok) return refused('讀不到 hcom 記著的啟動參數，不確定重新啟動後會不會是 bypass permissions，沒有重新啟動。');
		const added = bypassArgs([...stored, ...own.args]);
		if ('refuse' in added) return refused(added.refuse);
		entry.from = record.page.current ?? null;
		return restartSwitch(board, controller, entry, agent);
	}
	// The effort the switch in place resolved, live screen included, for a restart that follows it.
	let resolvedEffort: string | null = null;
	if (controller.client === 'claude' || controller.client === 'codex') {
		const client = controller.client;
		entry.from = record.ok ? (record.page.current ?? null) : null;
		try {
			const now = board.config.now();
			const recent = readSwitches(readLines(board.config.stateDir, now), controller.id, now, board.config.launchWaitMs)[0];
			if (recent?.client === client && recent.nativeFinishedAt && Date.parse(recent.nativeFinishedAt) >= requestedAt &&
				recent.to.model === entry.to.model && recent.to.effort === entry.to.effort && (recent.state === 'sent' || recent.state === 'done')) {
				return respondLogged(board, recent.id, { reason: null }, null);
			}
			const native = await switchNative(board, client, entry, agent, {
				log: record.ok ? record.path : null,
				pair: (current, live, runs) => pairForSwitch(board.config, client, controller.id, current, entry.to, live, runs),
				start: (pane, pair, runs) => {
					resolvedEffort = pair.effort;
					const nativePair = pair.model ? { model: pair.model, effort: pair.effort } : undefined;
					appendSwitch(appendTo(board.config.stateDir), { ...entry, route: 'in-place', state: 'sent', pane, nativePair,
						nativeRuns: runs, nativeModelUnproven: pair.unprovenModel });
					entry.route = 'in-place';
				}
			});
			if ('fallback' in native) {
				// The picker was opened and lists no such model: that try is over, and the restart is its own entry.
				if (entry.route === 'in-place') {
					const error = step(board, entry.id, { state: 'refused', error: UNLISTED_MODEL_TEXT });
					if (error) return respondLogged(board, entry.id, { reason: `寫不進送出紀錄，沒有重新啟動：${error}`, status: 500 }, error);
					// Effort set by hand is on the screen only; the receipt outranks older turns and switches in the resume.
					try {
						appendSent(board.config.stateDir, { kind: 'native-resume-settings', id: randomUUID(), time: new Date(board.config.now()).toISOString(),
							sessionId: controller.id, client, pair: { model: null, effort: resolvedEffort } });
					} catch (error) {
						return refused(`寫不進送出紀錄，沒有重新啟動：${(error as Error).message}`);
					}
					entry = { ...newEntry(board, controller.id, controller, entry.to), from: entry.from };
				}
			} else {
				if (!native.sent) {
					if (native.checkInput) {
						const checked = await findUntracked(board, controller, agent, FIRST_ACT);
						if ('refuse' in checked) return refused(checked.refuse);
					}
					return refused(native.reason ?? '沒有切換。');
				}
				const error = step(board, entry.id, { state: native.applied ? 'done' : native.definite ? 'failed' : 'sent', error: native.reason });
				if (error) return respondLogged(board, entry.id, { reason: '已操作終端機，但寫不進送出紀錄。請到 Herdr 查看結果。', status: 500 }, error);
				return respondLogged(board, entry.id, {
					reason: native.cancelled ? native.reason : native.definite ? '終端機選單沒有提供這項設定，請到 Herdr 查看。' : null
				}, error);
			}
		} catch (error) {
			const reason = `讀寫切換紀錄失敗，請到 Herdr 查看：${(error as Error).message}`;
			return entry.route === 'in-place' ? respondLogged(board, entry.id, { reason }, null) : refused(reason);
		}
	}
	// An old Codex still uses the legacy restart, where a stored explicit model cannot be replaced by -c.
	if (controller.client === 'codex' && entry.to.model !== null && (await modelLock(board.config, controller.id)).lock === 'fixed')
		return refused(fixedModelReason(controller));
	if (!record.ok && record.missing) {
		// Read now: hcom forgets the arguments once the client is stopped.
		const launched = await readLaunchArgs(board.config, controller.id);
		if (!launched.ok) return refused(`${noun(controller)}還沒有對話紀錄，要重新啟動才能換設定，但讀不到它的啟動參數，沒有切換：${launched.reason}`);
		const row = (await board.current()).agents.find((candidate) => candidate.id === controller.id && candidate.inHerdr);
		const label = row?.herdr.tabPlace?.label ?? null;
		entry.relaunch = {
			args: launched.args,
			tabLabel: label,
			tabIndex: row?.herdr.tabPlace ? row.herdr.tabPlace.position - 1 : null
		};
		return restartSwitch(board, controller, entry, agent);
	}
	entry.from = record.ok ? (record.page.current ?? null) : null;
	if (carriesEffort(entry.to)) entry.carriedEffort = resolvedEffort ?? entry.from?.effort ?? null;
	return restartSwitch(board, controller, entry, agent);
}

export function completedAgySwitch(board: Board, sessionId: string, choice: ModelChoice, requestedAt: number): Result<SwitchResponse> | null {
	const { config } = board;
	const now = config.now();
	const done = readSwitches(readLines(config.stateDir, now), sessionId, now, config.launchWaitMs).find((entry) =>
		entry.agyFinishedAt && Date.parse(entry.agyFinishedAt) > requestedAt &&
		(!chose(choice) || (entry.to.model === choice.model && entry.to.effort === choice.effort && (entry.to.permission ?? null) === (choice.permission ?? null)))
	);
	return done ? respondLogged(board, done.id, { reason: null }, null) : null;
}

/** agy uses the native restart and its permission checks, with the existing switch record
 *  keeping the original run, user choice and progress available after board restart. */
async function switchAgy(board: Board, target: SwitchTarget, entry: SentSwitch, continued = false): Promise<Result<SwitchResponse>> {
	const { config } = board;
	const choice = switchResumeChoice(entry);
	let logged = continued;
	const stage: AgySwitchRestart['stage'] = (state) => {
		const error = step(board, entry.id, { state, error: null });
		if (error) throw new Error(error);
	};
	const answer = (reason: string | null, abandon?: string) =>
		logged ? respondLogged(board, entry.id, { reason, abandon }, null) : finish(board, entry, { reason });

	try {
		if (continued && 'wakeId' in entry && typeof entry.wakeId === 'string' && entry.agyRun &&
			!retireUndispatchedSwitchResume(config, target.id, entry.id, entry.wakeId)) {
			const run = entry.agyRun;
			const blocked = await reconcileAgyOperation(board, target.id, undefined, entry.id);
			if (blocked?.active) return answer(blocked.refuse);
			const { last: plan, dispatching } = plansOf(config, target.id);
			if (plan?.wakeId === entry.wakeId) {
				const pair = dispatching.get(plan.id);
				const refusal = pair ? await checkAgyChoice(board, plan, pair, run.folder) : '找不到送出時的模型與思考強度紀錄';
				if (!refusal) {
					stage('done');
					return answer(null);
				}
				return answer(`接回結果不明：${refusal}。請到 Herdr 查看。`, blocked?.pending ?? blocked?.wake);
			}
			return answer(blocked?.refuse ?? '接回結果不明：找不到這次接回的紀錄。請到 Herdr 查看。', blocked?.pending ?? blocked?.wake);
		}

		const options = (await modelOptionsNow(config)).options.agy;
		if (!offered(options, entry.to, 'agy')) return answer(NOT_OFFERED_REASON);
		const agent = (await board.current()).agents.find((row) => row.client === 'agy' && row.id === target.id);
		const restart = await relinkAgy(board, { hcom: agent?.hcom ?? 'unknown', hcomName: target.hcomName }, target.id, {
			id: entry.id,
			choice,
			models: options.models,
			run: entry.agyRun,
			reserve(run) {
				appendSwitch(appendTo(config.stateDir), { ...entry, route: 'restart', state: 'stopping', pane: run.pane, agyRun: run });
				logged = true;
			},
			stage
		});
		if (restart.alreadySet) return {
			status: 200,
			body: { ok: true, reason: entry.to.permission ? '它已經是 bypass permissions，沒有重新啟動。' : AGY_ALREADY_SET_TEXT, alreadySet: entry.to, entry: null, abandon: null, logError: null }
		};
		if (logged && restart.reason) {
			const logError = step(board, entry.id, { error: restart.reason });
			return respondLogged(board, entry.id, { reason: restart.reason }, logError);
		}
		return answer(restart.reason);
	} catch (error) {
		return answer(`無法完成 agy 的切換：${(error as Error).message}。請到 Herdr 查看。`);
	}
}

/**
 * A Codex permission switch: the stored `--yolo` and sandbox flags beat any `-c`, and hcom repeats
 * them on every `hcom r`, so the conversation is resumed in a fresh launch instead (`relaunch.ts`),
 * with the stored arguments that do not fix the permission, the latest turn's model and effort,
 * and the mode's overrides. The arguments are read before the stop, which makes hcom forget them.
 * A mode with a sandbox also gets hcom's own folder with `--add-dir`: the permission profile drops
 * the `sandbox_workspace_write.writable_roots` hcom gives for it, which `/permissions` keeps.
 */
async function permissionSwitch(
	board: Board,
	controller: SwitchTarget,
	entry: SentSwitch,
	agent: HcomAgent,
	record: Awaited<ReturnType<typeof readTranscript>>
): Promise<Result<SwitchResponse>> {
	const refused = (reason: string) => finish(board, entry, { reason });
	if (!record.ok) {
		return refused(
			record.missing ? `${noun(controller)}還沒有對話紀錄，沒有可接回的對話，沒有切換權限；等它做完一回合再切換。` : `讀不到${noun(controller)}的對話紀錄，沒有切換權限：${record.reason}`
		);
	}
	const launched = await readLaunchArgs(board.config, controller.id);
	if (!launched.ok) return refused(`讀不到${noun(controller)}的啟動參數，沒有切換權限：${launched.reason}`);
	const current = record.page.current ?? null;
	const remembered = await pairForPermissionRelaunch(board.config, 'codex', controller.id);
	const row = (await board.current()).agents.find((candidate) => candidate.id === controller.id && candidate.inHerdr);
	entry.from = current;
	entry.relaunch = {
		args: permissionRelaunchArgs(board, entry, launched.args, remembered ?? undefined),
		session: controller.id,
		...(agent.tag && { tag: agent.tag }),
		tabLabel: row?.herdr.tabPlace?.label ?? null,
		tabIndex: row?.herdr.tabPlace ? row.herdr.tabPlace.position - 1 : null
	};
	return restartSwitch(board, controller, entry, agent);
}

/** What a Codex permission switch launches with, from the arguments its client was started with. */
function permissionRelaunchArgs(board: Board, entry: Pick<SentSwitch, 'controllerId' | 'from' | 'to'>, launched: string[], pair?: import('../board/models.ts').ModelChoice): string[] {
	const kept = withoutPermissionFlags(launched, entry.controllerId);
	return [
		'resume',
		entry.controllerId,
		...kept,
		...(pair ? nativePairArgs('codex', pair, kept) : modelArgs('codex', { model: entry.from?.model ?? null, effort: entry.from?.effort ?? null })),
		...(entry.to.permission === 'full-access' ? [] : addHcomDir(kept, board.config.hcomDir))
	];
}

/** A first switch: check the client once more, log the switch, stop the client and, once it is
 *  seen to be gone, resume the conversation with the new settings. hcom's record is read first: one
 *  it has no PID for has every check that can refuse made before anything else (`restartUntracked`). */
async function restartSwitch(board: Board, controller: SwitchTarget, entry: SentSwitch, listed: HcomAgent): Promise<Result<SwitchResponse>> {
	if ((await pidLook(board, controller.id, listed)) === 'none') return restartUntracked(board, controller, entry, listed);
	return restartTracked(board, controller, entry, listed);
}

/** A first switch as it always was: a shell held, the last check, the log, then the stop. */
async function restartTracked(board: Board, controller: SwitchTarget, entry: SentSwitch, listed: HcomAgent): Promise<Result<SwitchResponse>> {
	const seen = await withPane(board, controller, listed);
	// Before the last check, so nothing is awaited between that check and the stop.
	const hold = await holdShell(board, null, seen.pane);
	const ready = await recheck(board, controller, seen.name, hold?.beside, seen.pane);
	if ('refuse' in ready) {
		await dropHold(board, hold);
		return finish(board, entry, { reason: ready.refuse });
	}
	if (!entry.to.permission && (controller.client === 'claude' || controller.client === 'codex')) {
		const screen = ready.agent.pane ? await readInputScreen(board.config, controller.client, ready.agent.pane) : null;
		if (!screen || 'reason' in screen || !nativeComposerEmpty(controller.client, screen.text)) {
			await dropHold(board, hold);
			return finish(board, entry, { reason: '無法確認輸入框是空的，請到 Herdr 查看。' });
		}
	}
	entry.route = 'restart';
	entry.state = 'stopping';
	entry.pane = ready.agent.pane;
	if (hold) entry.holdPane = hold.pane;
	try {
		appendSwitch(appendTo(board.config.stateDir), entry);
	} catch (error) {
		await dropHold(board, hold);
		entry.route = null;
		entry.state = 'refused';
		entry.holdPane = undefined;
		entry.error = `寫不進送出紀錄，沒有切換：${(error as Error).message}`;
		return respond(entry, { reason: entry.error, status: 500 }, (error as Error).message);
	}
	return stopThenResume(board, controller, entry.id, ready.agent, { first: true, opened: hold?.fresh ? hold.pane : null });
}

/**
 * A first switch of one hcom's record has no PID for (`hcom start --as`). Every check that can refuse
 * is made before a shell is held; one that refuses, while the record still has no PID, ends the
 * switch with nothing opened or stopped. The record may be wrong, so then as any switch: a shell
 * held, the last check, `hcom kill`, whose own refusal alone ends the client (`endThenResume`), all
 * its checks made again. The switch is logged before the shell is held, and the shell before the stop.
 */
async function restartUntracked(board: Board, controller: SwitchTarget, entry: SentSwitch, listed: HcomAgent): Promise<Result<SwitchResponse>> {
	const early = await untrackedChecks(board, controller, entry, listed, true);
	if ('refuse' in early) {
		if ((await pidLook(board, controller.id, listed)) !== 'none') return restartTracked(board, controller, entry, listed);
		return finish(board, entry, { reason: early.refuse });
	}
	const { pane } = early.found;
	entry.route = 'restart';
	entry.state = 'stopping';
	entry.pane = pane;
	try {
		appendSwitch(appendTo(board.config.stateDir), entry);
	} catch (error) {
		entry.route = null;
		entry.state = 'refused';
		entry.error = logUnwritable((error as Error).message, FIRST_ACT);
		return respond(entry, { reason: entry.error, status: 500 }, (error as Error).message);
	}
	const hold = await holdShell(board, null, pane);
	const opened = hold?.fresh ? hold.pane : null;
	const ready = await recheck(board, controller, listed.name, hold?.beside, pane, FIRST_ACT);
	const holdError = 'refuse' in ready || !hold ? null : step(board, entry.id, { holdPane: hold.pane });
	if ('refuse' in ready || holdError) {
		const reason = ('refuse' in ready ? ready.refuse : logUnwritable(holdError!, FIRST_ACT)) + (await dropOpened(board, opened));
		const logError = step(board, entry.id, { state: 'refused', error: reason });
		return respondLogged(board, entry.id, { reason, status: holdError ? 500 : 409 }, holdError ?? logError);
	}
	return stopThenResume(board, controller, entry.id, ready.agent, { first: true, opened });
}

/** Why a switch of one hcom has no PID for stopped at a log that cannot be written. */
const logUnwritable = (why: string, act: Act) => `寫不進送出紀錄（${why}），沒有切換；先不要結束它，修好後${act.again}。`;

/** Take back the shell this request split off, while nothing but a waiting shell is in it; what the
 *  reason must add when it stays. Once it is closed, an open switch (`restore`) has its log name the
 *  shell held before it again, or none, never the closed one. */
async function dropOpened(board: Board, pane: string | null, restore?: { switchId: string; earlier: string | undefined }): Promise<string> {
	if (!pane) return '';
	if (!(await closeOpened(board, pane))) return `看板為這次切換開的窗格 ${pane} 沒有關掉，裡面可能有別的程式；確認裡面沒有在跑東西才關掉它，有就留著。`;
	const logError = restore && step(board, restore.switchId, { holdPane: restore.earlier ?? '' });
	return logError ? `（送出紀錄還記著已關掉的窗格 ${pane}：${logError}）` : '';
}

/** The client again just before it is stopped: still this session under the name it had a moment
 *  ago, still `listening`, and still in the pane a shell was held beside, when one was. With `act`,
 *  for one hcom's record has no PID for, the reasons say what its state needs. */
async function recheck(
	board: Board,
	controller: SwitchTarget,
	name: string,
	heldBeside?: string | null,
	knownPane: string | null = null,
	act?: Act
): Promise<{ agent: HcomAgent } | { refuse: string }> {
	const list = await listAgents(board.config);
	if (!list.ok) return { refuse: `${WAKE_UNKNOWN_REASON}：${list.reason}` };
	const listed = list.agents.find((candidate) => candidate.sessionId === controller.id);
	if (!listed) return { refuse: notRunningReason(controller) };
	// No external read here: the pane hcom lacks is the one read before this check (`withPane`), joined as nothing is awaited.
	const agent = listed.pane === null && knownPane !== null ? { ...listed, pane: knownPane } : listed;
	if (agent.name !== name) return { refuse: `${noun(controller)}的 HCOM 名稱剛剛變了（@${name} → @${agent.name}），沒有切換，請再試一次` };
	if (agent.status !== 'listening') return { refuse: act ? notListening(agent.status, act) : busyReason(controller) };
	if (heldBeside !== undefined && agent.pane !== heldBeside) {
		return { refuse: act ? tell(`${noun(controller)}的 Herdr 窗格剛剛變了`, act, UNSURE_PLACE) : `${noun(controller)}的 Herdr 窗格剛剛變了，沒有切換，請再試一次` };
	}
	// Stopping closes the pane hcom has for the client; never the one the board itself runs in.
	if (isOwnPane(board.config, agent.pane)) return { refuse: OWN_PANE_REASON };
	const busy = board.peerBusy(controller.id, controller.hcomName);
	if (busy) return { refuse: busy };
	return { agent };
}

/**
 * The agent with the pane its stop is checked against. hcom's `launch_context.pane_id` is empty for
 * an agent paused and resumed (`hcom start --as` registers it without one); Herdr's agent list
 * then gives the pane of the same session. Neither: the pane stays null and the stop cannot be confirmed.
 */
async function withPane(board: Board, controller: SwitchTarget, agent: HcomAgent): Promise<HcomAgent> {
	if (agent.pane !== null) return agent;
	const herdr = await listHerdrAgents(board.config);
	const pane = herdr.ok ? (herdr.agents.find((candidate) => candidate.sessionId === controller.id)?.pane ?? null) : null;
	return pane === null ? agent : { ...agent, pane };
}

/** A first switch, or 「繼續切換」, the shell this request split off for it, if any, and the one an
 *  earlier try held, which the log names again once the new one is closed. */
type Held = { first: boolean; opened: string | null; earlier?: string };

/** Stop the client, log how that went and resume once it is gone. The switch is already logged. */
async function stopThenResume(board: Board, controller: SwitchTarget, switchId: string, agent: HcomAgent, held: Held): Promise<Result<SwitchResponse>> {
	const run = await killAgent(board.config, agent.name);
	if (noTrackedPid(run, agent)) return endThenResume(board, controller, switchId, agent, held);
	const stopped = await confirmStopped(board, controller, agent, run);
	const logError = step(board, switchId, { state: stopped.state, error: stopped.error });
	if (stopped.state !== 'stopped') return respondLogged(board, switchId, { reason: stopped.error, status: 502 }, logError);
	if (logError) return respondLogged(board, switchId, { reason: `寫不進送出紀錄，沒有接回：${logError}`, status: 500 }, logError);
	return resumeSwitch(board, controller, switchId, NO_CHOICE, true);
}

/** A shell held in the client's tab for the stop: `pane`, split off beside `beside` (null for one
 *  an earlier stop left), `fresh` when this stop split it. */
type Hold = { pane: string; beside: string | null; fresh: boolean };

/**
 * Keep the client's tab, and its place, through the stop: a shell split off beside its pane stays
 * when the stop closes the pane, and the client comes back in it (`heldPane`) instead of in a new
 * tab Herdr would add at the end. A shell an earlier stop of this switch left that can still be
 * used is kept. Called before the last check of the client: the caller logs the shell with the
 * stop and gives it up (`dropHold`) when there is no stop. Null without hcom's `HOLD_TERMINAL` or
 * when the split fails: the client comes back in a new tab as before.
 */
async function holdShell(board: Board, earlier: string | null | undefined, pane: string | null): Promise<Hold | null> {
	if (await heldPane(board.config, earlier)) return { pane: earlier!, beside: null, fresh: false };
	if (!pane || !(await hasHoldTerminal(board.config))) return null;
	const split = await splitPane(board.config, pane);
	return 'reason' in split ? null : { pane: split.pane, beside: pane, fresh: true };
}

/** Close a shell this stop split off when the stop does not run after all. */
async function dropHold(board: Board, hold: Hold | null): Promise<void> {
	if (hold?.fresh) await closePane(board.config, hold.pane);
}

/** `holdShell` for one hcom's record has no PID for: when whether the shell an earlier try held is
 *  still there cannot be read, nothing is split off and the log keeps naming it. Why, then. */
async function holdAgain(board: Board, earlier: string | null | undefined, pane: string): Promise<Hold | null | { refuse: string }> {
	if (!earlier) return holdShell(board, null, pane);
	const [place, terminal] = await Promise.all([paneTab(board.config, earlier), holdTerminal(board.config)]);
	const unread = place && 'reason' in place ? place.reason : typeof terminal === 'object' ? terminal.reason : null;
	if (unread) return { refuse: tell(`${unread}，看不出前一次留下的窗格 ${earlier} 還能不能用`, CONTINUE_ACT, RETRY) };
	if (!terminal) return null;
	if (place) return { pane: earlier, beside: null, fresh: false };
	const split = await splitPane(board.config, pane);
	return 'reason' in split ? null : { pane: split.pane, beside: pane, fresh: true };
}

/** The held shell's workspace while Herdr still lists the pane and hcom still has
 *  `HOLD_TERMINAL` to run a client in it; null otherwise, or when that cannot be told. */
export async function heldPane(config: Board['config'], pane: string | null | undefined): Promise<{ pane: string; workspace: string } | null> {
	if (!pane) return null;
	const [place, terminal] = await Promise.all([paneTab(config, pane), hasHoldTerminal(config)]);
	return terminal && place && 'tab' in place ? { pane, workspace: place.workspace } : null;
}

/** Every check of one hcom has no PID for that can refuse a switch, nothing done yet: where it runs
 *  and its state (`findUntracked`), then its own arguments and whether the switch can keep them. */
async function untrackedChecks(
	board: Board,
	controller: SwitchTarget,
	view: Pick<SwitchView, 'controllerId' | 'from' | 'to' | 'relaunch'>,
	agent: HcomAgent | null,
	first: boolean
): Promise<{ found: UntrackedClient; args: Exclude<Awaited<ReturnType<typeof argsToKeep>>, { refuse: string }> } | { refuse: string }> {
	const found = await findUntracked(board, controller, agent, first ? FIRST_ACT : CONTINUE_ACT);
	if ('refuse' in found) return found;
	const own = ownLaunchArgs(controller.client, found.argv, board.config.hcomDir);
	if ('refuse' in own) return { refuse: `${own.refuse}，沒有切換；${byHand(controller.id, !first, found)}。` };
	const args = await argsToKeep(board, controller, view, own.args);
	if ('refuse' in args) return { refuse: `${args.refuse}${first ? '請' : '請按「放棄切換」，再'}${args.next}。` };
	return { found, args };
}

/**
 * hcom has no PID for the client: end it as `untracked-stop.ts` does and resume it with its own
 * launch arguments, which hcom lost too. `agent` is null when it is off hcom's list already. What is
 * refused with nothing done ends a first switch and leaves a continued one open, and takes back the
 * shell this request split off. Once it is off hcom, that shell stays for 「繼續切換」.
 */
async function endThenResume(board: Board, controller: SwitchTarget, switchId: string, agent: HcomAgent | null, { first, opened, earlier }: Held): Promise<Result<SwitchResponse>> {
	const view = currentSwitch(board, switchId)!;
	const restore = first ? undefined : { switchId, earlier };
	const refused = async (why: string) => {
		const reason = why + (await dropOpened(board, opened, restore));
		const logError = step(board, switchId, { state: first ? 'refused' : 'stop-failed', error: reason, untracked: true });
		return respondLogged(board, switchId, { reason, status: 409 }, logError);
	};
	const act = first ? FIRST_ACT : CONTINUE_ACT;
	const checked = await untrackedChecks(board, controller, view, agent, first);
	if ('refuse' in checked) return refused(checked.refuse);
	const { found, args } = checked;
	const busy = board.peerBusy(controller.id, controller.hcomName);
	if (busy) return refused(busy);
	// In the log before anything is done: a board stopped halfway knows what must be gone.
	const ending = { shellPid: found.shellPid, processes: found.processes };
	const logError = step(board, switchId, { state: 'stopping', error: null, untracked: true, pane: found.pane, ending, ...args });
	if (logError) {
		// The log cannot be written: it is not told that the shell is gone either.
		const reason = logUnwritable(logError, act) + (await dropOpened(board, opened));
		return respondLogged(board, switchId, { reason, status: 500 }, logError);
	}
	const ended = await endUntracked(board, found, agent?.name ?? null, act, CONTINUE_ACT);
	if (!ended.ended && ended.untouched) return refused(ended.reason);
	const kept = opened ? `看板為切換開的窗格 ${opened} 先留著，「繼續切換」會用它。` : '';
	const stopped = ended.ended
		? await untilGone(board, controller, found.pane)
		: { state: ended.unsure ? ('stop-unknown' as const) : ('stop-failed' as const), error: ended.reason + kept };
	const stepError = step(board, switchId, { state: stopped.state, error: stopped.error });
	if (stopped.state !== 'stopped') return respondLogged(board, switchId, { reason: stopped.error, status: 502 }, stepError);
	if (stepError) return respondLogged(board, switchId, { reason: `寫不進送出紀錄，沒有接回：${stepError}`, status: 500 }, stepError);
	return resumeSwitch(board, controller, switchId, NO_CHOICE, true);
}

/** How the user switches a client the board found, when its arguments cannot all be told: only while
 *  it runs are they to be seen, so it is left running unless every one is found. A Claude's own
 *  `--settings` is in the file hcom merged it into, which its command line names. hcom lost them, so
 *  the board's own resume would too. `hcom r` with arguments only previews without `--go`. */
function byHand(id: string, open: boolean, { pane, processes }: { pane: string; processes: { pid: number }[] }): string {
	const [orGiveUp, thenGiveUp] = open ? ['，並按「放棄切換」', '，再按「放棄切換」'] : ['', ''];
	return (
		`先用 herdr pane process-info --pane ${pane} 找齊它自己的啟動參數（Claude 的 --settings 在命令列上 --settings 指的檔案裡），有一項找不齊就不要結束它${orGiveUp}。` +
		`找齊了才在它的輸入框輸入 /exit，用 ps -p ${processes.map(({ pid }) => pid).join(',')} 確認它結束、也沒有別的窗格在跑這段對話，再到窗格 ${pane} 執行 hcom r ${id} --go，後面加上那些參數（值用引號包好）和新設定${thenGiveUp}`
	);
}

const FIRST_ACT: Act = { name: '切換', again: '再切換一次', onceEnded: '再按「繼續切換」' };
const CONTINUE_ACT: Act = { name: '切換', again: '再按「繼續切換」', onceEnded: '再按「繼續切換」' };

/** The client's own arguments as this switch gives them again: to its resume, or in place of a
 *  relaunch's, which were read from hcom and are missing there. Or why they rule the switch out. */
async function argsToKeep(board: Board, controller: SwitchTarget, view: Pick<SwitchView, 'controllerId' | 'from' | 'to' | 'relaunch'>, own: string[]): Promise<{ keptArgs: string[] } | { relaunchArgs: string[] } | { refuse: string; next: string }> {
	const codex = controller.client === 'codex';
	if (codex && view.to.model !== null && fixedModel(own)) return { refuse: `${fixedModelReason(controller)}，沒有切換；`, next: '改成只換思考強度' };
	if (view.relaunch) {
		if (!view.relaunch.session) return { relaunchArgs: own };
		const remembered = await pairForPermissionRelaunch(board.config, controller.client, controller.id);
		return { relaunchArgs: permissionRelaunchArgs(board, view, own, remembered ?? undefined) };
	}
	if (!codex && view.to.permission) {
		const added = bypassArgs(own);
		// These are its own, read from it now: hcom has none.
		if ('refuse' in added) return { refuse: added.refuse.replace('hcom 記著它舊的啟動參數', '它現在的啟動參數有').replace(/。$/, '；'), next: '改選別的權限模式' };
	}
	if (!codex) return { keptArgs: own };
	// The resume gives its mode itself (`keepPermission`); these would beat that. Not known, they stay.
	const read = await readTranscript(board.config, 'codex', controller.id);
	const permission = read.ok ? read.page.usage?.permission : null;
	return { keptArgs: permission && 'approval' in permission && codexMode(permission) ? withoutPermissionFlags(own, controller.id) : own };
}

/** Check after `hcom kill` that the client is gone: no longer in hcom's list, and its pane closed. */
async function confirmStopped(board: Board, target: SwitchTarget, agent: HcomAgent, run: ExternalResult): Promise<{ state: SwitchState; error: string | null }> {
	if (run.timedOut) return { state: 'stop-unknown', error: `停止指令${run.failure}，結果不明，沒有接回` };
	if (run.failure) return { state: 'stop-failed', error: `停止失敗，沒有接回：${run.failure}` };
	return untilGone(board, target, agent.pane);
}

async function untilGone(board: Board, target: SwitchTarget, pane: string | null): Promise<{ state: SwitchState; error: string | null }> {
	let why = '';
	for (let attempt = 0; attempt < STOP_CHECKS; attempt++) {
		if (attempt) await sleep(STOP_CHECK_MS);
		const gone = await isGone(board, target, pane);
		if (gone === true) return { state: 'stopped', error: null };
		why = gone;
	}
	return { state: 'stop-unknown', error: `停止後無法確認${noun(target)}已停止，沒有接回：${why}` };
}

/** True when the session is not in hcom's list and its pane is closed; otherwise why that is not known. */
async function isGone(board: Board, target: SwitchTarget, pane: string | null): Promise<true | string> {
	const list = await listAgents(board.config);
	if (!list.ok) return list.reason;
	if (list.agents.some((agent) => agent.sessionId === target.id)) return `hcom 的 Agent 清單裡還有這個${noun(target)}`;
	if (!pane) return '沒有記到原本的 Herdr 窗格';
	const exists = await paneExists(board.config, pane);
	if ('reason' in exists) return exists.reason;
	return exists.exists ? '原本的 Herdr 窗格還在' : true;
}

/**
 * 「繼續切換」 on an open switch, with new settings when the user chose some. A switch whose
 * stop was not confirmed is looked at first: gone means resume; still `listening` means stop again;
 * running otherwise is refused; not known keeps it as it is. One hcom has no PID for that is off
 * hcom's list but still runs is ended first (`endThenResume`). A stopped one is resumed after the
 * same checks as a second wake.
 */
export async function continueSwitch(board: Board, controller: SwitchTarget, open: SwitchView, choice: ModelChoice): Promise<Result<SwitchResponse>> {
	if (await eventWaitNow(board, controller.id)) return respondLogged(board, open.id, { reason: EVENT_WAIT_REASON, status: 409 }, null);
	if (open.client === 'agy') {
		const target = { ...controller, client: open.client, hcomName: open.hcomName, agent: open.agent };
		return switchAgy(board, target, open, true);
	}
	if (controller.client === 'codex' && choice.model !== null && (await modelLock(board.config, controller.id)).lock === 'fixed') {
		return respondLogged(board, open.id, { reason: fixedModelReason(controller), status: 409 }, null);
	}
	if (open.state !== 'stopping' && open.state !== 'stop-failed' && open.state !== 'stop-unknown') {
		return resumeSwitch(board, controller, open.id, choice);
	}
	const untracked = open.untracked || saysNoTrackedPid(open.error);
	const to = chose(choice) ? choice : open.to;
	if (chose(choice)) {
		const logError = step(board, open.id, { to: choice, ...(await carried(board, controller, choice)) });
		if (logError) return respondLogged(board, open.id, { reason: `寫不進送出紀錄，沒有繼續切換：${logError}`, status: 500 }, logError);
	}
	const list = await listAgents(board.config);
	if (!list.ok) return respondLogged(board, open.id, { reason: `${WAKE_UNKNOWN_REASON}：${list.reason}`, status: 409 }, null);
	const listedAgent = list.agents.find((candidate) => candidate.sessionId === controller.id);
	if (listedAgent) {
		const look = await pidLook(board, controller.id, listedAgent);
		const agent = await withPane(board, controller, listedAgent);
		if (agent.status !== 'listening') {
			const reason = look === 'none' ? notListening(agent.status, CONTINUE_ACT) : `${noun(controller)}還在跑，而且不是等待狀態，沒有繼續切換。${busyReason(controller)}`;
			return respondLogged(board, open.id, { reason, status: 409 }, null);
		}
		if (look === 'none') return continueUntracked(board, controller, open, to, agent, untracked);
		return continueTracked(board, controller, open, to, agent, untracked);
	}
	let gone = await isGone(board, controller, open.pane);
	let other = false;
	if (untracked && (gone !== true || open.ending)) {
		// `hcom stop` took it off the list, the board's or the user's own: that does not end it.
		const herdr = await listHerdrAgents(board.config);
		if (!herdr.ok) return respondLogged(board, open.id, { reason: `無法確認它有沒有在執行（${herdr.reason}），沒有切換；先不要結束它，稍後${CONTINUE_ACT.again}。`, status: 409 }, null);
		if (herdr.agents.some((candidate) => candidate.sessionId === controller.id)) return endThenResume(board, controller, open.id, null, { first: false, opened: null });
		// Another session in its old pane: the pane is someone else's by now, and is not touched.
		other = herdr.agents.some((candidate) => candidate.pane === open.pane && candidate.sessionId !== null);
		if (open.pane) gone = await endedByNow(board, controller, open.pane, open.ending, other);
	}
	if (gone !== true) {
		// Without its recorded processes, another session in its old pane never lets this go on.
		const next =
			other && !open.ending
				? '不要關那個窗格；確定這段對話沒有在別處執行後，按「放棄切換」，再從看板接回（原本的啟動參數已經找不到，不會保留）'
				: '先不要結束或關閉任何窗格，到 Herdr 確認它結束後再按「繼續切換」';
		const reason = untracked ? `無法確認它已經結束（${gone}），沒有切換；${next}。` : `無法確認前一次停止已完成，請到 Herdr 查看：${gone}`;
		return respondLogged(board, open.id, { reason, status: 409 }, null);
	}
	// Ended by hand, its command line can no longer be read: what its record tells is kept.
	const told = untracked && !open.keptArgs && !open.relaunch && isLaunchClient(controller.client) ? await readCurrent(board.config, controller.client, controller.id) : null;
	const keptArgs = told && modelArgs(controller.client as LaunchClient, { model: told.model, effort: told.effort });
	const logError = step(board, open.id, { state: 'stopped', error: null, ...(untracked && { untracked }), ...(keptArgs && { keptArgs }) });
	if (logError) return respondLogged(board, open.id, { reason: `寫不進送出紀錄，沒有接回：${logError}`, status: 500 }, logError);
	return resumeSwitch(board, controller, open.id, NO_CHOICE);
}

/** 「繼續切換」 of a client hcom lists, as it always was: a shell held, the last check, the log, the stop. */
async function continueTracked(board: Board, controller: SwitchTarget, open: SwitchView, to: ModelChoice, agent: HcomAgent, untracked: boolean | undefined): Promise<Result<SwitchResponse>> {
	// Stopped again later than the settings were chosen: the effort to carry is the latest one.
	// Read before the last check, so nothing is awaited between that check and the stop.
	const carry = await carried(board, controller, to);
	const hold = await holdShell(board, open.holdPane, agent.pane);
	const ready = await recheck(board, controller, agent.name, hold?.beside ?? undefined, agent.pane);
	if ('refuse' in ready) {
		await dropHold(board, hold);
		return respondLogged(board, open.id, { reason: ready.refuse, status: 409 }, null);
	}
	// In the log before the stop runs, like a first stop: a board stopped meanwhile, or a result
	// that cannot be written, must leave this stop's pane to check, not the earlier one.
	const logError = step(board, open.id, { state: 'stopping', error: null, pane: ready.agent.pane, ...carry, ...(hold?.fresh && { holdPane: hold.pane }), ...(untracked && { untracked }) });
	if (logError) {
		await dropHold(board, hold);
		return respondLogged(board, open.id, { reason: `寫不進送出紀錄，沒有停止：${logError}`, status: 500 }, logError);
	}
	return stopThenResume(board, controller, open.id, ready.agent, { first: false, opened: hold?.fresh ? hold.pane : null, earlier: open.holdPane });
}

/**
 * 「繼續切換」 of one hcom's record has no PID for: as a first switch (`restartUntracked`), every check
 * that can refuse comes before a shell is held, and a refusal while the record still has no PID
 * leaves the switch as it was. A shell an earlier try held is used again as it is (`holdAgain`).
 */
async function continueUntracked(board: Board, controller: SwitchTarget, open: SwitchView, to: ModelChoice, listed: HcomAgent, untracked: boolean | undefined): Promise<Result<SwitchResponse>> {
	const early = await untrackedChecks(board, controller, { ...open, to }, listed, false);
	if ('refuse' in early) {
		if ((await pidLook(board, controller.id, listed)) !== 'none') return continueTracked(board, controller, open, to, listed, untracked);
		return respondLogged(board, open.id, { reason: early.refuse, status: 409 }, null);
	}
	const { pane } = early.found;
	const carry = await carried(board, controller, to);
	const hold = await holdAgain(board, open.holdPane, pane);
	if (hold && 'refuse' in hold) return respondLogged(board, open.id, { reason: hold.refuse, status: 409 }, null);
	const opened = hold?.fresh ? hold.pane : null;
	const ready = await recheck(board, controller, listed.name, hold?.beside ?? undefined, pane, CONTINUE_ACT);
	// Not logged yet: the log still names the shell held before.
	if ('refuse' in ready) return respondLogged(board, open.id, { reason: ready.refuse + (await dropOpened(board, opened)), status: 409 }, null);
	const logError = step(board, open.id, { state: 'stopping', error: null, pane: ready.agent.pane, ...carry, ...(opened && { holdPane: opened }), ...(untracked && { untracked }) });
	if (logError) return respondLogged(board, open.id, { reason: logUnwritable(logError, CONTINUE_ACT) + (await dropOpened(board, opened)), status: 500 }, logError);
	return stopThenResume(board, controller, open.id, ready.agent, { first: false, opened, earlier: open.holdPane });
}

/**
 * Resume a stopped switch, after the checks a second wake goes through. A session already
 * running again ends the switch; new settings chosen then start a switch of their own, so the
 * page never takes settings that were not sent for ones that were. Otherwise new settings replace
 * the switch's own before the resume. Without this request's own stop (`stopped`), `resume`
 * leaves one with a 事件等待 record to its event task.
 */
async function resumeSwitch(board: Board, controller: SwitchTarget, switchId: string, choice: ModelChoice, stopped = false): Promise<Result<SwitchResponse>> {
	const { stateDir } = board.config;
	// A relaunch has nothing to resume, and its old session never comes back: none of a resume's checks apply.
	const relaunched = currentSwitch(board, switchId);
	if (relaunched?.relaunch) return relaunchSwitch(board, controller, relaunched);
	const plan = await check(board, controller.id, controller.client, controller.hcomName, true).catch((error: Error) => ({ refuse: `寫不進送出紀錄，沒有接回：${error.message}` }));
	if ('refuse' in plan) {
		const abandon = 'abandon' in plan ? (plan.abandon ?? null) : null;
		return respondLogged(board, switchId, { reason: plan.refuse, abandon, status: 409 }, null);
	}
	if (plan.agent) {
		// The session is in hcom's list again, however it got there: the switch is over.
		const logError = step(board, switchId, { state: 'done', error: null });
		if (chose(choice) && !logError) return startSwitch(board, controller, newEntry(board, controller.id, controller, choice));
		return respondLogged(board, switchId, { reason: logError && `寫不進送出紀錄：${logError}`, status: 500 }, logError);
	}
	if (chose(choice)) {
		const logError = step(board, switchId, { to: choice, ...(await carried(board, controller, choice)) });
		if (logError) return respondLogged(board, switchId, { reason: `寫不進送出紀錄，沒有接回：${logError}`, status: 500 }, logError);
	}
	const view = currentSwitch(board, switchId)!;
	// A retry that chose nothing new sends what was resolved before.
	const sent = switchResumeChoice(view);
	const wake: SentWake = {
		id: randomUUID(),
		kind: WAKE,
		time: new Date(board.config.now()).toISOString(),
		controllerId: controller.id,
		hcomName: controller.hcomName,
		text: '',
		route: null,
		herdrWorkspace: null,
		herdrWorkspaceLabel: null,
		workspaceCreated: false,
		resumedName: null,
		pane: null,
		extraArgs: modelArgs(controller.client as LaunchClient, sent),
		choice: view.to,
		carriedEffort: carriesEffort(view.to) ? sent.effort : null,
		switchId,
		outcome: 'refused',
		error: null
	};
	// Back in the shell the stop left in its tab, in that tab's workspace, while it is still open.
	const held = await heldPane(board.config, view.holdPane);
	if (held) wake.holdPane = held.pane;
	const delivered = await resume(board, controller, wake, held?.workspace ?? (controller.onAgentTab ? controller.agent?.workspace : undefined), stopped, view.untracked && { keptArgs: view.keptArgs ?? [] });
	let logError = delivered.logError;
	if (!delivered.logged && !logError) {
		// The resume did not get as far as hcom: kept in the log so the switch shows why.
		try {
			appendWake(appendTo(stateDir), wake);
		} catch (error) {
			logError = (error as Error).message;
		}
	}
	const failed = wake.outcome === 'failed' || wake.outcome === 'refused';
	return respondLogged(board, switchId, { reason: failed ? wake.error : null, status: failed ? 502 : 200 }, logError);
}

/** The effort to carry for these settings, read from the record now; nothing when they carry none. */
async function carried(board: Board, controller: SwitchTarget, to: ModelChoice): Promise<{ carriedEffort?: string | null }> {
	if (!carriesEffort(to)) return { carriedEffort: null };
	return { carriedEffort: (await readCurrent(board.config, controller.client, controller.id))?.effort ?? null };
}

/** The switch with this ID as the log has it now. */
export function currentSwitch(board: Board, switchId: string): SwitchView | null {
	const now = board.config.now();
	return switchView(readLines(board.config.stateDir, now), switchId, now, board.config.launchWaitMs);
}

/** Append one step of an open switch; returns why it could not be written, or null. */
export function step(board: Board, switchId: string, fields: Omit<SwitchStep, 'kind' | 'switchId' | 'time'>): string | null {
	try {
		appendStep(appendTo(board.config.stateDir), switchId, fields, board.config.now());
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

/** The response for a logged switch, as the log has it now. */
export function respondLogged(board: Board, switchId: string, outcome: Outcome, logError: string | null): Result<SwitchResponse> {
	let view: SwitchView | null = null;
	try {
		view = currentSwitch(board, switchId);
	} catch (error) {
		logError ??= (error as Error).message;
	}
	return answer(view, outcome, logError);
}

/** Log a switch that is over at once (Claude's, or one refused before anything ran) and answer. */
export function finish(board: Board, entry: SentSwitch, outcome: Outcome): Result<SwitchResponse> {
	if (outcome.reason !== null && entry.state === 'refused') entry.error = outcome.reason;
	let logError: string | null = null;
	try {
		appendSwitch(appendTo(board.config.stateDir), entry);
	} catch (error) {
		logError = (error as Error).message;
	}
	return respond(entry, outcome, logError);
}

/** The response for a switch that is over at once. */
function respond(entry: SentSwitch, outcome: Outcome, logError: string | null): Result<SwitchResponse> {
	return answer({ ...entry, open: false, wakeId: null, appliedAt: entry.route === 'inject' ? entry.time : null }, outcome, logError);
}

function answer(entry: SwitchView | null, outcome: Outcome, logError: string | null): Result<SwitchResponse> {
	const ok = outcome.reason === null;
	return {
		status: ok ? 200 : (outcome.status ?? 409),
		body: { ok, reason: outcome.reason, entry, abandon: outcome.abandon ?? null, logError }
	};
}
