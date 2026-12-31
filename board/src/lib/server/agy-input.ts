// Shared claims for agy control operations. Keep an unverifiable attempt across requests and boards.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { AGY_MODES, type AgyMode } from '../board/permissions.ts';
import type { BoardConfig } from './config.ts';
import { startedAt, startTicks } from './client-exit.ts';
import { withLock, writeJson } from './state-file.ts';
import { stillRuns, type ProcessRun } from './untracked-stop.ts';

type Operation = 'permission' | 'pause' | 'unpause' | 'exit' | 'message';
type Config = Pick<BoardConfig, 'pausedDir'>;
type ModeRecord = { mode: AgyMode; skip: boolean; at: number };
type Claim = { expected?: ModeRecord; id: string; owner: ProcessRun; run?: ProcessRun; stage?: 'reserved' | 'sending'; unknownAt: number | null; settledAt?: number };
const unsent = (claim: Claim): boolean => claim.stage === 'reserved' && !stillRuns(claim.owner);
const pending = (claim: Claim): boolean => claim.settledAt === undefined && !unsent(claim);
const SAFE = /^[\w-]+$/;
const TERMINAL_CYCLE = 'terminal';
const TERMINAL_CLAIM = /^\d+-\d+-message-terminal$/;
const PERMISSION_CLAIM = /^\d+-\d+-permission-once$/;
const directory = (config: Config) => join(config.pausedDir, 'agy-input');

function claimFile(config: Config, sessionId: string, run: ProcessRun, operation: Operation, cycle = 'once'): string | null {
	if (!SAFE.test(sessionId) || !SAFE.test(cycle) || !Number.isSafeInteger(run.pid) || !Number.isSafeInteger(run.ticks)) return null;
	return join(directory(config), `${sessionId}-${run.pid}-${run.ticks}-${operation}-${cycle}`);
}

