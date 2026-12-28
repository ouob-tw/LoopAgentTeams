// Waking a controller from the board. hcom's agent list tells, by session ID, whether the
// controller's client is still running: then the text is typed into its input box like any
// message; otherwise hcom resumes the conversation in a new Herdr tab, with the text as its first
// message, sent that once. A resume whose result is not settled stays open in the sent log, and
// every later wake checks it again before anything runs, so one conversation is never resumed
// twice. Wakes share the per-controller queue of messages, and an event task's hand-back is in it
// too; a controller closed for its event task is not woken (`event-wait.ts`).
import { randomUUID } from 'node:crypto';
import { FOLDER_UNTRUSTED_REASON, isLaunchClient } from '../board/launch.ts';
import { actingVia } from './acting.ts';
import { folderIsTrusted } from './trust-gate.ts';
import {
	chose,
	FIXED_MODEL_REASON,
	carriesEffort,
	modelArgs,
	NOT_OFFERED_REASON,
	resumeChoice,
	offered,
	SWITCH_UNSETTLED_REASON,
	WAKE_RUNNING_CHOICE_REASON,
	type SwitchState
} from '../board/models.ts';
import { UNKNOWN_CONTROLLER_REASON } from '../board/messages.ts';
import { EVENT_WAIT_REASON } from '../board/event-tasks.ts';
import { AGENT_NO_HOOKS_WAKE_REASON, AGENT_RUNNING_WAKE_REASON } from '../board/agent-actions.ts';
import { everyController, type Controller } from '../board/types.ts';
import {
	RESUME_BUSY_REASON,
	RESUME_UNCONFIRMED_REASON,
	RUNNING_UNSURE_REASON,
	WAKE_UNKNOWN_REASON,
	type AbandonResponse,
	type SentWake,
	type WakeRequest,
	type WakeResponse,
	type WakeView
} from '../board/wake.ts';
import type { Board } from './board.ts';
import { eventRecordNow, eventWaitNow } from './event-wait.ts';
import { findAgent, findResumingAgent, inactiveAgy, listAgents, prepareNativeResume, resumeAgent, storedLaunchArgs, type AgentList, type HcomAgent } from './hcom.ts';
import { runningIn } from './appear.ts';
import { blockingAgyResume, prepareAgyResume, reconcileAgyOperation, resumeAgy, type AgyPlan } from './agy-resume.ts';
import { abandonAgyLaunch, hasAgyAbandonEvidence } from './agy-plan.ts';
import { markUnderWay } from './peer-records.ts';
import { chooseWorkspace, listHerdrAgents, paneExists, paneTab, restoreTabLabel, tabToFront, type HerdrAgent } from './herdr.ts';
import { moveToFront } from './launch.ts';
import { forClient, inject, promptPane, queued, typedText } from './send.ts';
import { modelLock, readCurrent } from './helper.ts';
import { recordedModelChoice, settingsInArgs } from './model-resume.ts';
import { typing, typingOver } from './relayed.ts';
import { appendTo, readLines, readPeerLines } from './sent-log.ts';
import { appendWake, WAKE } from './wake-record.ts';
import { appendMessage, appendPane, appendResult, appendTabError, closeResume, openResume, resumedIn, type ResumeResult } from './resume-record.ts';
import { followMessage, messageAwaited } from './wake-message.ts';
import { openSwitch } from './switch-record.ts';
import { findRunning } from './held-conversation.ts';
import { clientGone } from './process-hooks.ts';
import { modelOptionsNow } from './model-config.ts';
import { bypassResumeArgs, keepPermission } from './permission.ts';

/** Where a model switch has stopped its client without seeing it gone. */
const UNSETTLED_STOP = new Set<SwitchState>(['stopping', 'stop-failed', 'stop-unknown']);

type Result<T> = { status: number; body: T };

export function wakeController(board: Board, request: WakeRequest): Promise<Result<WakeResponse>> {
	return queued(request.controllerId, () => attempt(board, request));
}

/** Give up the controller's open resume attempt, once the user confirmed it: the board only stops
 *  waiting for it, and closes nothing in Herdr. */
