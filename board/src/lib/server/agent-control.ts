// Acting on an agent of the Herdr 分頁: typing text into its input box, interrupting its
// turn, closing it, and pausing and resuming its HCOM link. Each request reads Herdr's and hcom's lists again and acts on what they say now, never on
// what the page sent. One attempt each, no retry, logged in the sent log either way.
import { randomUUID } from 'node:crypto';
import { AGENT_SWITCH_UNFINISHED_REASON } from '../board/models.ts';
import { agyApprovalTail, agyInputFrame, agyQuotaMenu } from '../board/permissions.ts';
import {
	AGENT_HCOM_UNKNOWN_CLOSE_REASON,
	AGENT_HCOM_UNKNOWN_REASON,
	AGENT_NO_HOOKS_PAUSE_REASON,
	AGENT_NO_HOOKS_UNPAUSE_REASON,
	AGENT_OWN_PANE_KEYS_REASON,
	AGENT_OWN_PANE_PAUSE_REASON,
	AGENT_OWN_PANE_REASON,
	STEER_DELIVERED_TEXT,
	STEER_REASON,
	type AgentAction,
	type AgentActionKind,
	type AgentActionResponse,
	type PermissionSwitch,
	type SteerResponse
} from '../board/agent-actions.ts';
import { EVENT_WAIT_REASON } from '../board/event-tasks.ts';
import { everyController, type Agent, type Controller } from '../board/types.ts';
import type { Board } from './board.ts';
import { afterStop, busyNow, EXIT_WAIT_MS, inputForSteer, notEmptyNow, ONE_AGENT_NAME, startTicks } from './client-exit.ts';
import { agyOperation, recordAgyExit } from './agy-plan.ts';
import { agyAtInput, agyHeld, agyPermissionRecovery, findAgy, reconcileAgyOperation, recoverAgyPermission } from './agy-resume.ts';
import { agyInputPending, agyPermissionUnconfirmed, reserveAgyInput, settleAgyInput } from './agy-input.ts';
import { isOwnPane } from './config.ts';
import { eventRecordNow, eventWaitNow, eventWaitRead } from './event-wait.ts';
import { killAgent, listAgents, listStops, stopAgent, type HcomAgent } from './hcom.ts';
import { agyAbsent, agyHoldsSession, findHeld, pausedClientRun, runsLeft, sameClient, whyNotOver, type HeldClient } from './held-conversation.ts';
import { codexComposer, isRecalled, isSteerClient, latestLeft, parseQueuedMessages, queueShown, type ScreenMessage, type SteerClient } from '../board/queued-messages.ts';
import { countKeys, CTRL_ENTER, type KeyCounts, type KeyInput, type KeyResult, type KeysResponse } from '../board/screen.ts';
import { agentCommand, closePane, HERDR_CLOSES, keepWorkspaceOpen, listHerdrAgents, paneExists, paneProcess, readPaneScreen, readScreen, sendPaneInput, type HerdrAct } from './herdr.ts';
import { runCommand } from './external.ts';
import { recover, readScreenSoon } from './screen.ts';
import { queueChanged, readQueueSoon } from './transcript.ts';
import { closeController as closeLatController } from './helper.ts';
import { agyPauseForInput, clearOrdinaryPause, clearReconnectedAgyPause, finishPauseCheck, isConnected, isEventWait, linkedAgain, linuxBootId, pausedInputRefusal, pausing, readPause, readPauses, rememberAgyPause, supportsPauseExit, writePause, type PauseRecord } from './paused.ts';
import { reserveTerminalInput } from './peer-records.ts';
import { judgeHooks, relinkable } from './process-hooks.ts';
import { inject, promptPane, queued, typedText } from './send.ts';
import { typing, typingOver } from './relayed.ts';
import { appendSent } from './sent-log.ts';
import { withLock } from './state-file.ts';
import { endUntracked, findUntracked, noTrackedPid, pidLook, RETRY, stillRuns, takeBackTab, tell, type Act, type BeforeClose, type ProcessRun } from './untracked-stop.ts';

export const AGENT_GONE_REASON = '這個 Agent 已不在 Herdr 的清單上，沒有執行。';

/** Why a controller still running with a 事件等待 record is not paused. */
const EVENT_WAIT_PAUSE_REASON = '它有等待中的事件任務，暫停會蓋掉等待紀錄，沒有暫停通訊。';

/** Closing, as the reasons of ending one hcom has no PID for name it. */
const CLOSE_ACT: Act = { name: '關閉', again: '再關閉一次', onceEnded: '，裡面沒有別的程式才把它關掉，有就留著' };

/** How many times, and how far apart, the board looks for a closed agent's pane to be gone. */
const CLOSE_CHECKS = 5;
const CLOSE_CHECK_MS = 400;
/** How far apart the board reads hcom's list while it waits for a resumed link. */
const UNPAUSE_CHECK_MS = 1_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The agent as a read made now lists it, or why that cannot be relied on. A Herdr list that
 *  cannot be read now does not confirm that it is still there, whatever the last one said. */
export async function listedNow(board: Board, agentId: string, client?: string): Promise<{ agent: Agent } | { agent?: Agent; reason: string }> {
	const snapshot = await board.refresh();
	const { herdrError } = await board.sources();
	const matches = snapshot.agents.filter((candidate) => candidate.id === agentId && (!client || candidate.client === client));
	const agent = client ? (matches.length === 1 ? matches[0] : undefined) : matches[0];
	if (herdrError) return { agent, reason: `無法確認這個 Agent 仍在 Herdr 的清單上，沒有執行：${herdrError}` };
	// One listed only for its open model switch is not in Herdr: nothing else is done to it.
	return agent?.inHerdr ? { agent } : { agent, reason: AGENT_GONE_REASON };
}

/** The agent as the board's last read lists it, in the pane Herdr's agent list read now has it in;
 *  or why that cannot be relied on. Herdr's list alone, over its socket, is read now: a key press
 *  waits for no other source. Whether its model switch is open is the last read's. */
async function inHerdrNow(board: Board, agentId: string): Promise<{ agent: Agent } | { agent?: Agent; reason: string }> {
	const [snapshot, herdr] = await Promise.all([board.current(), listHerdrAgents(board.config)]);
	const agent = snapshot.agents.find((candidate) => candidate.id === agentId);
	if (!herdr.ok) return { agent, reason: `無法確認這個 Agent 仍在 Herdr 的清單上，沒有執行：${herdr.reason}` };
	const listed = herdr.agents.find((candidate) => candidate.sessionId === agentId);
	if (!agent?.inHerdr || !listed) return { agent, reason: AGENT_GONE_REASON };
	return { agent: { ...agent, herdr: { ...agent.herdr, workspace: listed.workspace, tab: listed.tab, pane: listed.pane } } };
}

/** Why a Herdr command did not act, as the page shows it. */
function herdrReason(act: Extract<HerdrAct, { ok: false }>, action: Exclude<AgentActionKind, 'move' | 'rename' | 'resume' | 'pause' | 'relink' | 'board-ask' | 'permission' | 'close-workspace' | 'keys' | 'unattended' | 'steer'>): string {
	if (act.timedOut) {
		if (action === 'close') return `Herdr 的關閉指令${act.reason}，結果不明；請到 Herdr 查看。`;
		if (action === 'unpause') return `Herdr 的傳話指令${act.reason}，接回指令可能已經送進去；暫停紀錄保留，重按前請先看它的畫面。`;
		return action === 'send'
			? `Herdr 的傳話指令${act.reason}，文字可能已經送進去；重送前請先看對話紀錄。`
			: `Herdr 的按鍵指令${act.reason}，不確定有沒有中斷。`;
	}
	if (act.code === 'agent_blocked') return `Herdr 拒收：這個 Agent 正停在需要核准的確認畫面（${act.reason}）。`;
	return `Herdr ${{ send: '拒收', interrupt: '沒有送出 Esc', close: '沒有關閉', unpause: '拒收接回指令' }[action]}：${act.reason}`;
}

/** One action on an agent listed in Herdr's list as read now, logged in the sent log either way.
 *  Refused while the agent has a model switch open. Every source is read again first (`listedNow`),
 *  but for `keys` and `steer`, which read only Herdr's agent list (`inHerdrNow`): presses come fast, one after
 *  another, and a 插隊 has a few seconds in all. */
type ActionResult = { route: AgentAction['route']; /** The pane it was done in, when not the listed one. */ pane?: string; reason: string | null; note?: string; status?: 409; text?: string; permission?: PermissionSwitch; keys?: KeyCounts; controllerClosed?: true; /** Nothing was left to 插隊. */ alreadyDelivered?: true; /** When typing `text` began. */ typedAt?: number };

