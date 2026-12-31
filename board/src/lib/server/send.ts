// Sending a message to a controller: the text is typed into the controller's client input and
// submitted, the way the stall watcher nudges an agent. Never an HCOM message, so the controller
// treats it as the user typing in that tab. One attempt, no retry, no other channel. A controller
// whose HCOM link is paused is typed into through Herdr instead, as an agent hcom does not reach.
// One closed for its event task gets nothing (`event-wait.ts`). A delivered controller (its LAT ended) is sent to like any other: its conversation is still there, and sending does not activate LAT again.
import { randomUUID } from 'node:crypto';
import { EVENT_WAIT_REASON } from '../board/event-tasks.ts';
import { CLOSED_REASON, ENDED_REASON, UNKNOWN_CONTROLLER_REASON, type SendResponse, type SentMessage } from '../board/messages.ts';
import { agyHeld } from './agy-resume.ts';
import type { Board } from './board.ts';
import { closedNow } from './closed-now.ts';
import type { BoardConfig } from './config.ts';
import { eventRecordNow, eventWaitNow } from './event-wait.ts';
import { runCommand } from './external.ts';
import { listControllers } from './helper.ts';
import { findAgent, inactiveAgy, listAgents } from './hcom.ts';
import { agentCommand, listHerdrAgents, readScreen, type HerdrAct } from './herdr.ts';
import { claudePickerOpen } from './native-model-screen.ts';
import { isPaused } from './model.ts';
import { pausedInputRefusal, pausedLinkRefusal, readPauses } from './paused.ts';
import { reserveTerminalInput } from './peer-records.ts';
import { typing, typingOver } from './relayed.ts';
import { appendSent } from './sent-log.ts';
import { spokenInjectRefusal } from './voice-terminal.ts';

/**
 * The text as it is typed: the command writes it to the terminal unchanged and then sends a
 * carriage return to submit. A line feed inside the text is a new line in the client's input box;
 * a carriage return would submit early and split the message, so none may be left in it.
 * Nothing else is changed.
 */
export function typedText(text: string): string {
	return text.replace(/\r\n?/g, '\n');
}

/**
 * What a Codex controller is given for a message that starts with `/lat`: Codex mentions a skill
 * with `$lat`, and `/lat` means nothing to it. Only a leading `/lat` followed by white space or the
 * end is changed; `/latest` and a `/lat` inside the text are not. Every other client gets the text
 * as it is. Every message the board types into a controller goes through here.
 */
export function forClient(client: string, text: string): string {
	return client === 'codex' ? text.replace(/^\/lat(?=\s|$)/, '$$lat') : text;
}

// The input command reads these as its own flags when one is a whole argument, wherever it stands
// (there is no way to mark an argument as text: after `--` the `--` itself is typed too). `--enter`
// is dropped, `--help` and `-h` print usage and type nothing, `--name` takes the next argument and
// `--go` is swallowed. Any other text, option-like or not, is typed as given.
const OWN_FLAGS = new Set(['--help', '-h', '--name', '--go', '--enter']);

/**
 * The input command's argument lists, in order, that together type the text and submit once. The
 * text is one argument and one call, except text that is exactly one of the command's own flags:
 * its first character goes first, then the rest with the submit, so the client's input box ends up
 * holding the very same characters.
 */
export function injectCalls(text: string): string[][] {
	if (!OWN_FLAGS.has(text)) return [[text, '--enter']];
	return [[text.slice(0, 1)], [text.slice(1), '--enter']];
}

/** Why text was not typed in; `unsure` when the command ran out of time: the text may be in, even sent. */
interface InputFailure {
	reason: string;
	unsure: boolean;
}

/** Runs one call of the input command; resolves with why it failed, or null when it succeeded. */
async function runInject(config: BoardConfig, hcomName: string, args: string[]): Promise<InputFailure | null> {
	const timeout = config.injectTimeoutMs;
	// The command prints its reason on standard output; standard error may only hold notices.
	const run = await runCommand(config.injectCommand, [hcomName, ...args], { timeoutMs: timeout, failureFrom: 'stdout-first' });
	if (run.failure === null) return null;
	if (run.timedOut) return { reason: `輸入到 @${hcomName} 的分頁逾時（${timeout / 1000} 秒），文字可能已經打進輸入框但沒有送出。`, unsure: true };
	return { reason: `輸入到 @${hcomName} 的分頁失敗：${run.failure}`, unsure: false };
}

const CLAUDE_MENU_REASON = 'Claude 的模型或思考強度選單仍開著，沒有送出。請先到 Herdr 關閉選單再試。';

async function claudeMenuRefusal(config: BoardConfig, pane: string): Promise<string | null> {
	const screen = await readScreen(config, pane, 'recent', 120, 'ansi');
	return 'text' in screen && claudePickerOpen(screen.text)
		? CLAUDE_MENU_REASON : null;
}

