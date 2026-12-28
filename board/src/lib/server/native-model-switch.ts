import { readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import { OWN_PANE_REASON, type CurrentSettings, type NativeModelPair, type SentSwitch } from '../board/models.ts';
import type { Board } from './board.ts';
import { pendingBackgroundAgents, readInputScreen, startedAt, startTicks } from './client-exit.ts';
import { isOwnPane } from './config.ts';
import { runCommand } from './external.ts';
import { listAgents, type HcomAgent } from './hcom.ts';
import { agentCommand, listHerdrAgents, paneProcess, sendPaneInput, type HerdrAct } from './herdr.ts';
import { acknowledgedAfter, claudeCachedModelConfirmation, claudeModelPickerOpening, claudePicker, claudePickerFrame, nativeComposerEmpty, nativePairShown, pickerGoal, supportsNativeModel, type NativeClient, type Picker, type PickerKind } from './native-model-screen.ts';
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
const sameRun = (a: ProcessRun, b: ProcessRun) => a.pid === b.pid && a.ticks === b.ticks;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Actions {
	log: string | null;
	pair(current: CurrentSettings | null): Promise<{ pair: NativeModelPair; modelProven: boolean } | null>;
	/** Must write the request to the existing switch log before the first terminal write. */
	start(pane: string, pair: NativeModelPair, alreadyApplied?: true): void;
}

export type NativeSwitch = { fallback: true } | { unchanged: true } | { reason: string | null; sent: boolean; applied: boolean; definite?: boolean; checkInput?: boolean };

type Terminal = { client: NativeClient; session: string; name: string; pane: string; runs: ProcessRun[]; log: string | null; deadline: number };
type Screen = { text: string } | { reason: string; retry?: true };

async function terminalNow(board: Board, target: Terminal, menu = false, beforePrompt = false): Promise<Screen> {
	if (performance.now() >= target.deadline) return { reason: PENDING_REASON };
	if (isOwnPane(board.config, target.pane)) return { reason: OWN_PANE_REASON };
	const [links, herdr, pane] = await Promise.all([
		listAgents(board.config), listHerdrAgents(board.config), paneProcess(board.config, target.pane)
	]);
	if (!links.ok || !herdr.ok || 'reason' in pane) return { reason: CHANGED_REASON };
	const entries = links.agents.filter((candidate) => candidate.sessionId === target.session);
	const agents = herdr.agents.filter((agent) => agent.sessionId === target.session && agent.client === target.client);
	const [link] = entries;
	const [row] = agents;
	if (entries.length > 1 || agents.length > 1 ||
		(link && (link.name !== target.name || (link.pane && link.pane !== target.pane))) ||
		(row && row.pane !== target.pane) ||
		herdr.agents.some((agent) => agent.pane === target.pane && agent !== row && (!beforePrompt || agent.sessionId !== null || agent.client !== target.client)) ||
		links.agents.some((agent) => agent.pane === target.pane && agent !== link && agent.status !== 'inactive' &&
			(!beforePrompt || agent.sessionId !== null || agent.name !== target.name)))
		return { reason: CHANGED_REASON };
	const status = row?.status;
	const blocked = status === 'blocked' && !menu;
	const readiness = !link || !row ? CHANGED_REASON
		: blocked ? BLOCKED_REASON
		: link.status !== 'listening' || status === 'working' ? WORKING_REASON
		: status !== 'idle' && status !== 'done' && status !== 'blocked' ? STATUS_REASON : null;
	if (readiness && (!beforePrompt || (link && ![null, 'listening', 'active', 'blocked'].includes(link.status)) ||
		(row && !['idle', 'done', 'blocked', 'working', 'unknown'].includes(row.status)))) return { reason: readiness };
	const running = clientsIn(pane, target.client);
	if (running.length !== target.runs.length || !target.runs.every((run) => running.some((client) => sameRun(run, client))))
		return { reason: CHANGED_REASON };
	if (target.client === 'claude' && target.log) {
		try {
			if (await pendingBackgroundAgents(target.log, startedAt(running[0].pid)) > 0)
				return { reason: '它還有背景 Agent 正在工作，請等它們結束再切換。' };
		} catch { return { reason: '讀不到它的對話紀錄，無法確認背景 Agent 的狀態。' }; }
	}
	// The screen read is last, before the caller writes. Revalidate birth ticks synchronously.
	const shown = await readInputScreen(board.config, target.client, target.pane);
	if (performance.now() >= target.deadline) return { reason: PENDING_REASON };
	try {
		if (!running.every((run) => {
			const now = startTicks(run.pid);
			return now.ticks === run.ticks && now.state !== 'Z';
		})) return { reason: CHANGED_REASON };
	} catch { return { reason: CHANGED_REASON }; }
	if (!readiness || 'reason' in shown) return shown;
	// The roster can still say blocked after the previous dialog has already closed. A draft
	// or a dialog visible now is decisive even when the roster says the client is between states.
	return nativeComposerEmpty(target.client, shown.text)
		? { reason: readiness, retry: true }
		: { reason: blocked ? BLOCKED_REASON : INPUT_REASON };
}

async function readyForPrompt(board: Board, target: Terminal): Promise<Screen> {
	while (true) {
		const shown = await terminalNow(board, target, false, true);
		if (!('reason' in shown) || !shown.retry) return shown;
		const remaining = target.deadline - performance.now();
		if (remaining <= 0) return { reason: shown.reason };
		await wait(Math.min(120, remaining));
	}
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
	const target = { client, session: entry.controllerId, name: agent.name, pane, runs, log: actions.log, deadline: performance.now() + SWITCH_DEADLINE_MS };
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
			if (!sent.result.ok) return neverWrote(sent.result) ? deny(sent.result.reason) : {
				reason: sent.result.reason, sent: true, applied: false,
				definite: sent.result.code === 'pane_not_found' || sent.result.code === 'invalid_request'
			};
			return observedResult(await confirmed(board, target, sent.before, pair, 'model'));
		}
		const kinds: PickerKind[] = entry.to.model ? ['model', 'effort'] : ['effort'];
		for (const [index, kind] of kinds.entries()) {
			const opened = await promptNative(board, target, `/${kind}`, index === 0 ? start : undefined);
			if (!opened.result.ok) return index === 0 && neverWrote(opened.result) ? deny(opened.result.reason) : observedResult(false);
			const result = await chooseClaude(board, target, opened.before, kind, pair);
			if (result !== 'applied') return { ...observedResult(false), ...(result === 'refused' && index === 0 && { definite: true }) };
		}
		return observedResult(!!entry.to.model || !!choice?.modelProven);
	} finally {
		claim.release();
	}
}

