import type { SwitchResponse } from '../board/models.ts';
import type { Board } from './board.ts';
import { readLines } from './sent-log.ts';
import { readSwitches } from './switch-record.ts';

type Result = { status: number; body: SwitchResponse };
type Tracked = { task: Promise<Result>; result?: Result };
const tracked = new Map<string, Tracked>();
const keyOf = (session: string, request: string) => JSON.stringify([session, request]);
const RETAIN_MS = 300_000;

export const validSwitchRequest = (value: unknown): value is string =>
	typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

function fromLog(board: Board, session: string, request: string): Result | 'pending' | 'unknown' | null {
	const { stateDir, now, launchWaitMs } = board.config;
	const at = now();
	const entry = readSwitches(readLines(stateDir, at), session, at, launchWaitMs).find((line) => line.requestId === request);
	if (!entry) return null;
	if (['stopping', 'stopped', 'resuming', 'agy-disconnecting', 'agy-disconnected', 'agy-arrived'].includes(entry.state)) {
		return at - Date.parse(entry.time) < RETAIN_MS ? 'pending' : 'unknown';
	}
	const ok = entry.state === 'done';
	return { status: ok ? 200 : 409, body: {
		ok, entry, reason: ok ? null : entry.error ?? '看板沒有完成這次切換。請查看操作紀錄。', abandon: null, logError: null
	} };
}

/** Keep queued actions visible before the first sent-log entry. The log also answers after a board restart. */
export function modelSwitchRecovery(board: Board, session: string, request: string) {
	const live = tracked.get(keyOf(session, request));
	if (live) return live.result ? { state: 'finished', answer: live.result.body } : { state: 'pending' };
	const saved = fromLog(board, session, request);
	if (saved === 'pending') return { state: 'pending' };
	return saved && saved !== 'unknown' ? { state: 'finished', answer: saved.body } : { state: 'missing' };
}

export function trackModelSwitch(board: Board, session: string, request: string, switchModel: () => Promise<Result>): Promise<Result> {
	const key = keyOf(session, request);
	const prior = tracked.get(key);
	if (prior) return prior.task;
	const saved = fromLog(board, session, request);
	if (saved === 'pending' || saved === 'unknown') return Promise.resolve({ status: 409, body: { ok: false, reason: '這次切換已有紀錄。請先查看操作紀錄。', entry: null, abandon: null, logError: null } });
	if (saved) return Promise.resolve(saved);
	const attempt: Tracked = { task: switchModel() };
	tracked.set(key, attempt);
	const expire = () => setTimeout(() => tracked.delete(key), RETAIN_MS).unref();
	void attempt.task.then((result) => { attempt.result = result; expire(); }, () => { tracked.delete(key); });
	return attempt.task;
}