export function abandonResume(board: Board, controllerId: string, wakeId: string): Promise<Result<AbandonResponse>> {
	return queued(controllerId, async () => {
		const { stateDir, launchWaitMs } = board.config;
		const now = board.config.now();
		const lines = readLines(stateDir, now);
		const open = openResume(lines, controllerId, now, launchWaitMs);
		const alreadyClosed = { status: 409, body: { ok: false, reason: '這次接回已經結案，不用放棄。', logError: null } };
		try {
			if (open?.id === wakeId && open.client !== 'agy' && open.messageClient !== 'agy') {
				closeResume(appendTo(stateDir), wakeId, 'abandoned', now);
			} else {
				if (open?.id !== wakeId && lines.some((line) => line.kind === 'wake' && line.controllerId === controllerId && line.id === wakeId)) return alreadyClosed;
				try {
					if (!hasAgyAbandonEvidence(board.config, controllerId, wakeId)) return alreadyClosed;
				} catch {
					return { status: 409, body: { ok: false, reason: '讀不到接回紀錄，沒有放棄。請先到 Herdr 查看，等看板能讀取紀錄後再試。', logError: null } };
				}
				const agy = await reconcileAgyOperation(board, controllerId);
				if (!agy) return alreadyClosed;
				if (agy.active || (!agy.pending && !agy.wake))
					return { status: 409, body: { ok: false, reason: agy.refuse, logError: null } };
				if (!abandonAgyLaunch(board.config, controllerId, wakeId)) return alreadyClosed;
			}
		} catch (error) {
			return { status: 500, body: { ok: false, reason: '寫不進送出紀錄，沒有放棄。', logError: (error as Error).message } };
		}
		return { status: 200, body: { ok: true, reason: null, logError: null } };
	});
}

export async function findController(board: Board, controllerId: string): Promise<Controller | undefined> {
	const known = everyController(await board.current()).find((controller) => controller.id === controllerId);
	return known ?? everyController(await board.refresh()).find((controller) => controller.id === controllerId);
}

/** What stops this wake, or the running client to type into (null: resume). */
type Plan = { refuse: string; abandon?: string } | { agent: HcomAgent | null };

/** How a wake was handled: the open resume attempt the user may give up when that is what stopped
 *  it; whether the entry is already in the sent log (a resume logs itself before hcom runs); why
 *  something could not be written. */
interface Delivery {
	abandon: string | null;
	logged: boolean;
	logError: string | null;
	/** Why the text of a resume that may still come up was held back: it is not awaited. */
	unsent?: string;
	/** Just before the text was typed into the running client. */
	typedAt?: number;
}

/** Type the entry's text into a client hcom does not list, filling in how it went. */
async function typeThroughHerdr(board: Board, client: string, pane: string, entry: SentWake): Promise<Delivery> {
	const typedAt = Date.now();
	const typed = await promptPane(board, entry.controllerId, client, pane, entry.text);
	entry.route = 'inject';
	entry.outcome = typed.ok ? 'sent' : 'failed';
	entry.error = typed.ok ? null : `hcom 的清單上沒有它，改由 Herdr 輸入也沒有送出：${typed.reason}`;
	return { abandon: null, logged: false, logError: null, typedAt };
}