export async function attempt(
	board: Board,
	agentId: string,
	action: AgentActionKind,
	text: string | null,
	act: (agent: Agent) => Promise<ActionResult>,
	onGone?: (agent: Agent | undefined) => Promise<ActionResult | null>,
	client?: string
): Promise<{ status: number; body: AgentActionResponse; gone: boolean }> {
	const listed = await (action === 'keys' || action === 'steer' ? inHerdrNow(board, agentId) : listedNow(board, agentId, client));
	let status = 409;
	let route: AgentAction['route'] = null;
	let reason: string | null;
	let note: string | undefined;
	let permission: PermissionSwitch | undefined;
	let keys: KeyCounts | undefined;
	let controllerClosed: true | undefined;
	let typedAt: number | undefined;
	let alreadyDelivered: true | undefined;
	let pane = listed.agent?.herdr.pane ?? null;
	if ('reason' in listed) {
		reason = listed.reason;
		const done = reason === AGENT_GONE_REASON && !listed.agent?.switch ? await onGone?.(listed.agent) : null;
		if (done) {
			({ route, reason, note, controllerClosed } = done);
			pane = done.pane ?? pane;
			status = done.status ?? (reason ? 502 : 200);
		}
	}
	// Its open model switch comes first: only continued or given up until it is over.
	else if (listed.agent.switch) reason = AGENT_SWITCH_UNFINISHED_REASON;
	else {
		const done = await act(listed.agent);
		({ route, reason, note, permission, keys, controllerClosed, typedAt, alreadyDelivered } = done);
		pane = done.pane ?? pane;
		// What was typed, when the action itself decided it.
		text = done.text ?? text;
		if (route || controllerClosed || note || alreadyDelivered) status = reason ? 502 : 200;
	}
	const entry: AgentAction = {
		id: randomUUID(),
		kind: 'agent-action',
		action,
		time: new Date().toISOString(),
		agentId,
		name: listed.agent?.name ?? '',
		route,
		pane,
		text,
		...(typedAt && { typedAt: new Date(typedAt).toISOString() }),
		ok: reason === null,
		error: reason,
		...(controllerClosed && { controllerClosed }),
		...(permission && { permission }),
		...(alreadyDelivered && { alreadyDelivered }),
		...(keys && { keys })
	};
	let logError: string | null = null;
	try {
		appendSent(board.config.stateDir, entry);
	} catch (error) {
		// It was done or refused either way; that outcome is what the page must show.
		logError = (error as Error).message;
	}
	board.agentActed(agentId);
	// Read off Herdr's list just now: nothing done, and nothing will be.
	const gone = 'reason' in listed && listed.reason === AGENT_GONE_REASON;
	return { status, body: { ok: entry.ok, reason: reason ?? note ?? null, entry, logError }, gone };
}

/** What a relay came to: `sent`, typed into its input box; `gone`, Herdr's list read now no
 *  longer has it, whatever hcom's says, so it never will be; `failed`, not sent this time, and
 *  may be tried again (a list that cannot be read, a command that failed). */
export type RelayOutcome = 'sent' | 'gone' | 'failed';

/**
 * Pass text on to the agent as the user's own words: typed into its input box through hcom's input
 * command when the agent is linked, through `herdr agent prompt` when it is not; refused while hcom
 * cannot tell which. Herdr's list is read again first and decides whether it can reach the agent at
 * all. Queued with everything else sent to the same session, controllers' sends included, and
 * logged as `action` in its operation record. The one way the board passes something on to an
 * agent: a send from its page, and an answer the board takes for it once its client stopped
 * waiting.
 */
type BeforeAgentInput = (agent: Agent) => Promise<string | null>;

export function relayToAgent(board: Board, agentId: string, action: AgentActionKind, rawText: string, beforeInput?: BeforeAgentInput) {
	const text = typedText(rawText);
	const id = randomUUID();
	return queued(agentId, async () => {
		let typedAt = 0;
		const done = await attempt(board, agentId, action, text, async (agent) => {
			if (await eventWaitRead(board, agentId)) return { route: null, reason: EVENT_WAIT_REASON };
			// A paused one is typed into through Herdr, whether or not hcom's list can be read now.
			const paused = agent.hcom === 'paused' || (agent.hcom === 'unknown' && readPauses(board.config.pausedDir).has(agent.id!));
			if (agent.hcom === 'unknown' && !paused) return { route: null, reason: AGENT_HCOM_UNKNOWN_REASON };
			typedAt = Date.now();
			typing(id, { sessionId: agentId, text, at: typedAt });
			const finalCheck = beforeInput ? () => beforeInput(agent) : undefined;
			if (agent.hcom === 'linked') return { route: 'hcom', reason: await inject(board, agentId, agent.client, agent.hcomName!, text, finalCheck), typedAt };
			// Herdr takes the argument after the pane as the text, whatever it looks like.
			const act = await promptPane(board, agentId, agent.client, agent.herdr.pane, text, undefined, { pausedClient: paused ? agent.client : undefined, finalCheck });
			return { route: 'herdr', reason: act.ok ? null : herdrReason(act, 'send'), typedAt };
		}).finally(() => typingOver(id));
		const outcome: RelayOutcome = done.body.ok ? 'sent' : done.gone ? 'gone' : 'failed';
		return { status: done.status, body: done.body, outcome, typedAt };
	});
}

/** Type the text the user wrote on the agent's page into its input box and submit it. */
export async function sendToAgent(board: Board, agentId: string, rawText: string) {
	const { status, body, typedAt } = await relayToAgent(board, agentId, 'send', rawText);
	if (body.ok) board.sentTo(agentId, typedAt);
	return { status, body };
}

/** Press Esc in the agent's pane through Herdr, linked to hcom or not, and also while hcom cannot
 *  tell which. Queued like a send. */
export function interruptAgent(board: Board, agentId: string, beforeInput?: BeforeAgentInput) {
	return queued(agentId, () =>
		attempt(board, agentId, 'interrupt', null, async (agent) => {
			if (await eventWaitRead(board, agentId)) return { route: null, reason: EVENT_WAIT_REASON };
			const refusal = await pausedInputRefusal(board.config, agentId, agent.herdr.pane, agent.hcom === 'paused' ? agent.client : undefined);
			if (refusal) return { route: null, reason: refusal };
			const claim = reserveTerminalInput(board.config, agentId, agent.client);
			if ('reason' in claim) return { route: null, reason: claim.reason };
			try {
				const act = await agentCommand(board.config, ['send-keys', agent.herdr.pane, 'esc'], beforeInput && (() => beforeInput(agent)));
				return { route: 'herdr', reason: act.ok ? null : herdrReason(act, 'interrupt') };
			} finally { claim.release(); }
		})
	);
}

/**
 * Type key presses and text from the 終端分頁 into the agent's pane, one by one in the order given:
 * through Herdr's socket (`sendPaneInput`). The first that fails or may not have arrived (no whole
 * answer, or none in time) stops the rest, and nothing is tried again. Refused
 * for the board's own pane. Queued like a send, and logged with how many of each kind were typed in,
 * never the text. The pane's screen is read again at once for the pages that show it; whenever not
 * all were typed in, the read that succeeds recovers `recovery` (see `recover`).
 * With `stopAfterMs`, no further input is started once typing has taken that long; without it all
 * are. The answer says how long typing took.
 */
export async function sendKeysToAgent(board: Board, agentId: string, inputs: KeyInput[], recovery: string, stopAfterMs: number | null = null): Promise<{ status: number; body: KeysResponse }> {
	const results: KeyResult[] = inputs.map(() => 'skipped');
	let typingMs: number | undefined;
	const done = await queued(agentId, () =>
		attempt(board, agentId, 'keys', null, async (agent) => {
			const pane = agent.herdr.pane;
			if (isOwnPane(board.config, pane)) return { route: null, reason: AGENT_OWN_PANE_KEYS_REASON };
			if (await eventWaitNow(board, agentId)) return { route: null, reason: EVENT_WAIT_REASON };
			const refusal = await pausedInputRefusal(board.config, agentId, pane, agent.hcom === 'paused' ? agent.client : undefined);
			if (refusal) return { route: null, reason: refusal };
			const claim = reserveTerminalInput(board.config, agentId, agent.client);
			if ('reason' in claim) return { route: null, reason: claim.reason };
			try {
				const begun = performance.now();
				for (const [index, input] of inputs.entries()) {
					if (stopAfterMs !== null && index && performance.now() - begun >= stopAfterMs) {
						return { route: 'herdr', reason: `Herdr 打得太慢，後面 ${inputs.length - index} 個沒有送。`, keys: countKeys(inputs.slice(0, index)) };
					}
					const act = await sendPaneInput(board.config, pane, input);
					typingMs = performance.now() - begun;
					if (act.ok) {
						results[index] = 'sent';
						continue;
					}
					results[index] = act.unsure ? 'uncertain' : 'failed';
					const typed = inputs.slice(0, index);
					const left = inputs.length - index - 1;
					const why = act.unsure ? `Herdr 的按鍵指令${act.reason}，可能已經送進去` : `Herdr 沒有送出：${act.reason}`;
					return {
						route: 'herdr',
						reason: `第 ${index + 1} 個按鍵${why}${left ? `；後面 ${left} 個沒有送` : ''}。`,
						...(typed.length && { keys: countKeys(typed) })
					};
				}
				return { route: 'herdr', reason: null, keys: countKeys(inputs) };
			} finally { claim.release(); }
		})
	);
	if (!done.body.ok) recover(board, agentId, recovery);
	else readScreenSoon(board, agentId);
	return { status: done.status, body: { ...done.body, results, ...(typingMs !== undefined && { typingMs }) } };
}

/** How long a 插隊 may take from the request to its answer, and how much of that is kept for logging
 *  and answering: no key is pressed and no screen read after the rest is used up. */
export const STEER_MS = 5_000;
const STEER_ANSWER_MS = 250;
/** How far apart the screen is read again for the queue to be gone. */
const STEER_CHECK_MS = 200;
/** How long Codex gets to show the message back in its input box. */
const STEER_RECALL_MS = 1_000;

const STEER_KEYS: Record<SteerClient, KeyInput[]> = {
	claude: [{ text: CTRL_ENTER }],
	agy: [{ key: 'alt+m' }],
	// The latest message goes back into the input box, and is sent from there into the turn.
	codex: [{ key: 'shift+left' }, { key: 'enter' }]
};