async function claudeLinkedMenuRefusal(config: BoardConfig, sessionId: string, hcomName: string): Promise<string | null> {
	const [links, herdr] = await Promise.all([listAgents(config), listHerdrAgents(config)]);
	const link = links.ok ? findAgent(links.agents, 'claude', sessionId, [hcomName]) : undefined;
	const panes = herdr.ok ? herdr.agents.filter((agent) => agent.client === 'claude' && agent.sessionId === sessionId) : [];
	// Refuse only when the menu is positively tied to this recipient.
	if (!link || link.name !== hcomName || panes.length !== 1 || (link.pane && link.pane !== panes[0].pane)) return null;
	return claudeMenuRefusal(config, panes[0].pane);
}

/** Types the text into the controller's input box and submits it. One attempt per call, and no
 *  call after one that failed. Resolves with why it failed, or null when it succeeded. */
/*
 * `inject` and `promptPane` are the only ways the board types a message into a running client. Both ask
 * first whether it is an agy the board resumed and has not checked yet (`agyHeld`).
 */
export async function inject(board: Board, sessionId: string, client: string, hcomName: string, text: string, beforeTyping?: () => Promise<string | null>): Promise<string | null> {
	const claim = reserveTerminalInput(board.config, sessionId, client);
	if ('reason' in claim) return claim.reason;
	try {
		const beforeInput = client === 'claude' ? () => claudeLinkedMenuRefusal(board.config, sessionId, hcomName) : beforeTyping;
		return (await agyHeld(board, sessionId)) ?? (await pausedLinkRefusal(board.config, sessionId, hcomName)) ??
			(await tryInject(board.config, hcomName, text, { beforeInput }))?.reason ?? null;
	} finally { claim.release(); }
}

/** The same through Herdr, for a client hcom's input does not reach. */
export async function promptPane(
	board: Board, sessionId: string, client: string, pane: string, text: string, beforeTyping?: () => Promise<string | null>,
	options?: { pausedClient?: string; switching?: { id: string; markId?: string }; finalCheck?: () => Promise<string | null> }
): Promise<HerdrAct> {
	const held = await agyHeld(board, sessionId, options?.switching?.id, options?.switching?.markId);
	if (held) return { ok: false, timedOut: false, code: 'agy_held', reason: held };
	const refused = await pausedInputRefusal(board.config, sessionId, pane, options?.pausedClient);
	if (refused) return { ok: false, timedOut: false, code: 'pause_unverified', reason: refused };
	const claim = reserveTerminalInput(board.config, sessionId, client);
	if ('reason' in claim) return { ok: false, timedOut: false, code: 'terminal_reserved', reason: claim.reason };
	try {
		const final = await beforeTyping?.();
		if (final) return { ok: false, timedOut: false, code: 'agy_held', reason: final };
		const beforeInput = client === 'claude' ? () => claudeMenuRefusal(board.config, pane) : options?.finalCheck;
		return await agentCommand(board.config, ['prompt', pane, text], beforeInput);
	} finally { claim.release(); }
}

/** The same, with the final input check after the voice guard. */
export async function tryInject(
	config: BoardConfig, hcomName: string, text: string,
	checks?: { beforeInput?: () => Promise<string | null>; beforeRemainder?: (prefix: string) => Promise<string | null> }
): Promise<InputFailure | null> {
	const held = await spokenInjectRefusal(config, hcomName);
	if (held) return { reason: held, unsure: false };
	const [first, remainder] = injectCalls(text);
	const refused = await checks?.beforeInput?.();
	if (refused) return { reason: refused, unsure: false };
	const failure = await runInject(config, hcomName, first);
	if (failure || !remainder) return failure;
	const reason = (await checks?.beforeRemainder?.(first[0])) ?? (await checks?.beforeInput?.());
	return reason ? { reason, unsure: false } : runInject(config, hcomName, remainder);
}

// Two messages typed into one input box at the same time would mix, and two wakes could resume
// one conversation twice, so the sends and wakes of one controller run one after another. Nothing
// is held back for later: each is attempted once.
const lastSend = new Map<string, Promise<unknown>>();

/** Run `attempted` after everything already queued for this controller has finished. */
export function queued<T>(controllerId: string, attempted: () => Promise<T>): Promise<T> {
	const result = (lastSend.get(controllerId) ?? Promise.resolve()).then(attempted, attempted);
	lastSend.set(controllerId, result);
	const forget = () => {
		if (lastSend.get(controllerId) === result) lastSend.delete(controllerId);
	};
	result.then(forget, forget);
	return result;
}

export function sendMessage(
	board: Board,
	controllerId: string,
	rawText: string
): Promise<{ status: number; body: SendResponse }> {
	const id = randomUUID();
	return queued(controllerId, () => attempt(board, controllerId, rawText, id).finally(() => typingOver(id)));
}

