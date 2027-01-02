import { randomUUID } from 'node:crypto';
import type { ModelChoice, SwitchRecovery, SwitchResponse, SwitchView } from '../board/models.ts';
import type { Board } from './board.ts';
import { appendTo, readLines, type Line } from './sent-log.ts';
import { agyOperation, plansOf } from './agy-plan.ts';
import { checkAgyChoice, reconcileAgyOperation } from './agy-resume.ts';
import { queued } from './send.ts';
import { appendStep, readSwitches } from './switch-record.ts';

type Result = { status: number; body: SwitchResponse };
type Accepted = { kind: 'switch-request'; id: string; session: string; operationId: string; choice: ModelChoice; time: string };
type Binding = { kind: 'switch-request-binding'; id: string; switchId: string; time: string };
type Settled = { kind: 'switch-request-result'; id: string; result: Result; time: string };
export type SwitchRequestLine = Accepted | Binding | Settled;
export type SwitchPress = { switchId: string; bind: (switchId: string) => void };

type InFlight = { id: string; choice: ModelChoice; task: Promise<Result> };
const active = new WeakMap<Board, Map<string, InFlight[]>>();
const RECENT_MS = 30_000;
const PENDING_STATES = new Set(['stopping', 'stopped', 'resuming', 'agy-disconnecting', 'agy-disconnected', 'agy-arrived']);

export const validSwitchRequest = (value: unknown): value is string =>
	typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

const sameChoice = (a: ModelChoice, b: ModelChoice) => a.model === b.model && a.effort === b.effort;

function rejected(reason: string, status = 409): Result {
	return { status, body: { ok: false, entry: null, reason, abandon: null, logError: null } };
}

function fromSwitch(entry: SwitchView, operationId: string): Result {
	const ok = entry.state === 'done';
	return { status: ok ? 200 : 409, body: {
		ok, entry, operationId, reason: ok ? null : entry.error ?? '看板沒有完成這次切換。請查看操作紀錄。', abandon: null, logError: null
	} };
}

function bindingOf(lines: readonly Line[], operationId: string) {
	const index = lines.findLastIndex((line) => line.kind === 'switch-request-binding' && line.id === operationId);
	return { index, switchId: (lines[index] as Binding | undefined)?.switchId ?? operationId };
}

function recovery(board: Board, session: string, lines: readonly Line[], accepted: Accepted, latest = false): SwitchRecovery {
	const { operationId } = accepted;
	const settledIndex = lines.findLastIndex((line) => line.kind === 'switch-request-result' && line.id === operationId);
	const settled = lines[settledIndex] as Settled | undefined;
	const requestIds = lines.flatMap((line) =>
		line.kind === 'switch-request' && line.session === session && line.operationId === operationId ? [line.id] : []);
	if (settled && !latest) return { state: 'finished', answer: settled.result.body, time: settled.time, requestIds };
	if (!settled && active.get(board)?.get(session)?.some((operation) => operation.id === operationId)) return { state: 'pending', operationId };

	// A later Give Up or completion describes the switch now, while exact lookup keeps the press's original answer.
	const { index, switchId } = bindingOf(lines, operationId);
	if (latest && lines.slice(lines.indexOf(accepted) + 1).some((line) =>
		line.kind === 'switch' && line.controllerId === session && line.id !== switchId)) return { state: 'missing' };
	const step = lines.findLastIndex((line) => line.kind === 'switch-step' && line.switchId === switchId && line.state !== undefined);
	if (settled && step <= settledIndex) return { state: 'finished', answer: settled.result.body, time: settled.time, requestIds };
	const view = readSwitches(lines, session, board.config.now(), board.config.launchWaitMs).find((entry) => entry.id === switchId);
	if (view && (index === -1 || step > index)) {
		const time = lines[step]?.time ?? view.time;
		if (!PENDING_STATES.has(view.state)) {
			const body = fromSwitch(view, operationId).body;
			if (view.state === 'abandoned') {
				body.ok = true;
				body.reason = '已放棄這次切換。';
			}
			return { state: 'finished', answer: body, time, ...(!settled && { requestIds }) };
		}
	}
	// The operation is no longer running in this board. The open switch can still be inspected or continued.
	return { state: 'missing' };
}