/** Type the text in or resume, filling in the entry. */
async function deliver(board: Board, controller: Controller | undefined, request: WakeRequest, entry: SentWake): Promise<Delivery> {
	const refuse = (reason: string, abandon: string | null = null): Delivery => ((entry.error = reason), { abandon, logged: false, logError: null });
	if (!controller) return refuse(UNKNOWN_CONTROLLER_REASON);
	const client = controller.client;
	if (client === 'agy') {
		const blocked = await blockingAgyResume(board, controller.id);
		if (blocked) return refuse(blocked.refuse, blocked.abandon);
	}
	const busy = board.peerBusy(controller.id, controller.hcomName, client === 'agy');
	if (busy) return refuse(busy);
	entry.text = forClient(client, entry.text);
	if (entry.text.trim()) typing(entry.id, { sessionId: entry.controllerId, text: entry.text, at: Date.parse(entry.time) });
	const choice = { model: request.model, effort: request.effort };
	if (chose(choice)) {
		if (!isLaunchClient(client)) return refuse(`不知道怎麼替 ${client || '這個 client'} 選模型與思考強度，沒有送出。`);
		if (!offered((await modelOptionsNow(board.config)).options[client], choice)) return refuse(NOT_OFFERED_REASON);
	}
	if (await eventWaitNow(board, controller.id)) return refuse(EVENT_WAIT_REASON);
	const plan: Plan = await check(board, entry.controllerId, client, controller.hcomName).catch((error: Error) => ({ refuse: `寫不進送出紀錄，沒有送出：${error.message}` }));
	if ('refuse' in plan) return refuse(plan.refuse, plan.abandon);
	// hcom's list cannot tell that it runs, so a resume would make a second process, and its input does not reach it.
	await board.refresh();
	const { agents } = await board.sources();
	const placed = agents.filter((agent) => agent.client === client && agent.id === controller.id && agent.inHerdr);
	const hookless = placed.some((agent) => agent.noHooks);
	// Herdr may go on listing a closed session in its old pane, so its list alone does not say it
	// runs. Asked of that pane now; one that cannot be told is taken to run.
	const listed = plan.agent && !hookless ? undefined : (placed.length === 1 ? placed[0] : undefined);
	if (listed && !(await clientGone(board.config, listed.herdr.pane))) {
		// A delivered controller whose client runs off hcom's list, or without its hooks (#1006): the
		// message goes to it through Herdr, as `send.ts` does; a second process is never made.
		if (controller.session_status !== 'inactive' || chose(choice) || !typedText(request.text).trim()) {
			return refuse(hookless ? AGENT_NO_HOOKS_WAKE_REASON : AGENT_RUNNING_WAKE_REASON);
		}
		return typeThroughHerdr(board, client, listed.herdr.pane, entry);
	}
	if (hookless) return refuse(AGENT_NO_HOOKS_WAKE_REASON);
	if (!plan.agent) {
		if (messageAwaited(board, controller.id)) return refuse(RESUME_BUSY_REASON);
		// A model switch that stopped this client without seeing it gone may have left it running:
		// resuming now could make a second copy, so 繼續切換 has to settle it first.
		let switching;
		try {
			const now = board.config.now();
			switching = openSwitch(readLines(board.config.stateDir, now), controller.id, now, board.config.launchWaitMs);
		} catch (error) {
			return refuse(`讀不到送出紀錄，沒有送出：${(error as Error).message}`);
		}
		if (switching && UNSETTLED_STOP.has(switching.state)) return refuse(SWITCH_UNSETTLED_REASON);
		// Neither list may know a client that runs on: Herdr tells no session for agy, and a moved pane has
		// another ID than hcom keeps (#1014). The processes themselves tell.
		const running = await findRunning(board, { id: controller.id, client });
		if ('unsure' in running) return refuse(`${RUNNING_UNSURE_REASON}：${running.unsure}`);
		if ('pane' in running) {
			if (chose(choice)) return refuse(WAKE_RUNNING_CHOICE_REASON);
			if (!typedText(request.text).trim()) return refuse(AGENT_RUNNING_WAKE_REASON);
			return typeThroughHerdr(board, client, running.pane, entry);
		}
		if (chose(choice) && isLaunchClient(client)) {
			if (client === 'codex' && choice.model !== null && !recordedModelChoice(board.config, client, controller.id)?.nativeSwitch &&
				(await modelLock(board.config, controller.id)).lock === 'fixed') {
				return refuse(FIXED_MODEL_REASON);
			}
			const sent = client === 'agy' && carriesEffort(choice)
				? resumeChoice(choice, await readCurrent(board.config, client, controller.id)) : choice;
			entry.carriedEffort = carriesEffort(choice) ? sent.effort : null;
			entry.extraArgs = modelArgs(client, sent);
		}
		// Without a message it comes back to wait, not to work.
		const withMessage = entry.text.trim() !== '';
		if (withMessage) board.sentTo(controller.id, Date.now(), entry.id);
		const delivery = await resume(board, controller, entry);
		if (withMessage && (entry.outcome === 'failed' || entry.outcome === 'refused')) board.resumeTold(controller.id, entry.id, false);
		return delivery;
	}
	// A running client keeps its settings: the information page's 修改 changes them.
	if (chose(choice)) return refuse(WAKE_RUNNING_CHOICE_REASON);
	// Only a resume from the 已關閉 section goes without a message; there is nothing to type in.
	if (!typedText(request.text).trim()) return refuse('主控已經在執行，沒有接回。');
	entry.route = 'inject';
	const typedAt = Date.now();
	entry.error = await inject(board, entry.controllerId, client, plan.agent.name, entry.text);
	entry.outcome = entry.error ? 'failed' : 'sent';
	return { abandon: null, logged: false, logError: null, typedAt };
}

/** The entry of a wake before anything is tried. */
const untried = (id: string | undefined, now: number, sessionId: string, hcomName: string, text: string): SentWake => ({
	id: id ?? randomUUID(),
	kind: WAKE,
	time: new Date(now).toISOString(),
	controllerId: sessionId,
	hcomName,
	text,
	route: null,
	herdrWorkspace: null,
	herdrWorkspaceLabel: null,
	workspaceCreated: false,
	resumedName: null,
	pane: null,
	extraArgs: [],
	switchId: null,
	outcome: 'refused',
	error: null
});