async function attempt(board: Board, controllerId: string, rawText: string, id: string) {
	// Read first, so the slow list adds no wait between the checks below and the typing.
	const list = await board.listHcomForSend();
	// Ask the binding registry now: the target must still be bound at this moment, whatever the
	// board's last snapshot says. A registry that cannot be read confirms nothing.
	const registry = await listControllers(board.config);
	const binding = registry.ok ? registry.controllers.find((candidate) => candidate.session_id === controllerId) : undefined;
	let hcomName = binding?.hcom_name ?? '';
	// An unbound controller gets nothing typed, so its text only reaches the log as typed.
	const text = forClient(binding?.client ?? '', typedText(rawText));
	// A delivered controller hcom does not list: the board's last read may still have it running, so
	// read again, or it would not be told closed (and brought back).
	if (binding?.session_status === 'inactive' && list.ok && !findAgent(list.agents.filter((agent) => !inactiveAgy(agent)), binding.client, controllerId, [binding.hcom_name])) await board.refresh();

	let status = 409;
	let typedAt = 0;
	let reason: string | null;
	if (!registry.ok) {
		reason = `無法確認主控是否仍啟用，沒有送出：${registry.reason}`;
	} else if (!binding) {
		// The pages may still show it as running; the re-read also tells them otherwise.
		const known = (await board.refresh()).controllers.find((candidate) => candidate.id === controllerId);
		hcomName = known?.hcomName ?? '';
		reason = known ? ENDED_REASON : UNKNOWN_CONTROLLER_REASON;
	} else if (await eventWaitNow(board, controllerId)) {
		reason = EVENT_WAIT_REASON;
	} else if (await closedNow(board, controllerId)) {
		// Its client is gone from hcom's list: there is no input box to type into; the page wakes it.
		reason = CLOSED_REASON;
	} else {
		const sources = await board.sources();
		const paused = isPaused(sources, controllerId) && readPauses(board.config.pausedDir).get(binding.session_id)?.client === binding.client;
		const hookless = sources.agents.some((agent) => agent.inHerdr && agent.noHooks && agent.client === binding.client && agent.id === binding.session_id);
		if (paused || hookless) {
			// A pause or a process without hooks needs Herdr. Verify the pane on a fresh list.
			const herdr = await listHerdrAgents(board.config);
			const panes = herdr.ok ? herdr.agents.filter((agent) => agent.client === binding.client && agent.sessionId === binding.session_id) : [];
			if (panes.length !== 1) {
				reason = `無法確認主控現在的 Herdr 窗格，沒有送出：${herdr.ok ? '清單上找不到符合客戶端和對話編號的唯一窗格' : herdr.reason}`;
			} else {
				typedAt = Date.now();
				typing(id, { sessionId: controllerId, text, at: typedAt });
				const act = await promptPane(board, controllerId, binding.client, panes[0].pane, text, undefined, { pausedClient: paused ? binding.client : undefined });
				reason = act.ok ? null : `${hookless ? '它沒有經 hcom 啟動' : 'HCOM 通訊暫停中'}，改由 Herdr 輸入也沒有送出：${act.reason}`;
				status = reason ? 502 : 200;
			}
		} else {
			// One with a 事件等待 record may have gone or come back since the first list: it is asked again,
			// for whether to send and under which name.
			const waits = eventRecordNow(board, controllerId) !== null;
			const now = waits ? await board.listHcomForSend() : list;
			const agents = now.ok ? now.agents : board.lastReadableHcomAgents();
			const known = findAgent(agents.filter((agent) => !inactiveAgy(agent)), binding.client, binding.session_id, [binding.hcom_name])?.name;
			if (waits && now.ok && !known) reason = EVENT_WAIT_REASON;
			else if (!known) reason = `無法確認主控現在的 HCOM 名稱，沒有送出：${now.ok ? 'hcom 的清單上找不到符合客戶端和對話編號的唯一項目' : now.reason}`;
			else {
				hcomName = known;
				typedAt = Date.now();
				typing(id, { sessionId: controllerId, text, at: typedAt });
				reason = await inject(board, controllerId, binding.client, hcomName, text);
				status = reason ? 502 : 200;
			}
		}
	}

	const entry: SentMessage = {
		id,
		kind: 'message',
		time: new Date().toISOString(),
		controllerId,
		hcomName,
		text,
		...(typedAt && { typedAt: new Date(typedAt).toISOString() }),
		ok: reason === null,
		error: reason
	};
	if (entry.ok) board.sentTo(controllerId, typedAt);
	let logError: string | null = null;
	try {
		appendSent(board.config.stateDir, entry);
	} catch (error) {
		// The message was sent or refused either way; that outcome is what the page must show.
		logError = (error as Error).message;
	}
	return { status, body: { ok: entry.ok, reason, entry, logError } };
}