/**
 * 插隊: have the client take its queued messages into the turn it is in now, by its own shortcut, never
 * Esc. The screen is read again first: nothing waiting is an answer of its own, and nothing is pressed
 * over a draft, on a screen that cannot be read, or, with Codex, when the latest message is no longer
 * `expectedText`. It is done once the screen shows it, not once the keys were taken. Queued like a
 * send; the wait in that queue counts against `STEER_MS` too. The messages' text is not logged.
 */
export async function steerAgent(board: Board, agentId: string, expectedText?: string): Promise<{ status: number; body: SteerResponse }> {
	const until = performance.now() + STEER_MS - STEER_ANSWER_MS;
	const left = () => until - performance.now();
	// A timer may fire a little early, so the last moments count as over.
	const over = () => left() <= 10;
	const pressed: KeyInput[] = [];
	/** The messages seen to leave the queue, and those that still waited then. */
	let sent: string[] = [];
	let waiting: string[] = [];
	/** What to say should time run out now. */
	let late: string = STEER_REASON.timedOut;
	/** The status of a refusal, where it is not 409. */
	let refused: number | undefined;
	const refuse = (status: number, reason: string): ActionResult => {
		refused = status;
		return { route: null, reason };
	};

	const run = queued(agentId, () =>
		attempt(board, agentId, 'steer', null, async (agent) => {
			const { client } = agent;
			const { pane } = agent.herdr;
			if (!isSteerClient(client)) return refuse(400, STEER_REASON.unsupported);
			if (isOwnPane(board.config, pane)) return { route: null, reason: STEER_REASON.ownPane };
			if (await eventWaitNow(board, agentId)) return { route: null, reason: EVENT_WAIT_REASON };
			/** The board's settings with no more time for Herdr than is left. */
			const config = () => ({ ...board.config, herdrTimeoutMs: Math.max(1, Math.min(board.config.herdrTimeoutMs, left())) });
			const refusal = await pausedInputRefusal(config(), agentId, pane, agent.hcom === 'paused' ? client : undefined);
			if (over()) return refuse(504, STEER_REASON.timedOut);
			if (refusal) return { route: null, reason: refusal };
			const claim = reserveTerminalInput(board.config, agentId, client);
			if ('reason' in claim) return { route: null, reason: claim.reason };
			try {
				let before: ScreenMessage[] = [];
				/** Why no key is pressed, on the screen as it is now; null when the first may be. */
				const look = async (): Promise<ActionResult | null> => {
					const screen = await readPaneScreen(config(), pane);
					if (over()) return refuse(504, STEER_REASON.timedOut);
					if ('reason' in screen) return refuse(502, STEER_REASON.paneReadFailed);
					before = parseQueuedMessages(client, screen.text).items;
					const latest = before.at(-1);
					if (!latest) return queueShown(client, screen.text) ? { route: null, reason: STEER_REASON.unreadable } : { route: null, reason: null, alreadyDelivered: true };
					// As shown, to the letter: wrapped anew at another width, it cannot be told from another one.
					if (client === 'codex' && expectedText !== undefined && expectedText !== latest.text) return { route: null, reason: STEER_REASON.targetChanged };
					const box = inputForSteer(client, screen.text);
					return box === 'empty' ? null : { route: null, reason: box === 'draft' ? STEER_REASON.draft : STEER_REASON.inputUnreadable };
				};

				const done = (reason: string | null): ActionResult => ({ route: 'herdr', reason, ...(pressed.length && { keys: countKeys(pressed) }) });
				const confirmed = (after: ScreenMessage[] = []): ActionResult => {
					waiting = after.map((message) => message.text);
					sent = (client === 'codex' ? before.slice(-1) : before).map((message) => message.text);
					return done(null);
				};
				/** Codex's input box as it was with the message taken back into it. */
				let recalled: string | null = null;
				const composer = async (): Promise<string | null> => {
					const screen = await readPaneScreen(config(), pane);
					return 'reason' in screen ? null : codexComposer(screen.text);
				};
				for (const input of STEER_KEYS[client]) {
					let stopped: ActionResult | null = null;
					if (pressed.length) {
						// Codex takes a moment to draw it. Anything else in the box is not ours to send.
						const wait = performance.now() + STEER_RECALL_MS;
						while (recalled === null && !over() && performance.now() < wait) {
							const shown = await composer();
							if (shown !== null && isRecalled(before.at(-1)!.text, shown)) recalled = shown;
							else await sleep(50);
						}
						// Never seen back as it was: where the message is now is not known.
						if (recalled === null) return done(STEER_REASON.unconfirmed);
						late = STEER_REASON.leftInInput;
					}
					// Looked at after the voice guard, which reads lists of its own: nothing is waited for
					// between the screen and the key.
					const act = await sendPaneInput(config(), pane, input, async () => {
						if (!pressed.length) stopped = over() ? refuse(504, STEER_REASON.timedOut) : await look();
						// Typed into since: Enter would send that too.
						else if ((await composer()) !== recalled) stopped = done(STEER_REASON.unconfirmed);
						else if (over()) stopped = done(STEER_REASON.leftInInput);
						// Until Herdr answers, the key may have been pressed.
						if (!stopped) late = STEER_REASON.unconfirmed;
						return stopped && (stopped.reason ?? STEER_DELIVERED_TEXT);
					});
					if (act.ok) {
						pressed.push(input);
						late = STEER_REASON.unconfirmed;
						continue;
					}
					if (stopped) {
						// After a key, this is what became of it, not a refusal with a status of its own.
						if (pressed.length) refused = undefined;
						return stopped;
					}
					if (pressed.length) return done(act.unsure ? STEER_REASON.unconfirmed : STEER_REASON.leftInInput);
					return done(act.unsure ? STEER_REASON.unconfirmed : STEER_REASON.keyFailed);
				}
				while (!over()) {
					await sleep(Math.min(STEER_CHECK_MS, Math.max(0, left())));
					if (over()) break;
					const now = await readPaneScreen(config(), pane);
					if ('reason' in now) continue;
					if (client !== 'codex') {
						if (!queueShown(client, now.text)) return confirmed();
						continue;
					}
					const after = parseQueuedMessages(client, now.text).items;
					if (!latestLeft(before, after) || (!after.length && queueShown(client, now.text))) late = STEER_REASON.unconfirmed;
					else if (inputForSteer(client, now.text) === 'empty') return confirmed(after);
					else late = codexComposer(now.text) === recalled ? STEER_REASON.leftInInput : STEER_REASON.unconfirmed;
				}
				return done(late);
			} finally { claim.release(); }
		})
	).then(({ status, body }) => ({
		status: refused ?? status,
		body: { ...body, ...(body.entry.alreadyDelivered && { alreadyDelivered: true as const }) }
	}));
	// Whatever it still waits for (the queue, another list), the page gets its answer in time.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<{ status: number; body: SteerResponse }>((resolve) => {
		timer = setTimeout(() => resolve({ status: 504, body: { ok: false, reason: late, entry: null, logError: null } }), left() + STEER_ANSWER_MS);
	});
	try {
		return await Promise.race([run, timeout]);
	} finally {
		clearTimeout(timer);
		// The race's loser fails unheard.
		run.catch(() => {});
		readScreenSoon(board, agentId);
		if (sent.length) queueChanged(board, agentId, { kind: 'steered', texts: sent, waiting });
		else readQueueSoon(board, agentId);
	}
}

/** Why an agent listed in Herdr is not closed whatever else is found, or null. */
function closeRefusal(board: Board, agent: Agent): string | null {
	// Neither the pane Herdr lists it in nor the one hcom has for it (`hcomTarget`) may be the board's own.
	if (isOwnPane(board.config, agent.herdr.pane)) return AGENT_OWN_PANE_REASON;
	if (agent.hcom === 'unknown') return AGENT_HCOM_UNKNOWN_CLOSE_REASON;
	// `hcom kill` reads `all` and `tag:…` as many agents, never one name.
	const name = agent.hcom === 'linked' ? agent.hcomName! : null;
	return name !== null && (name === 'all' || name.startsWith('tag:')) ? `HCOM 名稱 ${name} 會被 hcom kill 當成多個 Agent，沒有關閉。` : null;
}

/** An agy without a verified HCOM target in the current pane takes the native close path. */
async function closeAgyByProcess(board: Board, agent: Agent): Promise<boolean> {
	if (agent.hcom !== 'linked') return true;
	const target = await hcomTarget(board, agent.hcomName!, agent.herdr.pane);
	return 'reason' in target || !agyCloseLink(agent, target.agent);
}

const agyCloseLink = (agent: Agent, link: HcomAgent) =>
	link.client === 'agy' && link.sessionId === agent.id && link.pane === agent.herdr.pane && isConnected(link);

async function agyCloseInputRefusal(board: Board, sessionId: string, pane: string | null): Promise<string | null> {
	if (pane === null) return '讀不到 Antigravity 的畫面，無法確認它是否閒置且輸入框是空的，所以沒有關閉。請到執行它的終端機，等工作完成後自己結束它，再回看板按一次關閉。';
	const busy = await busyNow(board, sessionId, pane);
	if (busy?.kind === 'working') return '它正在工作，沒有關閉。等它停下後再按一次關閉。';
	if (busy) return `${busy.why}，沒有關閉。請先到 Herdr 查看，等它閒置且輸入框是空的，再按一次關閉。`;
	const input = await notEmptyNow(board, 'agy', pane);
	return input ? `${input.why.split('；')[0]}，沒有關閉。請先到 Herdr 查看，保留或處理草稿後再按一次關閉。` : null;
}