async function attempt(board: Board, request: WakeRequest): Promise<Result<WakeResponse>> {
	const config = board.config;
	const now = config.now();
	const controller = await findController(board, request.controllerId);
	const entry: SentWake = {
		...untried(request.id, now, request.controllerId, controller?.hcomName ?? '', typedText(request.text)),
		choice: { model: request.model, effort: request.effort }
	};

	const { abandon, logged, unsent, typedAt = Date.now(), ...delivery } = await deliver(board, controller, request, entry).catch((error) => {
		typingOver(entry.id);
		throw error;
	});
	if (entry.outcome === 'sent') board.sentTo(entry.controllerId, typedAt);
	let logError = delivery.logError;
	if (!logged && !logError) {
		try {
			appendWake(appendTo(config.stateDir), entry);
		} catch (error) {
			// What happened to the wake is what the page must show either way.
			logError = (error as Error).message;
		}
	}
	typingOver(entry.id);
	const ok = entry.outcome === 'sent' || entry.outcome === 'started' || entry.outcome === 'pending';
	const view: WakeView = {
		...entry,
		// A resume whose result could not be written stays open in the log, whatever hcom answered.
		open: logged && (ok || logError !== null),
		closed: null,
		closedAt: null,
		message: !entry.messageClient ? null : ok && !unsent ? 'waiting' : 'lost',
		...(unsent && { messageReason: unsent }),
		overdue: false
	};
	return {
		status: ok ? 200 : entry.outcome === 'refused' ? 409 : 502,
		body: { ok, reason: ok ? null : entry.error, entry: view, abandon, logError }
	};
}

/**
 * Whether the client is running, and what an open resume attempt of this controller allows: its
 * session in hcom's list settles it as succeeded; its name or session there, or its recorded pane
 * still in Herdr, means it is not over; its recorded pane gone settles it as ended; with no pane
 * recorded nothing can be told, and only the user can give it up.
 *
 * For a model switch (`confirm`, or an open resume that carries one) running also needs Herdr to
 * run the client (`runningIn`): hcom lists a resumed client for a while that has already exited.
 * Such a resume is closed as failed once `switchResumeVerdict` says so.
 */
export async function check(board: Board, controllerId: string, client: string, name: string | null, confirm = false, markId?: string, switchId?: string): Promise<Plan> {
	const { stateDir, peerStateDir, launchWaitMs } = board.config;
	const now = board.config.now();
	const list = await listAgents(board.config);
	if (!list.ok) return { refuse: `${WAKE_UNKNOWN_REASON}：${list.reason}` };
	const agy = client === 'agy';
	if (agy) {
		const blocked = await blockingAgyResume(board, controllerId, markId, switchId);
		if (blocked) return blocked;
	}
	const peer = agy && peerStateDir ? readPeerLines(peerStateDir) : [];
	const open = openResume([...readLines(stateDir, now), ...peer], controllerId, now, launchWaitMs, client);
	const agents = agy ? list.agents.filter((agent) => agent.sessionId !== controllerId || !inactiveAgy(agent)) : list.agents;
	const listed = findAgent(agents, client, controllerId, [name, open?.resumedName ?? null]);
	let running = listed ?? null;
	if (!listed && agents.some((agent) => agent.client === client && agent.sessionId === controllerId)) return { refuse: RESUME_BUSY_REASON };
	let verdict: ReturnType<typeof switchResumeVerdict> | null = null;
	if (running ? confirm || open?.switchId : open?.switchId) {
		const herdr = await listHerdrAgents(board.config);
		if (!herdr.ok) return { refuse: `無法確認它有沒有在 Herdr 執行，沒有送出：${herdr.reason}` };
		const places = herdr.agents.filter((agent) => agent.client === client);
		if (!running || !runningIn({ sessionId: controllerId, client }, [running], places).herdr) running = null;
		if (open?.switchId) verdict = switchResumeVerdict(open, client, listed ? [listed] : [], places, now, launchWaitMs);
	}
	if (open) {
		if (running) closeResume(appendTo(stateDir), open.id, 'succeeded', now);
		else if (verdict && typeof verdict === 'object') closeResume(appendTo(stateDir), open.id, 'failed', now, verdict.failed);
		else if (findResumingAgent(agents, client, open.controllerId, [open.hcomName, open.resumedName])) return { refuse: RESUME_BUSY_REASON };
		else if (!open.pane) return { refuse: RESUME_UNCONFIRMED_REASON, abandon: open.id };
		else {
			const pane = await paneExists(board.config, open.pane);
			if ('reason' in pane) return { refuse: `無法確認前一次接回是否已結束，沒有送出：${pane.reason}` };
			if (pane.exists) return { refuse: RESUME_BUSY_REASON };
			closeResume(appendTo(stateDir), open.id, 'ended', now);
		}
	}
	return { agent: running };
}

/** Why a session the board ended may run again by now, by these lists just read (someone may have
 *  resumed it meanwhile); null when neither has it. One that cannot be read counts as running. Reads
 *  nothing itself: the resume must follow it directly. */