const observedResult = (applied: boolean) => ({ reason: applied ? null : PENDING_REASON, sent: true, applied });

async function confirmed(board: Board, target: Terminal, before: string, pair: NativeModelPair, kind: PickerKind, previous = before): Promise<boolean> {
	let confirmedCachedModel = false;
	let composerSeen = false;
	for (let attempt = 0; attempt < 8; attempt++) {
		if (attempt) await wait(150);
		const screen = await terminalNow(board, target, true);
		if ('reason' in screen) return false;
		const empty = nativeComposerEmpty(target.client, screen.text);
		if (empty) {
			composerSeen = true;
			if (acknowledgedAfter(target.client, before, screen.text, pair, kind)) return true;
		}
		if (target.client === 'claude' && kind === 'model' && claudeCachedModelConfirmation(screen.text, pair.model)) {
			if (composerSeen) return false;
			if (confirmedCachedModel) continue;
			confirmedCachedModel = true;
			const sent = await sendPaneInput(board.config, target.pane, { key: 'enter' }, async () => {
				const current = await terminalNow(board, target, true);
				return 'text' in current && claudeCachedModelConfirmation(current.text, pair.model) ? null : PENDING_REASON;
			});
			if (!sent.ok) return false;
			continue;
		}
		if (!empty && (target.client !== 'claude' ||
			!claudePicker(screen.text, kind) || claudePickerFrame(screen.text, kind) !== previous)) return false;
	}
	return false;
}

function samePicker(left: Picker, right: Picker): boolean {
	return left.selected === right.selected && left.shape === right.shape;
}

type PickerFrame = { picker: Picker; text: string };

async function readPicker(board: Board, target: Terminal, kind: PickerKind, previous: string, expected?: Picker, moved = false): Promise<PickerFrame | null> {
	for (let attempt = 0; attempt < (expected ? 4 : 10); attempt++) {
		if (attempt) await wait(120);
		const screen = await terminalNow(board, target, true);
		if ('reason' in screen) return null;
		const current = claudePicker(screen.text, kind);
		const frame = current ? claudePickerFrame(screen.text, kind) : '';
		if (current && (!expected || (samePicker(current, expected) && (moved || frame === previous))))
			return { picker: current, text: frame };
		// The initial command can paint its exact autocomplete before the picker. Before any key
		// moves or applies a choice, only the already identified picker may still be repainting.
		if (!expected && kind === 'model' && claudeModelPickerOpening(screen.text)) continue;
		if (expected ? frame !== previous : !nativeComposerEmpty('claude', screen.text)) return null;
	}
	return null;
}

async function chooseClaude(
	board: Board, target: Terminal, before: string, kind: PickerKind, pair: NativeModelPair
): Promise<'applied' | 'refused' | 'pending'> {
	let frame = await readPicker(board, target, kind, before);
	if (!frame) return 'pending';
	const ownsPicker = (owned: PickerFrame) => async () =>
		await readPicker(board, target, kind, owned.text, owned.picker) ? null : PENDING_REASON;
	const goal = pickerGoal(frame.picker, kind, pair[kind]);
	if (goal < 0) {
		const escaped = await sendPaneInput(board.config, target.pane, { key: 'esc' }, ownsPicker(frame));
		return escaped.ok ? 'refused' : 'pending';
	}
	while (frame.picker.selected !== goal) {
		const direction = Math.sign(goal - frame.picker.selected);
		const key = kind === 'model' ? (direction > 0 ? 'down' : 'up') : (direction > 0 ? 'right' : 'left');
		const moved = await sendPaneInput(board.config, target.pane, { key }, ownsPicker(frame));
		if (!moved.ok) return 'pending';
		const next = await readPicker(board, target, kind, frame.text, { ...frame.picker, selected: frame.picker.selected + direction }, true);
		if (!next) return 'pending';
		frame = next;
	}
	const applied = await sendPaneInput(board.config, target.pane, { text: 's' }, ownsPicker(frame));
	return applied.ok && await confirmed(board, target, before, pair, kind, frame.text) ? 'applied' : 'pending';
}