/** What `closeAgent` with `userClose` and `ownClose` is known to come to, from every source read now, for an agent
 *  asking the board to close it (#1021): why it would not be closed, or the pane it is in (null: a
 *  controller Herdr's list does not have) and whether it is a controller whose card is to go too. */
export async function closeOutlook(board: Board, agentId: string): Promise<{ refuse: string } | { pane: string | null; controller: boolean }> {
	const listed = await listedNow(board, agentId);
	const controller = await closesAsController(board, agentId);
	const { helperError } = await board.sources();
	if (controller && helperError) return { refuse: `讀不到 LAT 主控的資料（${helperError}），沒有關閉：現在關閉的話，看板卡片會留著。` };
	if (listed.agent?.switch) return { refuse: AGENT_SWITCH_UNFINISHED_REASON };
	if ('reason' in listed) return listed.reason === AGENT_GONE_REASON && controller ? { pane: null, controller } : { refuse: listed.reason };
	const { agent } = listed;
	if (agent.client === 'agy' && await closeAgyByProcess(board, agent)) {
		const found = await findHeld(board, { id: agentId, client: agent.client }, CLOSE_ACT);
		if ('refuse' in found) return { refuse: found.refuse };
		if ('gone' in found) return { pane: null, controller };
		const refuse = await agyCloseInputRefusal(board, agentId, found.pane);
		return refuse ? { refuse } : { pane: found.pane, controller };
	}
	const refuse = closeRefusal(board, agent);
	if (refuse) return { refuse };
	if (agent.hcom === 'linked') {
		const target = await hcomTarget(board, agent.hcomName!, agent.herdr.pane);
		if ('reason' in target) return { refuse: target.reason };
	}
	return { pane: agent.herdr.pane, controller };
}

/** Whether its own close of it ends a controller too: bound, or on the roster by its reports
 *  alone, and not waiting for its event task (its binding and record stay then). */
async function closesAsController(board: Board, agentId: string): Promise<boolean> {
	if (eventRecordNow(board, agentId)) return false;
	return everyController(await board.current()).some((known) => known.id === agentId) || (await board.sources()).active.some((binding) => binding.session_id === agentId);
}

function ordinaryPauseOf(board: Board, sessionId: string, client: string): PauseRecord | undefined {
	const pause = readPauses(board.config.pausedDir).get(sessionId);
	return pause?.client === client && !isEventWait(pause) ? pause : undefined;
}

function pausedProcessGone(board: Board, pause: PauseRecord, absent: typeof agyAbsent): boolean {
	return !(pause.agy_process && stillRuns(pause.agy_process)) && absent(board.config, pause.session_id);
}

const stillRegistered = (agents: HcomAgent[], sessionId: string) =>
	agents.some((agent) => agent.client === 'agy' && agent.sessionId === sessionId && agent.status !== 'inactive');

/** A stale pause is still closed explicitly. Input and restart never try to use the shell. */
export async function endedPauseReason(board: Board, sessionId: string, client: string): Promise<{ route: null; reason: string; status: 409 } | null> {
	if (client !== 'agy') return null;
	const pause = ordinaryPauseOf(board, sessionId, client);
	if (!pause || !pausedProcessGone(board, pause, agyAbsent)) return null;
	const list = await listAgents(board.config);
	if (!list.ok || stillRegistered(list.agents, sessionId) || !pausedProcessGone(board, pause, agyAbsent)) return null;
	const opening = agyOperation(board.config, sessionId);
	if (opening) return { route: null, reason: opening.refuse, status: 409 };
	const controller = everyController(await board.current()).some((known) => known.id === sessionId);
	const reason = controller ? 'agy 已結束。請在看板按「關閉」清除暫停紀錄，再從「已關閉」接回。' : 'agy 已結束。請從「已關閉」按「接回」。';
	return { route: null, reason, status: 409 };
}

/** Clear an ended session's pause without closing the remaining terminal pane. */
async function closeEndedPause(board: Board, pause: PauseRecord, folder: string | null): Promise<ActionResult> {
	const { config } = board;
	const id = pause.session_id;
	const refuse = (reason: string): ActionResult => ({ route: null, reason, status: 409 });
	const unknown = '無法確認原本的程序已結束，沒有關閉。請到 Herdr 確認，確定已結束後自行關掉原分頁，再按一次關閉。';
	if (!pausedProcessGone(board, pause, agyAbsent)) return refuse(unknown);
	const stops = folder ? null : await listStops(config, Date.parse(pause.paused_at) - 24 * 60 * 60_000);
	const originalFolder = folder || (stops?.ok ? stops.stops.findLast((stop) => stop.client === pause.client && stop.sessionId === id && stop.folder)?.folder : null);
	if (!originalFolder) return refuse('讀不到原本的工作資料夾，沒有清除暫停紀錄。請到 Herdr 查看，確定 agy 已結束後自行關掉原分頁。');
	const list = await listAgents(config);
	if (!list.ok || stillRegistered(list.agents, id)) return refuse(unknown);
	try {
		return withLock(config.pausedDir, () => {
			const blocked = agyOperation(config, id);
			if (blocked) return refuse(blocked.refuse);
			if (pausing.has(id)) return refuse('暫停通訊正在進行，請等操作完成後再關閉。');
			const current = ordinaryPauseOf(board, id, pause.client);
			if (current?.paused_at !== pause.paused_at || typeof current.stop_check === 'object' ||
				current.stop_check !== pause.stop_check || !pausedProcessGone(board, current, agyAbsent))
				return refuse(unknown);
			recordAgyExit(config, id, pause.hcom_name, originalFolder);
			clearOrdinaryPause(config.pausedDir, id, pause);
			if (readPauses(config.pausedDir).has(id)) return refuse('暫停紀錄已變更，請重新整理後再試。');
			return { route: null, reason: null, note: '已清除暫停紀錄，並保留 Herdr 原本的窗格。' };
		});
	} catch {
		return refuse('無法讀寫接回或暫停紀錄，沒有關閉。請先到 Herdr 查看，等看板能讀寫紀錄後再試。');
	}
}

export async function retireEndedAgyPause(board: Board, sessionId: string, folder: string): Promise<string | null> {
	const pause = ordinaryPauseOf(board, sessionId, 'agy');
	if (!pause) return '暫停紀錄已變更，請重新整理後再接回。';
	return (await closeEndedPause(board, pause, folder)).reason;
}

/** The pane `hcom kill` would close for this name, as hcom's list read now has it, or why it is
 *  not closed. hcom's pane may not be the one Herdr lists the agent in. */
async function hcomTarget(board: Board, name: string, pane: string): Promise<{ pane: string; agent: HcomAgent } | { reason: string }> {
	const list = await listAgents(board.config);
	if (!list.ok) return { reason: `讀不到 hcom 的 Agent 清單，無法確認 hcom kill 會關哪個窗格，沒有關閉：${list.reason}` };
	const target = list.agents.find((candidate) => candidate.name === name);
	if (!target) return { reason: `hcom 的 Agent 清單裡已經沒有 @${name}，沒有關閉。` };
	if (isOwnPane(board.config, target.pane)) return { reason: AGENT_OWN_PANE_REASON };
	return { pane: target.pane ?? pane, agent: target };
}

/**
 * Close the agent and its Herdr pane: `hcom kill` when it is linked, `herdr pane close` when it is
 * not. Refused for the pane the board itself runs in, Herdr's or hcom's, and while hcom cannot
 * tell which applies. When the pane is its workspace's last, a CMD tab is opened there first, so
 * the workspace stays (`keepWorkspaceOpen`); hcom's list is read again after that, right before
 * the kill. One hcom has no PID for is ended by the board instead (`untracked-stop.ts`). When hcom's
 * record has no PID for it, every check that can refuse is made before the tab is opened, and a
 * refusal while the record still has none opens nothing; only `hcom kill`'s own refusal ends it, its
 * checks made again. One taken off hcom by such an ending that did not finish needs no kill: its tab
 * is opened only once its client has ended, right before its pane is closed. Done only once its
 * pane is gone; the list is read again then, so it leaves the tab at once. Queued like a send, and
 * with every other close that may take a workspace's last pane. With `userClose` a bound controller's
 * LAT binding ends too and its card goes. One on the roster by its reports alone keeps its card, which
 * the user takes off with a second close (#1008); with `ownClose` (it closes itself, #1021) that card
 * goes at once, as nobody is there to close it again.
 */
interface OwnedAgyClose {
	process: ProcessRun;
	name: string;
	beforeDispatch?: () => boolean;
	/** The user stopped an automation run or it reached its limit. Never type into its pane. */
	terminate?: boolean;
}

/** Anchor the signal to the process incarnation, even if the PID is reused during the command. */
const TERMINATE_OWNED_AGY = `
import os, select, signal, sys
pid, ticks = map(int, sys.argv[1:])
with os.fdopen(os.pidfd_open(pid)) as handle:
    with open(f"/proc/{pid}/stat") as stat:
        seen = int(stat.read().rsplit(")", 1)[1].split()[19])
    if seen != ticks:
        sys.exit(2)
    fd = handle.fileno()
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    signal.pidfd_send_signal(fd, signal.SIGTERM)
    if not poll.poll(5000):
        signal.pidfd_send_signal(fd, signal.SIGKILL)
        if not poll.poll(4000):
            sys.exit(3)
`;