export function whyRunsAgain(sessionId: string, client: string, hcom: AgentList, herdr: Awaited<ReturnType<typeof listHerdrAgents>>): string | null {
	if (!hcom.ok) return `無法確認這段對話沒有在別處執行，沒有接回：${hcom.reason}`;
	if (!herdr.ok) return `無法確認這段對話沒有在別處執行，沒有接回：${herdr.reason}`;
	const matches = (agent: { client?: string | null; sessionId: string | null }) => agent.client === client && agent.sessionId === sessionId;
	const runs = hcom.agents.some(matches) || herdr.agents.some(matches);
	return runs ? '這段對話剛剛又在執行了，沒有再接回一次；請按「繼續切換」再查一次' : null;
}

/**
 * Resume the conversation in the Herdr workspace of the controller's project, or in the `prefer`red
 * one while Herdr still lists it (an agent of the Herdr 分頁). The attempt is in
 * the sent log, still open, before hcom runs, and hcom does not run unless it is: a board stopped
 * while hcom starts the client, or a result that cannot be written, leaves it open for the next
 * wake to check. Nothing else would stop that wake from resuming the conversation a second time.
 * A controller that wrote its 事件等待 record since the checks (it was found gone, so it has been
 * closed for its event task) is left to the task, unless this request stopped it itself (`stopped`).
 * `ended`: the board ended the client itself (`untracked-stop.ts`). Its own launch arguments
 * (`keptArgs`), which hcom lost, are given first unless hcom has some to repeat by now (an earlier
 * resume gave them to it). Right before hcom runs the session must not run anywhere.
 */
export async function resume(board: Board, controller: Pick<Controller, 'workspace' | 'client'>, entry: SentWake, prefer?: string, stopped = false, ended?: { keptArgs: string[] }): Promise<Delivery> {
	const { stateDir } = board.config;
	entry.route = 'resume';
	entry.outcome = 'failed';
	// The LINE agent pass (ADR 0018) resumes only where the client's settings say, as they are now,
	// that the folder is trusted: asked before a workspace may be opened for it.
	if (actingVia() === 'line' && !(isLaunchClient(controller.client) && folderIsTrusted(board.config, controller.client, controller.workspace))) {
		entry.route = null;
		entry.outcome = 'refused';
		entry.error = FOLDER_UNTRUSTED_REASON;
		return { abandon: null, logged: false, logError: null };
	}
	const workspace = await chooseWorkspace(board.config, controller.workspace, prefer);
	if (!workspace.ok) {
		entry.error = workspace.reason;
		return { abandon: null, logged: false, logError: null };
	}
	// A switch to Claude's bypass permissions adds what turns it on instead of keeping the mode.
	const bypass = controller.client === 'claude' && entry.choice?.permission === 'bypassPermissions';
	const keptArgs = ended?.keptArgs ?? [];
	const given = keptArgs.length && !(await storedLaunchArgs(board.config, entry.controllerId, controller.client === 'agy' ? 'agy' : undefined))?.length ? keptArgs : [];
	const kept = [
		...given,
		...(bypass ? await bypassResumeArgs(board.config, entry.controllerId, given) : await keepPermission(board.config, controller.client, entry.controllerId, given))
	];
	const client = controller.client;
	const carry = (client === 'claude' || client === 'codex') &&
		(!entry.switchId || recordedModelChoice(board.config, client, entry.controllerId)?.nativeSwitch);
	const native = carry ? await prepareNativeResume(board.config, client, entry.controllerId, kept, entry.choice) : null;
	if (native && entry.choice && carriesEffort(entry.choice)) entry.carriedEffort = native.resolved.pair.effort;
	entry.extraArgs = [...kept, ...(native ? [] : entry.extraArgs)];
	const [before, hcom] = await Promise.all([listHerdrAgents(board.config), ended ? listAgents(board.config) : null]);
	const again = hcom && whyRunsAgain(entry.controllerId, controller.client, hcom, before);
	if (again) {
		entry.error = again;
		return { abandon: null, logged: false, logError: null };
	}
	const earlier = before.ok ? before.agents.filter((agent) => agent.client === controller.client && agent.sessionId === entry.controllerId).map((agent) => agent.pane) : [];
	if (earlier.length) entry.earlierPanes = earlier;
	if (!stopped && eventRecordNow(board, entry.controllerId)) {
		entry.route = null;
		entry.outcome = 'refused';
		entry.error = EVENT_WAIT_REASON;
		return { abandon: null, logged: false, logError: null };
	}
	// Read before hcom runs: the board's record of its tab follows the new tab's default name after.
	const tabLabel = board.seenAgent(entry.controllerId)?.tab ?? null;
	const run = await runResume(board, entry, controller.client, workspace,
		controller.client === 'agy' && chose(entry.choice) ? { folder: controller.workspace } : undefined, native);
	if (!run.logged || run.logError) fronting.delete(entry.id);
	else toFront(board, entry, entry.outcome !== 'failed', entry.switchId ? null : tabLabel);
	return run;
}