export function modelSwitchRecovery(board: Board, session: string, requestId?: string): SwitchRecovery {
	const { now, stateDir, launchWaitMs } = board.config;
	const at = now();
	const lines = readLines(stateDir, at);
	const accepted = lines.findLast((line): line is Accepted =>
		line.kind === 'switch-request' && line.session === session && (!requestId || line.id === requestId));
	if (accepted) {
		const result = recovery(board, session, lines, accepted, !requestId);
		return !requestId && result.state === 'finished' && at - Date.parse(result.time) > RECENT_MS ? { state: 'missing' } : result;
	}

	// Boards upgraded during an older switch can still resolve its original IDs.
	const views = readSwitches(lines, session, at, launchWaitMs);
	const view = requestId ? legacySwitch(views, lines, requestId) : views.find((entry) => entry.client === 'agy' && Boolean(entry.requestId));
	if (!view) return { state: 'missing' };
	if (PENDING_STATES.has(view.state)) return { state: 'missing' };
	const time = view.agyFinishedAt ?? view.time;
	if (!requestId && at - Date.parse(time) > RECENT_MS) return { state: 'missing' };
	const requestIds = new Set<string>();
	if (view.requestId) requestIds.add(view.requestId);
	for (const line of lines) {
		// A continuation can replace the original request ID on the folded view.
		if (((line.kind === 'switch' && line.id === view.id) || (line.kind === 'switch-step' && line.switchId === view.id)) && line.requestId) {
			requestIds.add(line.requestId);
		}
	}
	return { state: 'finished', answer: fromSwitch(view, view.id).body, time, ...(requestIds.size && { requestIds: [...requestIds] }) };
}

/** Before offering recovery of an interrupted press, check whether its own dispatched client arrived. */
export async function readSwitchRecovery(board: Board, session: string, requestId?: string): Promise<SwitchRecovery> {
	const absent = modelSwitchRecovery(board, session, requestId);
	if (absent.state !== 'missing') return absent;
	const config = board.config;
	const interrupted = () => {
		const now = config.now();
		const lines = readLines(config.stateDir, now);
		const accepted = lines.findLast((line): line is Accepted =>
			line.kind === 'switch-request' && line.session === session && (!requestId || line.id === requestId));
		const views = readSwitches(lines, session, now, config.launchWaitMs);
		const binding = accepted && bindingOf(lines, accepted.operationId);
		const view = binding ? views.find((entry) => entry.id === binding.switchId)
			: requestId ? legacySwitch(views, lines, requestId) : views.find((entry) => entry.requestId);
		if (!view?.open || view.client !== 'agy' || !view.agyRun || !view.wakeId ||
			(view.state !== 'resuming' && view.state !== 'agy-arrived')) return null;
		if (views.find((entry) => entry.open)?.id !== view.id) return null;
		if (binding && binding.index >= 0 && !lines.slice(binding.index + 1).some((line) =>
			line.kind === 'switch-step' && line.switchId === view.id && line.state !== undefined)) return null;
		const { last, dispatching } = plansOf(config, session);
		const pair = last?.wakeId === view.wakeId ? dispatching.get(last.id) : undefined;
		return last && pair ? { view, plan: last, pair, folder: view.agyRun.folder } : null;
	};
	const candidate = interrupted();
	if (!candidate) return absent;
	return queued(session, async () => {
		const current = modelSwitchRecovery(board, session, requestId);
		if (current.state !== 'missing') return current;
		const attempt = interrupted();
		if (!attempt || attempt.view.id !== candidate.view.id ||
			agyOperation(config, session, { switchId: attempt.view.id })?.active) return current;
		try {
			if (await checkAgyChoice(board, attempt.plan, attempt.pair, attempt.folder)) return current;
			const blocked = await reconcileAgyOperation(board, session, undefined, attempt.view.id);
			if (blocked?.active || blocked?.pending || blocked?.wake) return current;
			appendStep(appendTo(config.stateDir), attempt.view.id, { state: 'done', error: null }, config.now());
			void board.refresh();
			board.agentActed(session);
			return modelSwitchRecovery(board, session, requestId);
		} catch {
			return current;
		}
	});
}