/** Send TERM only, through a handle to this exact run, then wait for the kernel to report exit. */
const TERMINATE_OUTSIDE_HERDR = `
import os, select, signal, sys
pid, ticks, board, wait_ms = map(int, sys.argv[1:])

def stat_fields(process):
    with open(f"/proc/{process}/stat") as stat:
        return stat.read().rsplit(")", 1)[1].split()

try:
    with os.fdopen(os.pidfd_open(pid)) as handle:
        while board:
            if board == pid:
                sys.exit(4)
            board = int(stat_fields(board)[1])
        fields = stat_fields(pid)
        if int(fields[19]) != ticks or fields[0] in ("Z", "X"):
            sys.exit(2)
        fd = handle.fileno()
        poll = select.poll()
        poll.register(fd, select.POLLIN)
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        if not poll.poll(wait_ms):
            sys.exit(3)
except (FileNotFoundError, ProcessLookupError):
    sys.exit(2)
`;

async function agyTerminationRefusal(board: Board, sessionId: string, pane: string): Promise<string | null> {
	for (let check = 0; check <= 4; check++) {
		if (check) await sleep(250);
		const status = await busyNow(board, sessionId, pane);
		const input = await notEmptyNow(board, 'agy', pane);
		if (!input) return null;
		if (input.kind === 'unknown') {
			const shown = await readScreen(board.config, pane, 'detection');
			if ('text' in shown) {
				if (agyQuotaMenu(shown.text)) return null;
				const approvalTail = agyApprovalTail(shown.text);
				const frame = agyInputFrame(approvalTail ?? shown.text, true);
				if (!frame && (approvalTail !== null || status?.kind === 'working' || status?.kind === 'blocked')) return null;
			}
		}
	}
	return '無法確認 Antigravity 沒有未送出的草稿，沒有關閉。請到 Herdr 保存或處理輸入框後再關閉。';
}

function originalAgyExited(pid: number, ticks: number): boolean {
	try {
		const seen = startTicks(pid);
		return seen.ticks === ticks && seen.state === 'Z';
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT';
	}
}

export function closeAgent(board: Board, agentId: string, { userClose = false, ownClose = false, agy }: {
	userClose?: boolean; ownClose?: boolean; agy?: OwnedAgyClose;
} = {}) {
	return queued(agentId, async () => {
		const finishController = async (client: string): Promise<Pick<ActionResult, 'reason' | 'controllerClosed'>> => {
			const opening = client === 'agy' ? agyOperation(board.config, agentId) : null;
			if (opening) return { reason: opening.refuse };
			const result = await closeLatController(board.config, agentId);
			return result.status === 'error'
				? { reason: `LAT 主控關閉失敗：${result.reason ?? '未知錯誤'}` }
				: { reason: null, controllerClosed: true };
		};
		const endsController = async () => {
			const { helperError, active } = await board.sources();
			if (helperError || eventRecordNow(board, agentId)) return false;
			return ownClose ? closesAsController(board, agentId) : active.some((binding) => binding.session_id === agentId);
		};
		const closePause = async (pause: PauseRecord, folder: string | null, controller: boolean): Promise<ActionResult> => {
			const result = await closeEndedPause(board, pause, folder);
			if (result.reason) return result;
			if (controller) return { ...result, ...(await finishController(pause.client)) };
			await board.refresh();
			return result;
		};
		const result = await attempt(board, agentId, 'close', null, async (agent) => {
			const opening = agent.client === 'agy' ? await reconcileAgyOperation(board, agentId) : null;
			if (opening) return { route: null, reason: opening.refuse };
			if (agy && agent.client !== 'agy') return { route: null, reason: '送出關閉的 agy 對話已變更。' };
			if (agent.client === 'agy' && (agy || await closeAgyByProcess(board, agent))) {
				const controller = userClose && await closesAsController(board, agentId);
				const { helperError } = await board.sources();
				if (controller && helperError && !agy?.terminate) return { route: null, reason: tell(`讀不到 LAT 主控的資料（${helperError}）`, CLOSE_ACT, RETRY) };
				const pause = userClose ? ordinaryPauseOf(board, agentId, agent.client) : undefined;
				if (pause && pausedProcessGone(board, pause, agyAbsent)) return closePause(pause, agent.folder, controller);
				return queued(HERDR_CLOSES, () => closeByProcess(board, { id: agentId, client: agent.client, workspace: agent.folder },
					controller ? () => finishController(agent.client) : async () => ({ reason: null }), true, agy));
			}
			const pane = agent.herdr.pane;
			if (agent.client === 'agy' && agyPermissionUnconfirmed(board.config, agentId)) {
				const run = await findAgy(board, agentId, true);
				if (!('pane' in run) || run.pane !== pane || !(await recoverAgyPermission(board.config, agentId, run)))
					return { route: null, reason: agyPermissionRecovery(agentId) };
			}
			const refusal = closeRefusal(board, agent);
			if (refusal) return { route: null, reason: refusal };
			const name = agent.hcom === 'linked' ? agent.hcomName! : null;
			const close = () => queued(HERDR_CLOSES, async (): Promise<ActionResult> => {
				// The pane that will close: hcom's for a linked one.
				const closing = name !== null ? await hcomTarget(board, name, pane) : { pane };
				if ('reason' in closing) return { route: null, reason: closing.reason };
				if (agent.client === 'agy' && 'agent' in closing && !agyCloseLink(agent, closing.agent))
					return { route: null, reason: 'HCOM 的登記已變更，沒有關閉。請重新整理後再按一次關閉。' };
				if ('agent' in closing && (await pidLook(board, agentId, closing.agent)) === 'none') {
					const early = await findUntracked(board, { id: agentId, client: agent.client }, closing.agent, CLOSE_ACT);
					const why = 'refuse' in early ? early.refuse : early.pane !== pane ? paneChanged(pane, early.pane) : null;
					if (why && (await pidLook(board, agentId, closing.agent)) === 'none') return { route: null, reason: why };
				}
				const unended = name === null && readPauses(board.config.pausedDir).get(agentId)?.untracked === true;
				const kept = unended ? { opened: false } : await keepWorkspaceOpen(board.config, closing.pane, agent.folder);
				if ('reason' in kept) return { route: null, reason: `${kept.reason}，沒有關閉，以免工作區跟著關掉。` };
				// A failure after the CMD tab was opened leaves it there: say so.
				let cmdTabNote = kept.opened ? '（已先開好 CMD 分頁，它會留在工作區裡）' : '';
				let route: AgentAction['route'];
				/** End one hcom has no PID for, and close its pane (`listed` null: off hcom's list already);
				 *  null once done. Refused with nothing done, the tab opened for its close goes too. */
				const endHere = async (listed: HcomAgent | null, beforeClose?: BeforeClose): Promise<{ route: AgentAction['route']; reason: string } | null> => {
					const refused = async (why: string) => {
						const tookBack = kept.pane ? await takeBackTab(board, kept.pane) : !kept.opened;
						return { route: null, reason: why + (tookBack ? '' : cmdTabNote) };
					};
					const found = await findUntracked(board, { id: agentId, client: agent.client }, listed, CLOSE_ACT);
					if ('refuse' in found) return refused(found.refuse);
					if (found.pane !== pane) return refused(paneChanged(pane, found.pane));
					const ended = await endUntracked(board, found, listed?.name ?? null, CLOSE_ACT, CLOSE_ACT, beforeClose);
					if (ended.ended) return null;
					return ended.untouched ? refused(ended.reason) : { route: listed ? 'hcom' : 'herdr', reason: ended.reason + cmdTabNote };
				};
				if (name !== null) {
					route = 'hcom';
					const target = await hcomTarget(board, name, pane);
					if ('reason' in target) return { route: null, reason: target.reason + cmdTabNote };
					if (agent.client === 'agy' && !agyCloseLink(agent, target.agent))
						return { route: null, reason: 'HCOM 的登記已變更，沒有關閉。請重新整理後再按一次關閉。' + cmdTabNote };
					if (target.pane !== closing.pane) return { route: null, reason: `hcom 給 @${name} 的窗格在確認期間變了，沒有關閉。${cmdTabNote}` };
					const opening = agent.client === 'agy' ? agyOperation(board.config, agentId) : null;
					if (opening) return { route: null, reason: opening.refuse + cmdTabNote };
					const run = await killAgent(board.config, name);
					if (noTrackedPid(run, target.agent)) {
						const failed = await endHere(target.agent);
						if (failed) return failed;
					} else if (run.timedOut) return { route, reason: `hcom kill ${run.failure}，結果不明；請到 Herdr 查看。${cmdTabNote}` };
					else if (run.failure) return { route, reason: `hcom kill 失敗：${run.failure}${cmdTabNote}` };
				} else if (unended) {
					// Taken off hcom by an ending that did not finish: the same checks again, and the CMD
					// tab only once the client has ended, right before its pane is closed.
					route = 'herdr';
					const failed = await endHere(null, async () => {
						const opened = await keepWorkspaceOpen(board.config, pane, agent.folder);
						if ('reason' in opened) return opened.reason;
						if (opened.opened) cmdTabNote = '（已先開好 CMD 分頁，它會留在工作區裡）';
						return null;
					});
					if (failed) return failed;
				} else {
					route = 'herdr';
					const opening = agent.client === 'agy' ? agyOperation(board.config, agentId) : null;
					if (opening) return { route: null, reason: opening.refuse + cmdTabNote };
					const act = await closePane(board.config, pane);
					if (!act.ok) return { route, reason: herdrReason(act, 'close') + cmdTabNote };
				}
				const closed = await paneGone(board, pane);
				if (closed !== true) return { route, reason: `已送出關閉指令，但無法確認已關閉：${closed}；請到 Herdr 查看。${cmdTabNote}` };
				const controller = userClose && (await endsController()) ? await finishController(agent.client) : { reason: null };
				if (controller.reason) return { route, reason: controller.reason + cmdTabNote };
				// A paused one is over: nothing is left to resume. One that cannot be removed now goes at a read, its pane gone.
				// A 事件等待 record stays: its controller is closed to wait for its event task (#764).
				try {
					clearOrdinaryPause(board.config.pausedDir, agentId);
				} catch {}
				if (!controller.controllerClosed) await board.refresh();
				return { route, ...controller };
			});
			if (agent.client !== 'claude' && agent.client !== 'codex') return close();
			const claim = reserveTerminalInput(board.config, agentId, agent.client);
			if ('reason' in claim) return { route: null, reason: claim.reason };
			return close().finally(claim.release);
		}, userClose && !agy ? async (agent) => {
			const controller = everyController(await board.current()).find((known) => known.id === agentId);
			if (eventRecordNow(board, agentId)) return null;
			const pause = ordinaryPauseOf(board, agentId, 'agy');
			const opening = pause || controller?.client === 'agy' ? await reconcileAgyOperation(board, agentId) : null;
			if (opening) return { route: null, reason: opening.refuse, status: 409 };
			if (!controller && !pause) return null;
			const { helperError } = await board.sources();
			if (controller && helperError) return { route: null, reason: tell(`讀不到 LAT 主控的資料（${helperError}）`, CLOSE_ACT, RETRY) };
			if (pause) {
				const folder = agent?.client === 'agy' && agent.pausedUnconfirmed ? agent.folder : null;
				return closePause(pause, controller?.workspace || folder, !!controller);
			}
			return controller ? queued(HERDR_CLOSES, () => closeByProcess(board, controller, () => finishController(controller.client))) : null;
		} : undefined);
		if (result.body.entry.controllerClosed) await board.refresh();
		return result;
	});
}