/**
 * Run hcom's resume of the entry's session in this Herdr workspace, with the entry's text as its
 * first message (an agy gets it once it is checked, `agy-resume.ts`), and fill in how it went. The attempt is in the sent log before hcom runs, or hcom
 * does not run (`logged` false, the entry `refused`). Whether the text arrives is followed from
 * then on (`wake-message.ts`). From then on the board's reads leave its tab
 * to the caller, which takes the entry off `fronting` once it is done with the tab.
 */
async function runResume(
	board: Board, entry: SentWake, client: string, workspace: { id: string; label: string | null; created: boolean },
	restart?: { plan?: AgyPlan; folder: string; markId?: string },
	native?: Awaited<ReturnType<typeof prepareNativeResume>>
): Promise<Delivery> {
	const { stateDir } = board.config;
	entry.herdrWorkspace = workspace.id;
	entry.herdrWorkspaceLabel = workspace.label;
	entry.workspaceCreated = workspace.created;
	entry.outcome = 'pending';
	entry.resumeClient = client;
	if (client && entry.text.trim() && !entry.switchId) entry.messageClient = client;
	const agy = client === 'agy' ? restart?.plan ?? await prepareAgyResume(board, entry.controllerId) : null;
	if (agy && 'refuse' in agy) {
		entry.outcome = 'refused';
		entry.error = agy.refuse;
		return { abandon: null, logged: false, logError: null };
	}
	if (agy) {
		entry.client = 'agy';
		entry.extraArgs = [...agy.args, ...entry.extraArgs];
	}
	const extraArgs = entry.extraArgs;
	if (native) entry.extraArgs = [...extraArgs, ...native.args];
	if (client === 'claude' || client === 'codex') {
		const pair = native?.resolved.pair ?? settingsInArgs(client, entry.extraArgs);
		if (pair.model || pair.effort) entry.nativeSettings = {
			time: new Date(board.config.now()).toISOString(), pair: { model: pair.model, effort: pair.effort }
		};
	}
	// Again with nothing awaited before the record and hcom's run: the other board may have begun since.
	const busy = board.peerBusy(entry.controllerId, entry.hcomName, client === 'agy');
	if (busy) {
		entry.outcome = 'refused';
		entry.error = busy;
		return { abandon: null, logged: false, logError: null };
	}
	let mark: ReturnType<typeof markUnderWay> | undefined;
	try {
		if (agy && !restart?.markId) mark = markUnderWay(board.config, entry.controllerId, 'resume', true);
		appendWake(appendTo(stateDir), entry);
	} catch (error) {
		mark?.();
		entry.outcome = 'refused';
		entry.error = `寫不進送出紀錄，沒有接回：${(error as Error).message}`;
		return { abandon: null, logged: false, logError: (error as Error).message };
	}
	fronting.add(entry.id);
	const how = { herdrWorkspace: workspace.id, prompt: entry.text, extraArgs, intoPane: entry.holdPane };
	const resumed = agy
		? await resumeAgy(board, agy, { ...how, folder: restart?.folder, modelChoice: entry.choice, wakeId: entry.id, switchId: entry.switchId ?? undefined, markId: restart?.markId ?? mark?.id }).finally(mark)
		: await resumeAgent(board.config, { ...how, client, sessionId: entry.controllerId, native, recordedByWake: true });
	entry.outcome = resumed.outcome;
	entry.error = resumed.abandon && !restart?.plan ? RESUME_UNCONFIRMED_REASON : resumed.reason;
	entry.resumedName = resumed.hcomName;
	// A model switch's pane is left to the board's reads (`settleResumes`): hcom may list the
	// session in the pane the switch closed for a while yet.
	if (resumed.outcome !== 'failed' && !entry.switchId) {
		// The pane the resumed client runs in, so a later wake can tell when it is gone.
		const list = await listAgents(board.config);
		if (list.ok) entry.pane = hcomPane(entry, list.agents, client);
	}
	const result: Omit<ResumeResult, 'kind'> = {
		wakeId: entry.id,
		outcome: resumed.outcome,
		error: entry.error,
		resumedName: entry.resumedName,
		pane: entry.pane,
		time: new Date(board.config.now()).toISOString()
	};
	const unsent = resumed.unsent && entry.messageClient ? { unsent: resumed.reason! } : {};
	try {
		if (unsent.unsent) appendMessage(appendTo(stateDir), entry.id, 'lost', board.config.now(), unsent.unsent);
		appendResult(appendTo(stateDir), result);
	} catch (error) {
		// The attempt stays open as logged; the next wake checks it like any other open one.
		if (entry.messageClient) void followMessage(board, entry);
		return { abandon: resumed.abandon ?? null, logged: true, logError: (error as Error).message, ...unsent };
	}
	if (entry.messageClient) void followMessage(board, entry);
	return { abandon: resumed.abandon ?? null, logged: true, logError: null, ...unsent };
}