function terminalClaims(config: Config, sessionId: string): Claim[] {
	const dir = directory(config);
	try {
		return readdirSync(dir).filter((name) => name.startsWith(sessionId + '-') &&
			TERMINAL_CLAIM.test(name.slice(sessionId.length + 1))).flatMap((name) => readClaim(join(dir, name)) ?? []);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
}

export function agyTerminalInputSince(config: Config, sessionId: string, since: number): boolean {
	try {
		return terminalClaims(config, sessionId).some((claim) => (claim.settledAt ?? claim.unknownAt ?? 0) >= since);
	} catch {
		return true;
	}
}

function readClaim(file: string): Claim | null {
	try {
		const text = readFileSync(file, 'utf8');
		// The first version used empty files. There is no active owner for one such file.
		return text ? JSON.parse(text) : { id: '', owner: { pid: -1, ticks: -1 }, unknownAt: 0 };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

/** An uncertain key is evidence about the conversation even after its terminal closes. */
function unresolvedPermissions(config: Config, sessionId: string) {
	const dir = directory(config);
	try {
		return readdirSync(dir).filter((name) => name.startsWith(`${sessionId}-`) && PERMISSION_CLAIM.test(name.slice(sessionId.length + 1))).flatMap((name) => {
			const file = join(dir, name);
			const claim = readClaim(file);
			return claim?.stage === 'sending' && pending(claim) ? [{ file, claim }] : [];
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
}

export function agyPermissionUnconfirmed(config: Config, sessionId: string): boolean {
	try {
		return unresolvedPermissions(config, sessionId).length > 0;
	} catch {
		return true;
	}
}

/** Only an explicit action with a verified newer holder may retire a dead run's unresolved press. */
export function settleAgyPermissions(config: Config, sessionId: string, holder: ProcessRun): boolean {
	try {
		return withLock(directory(config), () => {
			const outstanding = unresolvedPermissions(config, sessionId);
			if (!outstanding.length) return true;
			if (!stillRuns(holder)) return false;
			const started = startedAt(holder.pid);
			// On Linux startTicks is in hundredths of a second since boot.
			const boot = started - holder.ticks * 10;
			if (outstanding.some(({ claim }) =>
				!claim.run || stillRuns(claim.run) || !claim.expected || started <= claim.expected.at ||
				(holder.ticks <= claim.run.ticks && boot <= claim.expected.at))) return false;
			if (!stillRuns(holder)) return false;
			for (const { file } of outstanding) unlinkSync(file);
			return true;
		});
	} catch {
		return false;
	}
}

const MODE_POLL_MS = 150;
type ModeResult = 'expected' | 'unexpected';

export function agyPressResult(expected: ModeRecord, observed: ModeRecord, previous?: ModeRecord): ModeResult | undefined {
	if (observed.skip !== expected.skip) return;
	if (observed.mode === expected.mode)
		return observed.at >= Math.floor(expected.at / 1_000) * 1_000 ? 'expected' : undefined;
	const prior = AGY_MODES[(AGY_MODES.indexOf(expected.mode) + AGY_MODES.length - 1) % AGY_MODES.length];
	if (observed.mode !== prior && observed.at > expected.at && previous?.mode === observed.mode &&
		previous.skip === observed.skip && previous.at > expected.at && observed.at >= previous.at) return 'unexpected';
}

/** Explicit controls can observe a completed press left by the same agy. Never take it from a live sender. */
export async function reconcileAgyPress(config: Config, sessionId: string, holder: ProcessRun, read: () => ModeRecord | null): Promise<ModeResult | 'pending' | 'none'> {
	const file = claimFile(config, sessionId, holder, 'permission');
	if (!file) return 'pending';
	try {
		const previous = readClaim(file);
		if (!previous || !pending(previous)) return 'none';
		if (previous.stage !== 'sending' || !previous.expected || (previous.unknownAt === null && stillRuns(previous.owner)))
			return 'pending';
		const first = read();
		if (!first) return 'pending';
		if (!agyPressResult(previous.expected, first)) await new Promise((resolve) => setTimeout(resolve, MODE_POLL_MS));
		return withLock(directory(config), () => {
			const current = readClaim(file);
			if (!current || !pending(current)) return 'none';
			if (current.id !== previous.id || current.stage !== 'sending' || !current.expected ||
				(current.unknownAt === null && stillRuns(current.owner)) || !stillRuns(holder)) return 'pending';
			const observed = read();
			const result = observed && agyPressResult(current.expected, observed, first);
			if (!result) return 'pending';
			unlinkSync(file);
			return result;
		});
	} catch {
		return 'pending';
	}
}

export function reserveAgyInput(config: Config, sessionId: string, run: ProcessRun, operation: Operation, cycle?: string, beforeReserve?: () => void): { refuse: string } | { sending(expected?: ModeRecord): boolean; confirmed(): boolean; release(): void; unknown(): void } {
	const file = claimFile(config, sessionId, run, operation, cycle);
	if (!file) return { refuse: '無法辨識這段 agy 對話。' };
	const id = randomUUID();
	try {
		const refused = withLock(directory(config), () => {
			const old = readClaim(file);
			const terminal = operation === 'message' && cycle === TERMINAL_CYCLE;
			if (terminal && terminalClaims(config, sessionId).some((claim) => stillRuns(claim.owner) &&
				(pending(claim) || (claim.settledAt ?? 0) > Date.now() - 15_000)))
				return '這段對話剛收到輸入或正在操作，請稍後再試。';
			if (old && (!terminal || stillRuns(old.owner)) && pending(old) && !(operation === 'pause' && !stillRuns(old.owner))) {
				return operation === 'permission' ? '上次切換仍在進行或結果不明。請到終端機查看，無法確認時請手動關閉並接回原對話。'
					: '上一次操作仍在進行或結果不明。請先到 Herdr 查看。';
			}
			const prefix = `${sessionId}-${run.pid}-${run.ticks}-`;
			const others = operation === 'permission'
				? readdirSync(directory(config)).filter((name) => name.startsWith(prefix) && name !== basename(file))
				: [`${prefix}permission-once`];
			if (others.some((name) => {
				const other = readClaim(join(directory(config), name));
				return other && pending(other) && (!name.endsWith('-message-terminal') || stillRuns(other.owner));
			})) return '這段對話有其他操作正在進行或結果不明，請先到終端機查看。';
			beforeReserve?.();
			writeJson(file, { id, owner: { pid: process.pid, ticks: startTicks(process.pid).ticks }, run: { pid: run.pid, ticks: run.ticks }, stage: 'reserved', unknownAt: null });
			return null;
		});
		if (refused) return { refuse: refused };
	} catch {
		return { refuse: '無法留下操作紀錄，請檢查看板的暫停紀錄目錄。' };
	}
	const finish = (unknown: boolean) => {
		try {
			withLock(directory(config), () => {
				const claim = readClaim(file);
				if (claim?.id !== id) return;
				if (claim.settledAt !== undefined) return;
				if (unknown) writeJson(file, { ...claim, unknownAt: Date.now() });
				else if (operation === 'pause' || (operation === 'message' && cycle === TERMINAL_CYCLE && claim.stage === 'sending'))
					writeJson(file, { ...claim, settledAt: Date.now() });
				else unlinkSync(file);
			});
		} catch {
			// Keep the claim if its outcome cannot be recorded.
		}
	};
	const sending = (expected?: ModeRecord) => {
		try {
			return withLock(directory(config), () => {
				const claim = readClaim(file);
				if (claim?.id !== id || claim.stage !== 'reserved' || claim.settledAt !== undefined) return false;
				writeJson(file, { ...claim, stage: 'sending', expected });
				return true;
			});
		} catch {
			return false;
		}
	};
	const confirmed = () => {
		try {
			return withLock(directory(config), () => {
				const claim = readClaim(file);
				if (operation !== 'permission' || claim?.id !== id || claim.stage !== 'sending') return false;
				writeJson(file, { ...claim, stage: 'reserved', expected: undefined });
				return true;
			});
		} catch {
			return false;
		}
	};
	return { sending, confirmed, release: () => finish(false), unknown: () => finish(true) };
}

/** Once the old process has actually ended, its control inputs cannot arrive later. */
export function settleExitedAgyInputs(config: Config): void {
	const cleanup = (name: string, claim: Claim | null) => {
		if (!claim?.run || stillRuns(claim.run)) return false;
		// Keep attempted terminal input as activity evidence through a board or watcher restart.
		if (name.endsWith('-message-terminal')) return (claim.settledAt ?? claim.unknownAt ?? 0) < Date.now() - 60 * 60_000;
		return !(name.endsWith('-permission-once') && claim.stage === 'sending' && pending(claim));
	};
	const dir = directory(config);
	try {
		const gone = readdirSync(dir).filter((name) => name !== 'lock' && SAFE.test(name)).flatMap((name) => {
			const file = join(dir, name);
			const claim = readClaim(file);
			return claim && cleanup(name, claim) ? [{ file, name, id: claim.id }] : [];
		});
		if (!gone.length) return;
		withLock(dir, () => {
			for (const { file, name, id } of gone) {
				const claim = readClaim(file);
				if (claim?.id === id && cleanup(name, claim)) unlinkSync(file);
			}
		});
	} catch {
		// A missing or unreadable claim can be checked at the next full read.
	}
}

export function agyInputPending(config: Config, sessionId: string, run: ProcessRun, operation: Operation, cycle?: string): boolean {
	const file = claimFile(config, sessionId, run, operation, cycle);
	if (!file) return true;
	try {
		const claim = readClaim(file);
		return claim !== null && pending(claim);
	} catch {
		return true;
	}
}

function outcomeKnown(claim: Claim, listedAt: number): boolean {
	return listedAt >= (claim.settledAt ?? claim.unknownAt ?? (stillRuns(claim.owner) ? Infinity : 0));
}

/** Can this list settle a stop claim, without updating the shared file? */
export function agyPauseObserved(config: Config, sessionId: string, run: ProcessRun, name: string, listedAt: number): boolean {
	const file = claimFile(config, sessionId, run, 'pause', name);
	if (!file) return false;
	try {
		const claim = readClaim(file);
		return !claim || outcomeKnown(claim, listedAt);
	} catch {
		return false;
	}
}

/** Retire a claim only from an observation of its outcome. A list asked for during the stop
 *  cannot tell how it ended. A verified reconnect or exit can settle a queued input directly. */
export function settleAgyInput(config: Config, sessionId: string, run: ProcessRun, operation: Operation, cycle: string | undefined, listedAt?: number): boolean {
	const file = claimFile(config, sessionId, run, operation, cycle);
	if (!file) return false;
	try {
		if (!readClaim(file)) return true;
		return withLock(directory(config), () => {
			const claim = readClaim(file);
			if (!claim) return true;
			if (listedAt !== undefined && !outcomeKnown(claim, listedAt)) return false;
			if (claim.settledAt !== undefined) return true;
			if (operation === 'pause') writeJson(file, { ...claim, settledAt: Date.now() });
			else unlinkSync(file);
			return true;
		});
	} catch {
		return false;
	}
}