/**
 * Close by the process holding the conversation when the roster cannot route the close to HCOM.
 * A listed agy taking this path must be idle with an empty input. When closing a controller,
 * finish its binding only once no client is left.
 */
async function closeByProcess(board: Board, controller: Pick<Controller, 'id' | 'client' | 'workspace'>, finish: () => Promise<Pick<ActionResult, 'reason' | 'controllerClosed'>>, guardAgyInput = false, owned?: OwnedAgyClose): Promise<ActionResult> {
	const { config } = board;
	const target = { id: controller.id, client: controller.client };
	const found = await findHeld(board, target, CLOSE_ACT);
	if ('refuse' in found) return { route: null, reason: found.refuse };
	if ('gone' in found) {
		const opening = target.client === 'agy' ? agyOperation(config, target.id) : null;
		if (opening) return { route: null, reason: opening.refuse, status: 409 };
		return { route: null, ...(guardAgyInput ? { reason: tell('它的程序剛剛結束了', CLOSE_ACT, RETRY) } : await finish()) };
	}
	if (owned && !found.processes.some(({ pid, ticks }) => pid === owned.process.pid && ticks === owned.process.ticks))
		return { route: null, reason: '送出關閉的 agy 程序已變更。' };
	const { pane } = found;
	if (pane === null) {
		if (target.client === 'agy') return { route: null, reason: await agyCloseInputRefusal(board, target.id, pane) };
		return closeOutsideHerdr(board, target, found, finish);
	}
	if (!owned?.terminate && target.client === 'agy' && agyPermissionUnconfirmed(config, target.id) &&
		(found.processes.length !== 1 || !(await recoverAgyPermission(config, target.id, found.processes[0]))))
		return { route: null, reason: agyPermissionRecovery(target.id) };
	if (guardAgyInput && !owned?.terminate) {
		const reason = await agyCloseInputRefusal(board, target.id, pane);
		if (reason) return { route: null, reason };
	}
	const kept = owned?.terminate ? { opened: false, pane: null } : await keepWorkspaceOpen(config, pane, controller.workspace);
	if ('reason' in kept) return { route: null, reason: `${kept.reason}，沒有關閉，以免工作區跟著關掉。` };
	let cmdTabNote = kept.opened ? '（已先開好 CMD 分頁，它會留在工作區裡）' : '';
	const refused = async (why: string): Promise<ActionResult> => {
		const tookBack = kept.pane ? await takeBackTab(board, kept.pane) : !kept.opened;
		return { route: null, reason: why + (tookBack ? '' : cmdTabNote) };
	};
	const now = await findHeld(board, target, CLOSE_ACT);
	if ('refuse' in now) return refused(now.refuse);
	if ('gone' in now) return refused(tell('它的程序剛剛結束了', CLOSE_ACT, RETRY));
	if (!sameClient(found, now)) return refused('它剛剛換了分頁或程序，所以沒有關閉。請再按一次關閉。');
	if (owned) {
		const listed = await listAgents(config);
		const claims = listed.ok ? listed.agents.filter((entry) => entry.name === owned.name || (entry.client === 'agy' && entry.sessionId === target.id)) : [];
		const [claim] = claims;
		const boot = linuxBootId();
		if (claims.length !== 1 || claim.name !== owned.name || claim.client !== 'agy' || claim.sessionId !== target.id ||
			claim.pane !== pane || !isConnected(claim) || !claim.processBound || !boot || claim.processIdentity !== `linux:${boot}:${owned.process.ticks}`)
			return refused('原本的 agy 程序或 HCOM 登記已變更，沒有關閉。請查看後再試。');
	}
	if (guardAgyInput) {
		const reason = await (owned?.terminate ? agyTerminationRefusal : agyCloseInputRefusal)(board, target.id, pane);
		if (reason) return refused(reason);
	}
	if (owned && !agyHoldsSession(owned.process, target.id))
		return refused('原本的 agy 程序或對話已變更，沒有關閉。請查看後再試。');
	if (runsLeft(now.processes).length !== now.processes.length) return refused('它剛剛換了分頁或程序，所以沒有關閉。請再按一次關閉。');
	const opening = target.client === 'agy' ? agyOperation(config, target.id) : null;
	if (opening) return refused(opening.refuse);
	const failed = (reason: string): ActionResult => ({ route: 'herdr', pane, reason: reason + cmdTabNote });
	if (owned?.beforeDispatch && !owned.beforeDispatch()) return refused('事件任務已變更，沒有關閉。');
	if (owned?.terminate) {
		const { pid, ticks } = owned.process;
		const stop = await runCommand(['uv', 'run', '--offline', '--no-project', '--python', '/usr/bin/python3', 'python', '-c', TERMINATE_OWNED_AGY], [String(pid), String(ticks)], { timeoutMs: EXIT_WAIT_MS });
		if (stillRuns(owned.process)) return failed(`無法確認 Antigravity 已停止${stop.failure ? '，停止指令失敗或逾時' : ''}；請到 Herdr 結束原本的程序。`);
		const active = await whyNotOver(board, target, now);
		if (active) return failed(`原本的 Antigravity 已停止，但${active}；請到 Herdr 查看。`);
		const after = await paneProcess(config, pane);
		if ('reason' in after) return after.missing ? { route: 'herdr', pane, ...await finish() } : failed(`原本的 Antigravity 已停止，但讀不到窗格；請到 Herdr 查看。`);
		if (!after.foreground.every((entry) => entry.pid === after.shellPid || (entry.pid === pid && originalAgyExited(pid, ticks))))
			return failed('原本的 Antigravity 已停止，但窗格已在執行其他程序；請到 Herdr 查看。');
		const keptAfterStop = await keepWorkspaceOpen(config, pane, controller.workspace);
		if ('reason' in keptAfterStop) return failed(`原本的 Antigravity 已停止，但${keptAfterStop.reason}，沒有關閉窗格，以免工作區跟著關掉。`);
		if (keptAfterStop.opened) cmdTabNote = '（已先開好 CMD 分頁，它會留在工作區裡）';
	}
	const act = await closePane(config, pane);
	if (!act.ok) return failed(herdrReason(act, 'close'));
	const closed = await paneGone(board, pane);
	if (closed !== true) return failed(`已送出關閉指令，但無法確認已關閉：${closed}；請到 Herdr 查看。`);
	// Agy can outlive its closed terminal pane while it shuts down.
	const agyDeadline = target.client === 'agy' ? performance.now() + EXIT_WAIT_MS : null;
	let left = runsLeft(now.processes);
	for (let check = 1; left.length; check++) {
		const delay = agyDeadline === null
			? (check < CLOSE_CHECKS ? CLOSE_CHECK_MS : 0)
			: Math.min(CLOSE_CHECK_MS, agyDeadline - performance.now());
		if (delay <= 0) break;
		await sleep(delay);
		left = runsLeft(now.processes);
	}
	if (left.length) return failed(`它的窗格已經關掉，但程序還在執行（PID ${left.map(({ pid }) => pid).join('、')}）；請稍後再關閉一次，還是一樣就自己結束這個程序。`);
	// Someone may have resumed it elsewhere meanwhile: its LAT binding is that one's then.
	const again = await whyNotOver(board, target, now);
	if (again) return failed(`它的窗格已經關掉，但${again}，所以主控沒有標成已關閉；請重新整理後看它的狀態，要關再關閉一次。`);
	const resumed = target.client === 'agy' ? agyOperation(config, target.id) : null;
	if (resumed) return failed(resumed.refuse);
	const done = await finish();
	if (done.reason) return failed(done.reason);
	try {
		clearOrdinaryPause(config.pausedDir, controller.id);
	} catch {
		// Its pane is gone, so a later read removes it.
	}
	return { route: 'herdr', pane, ...done };
}