/** A restart has already verified exit and holds the session queue. Use the same resume record as
 *  wake and closed resume, so either entry point can see a late launch or abandon an unknown one. */
export async function resumeStoppedAgy(board: Board, plan: AgyPlan, folder: string, workspaceId: string, hcomName: string, args: string[], markId?: string, switching?: { id: string; choice: NonNullable<SentWake['choice']> }): Promise<SentWake> {
	const entry = { ...untried(undefined, board.config.now(), plan.sessionId, hcomName, ''), extraArgs: args, ...(switching && { switchId: switching.id, choice: switching.choice }) };
	const checked = await check(board, plan.sessionId, 'agy', hcomName, false, markId, switching?.id).catch((error: Error) => ({ refuse: `讀不到前一次接回紀錄：${error.message}` }));
	if ('refuse' in checked || checked.agent) {
		entry.error = 'refuse' in checked ? ('abandon' in checked && checked.abandon ? RESUME_BUSY_REASON : checked.refuse) : AGENT_RUNNING_WAKE_REASON;
		return entry;
	}
	if (eventRecordNow(board, plan.sessionId)) {
		entry.error = EVENT_WAIT_REASON;
		return entry;
	}
	entry.route = 'resume';
	try {
		await runResume(board, entry, 'agy', { id: workspaceId, label: null, created: false }, { plan, folder, markId });
		return entry;
	} finally {
		fronting.delete(entry.id);
	}
}

/**
 * Resume a closed plain agent (`closed-agents.ts`) with the user's text, which may be empty, as its
 * first message: the same record, and the same check of an earlier attempt, as a controller's
 * wake, so it is never resumed twice either. The new tab is the caller's to place until it calls
 * `settled`.
 */
export function resumePlain(
	board: Board,
	agent: { sessionId: string; hcomName: string; client: string },
	message: Pick<WakeRequest, 'text' | 'id' | 'model' | 'effort'>,
	workspace: { id: string; label: string | null; created: boolean },
	extraArgs: string[],
	folder?: string
): Promise<{ entry: SentWake; abandon: string | null; logError: string | null; settled: () => void }> {
	return queued(agent.sessionId, async () => {
		const text = typedText(message.text);
		const entry: SentWake = { ...untried(message.id, board.config.now(), agent.sessionId, agent.hcomName, text.trim() ? forClient(agent.client, text) : ''), extraArgs };
		const choice = { model: message.model, effort: message.effort };
		if (agent.client === 'agy' && chose(choice)) {
			entry.choice = choice;
			const sent = resumeChoice(choice, await readCurrent(board.config, 'agy', agent.sessionId));
			entry.extraArgs = [...extraArgs, ...modelArgs('agy', sent)];
		}
		const settled = () => void fronting.delete(entry.id);
		const refuse = (reason: string, abandon: string | null = null) => ((entry.error = reason), { entry, abandon, logError: null, settled });
		const plan: Plan = await check(board, agent.sessionId, agent.client, agent.hcomName).catch((error: Error) => ({ refuse: `寫不進送出紀錄，沒有接回：${error.message}` }));
		if ('refuse' in plan) return refuse(plan.refuse, plan.abandon);
		if (plan.agent) return refuse(AGENT_RUNNING_WAKE_REASON);
		if (messageAwaited(board, agent.sessionId)) return refuse(RESUME_BUSY_REASON);
		const native = agent.client === 'agy' ? null : await prepareNativeResume(board.config, agent.client, agent.sessionId, entry.extraArgs);
		const running = await findRunning(board, { id: agent.sessionId, client: agent.client });
		if ('unsure' in running) return refuse(`${RUNNING_UNSURE_REASON}：${running.unsure}`);
		if ('pane' in running) return refuse(AGENT_RUNNING_WAKE_REASON);
		// Written since the caller's checks: it is left to its event task.
		if (eventRecordNow(board, agent.sessionId)) return refuse(EVENT_WAIT_REASON);
		entry.route = 'resume';
		const { logError, abandon } = await runResume(board, entry, agent.client, workspace, folder ? { folder } : undefined, native);
		return { entry, abandon, logError, settled };
	});
}

/** Resumes whose new tab this board process is moving itself (`toFront`), from hcom's run until
 *  it moved or the wait is over; the board's reads move only the others' tabs (`settleResumes`),
 *  those of a board restarted meanwhile. */
const fronting = new Set<string>();