function legacySwitch(views: SwitchView[], lines: readonly Line[], requestId: string) {
	const original = lines.find((line) => line.kind === 'switch' && line.requestId === requestId);
	const step = lines.find((line) => line.kind === 'switch-step' && line.requestId === requestId);
	return views.find((entry) => (original?.kind === 'switch' && entry.id === original.id) || (step?.kind === 'switch-step' && entry.id === step.switchId));
}

function stillSwitching(lines: readonly Line[], operationId: string) {
	const { index: after, switchId } = bindingOf(lines, operationId);
	return !lines.some((line, index) => index > after &&
		((line.kind === 'switch-request-result' && line.id === operationId) ||
		 (line.kind === 'switch' && line.id === switchId && !PENDING_STATES.has(line.state)) ||
		 (line.kind === 'switch-step' && line.switchId === switchId && line.state !== undefined && !PENDING_STATES.has(line.state))));
}

export async function trackModelSwitch(board: Board, session: string, requestId: string, choice: ModelChoice, start: (press: SwitchPress) => Promise<Result>): Promise<Result> {
	const config = board.config;
	const time = () => new Date(config.now()).toISOString();
	const append = appendTo(config.stateDir);
	let sessions = active.get(board);
	if (!sessions) active.set(board, sessions = new Map());
	const operations = sessions.get(session) ?? [];
	let operationId: string;
	try {
		const lines = readLines(config.stateDir, config.now());
		const prior = lines.findLast((line): line is Accepted => line.kind === 'switch-request' && line.session === session && line.id === requestId);
		if (prior && !sameChoice(prior.choice, choice)) return rejected('這次請求已有不同的切換設定。');
		if (prior) {
			const running = operations.find((operation) => operation.id === prior.operationId);
			if (running) return running.task;
			const result = recovery(board, session, lines, prior);
			return result.state === 'finished' ? { status: result.answer.ok ? 200 : 409, body: result.answer }
				: rejected('這次切換已有紀錄。請先查看操作紀錄。');
		}
		const legacy = modelSwitchRecovery(board, session, requestId);
		if (legacy.state === 'finished') return { status: legacy.answer.ok ? 200 : 409, body: legacy.answer };
		if (legacy.state === 'pending' || legacySwitch(readSwitches(lines, session, config.now(), config.launchWaitMs), lines, requestId))
			return rejected('這次切換已有紀錄。請先查看操作紀錄。');

		// An intervening different press is a separate switch; only adjacent requests still in flight can merge.
		const latest = operations.at(-1);
		const shared = latest && sameChoice(latest.choice, choice) && stillSwitching(lines, latest.id) ? latest : undefined;
		operationId = shared?.id ?? randomUUID();
		append({ kind: 'switch-request', id: requestId, session, operationId, choice, time: time() });
		if (shared) return shared.task;
	} catch {
		return rejected('讀寫切換紀錄失敗，沒有切換。', 500);
	}

	const press = { switchId: operationId, bind: (switchId: string) => {
		append({ kind: 'switch-request-binding', id: operationId, switchId, time: time() });
	} };
	const task = Promise.resolve().then(() => start(press)).then((answer) => {
		const result = { ...answer, body: { ...answer.body, operationId } };
		append({ kind: 'switch-request-result', id: operationId, result, time: time() });
		return result;
	}).finally(() => {
		const remaining = sessions.get(session)?.filter((operation) => operation.id !== operationId);
		if (remaining?.length) sessions.set(session, remaining);
		else sessions.delete(session);
	});
	sessions.set(session, [...operations, { id: operationId, choice, task }]);
	return task;
}