async function closeOutsideHerdr(
	board: Board,
	target: { id: string; client: string },
	found: HeldClient<string | null>,
	finish: () => Promise<Pick<ActionResult, 'reason' | 'controllerClosed'>>
): Promise<ActionResult> {
	const failed = (reason: string): ActionResult => ({ route: null, reason });
	const changed = '它的程序或所在位置剛剛變了，沒有關閉。請再按一次關閉。';
	const now = await findHeld(board, target, CLOSE_ACT, { inventoryBeforeScan: true });
	if ('refuse' in now) return failed(now.refuse);
	if ('gone' in now || !sameClient(found, now)) return failed(changed);
	const [{ pid, ticks }] = now.processes;
	const deadline = performance.now() + EXIT_WAIT_MS;
	const stop = await runCommand(
		['uv', 'run', '--offline', '--no-project', '--python', '/usr/bin/python3', 'python', '-c', TERMINATE_OUTSIDE_HERDR],
		[String(pid), String(ticks), String(process.pid), String(EXIT_WAIT_MS)],
		{ timeoutMs: EXIT_WAIT_MS + 1_000 }
	);
	if (stop.code === 2) return failed(changed);
	if (stop.code === 4) return failed('看板是在這個程序底下啟動的，所以沒有關閉。');
	let left = runsLeft(now.processes);
	while (!stop.failure && left.length && performance.now() < deadline) {
		await sleep(Math.min(50, deadline - performance.now()));
		left = runsLeft(now.processes);
	}
	if (left.length) return failed(`無法關閉，程序仍在執行（PID ${left.map(({ pid }) => pid).join('、')}）。請到執行它的終端機查看。`);
	if (stop.failure) return failed(`無法確認程序 ${pid} 已由看板關閉，請重新整理後查看。`);
	const again = await whyNotOver(board, target, now);
	if (again) return failed(`原本的程序已結束，但${again}。請重新整理後查看。`);
	const done = await finish();
	if (done.reason) return failed(done.reason);
	try {
		clearOrdinaryPause(board.config.pausedDir, target.id);
	} catch {}
	return { route: null, ...done };
}

/** Why a close of one hcom has no PID for stops when Herdr has it in another pane than it was asked for. */
const paneChanged = (asked: string, found: string) => `查到的窗格剛剛變了（${asked}、${found}），沒有關閉；先不要結束或關閉任何窗格，重新整理後${CLOSE_ACT.again}。`;

/** True once Herdr no longer has the pane; otherwise why that is not known. */
async function paneGone(board: Board, pane: string): Promise<true | string> {
	let why = '';
	for (let check = 0; check < CLOSE_CHECKS; check++) {
		if (check) await sleep(CLOSE_CHECK_MS);
		const exists = await paneExists(board.config, pane);
		if ('reason' in exists) why = exists.reason;
		else if (!exists.exists) return true;
		else why = '它的 Herdr 窗格還在';
	}
	return why;
}

/** The line that has the client run `hcom start --as <name>` in its own pane. Claude Code runs a `!`
 *  line as a shell command itself. Codex runs one without a turn, so none of its hooks binds the
 *  agent again and hcom soon marks it failed; asked in words instead, it runs the command in one
 *  short turn. Agy gets the same request: a pasted ! line still goes to the model, and using agy's
 *  interactive shell mode runs hcom start without binding the agent's hooks. */
export function reconnectText(client: string, name: string): string {
	const command = `hcom start --as ${name}`;
	return client === 'claude' ? `!${command}` : `Run this shell command exactly and do nothing else: ${command}`;
}

/**
 * Pause the agent's HCOM link: write its pause record, then `hcom stop` it. Its process and Herdr
 * pane stay. Only for an agent linked now, under its own session in hcom's list read now, never in
 * the board's own pane. Done once a list read after the stop no longer has it on its link; one that
 * still has it gets its record removed again. When no list can be read the record stays (it is the
 * only way back to the name) and the page shows that the link cannot be told. Queued like a send.
 */
export function pauseAgent(board: Board, agentId: string) {
	return queued(agentId, () =>
		attempt(board, agentId, 'pause', null, (agent) => pauseLink(board, agentId, agent))
	);
}

/** Pause a verified link while the caller owns the conversation queue. */
export async function pauseLink(
	board: Board, agentId: string, agent: Pick<Agent, 'id' | 'client' | 'hcom' | 'hcomName' | 'noHooks'> & { herdr: Pick<Agent['herdr'], 'pane'> },
	switching?: { markId?: string; switchId: string; beforeSend: (run: ProcessRun) => string | null }
): Promise<ActionResult> {
	const { config } = board;
	if (await eventWaitRead(board, agentId)) return { route: null, reason: EVENT_WAIT_REASON };
	const opening = agent.client === 'agy' ? await reconcileAgyOperation(board, agentId, switching?.markId, switching?.switchId) : null;
	if (opening) return { route: null, reason: opening.refuse };
	if (isOwnPane(config, agent.herdr.pane)) return { route: null, reason: AGENT_OWN_PANE_PAUSE_REASON };
	if (agent.noHooks) return { route: null, reason: AGENT_NO_HOOKS_PAUSE_REASON };
	if (agent.hcom !== 'linked') {
		const why = { paused: '它已經暫停通訊', none: '它沒有接 HCOM', unknown: 'hcom 的清單讀不到，不知道它有沒有接 HCOM' }[agent.hcom];
		return { route: null, reason: `${why}，沒有暫停通訊。` };
	}
	const name = agent.hcomName!;
	if (!ONE_AGENT_NAME.test(name)) return { route: null, reason: `HCOM 名稱 ${name} 會被 hcom 當成多個 Agent，沒有暫停通訊。` };
	const hold = agent.client === 'agy' ? await agyHeld(board, agentId, switching?.switchId, switching?.markId) : null;
	if (hold) return { route: null, reason: hold };
	const agy = agent.client === 'agy' ? await agyAtInput(board, agentId) : null;
	if (agy && 'refuse' in agy) return { route: null, reason: `${agy.refuse}，沒有暫停通訊。` };
	if (agy && agy.name !== name) return { route: null, reason: '它的通訊名稱已變更，請確認看板更新後再暫停。' };
	const bootId = supportsPauseExit(agent.client) ? linuxBootId() : undefined;
	const run = bootId ? await pausedClientRun(config, { id: agentId, client: agent.client }, agent.herdr.pane) : undefined;
	const list = await listAgents(config);
	if (!list.ok) return { route: null, reason: `讀不到 hcom 的 Agent 清單，沒有暫停通訊：${list.reason}` };
	const target = list.agents.find((candidate) => candidate.name === name);
	if (switching && target?.status !== 'listening') return { route: null, reason: 'agy 尚未閒置，請等這回合結束再切換。' };
	if (!target || target.sessionId !== agent.id || (agy && target.client !== 'agy')) return { route: null, reason: `hcom 的 Agent 清單裡已經沒有這個 Agent 的 @${name}，沒有暫停通訊。` };
	// hcom's pane for it may not be the one Herdr lists it in; one hcom does not know is not the board's.
	if (isOwnPane(config, target.pane)) return { route: null, reason: AGENT_OWN_PANE_PAUSE_REASON };
	const record: PauseRecord = {
		session_id: agent.id!, hcom_name: name, client: agent.client, pane: agy?.pane ?? agent.herdr.pane, paused_at: new Date().toISOString(),
		...(agy && { agy_process: { pid: agy.pid, ticks: agy.ticks } }),
		...(bootId && run && { client_process: { ...run, boot_id: bootId } })
	};
	// One record per session: a pause's would take the place of its 事件等待 record, closed or
	// still running, and its event task would no longer bring it back.
	if (eventRecordNow(board, record.session_id)) return { route: null, reason: EVENT_WAIT_PAUSE_REASON };
	const token = agy && withLock(config.pausedDir, () =>
		reserveAgyInput(config, agentId, agy, 'pause', name, () => rememberAgyPause(config.pausedDir, record)));
	if (token && 'refuse' in token) return { route: null, reason: token.refuse };
	let keepToken = false;
	pausing.add(record.session_id);
	try {
		if (agy) {
			const ready = await agyAtInput(board, agentId, { expected: agy, requireGuard: true, requireListening: !!switching });
			if ('refuse' in ready) return { route: null, reason: `${ready.refuse}，沒有暫停通訊。` };
			if (eventRecordNow(board, record.session_id)) return { route: null, reason: EVENT_WAIT_PAUSE_REASON };
			const invalid = switching?.beforeSend(ready);
			if (invalid) return { route: null, reason: invalid };
			const opening = agyOperation(config, agentId, switching);
			if (opening) return { route: null, reason: opening.refuse };
		}
		try {
			record.stop_check = { pid: process.pid, ticks: startTicks(process.pid).ticks };
			withLock(config.pausedDir, () => {
				if (isEventWait(readPause(config.pausedDir, record.session_id))) throw new Error('這段對話正在等待事件');
				writePause(config.pausedDir, record);
			});
		} catch (error) {
			return { route: null, reason: `暫停紀錄寫不進去，沒有暫停通訊：${(error as Error).message}` };
		}
		if (token && !token.sending()) {
			try {
				withLock(config.pausedDir, () => clearOrdinaryPause(config.pausedDir, record.session_id, record));
			} catch {
				// The next fresh read can reconcile the pause after storage is writable again.
			}
			return { route: null, reason: '看板寫不進操作紀錄，沒有暫停通訊。' };
		}
		const stop = await stopAgent(config, name);
		const after = await afterStop(board, record.session_id, stop, agy !== null);
		if (agy && after !== 'stopped' && (stop.timedOut || after !== 'linked')) {
			keepToken = true;
			token?.unknown();
		}
		if (after !== 'linked' || keepToken) {
			try {
				withLock(config.pausedDir, () => finishPauseCheck(config.pausedDir, record));
			} catch (error) {
				return { route: 'hcom', reason: `暫停紀錄更新失敗：${(error as Error).message}。請查看通訊狀態。` };
			}
		}
		const stopped = stop.failure ? `hcom stop ${stop.timedOut ? stop.failure : `失敗：${stop.failure}`}` : null;
		if (after === 'stopped') return { route: 'hcom', reason: null };
		if (keepToken) return { route: 'hcom', reason: '暫停結果不明。請先查看它的通訊狀態。' };
		if (after === 'linked') {
			try {
				if (agy) clearReconnectedAgyPause(config.pausedDir, record);
				else withLock(config.pausedDir, () => clearOrdinaryPause(config.pausedDir, record.session_id));
			} catch {
				// Still on its link, so a later read removes it.
			}
			return { route: 'hcom', reason: `${stopped ?? '已送出 hcom stop'}，重讀清單它仍接著 HCOM，沒有暫停通訊。` };
		}
		return { route: 'hcom', reason: `${stopped ? `${stopped}，` : ''}讀不到 hcom 的清單，無法確認是否已暫停通訊：${after.reason}。暫停紀錄先保留，讀到清單後看板會自己判斷。` };
	} finally {
		if (!keepToken) token?.release();
		pausing.delete(record.session_id);
		await board.refresh();
	}
}