/**
 * The new tab goes first in its workspace (`started`: hcom did not fail): the one of the pane hcom
 * listed for it, or else once Herdr runs the session: hcom may not list its pane yet, or, after a
 * model switch's stop, still list the closed one. That pane is noted then, so the board's reads
 * do not move the tab again. A model switch's client back in the shell held in its old tab
 * (`holdPane`) is already in its place: that tab is not moved. Not waited for:
 * where it ends up does not change the outcome, and a slow Herdr must not hold up the answer.
 * Open pages hear when it moved. With `tabLabel` (a plain wake of a closed agent), the new tab also gets
 * the name its tab had before it closed; a failure is noted in the sent log, the resume stays.
 */
function toFront(board: Board, entry: SentWake, started: boolean, tabLabel: string | null): void {
	const { config } = board;
	if (!started) return void fronting.delete(entry.id);
	const deadline = config.now() + config.launchWaitMs;
	const rename = async (tab: string) => {
		const failed = await restoreTabLabel(config, tab, tabLabel);
		if (failed) appendTabError(appendTo(config.stateDir), entry.id, failed, config.now());
	};
	const follow = async () => {
		if (entry.pane) {
			if (tabLabel) {
				const place = await paneTab(config, entry.pane);
				if (place && 'tab' in place) await rename(place.tab);
				else appendTabError(appendTo(config.stateDir), entry.id, `改分頁名稱失敗：${place && 'reason' in place ? place.reason : '找不到窗格所在的分頁'}`, config.now());
			}
			if (entry.pane !== entry.holdPane && (await tabToFront(config, entry.pane)) === null) board.tabMoved();
			return;
		}
		for (;;) {
			const herdr = await listHerdrAgents(config);
			const runs = herdr.ok ? resumedIn(entry, herdr.agents.filter((agent) => agent.client === entry.resumeClient)) : undefined;
			if (runs) {
				appendPane(appendTo(config.stateDir), entry.id, runs.pane, config.now());
				await rename(runs.tab);
				if (runs.pane !== entry.holdPane && (await moveToFront(config, runs.tab)) === null) board.tabMoved();
				return;
			}
			if (config.now() >= deadline) return;
			await new Promise((resolve) => setTimeout(resolve, FRONT_POLL_MS));
		}
	};
	void follow()
		.catch(() => undefined)
		.finally(() => fronting.delete(entry.id));
}

/** The pane hcom shows the resumed session, or its name, in: not one that ran it before. */
function hcomPane(wake: Pick<SentWake, 'controllerId' | 'hcomName' | 'resumedName' | 'earlierPanes'>, agents: HcomAgent[], client: string): string | null {
	const pane = findResumingAgent(agents.filter((agent) => !inactiveAgy(agent)), client, wake.controllerId, [wake.hcomName, wake.resumedName])?.pane ?? null;
	return pane && !wake.earlierPanes?.includes(pane) ? pane : null;
}

/** How often a resume's new tab is looked for in Herdr. */
const FRONT_POLL_MS = 1_000;

/** How long after hcom's run a model switch's resumed client may take to run in Herdr. Herdr
 *  spots a client within a second of its start; one not running by then has exited. */
const RESUME_RUN_GRACE_MS = 15_000;

/**
 * Where an open resume of a model switch stands: `succeeded` once hcom lists its session and Herdr
 * runs it (`runningIn`; hcom alone lists for a while a client that has already exited, as one
 * resumed with no saved conversation does); failed, with why, once it has not run that long after
 * hcom's run, or by the end of the wait; `wait` otherwise, and while Herdr's list (`herdr`, null)
 * was not read.
 */
function switchResumeVerdict(
	wake: WakeView,
	client: string,
	agents: HcomAgent[],
	herdr: HerdrAgent[] | null,
	now: number,
	waitMs: number
): 'succeeded' | 'wait' | { failed: string } {
	if (!herdr) return 'wait';
	const running = runningIn({ sessionId: wake.controllerId, client }, agents, herdr);
	if (running.herdr) return 'succeeded';
	if (wake.overdue) return { failed: `接回後等了 ${Math.round(waitMs / 1000)} 秒，Herdr 一直沒有執行它` };
	if (wake.resultAt && now - Date.parse(wake.resultAt) >= RESUME_RUN_GRACE_MS) {
		return {
			failed: running.hcom
				? `hcom 回報已接回，但 ${RESUME_RUN_GRACE_MS / 1000} 秒後 Herdr 仍沒有在執行它，client 可能一啟動就結束了`
				: `接回後 ${RESUME_RUN_GRACE_MS / 1000} 秒，hcom 與 Herdr 的清單上都沒有它`
		};
	}
	return 'wait';
}

// Runtime lookups stay outside the record modules so reading views loads no command runners.
export const resumeActions = { fronting, findAgent, hcomPane, switchResumeVerdict };
