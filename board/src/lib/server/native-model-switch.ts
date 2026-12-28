import { readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import { OWN_PANE_REASON, type CurrentSettings, type NativeModelPair, type SentSwitch } from '../board/models.ts';
import { readClaudeScreen } from '../board/permissions.ts';
import type { Board } from './board.ts';
import { pendingBackgroundAgents, readInputScreen, startedAt, startTicks } from './client-exit.ts';
import { isOwnPane } from './config.ts';
import { runCommand } from './external.ts';
import { listAgents, type HcomAgent } from './hcom.ts';
import { agentCommand, listHerdrAgents, paneProcess, sendPaneInput, type HerdrAct, type PaneProcess } from './herdr.ts';
import { acknowledgedAfter, claudeCachedModelConfirmation, claudePicker, claudePickerErasing, claudePickerFrame, claudePickerOpening, claudePickerWhole, modelUnchanged, nativeComposerEmpty, nativePairShown, pickerGoal, supportsNativeModel, type NativeClient, type Picker, type PickerKind } from './native-model-screen.ts';
import { log } from './log.ts';
import { reserveTerminalInput } from './peer-records.ts';
import { clientsIn, type ProcessRun } from './untracked-stop.ts';

const INPUT_REASON = '它的輸入框裡有還沒送出的文字，或讀不出輸入框是不是空的；請到 Herdr 查看。';
const PENDING_REASON = '請到 Herdr 查看設定是否生效。看板不會重按或重新啟動。';
const WORKING_REASON = '它正在工作，等它停下後再試。';
const BLOCKED_REASON = '它停在需要核准的確認畫面，請到 Herdr 查看。';
const STATUS_REASON = '無法確認它現在的工作狀態，請到 Herdr 查看。';
const CHANGED_REASON = '無法確認原本的程序與終端機都還在，請到 Herdr 查看。';
const SAFE_TOKEN = /^[a-z0-9][a-z0-9._-]*$/i;
const SWITCH_DEADLINE_MS = 15_000;
const BEFORE_COMMAND_WORKING_MS = 1_800;
const AFTER_COMMAND_WORKING_MS = 8_000;
const sameRun = (a: ProcessRun, b: ProcessRun) => a.pid === b.pid && a.ticks === b.ticks;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Actions {
	log: string | null;
	pair(current: CurrentSettings | null): Promise<{ pair: NativeModelPair; modelProven: boolean } | null>;
	/** Must write the request to the existing switch log before the first terminal write. */
	start(pane: string, pair: NativeModelPair, alreadyApplied?: true): void;
}

export type NativeSwitch = { fallback: true } | { unchanged: true } | { reason: string | null; sent: boolean; applied: boolean; definite?: boolean; checkInput?: boolean };

type Terminal = { client: NativeClient; session: string; name: string; pane: string; runs: ProcessRun[]; log: string | null; deadline: number; dispatched: boolean };
type TerminalFailure = { reason: string; predicate: string; process?: { pid: number; parentPid: number } };
type Screen = { text: string; notReady?: string; workingUntil?: number } | TerminalFailure;
type Stage = 'prompt' | 'picker_key' | 'picker_open' | 'picker_move' | 'picker_owned' | 'confirmation' | 'cached_confirmation';

const failed = (predicate: string, reason = CHANGED_REASON): TerminalFailure => ({ predicate, reason });
const deadline = () => failed('deadline', PENDING_REASON);
const working = (predicate: string) => failed(predicate, WORKING_REASON);
const readDeadline = (target: Terminal, workingUntil?: number) => Math.min(target.deadline, workingUntil ?? Infinity);
const expired = (target: Terminal, workingUntil?: number) =>
	workingUntil !== undefined && workingUntil <= target.deadline ? working('working_grace_expired') : deadline();

function stop(target: Terminal, stage: Stage, failure: TerminalFailure, last?: string): TerminalFailure {
	log('WARNING', 'board.native-model-switch', 'native_switch_stopped', {
		client: target.client, stage, predicate: failure.predicate, last_passing_predicate: last, process: failure.process
	});
	return failure;
}

function processUnder(pid: number, isRoot: (pid: number) => boolean): boolean {
	try {
		while (pid > 1) {
			if (isRoot(pid)) return true;
			pid = startTicks(pid).parentPid;
		}
	} catch { /* The process can leave while its ancestry is being read. */ }
	return false;
}

/** Linux can omit a live child when a sibling exits during a children-file read.
 * Check the pinned process upwards before deciding whether an incomplete scan is transient. */
function pinnedInPane(run: ProcessRun, pane: PaneProcess): boolean {
	try {
		const process = startTicks(run.pid);
		return process.ticks === run.ticks && process.state !== 'Z' && process.state !== 'X' &&
			processUnder(run.pid, (pid) => pane.foreground.some((root) => root.pid === pid));
	} catch { return false; }
}

async function terminalNow(
	board: Board, target: Terminal, workingUntil: number | undefined, acceptsBlocked?: (text: string) => boolean
): Promise<Screen> {
	const remaining = Math.ceil(readDeadline(target, workingUntil) - performance.now());
	if (remaining <= 0) return expired(target, workingUntil);
	if (isOwnPane(board.config, target.pane)) return failed('own_pane', OWN_PANE_REASON);
	const config = { ...board.config,
		herdrTimeoutMs: Math.min(remaining, board.config.herdrTimeoutMs),
		hcomListTimeoutMs: Math.min(remaining, board.config.hcomListTimeoutMs)
	};
	const [links, herdr, pane] = await Promise.all([
		listAgents(config), listHerdrAgents(config), paneProcess(config, target.pane)
	]);
	if (performance.now() >= readDeadline(target, workingUntil)) return expired(target, workingUntil);
	const linkRows = links.ok ? links.agents : [];
	const roster = herdr.ok ? herdr.agents : [];
	const entries = linkRows.filter((candidate) => candidate.sessionId === target.session);
	const agents = roster.filter((agent) => agent.sessionId === target.session && agent.client === target.client);
	const [link] = entries;
	const [row] = agents;
	if (entries.length > 1) return failed('hcom_duplicate_session');
	if (agents.length > 1) return failed('herdr_duplicate_session');
	if (link && link.name !== target.name) return failed('hcom_name_changed');
	if (link?.client && link.client !== target.client) return failed('hcom_client_changed');
	if (link?.pane && link.pane !== target.pane) return failed('hcom_pane_changed');
	if (row && row.pane !== target.pane) return failed('herdr_pane_changed');
	if (roster.some((agent) => agent !== row && (agent.sessionId === target.session ||
		(agent.pane === target.pane && (agent.sessionId !== null || agent.client !== target.client)))))
		return failed('herdr_session_or_client_changed');
	if (linkRows.some((agent) => agent !== link && agent.status !== 'inactive' &&
		(agent.name === target.name || agent.pane === target.pane) && (agent.sessionId !== null || agent.name !== target.name)))
		return failed('hcom_session_or_name_changed');

	if ('reason' in pane) return failed(pane.missing ? 'pane_missing' : 'pane_process_unavailable');
	const running = clientsIn(pane, target.client);
	const missing = target.runs.filter((run) => !running.some((client) => sameRun(run, client)));
	if (missing.some((run) => !pinnedInPane(run, pane))) return failed('pinned_process_left_pane');
	const extra = running.filter((client) => !target.runs.some((run) => sameRun(run, client)));
	// A subprocess can briefly have the client's argv before it execs. Only wait if it
	// belongs to an original client. An unrelated or replaced client still ends the switch.
	const unrelated = extra.find((client) => !processUnder(client.parentPid, (pid) => target.runs.some((run) => run.pid === pid)));
	if (unrelated) return { ...failed('independent_client_process'), process: { pid: unrelated.pid, parentPid: unrelated.parentPid } };
	const status = row?.status;
	if (status === 'working' && link?.status === 'active') return working('active_turn');
	// After a board command, one source can lag while the owned picker or composer
	// is repainting. Give it longer to agree before leaving a partial switch pending.
	if (status === 'working' || link?.status === 'active') {
		const grace = target.dispatched ? AFTER_COMMAND_WORKING_MS : BEFORE_COMMAND_WORKING_MS;
		workingUntil ??= performance.now() + grace;
	} else if (link && row) workingUntil = undefined;

	if (target.client === 'claude' && target.log) {
		try {
			if (await pendingBackgroundAgents(target.log, startedAt(target.runs[0].pid)) > 0)
				return failed('background_agent_running', '它還有背景 Agent 正在工作，請等它們結束再切換。');
		} catch { return failed('background_log_unavailable', '讀不到它的對話紀錄，無法確認背景 Agent 的狀態。'); }
	}
	// Read the frame last, even with a stale listing: a foreign dialog or draft ends the operation.
	const screenBudget = Math.ceil(readDeadline(target, workingUntil) - performance.now());
	if (screenBudget <= 0) return expired(target, workingUntil);
	const shown = await readInputScreen({ ...config, herdrTimeoutMs: Math.min(screenBudget, board.config.herdrTimeoutMs) }, target.client, target.pane);
	if (performance.now() >= readDeadline(target, workingUntil)) return expired(target, workingUntil);
	try {
		if (!target.runs.every((run) => {
			const now = startTicks(run.pid);
			return now.ticks === run.ticks && now.state !== 'Z' && now.state !== 'X';
		})) return failed('process_identity_changed_after_screen');
	} catch { return failed('process_unavailable_after_screen'); }
	if ('reason' in shown) return failed('screen_unavailable', shown.reason);
	const notReady = missing.length ? 'process_tree_incomplete'
		: extra.length ? 'client_subprocess_present'
		: !links.ok ? 'hcom_listing_unavailable'
		: !herdr.ok ? 'herdr_listing_unavailable'
		: !link ? 'hcom_session_missing'
		: !row ? 'herdr_session_missing'
		: link.status !== 'listening' ? 'hcom_not_listening'
		: status === 'working' ? 'herdr_working'
		: status === 'blocked' && !acceptsBlocked?.(shown.text) ? 'herdr_blocked'
		: status !== 'idle' && status !== 'done' && status !== 'blocked' ? 'herdr_status_unknown'
		: undefined;
	return { text: shown.text, notReady, workingUntil };
}

function unexpectedScreen(client: NativeClient, text: string): TerminalFailure {
	const draft = client === 'claude' && readClaudeScreen(text).mode !== null && !nativeComposerEmpty(client, text);
	return failed(draft ? 'unrelated_draft' : 'foreign_or_unrecognized_screen', INPUT_REASON);
}

async function readTerminal(
	board: Board, target: Terminal, stage: Stage, accepts: (text: string) => boolean,
	acceptsBlocked?: (text: string) => boolean
): Promise<{ text: string } | TerminalFailure> {
	let last: string | undefined;
	let workingUntil: number | undefined;
	while (true) {
		const shown = await terminalNow(board, target, workingUntil, acceptsBlocked);
		if ('reason' in shown) return stop(target, stage, shown, last);
		if (!accepts(shown.text)) return stop(target, stage, unexpectedScreen(target.client, shown.text), last);
		if (!shown.notReady) return shown;
		last = shown.notReady;
		workingUntil = shown.workingUntil;
		const remaining = readDeadline(target, workingUntil) - performance.now();
		if (remaining <= 0) return stop(target, stage, expired(target, workingUntil), last);
		await wait(Math.min(120, remaining));
	}
}

function readyForPrompt(board: Board, target: Terminal) {
	return readTerminal(board, target, 'prompt', (text) => nativeComposerEmpty(target.client, text));
}

/** Keep the actual pre-write screen for confirmation, after Herdr's voice guard. */
async function promptNative(board: Board, target: Terminal, command: string, start?: () => void): Promise<{ result: HerdrAct; before: string }> {
	let before = '';
	const result = await agentCommand(board.config, ['prompt', target.pane, command], async () => {
		const screen = await readyForPrompt(board, target);
		if ('reason' in screen) return screen.reason;
		if (!nativeComposerEmpty(target.client, screen.text)) return INPUT_REASON;
		before = screen.text;
		start?.();
		return null;
	});
	if (result.ok) target.dispatched = true;
	return { result, before };
}

const neverWrote = (result: Extract<HerdrAct, { ok: false }>) => result.code === 'held' || result.code === 'before_input';

function installedVersion(client: NativeClient, file: string): string | null {
	return new RegExp(`/${client}/versions/(\\d+\\.\\d+\\.\\d+)(?:/bin/${client})?(?: \\(deleted\\))?$`).exec(file)?.[1] ?? null;
}

async function runningVersion(client: NativeClient, runs: ReturnType<typeof clientsIn>): Promise<string | null> {
	const versions = new Set<string>();
	for (const run of runs) {
		try {
			const binary = `/proc/${run.pid}/exe`;
			const executable = readlinkSync(binary);
			const name = basename(executable).replace(/ \(deleted\)$/, '');
			let version = installedVersion(client, executable);
			if (!version && client === 'codex' && name === 'codex' && startTicks(run.pid).ticks === run.ticks) {
				const result = await runCommand([binary], ['--version'], { timeoutMs: 1_500 });
				version = /^codex-cli (\d+\.\d+\.\d+)\s*$/.exec(result.stdout)?.[1] ?? null;
			}
			if (version && startTicks(run.pid).ticks === run.ticks) versions.add(version);
		} catch { /* The lifetime will be rechecked before dispatch. */ }
	}
	return versions.size === 1 ? [...versions][0] : null;
}

export async function nativeModelAvailable(board: Board, client: NativeClient, pane: string | null): Promise<boolean> {
	if (!pane) return false;
	const info = await paneProcess(board.config, pane);
	const version = 'reason' in info ? null : await runningVersion(client, clientsIn(info, client));
	return !!version && supportsNativeModel(client, version);
}

export async function switchNative(
	board: Board, client: NativeClient, entry: SentSwitch, agent: HcomAgent, actions: Actions
): Promise<NativeSwitch> {
	const deny = (reason: string, checkInput = false): NativeSwitch => ({ reason, sent: false, applied: false, checkInput });
	const herdr = await listHerdrAgents(board.config);
	if (!herdr.ok) return deny(herdr.reason);
	const observed = herdr.agents.filter((row) => row.client === client && row.sessionId === entry.controllerId);
	const pane = agent.pane ?? observed[0]?.pane;
	if (!pane) return deny(CHANGED_REASON);
	if (isOwnPane(board.config, pane)) return deny(OWN_PANE_REASON);
	const screen = await readInputScreen(board.config, client, pane);
	if ('reason' in screen) return deny(screen.reason, true);
	const info = await paneProcess(board.config, pane);
	const runs = 'reason' in info ? [] : clientsIn(info, client);
	const version = await runningVersion(client, runs);
	if (!nativeComposerEmpty(client, screen.text)) return deny(INPUT_REASON, true);
	if (observed.length > 1 || (observed[0] && observed[0].pane !== pane) ||
		herdr.agents.some((row) => row.pane === pane && row !== observed[0] && (row.sessionId !== null || row.client !== client)))
		return deny(CHANGED_REASON, true);
	// Do not take the restart path until Herdr positively identifies this idle session.
	if (version && !supportsNativeModel(client, version)) {
		const status = observed[0]?.status;
		if (!status) return deny(CHANGED_REASON, true);
		if (status === 'working') return deny(WORKING_REASON, true);
		if (status === 'blocked') return deny(BLOCKED_REASON, true);
		if (!['idle', 'done'].includes(status)) return deny(STATUS_REASON, true);
		if (runs.length || agent.processBound) return { fallback: true };
	}
	if (!runs.length) return deny('無法確認原本的程序還在，請到 Herdr 查看。', true);
	if (!version) return deny('無法確認這個程序支援原地切換，請到 Herdr 查看。');
	const choice = await actions.pair(entry.from);
	const pair = choice?.pair;
	if (!pair || !SAFE_TOKEN.test(pair.model) || !SAFE_TOKEN.test(pair.effort))
		return deny('無法確認模型與思考強度的完整設定，請先明確選好兩項。');
	// A failed release append cannot leave the peer blocked beyond this bounded input sequence.
	const claim = reserveTerminalInput(board.config, entry.controllerId, client, SWITCH_DEADLINE_MS + 2 * board.config.herdrTimeoutMs);
	if ('reason' in claim) return deny(claim.reason);
	const target: Terminal = {
		client, session: entry.controllerId, name: agent.name, pane, runs, log: actions.log,
		deadline: performance.now() + SWITCH_DEADLINE_MS, dispatched: false
	};
	try {
		const before = await readyForPrompt(board, target);
		if ('reason' in before || !nativeComposerEmpty(client, before.text)) return deny('reason' in before ? before.reason : INPUT_REASON);
		if (nativePairShown(client, before.text, pair)) {
			actions.start(pane, pair, true);
			return { unchanged: true };
		}
		const start = () => actions.start(pane, pair);
		if (client === 'codex') {
			const sent = await promptNative(board, target, `/model ${pair.model} --reasoning=${pair.effort}`, start);
			if (!sent.result.ok) {
				if (neverWrote(sent.result)) return deny(sent.result.reason);
				stop(target, 'prompt', failed('command_' + sent.result.code));
				return { reason: sent.result.reason, sent: true, applied: false,
					definite: sent.result.code === 'pane_not_found' || sent.result.code === 'invalid_request' };
			}
			return observedResult(await confirmed(board, target, sent.before, pair, 'model'));
		}
		const kinds: PickerKind[] = entry.to.model ? ['model', 'effort'] : ['effort'];
		for (const [index, kind] of kinds.entries()) {
			const opened = await promptNative(board, target, `/${kind}`, index === 0 ? start : undefined);
			if (!opened.result.ok) {
				if (!neverWrote(opened.result)) stop(target, 'prompt', failed('command_' + opened.result.code));
				return index === 0 && neverWrote(opened.result) ? deny(opened.result.reason) : observedResult(false);
			}
			const result = await chooseClaude(board, target, opened.before, kind, pair);
			// The model picker comes first and is closed again: nothing was changed, so the caller restarts.
			if (result === 'unlisted') return { fallback: true };
			if (result !== 'applied') return { ...observedResult(false), ...(result === 'refused' && index === 0 && { definite: true }) };
		}
		const modelProven = !!entry.to.model || !!choice?.modelProven;
		if (!modelProven) stop(target, 'confirmation', failed('effort_applied_model_unverified'));
		return observedResult(modelProven);
	} finally {
		claim.release();
	}
}

const observedResult = (applied: boolean) => ({ reason: applied ? null : PENDING_REASON, sent: true, applied });

async function confirmed(board: Board, target: Terminal, before: string, pair: NativeModelPair, kind: PickerKind, previous = before): Promise<boolean> {
	let confirmedCachedModel = false;
	let composerSeen = false;
	const cached = (text: string) => target.client === 'claude' && kind === 'model' &&
		!composerSeen && claudeCachedModelConfirmation(text, pair.model);
	for (let attempt = 0; attempt < 8; attempt++) {
		if (attempt) await wait(150);
		const screen = await readTerminal(board, target, 'confirmation', (text) => {
			if (nativeComposerEmpty(target.client, text)) {
				composerSeen = true;
				return true;
			}
			return cached(text) || (target.client === 'claude' && claudePickerErasing(text, kind, previous));
		}, cached);
		if ('reason' in screen) return false;
		if (nativeComposerEmpty(target.client, screen.text) &&
			acknowledgedAfter(target.client, before, screen.text, pair, kind)) return true;
		if (!confirmedCachedModel && cached(screen.text)) {
			if (!await pickerKey(board, target, 'cached_confirmation', { key: 'enter' }, async () => {
				const current = await readTerminal(board, target, 'cached_confirmation', cached, cached);
				return 'reason' in current ? current.reason : null;
			})) return false;
			confirmedCachedModel = true;
		}
	}
	stop(target, 'confirmation', failed('acknowledgement_frame_limit', PENDING_REASON));
	return false;
}

function samePicker(left: Picker, right: Picker): boolean {
	return left.selected === right.selected && left.shape === right.shape;
}

type PickerFrame = { picker: Picker; text: string };

async function readPicker(board: Board, target: Terminal, kind: PickerKind, previous: string, expected?: Picker, moved = false): Promise<PickerFrame | null> {
	const stage = !expected ? 'picker_open' : moved ? 'picker_move' : 'picker_owned';
	for (let attempt = 0; attempt < (expected ? 4 : 10); attempt++) {
		if (attempt) await wait(120);
		let accepted: PickerFrame | null = null;
		const screen = await readTerminal(board, target, stage, (text) => {
			const current = claudePicker(text, kind);
			const frame = current ? claudePickerFrame(text, kind) : '';
			accepted = current && (!expected || (samePicker(current, expected) && (moved || frame === previous)))
				? { picker: current, text: frame } : null;
			// An opening can repaint before any key is sent. After identifying the picker,
			// the only other safe frame is the exact previous selection while movement paints.
			return accepted !== null || (expected ? frame === previous :
				claudePickerOpening(text, kind) || nativeComposerEmpty('claude', text));
		});
		if ('reason' in screen) return null;
		if (accepted) return accepted;
	}
	stop(target, stage, failed('picker_frame_limit', PENDING_REASON));
	return null;
}

async function pickerKey(
	board: Board, target: Terminal, stage: Stage, input: Parameters<typeof sendPaneInput>[2],
	check: () => Promise<string | null>
): Promise<boolean> {
	let refused = false;
	const sent = await sendPaneInput(board.config, target.pane, input, async () => {
		const reason = await check();
		refused = reason !== null;
		return reason;
	});
	if (!sent.ok && !refused) stop(target, stage, failed(sent.unsure ? 'key_delivery_uncertain' : 'key_refused'));
	return sent.ok;
}

/** After Esc: the empty input box is back and no model change was printed. */
async function closedUnchanged(board: Board, target: Terminal, before: string, previous: string): Promise<boolean> {
	for (let attempt = 0; attempt < 8; attempt++) {
		if (attempt) await wait(150);
		const screen = await readTerminal(board, target, 'confirmation', (text) =>
			nativeComposerEmpty('claude', text) || claudePickerErasing(text, 'model', previous));
		if ('reason' in screen) return false;
		if (nativeComposerEmpty('claude', screen.text)) return modelUnchanged(before, screen.text);
	}
	stop(target, 'confirmation', failed('close_frame_limit', PENDING_REASON));
	return false;
}

async function chooseClaude(
	board: Board, target: Terminal, before: string, kind: PickerKind, pair: NativeModelPair
): Promise<'applied' | 'refused' | 'unlisted' | 'pending'> {
	let frame = await readPicker(board, target, kind, before);
	if (!frame) return 'pending';
	const ownsPicker = (owned: PickerFrame) => async () =>
		await readPicker(board, target, kind, owned.text, owned.picker) ? null : PENDING_REASON;
	const goal = pickerGoal(frame.picker, kind, pair[kind]);
	if (goal < 0) {
		const escaped = await pickerKey(board, target, 'picker_key', { key: 'esc' }, ownsPicker(frame));
		if (!escaped) return 'pending';
		if (kind !== 'model' || !claudePickerWhole(frame.text)) return 'refused';
		return await closedUnchanged(board, target, before, frame.text) ? 'unlisted' : 'pending';
	}
	while (frame.picker.selected !== goal) {
		const direction = Math.sign(goal - frame.picker.selected);
		const key = kind === 'model' ? (direction > 0 ? 'down' : 'up') : (direction > 0 ? 'right' : 'left');
		const moved = await pickerKey(board, target, 'picker_key', { key }, ownsPicker(frame));
		if (!moved) return 'pending';
		const next = await readPicker(board, target, kind, frame.text, { ...frame.picker, selected: frame.picker.selected + direction }, true);
		if (!next) return 'pending';
		frame = next;
	}
	const applied = await pickerKey(board, target, 'picker_key', { text: 's' }, ownsPicker(frame));
	return applied && await confirmed(board, target, before, pair, kind, frame.text) ? 'applied' : 'pending';
}