/**
 * Resume a paused agent's HCOM link: type the reconnect line into its input box through Herdr,
 * then wait for hcom's list to have the same session on its link under the name it was paused with.
 * The same name under another session is not it. Refused while it works or waits at a prompt (the
 * line would not reach its input box) and while another session holds the name. Its pause record
 * is removed once it is back, and kept otherwise. Queued like a send.
 */
export function unpauseAgent(board: Board, agentId: string) {
	return queued(agentId, () =>
		attempt(board, agentId, 'unpause', null, async (agent) => {
			const { config } = board;
			if (await eventWaitRead(board, agentId)) return { route: null, reason: EVENT_WAIT_REASON };
			const opening = agent.client === 'agy' ? await reconcileAgyOperation(board, agentId) : null;
			if (opening) return { route: null, reason: opening.refuse };
			if (agent.hcom !== 'paused') {
				const why = { linked: '它已經接著 HCOM', none: '它沒有暫停通訊', unknown: 'hcom 的清單讀不到，無法確認它是否仍暫停通訊' }[agent.hcom];
				return { route: null, reason: `${why}，沒有送出接回指令。` };
			}
			// Read now: typing the line into a process with no hooks only looks as if it worked.
			if (relinkable(agent.client)) {
				const info = await paneProcess(config, agent.herdr.pane);
				const hooks = 'reason' in info ? 'unknown' : judgeHooks(info, agent.client);
				if (hooks === 'none') return { route: null, reason: AGENT_NO_HOOKS_UNPAUSE_REASON };
				if (hooks === 'unknown') return { route: null, reason: `確認不了它的程序有沒有經 hcom 啟動${'reason' in info ? `（${info.reason}）` : ''}，沒有送出接回指令；暫停紀錄保留，等確認得到再按。` };
			}
			const ended = await endedPauseReason(board, agentId, agent.client);
			if (ended) return ended;
			const agy = agent.client === 'agy' ? await agyAtInput(board, agentId) : null;
			if (agy && 'refuse' in agy) return { route: null, reason: `${agy.refuse}，沒有恢復通訊。` };
			if (agy?.name) return { route: null, reason: '它已連上 HCOM，請查看更新後的通訊名稱。' };
			const record = agy ? await agyPauseForInput(config, agentId, agy) : readPause(config.pausedDir, agentId);
			if (!record || isEventWait(record)) return { route: null, reason: '找不到它的暫停紀錄，沒有送出接回指令。' };
			const name = record.hcom_name;
			if (!ONE_AGENT_NAME.test(name)) return { route: null, reason: `暫停紀錄裡的 HCOM 名稱 ${name} 不能打進接回指令，沒有送出。` };
			if (agent.status === 'working' || agent.status === 'blocked') {
				const why = agent.status === 'working' ? '它正在工作' : '它停在需要核准的確認畫面';
				return { route: null, reason: `${why}，接回指令送不進輸入框，沒有送出；等它停下再按「恢復通訊」。` };
			}
			const listedAt = Date.now();
			const list = await listAgents(config);
			if (!list.ok) return { route: null, reason: `讀不到 hcom 的 Agent 清單，沒有送出接回指令：${list.reason}` };
			if (agy && linkedAgain(list.agents, agentId, true)) return { route: null, reason: '它已連上 HCOM，請查看更新後的通訊名稱。' };
			if (list.agents.some((other) => other.name === name && (other.sessionId !== record.session_id || (agy && other.client !== 'agy')) && isConnected(other))) {
				return { route: null, reason: `@${name} 這個名稱已經被另一個 session 用著，沒有送出接回指令；暫停紀錄保留。` };
			}
			if (agy && record.agy_process && !settleAgyInput(config, agentId, record.agy_process, 'pause', name, listedAt))
				return { route: null, reason: '暫停通訊仍在進行或結果不明。請先查看它的通訊狀態。' };
			const text = reconnectText(agent.client, name);
			const token = agy && reserveAgyInput(config, agentId, agy, 'unpause', String(Date.parse(record.paused_at)));
			if (token && 'refuse' in token) return { route: null, reason: token.refuse };
			if (agy && agyInputPending(config, agentId, agy, 'exit')) {
				token?.release();
				return { route: null, reason: '重新啟動仍在進行或結果不明。請先到 Herdr 查看。' };
			}
			const pane = agy?.pane ?? agent.herdr.pane;
			const act = await promptPane(board, agentId, agent.client, pane, text, agy ? async () => {
				const ready = await agyAtInput(board, agentId, { expected: agy, reclaimName: name, requireGuard: true });
				if ('refuse' in ready) return ready.refuse;
				if (eventRecordNow(board, agentId)) return EVENT_WAIT_REASON;
				const opening = agyOperation(config, agentId);
				if (opening) return opening.refuse;
				return token && !token.sending() ? '看板寫不進操作紀錄。' : null;
			} : undefined, { pausedClient: agent.client });
			if (agy && !act.ok && act.code === 'agy_held') {
				token?.release();
				return { route: null, reason: `${act.reason}，沒有恢復通訊。`, pane };
			}
			if (!act.ok && (!agy || (!act.timedOut && act.code !== null))) {
				token?.release();
				return { route: 'herdr', reason: herdrReason(act, 'unpause'), text, pane };
			}
			const back = await waitForLink(board, record, agy);
			if (back !== true) {
				token?.unknown();
				return { route: 'herdr', reason: agy ? back : `已送出接回指令，但${back}`, text, pane };
			}
			token?.release();
			try {
				if (agy) clearReconnectedAgyPause(config.pausedDir, record);
				else withLock(config.pausedDir, () => clearOrdinaryPause(config.pausedDir, record.session_id, record));
			} catch {
				// Back on its link, so a later read removes it.
			}
			await board.refresh();
			return { route: 'herdr', reason: null, text };
		}, () => endedPauseReason(board, agentId, 'agy'))
	);
}

/** True once hcom's list has the record's session on its link under its name; otherwise what the
 *  last read said when the wait ran out, and what becomes of the record. */
async function waitForLink(board: Board, record: PauseRecord, agy: { pid: number; ticks: number } | null): Promise<true | string> {
	const seconds = Math.round(board.config.unpauseWaitMs / 1000);
	const until = Date.now() + board.config.unpauseWaitMs;
	let why = '';
	for (let first = true; first || Date.now() < until; first = false) {
		if (!first) await sleep(agy ? Math.min(UNPAUSE_CHECK_MS, Math.max(0, until - Date.now())) : UNPAUSE_CHECK_MS);
		const remaining = until - Date.now();
		if (agy && remaining <= 0) return why || '恢復通訊結果不明。請先到 Herdr 查看。';
		const list = await listAgents(agy ? { ...board.config, hcomListTimeoutMs: Math.min(board.config.hcomListTimeoutMs, remaining) } : board.config);
		if (!list.ok) {
			why = agy ? `恢復通訊結果不明。${list.reason}，請先到 Herdr 查看。` : `讀不到 hcom 的清單，無法確認是否接回：${list.reason}。暫停紀錄保留，讀到清單後看板會自己判斷。`;
			continue;
		}
		const back = linkedAgain(list.agents, record.session_id, agy !== null);
		if (agy) {
			if (back) {
				const found = await findAgy(board, record.session_id, true);
				if ('pid' in found && found.name !== null && found.pid === agy.pid && found.ticks === agy.ticks) return true;
			}
			why = '恢復通訊結果不明。請先到 Herdr 查看是否在詢問權限，或等看板顯示通訊已連上。';
			continue;
		}
		if (back?.name === record.hcom_name) return true;
		const other = list.agents.find((agent) => agent.name === record.hcom_name && isConnected(agent));
		// Its own session back under another name is linked all the same: the next read removes the record.
		why = back
			? `它以另一個名稱 @${back.name} 接回 HCOM，不是暫停時的 @${record.hcom_name}；暫停紀錄會在下次讀取時清除。`
			: `${seconds} 秒內它沒有以原本的 @${record.hcom_name} 回到 hcom 的清單${other ? `（清單上的 @${record.hcom_name} 是另一個 session，不算接回）` : ''}。暫停紀錄保留，可以再按一次「恢復通訊」。`;
	}
	return why;
}
