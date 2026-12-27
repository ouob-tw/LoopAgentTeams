// Shared claims for agy control operations. Keep an unverifiable attempt across requests and boards.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { BoardConfig } from './config.ts';
import { startTicks } from './client-exit.ts';
import { withLock, writeJson } from './state-file.ts';
import { stillRuns, type ProcessRun } from './untracked-stop.ts';

type Operation = 'pause' | 'unpause' | 'exit' | 'message';
type Config = Pick<BoardConfig, 'pausedDir'>;
type Claim = { id: string; owner: ProcessRun; run?: ProcessRun; stage?: 'reserved' | 'sending'; unknownAt: number | null; settledAt?: number };
const unsent = (claim: Claim): boolean => claim.stage === 'reserved' && !stillRuns(claim.owner);
const SAFE = /^[\w-]+$/;
const directory = (config: Config) => join(config.pausedDir, 'agy-input');

function claimFile(config: Config, sessionId: string, run: ProcessRun, operation: Operation, cycle = 'once'): string | null {
	if (!SAFE.test(sessionId) || !SAFE.test(cycle) || !Number.isSafeInteger(run.pid) || !Number.isSafeInteger(run.ticks)) return null;
	return join(directory(config), `${sessionId}-${run.pid}-${run.ticks}-${operation}-${cycle}`);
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

export function reserveAgyInput(config: Config, sessionId: string, run: ProcessRun, operation: Operation, cycle?: string, beforeReserve?: () => void): { refuse: string } | { sending(): boolean; release(): void; unknown(): void } {
	const file = claimFile(config, sessionId, run, operation, cycle);
	if (!file) return { refuse: '無法辨識這段 agy 對話。' };
	const id = randomUUID();
	try {
		const reserved = withLock(directory(config), () => {
			const old = readClaim(file);
			if (old && old.settledAt === undefined && !unsent(old) && !(operation === 'pause' && !stillRuns(old.owner))) return false;
			beforeReserve?.();
			writeJson(file, { id, owner: { pid: process.pid, ticks: startTicks(process.pid).ticks }, run: { pid: run.pid, ticks: run.ticks }, stage: 'reserved', unknownAt: null });
			return true;
		});
		if (!reserved) return { refuse: '上一次操作仍在進行或結果不明。請先到 Herdr 查看。' };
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
				else if (operation === 'pause') writeJson(file, { ...claim, settledAt: Date.now() });
				else unlinkSync(file);
			});
		} catch {
			// Keep the claim if its outcome cannot be recorded.
		}
	};
	const sending = () => {
		try {
			return withLock(directory(config), () => {
				const claim = readClaim(file);
				if (claim?.id !== id || claim.stage !== 'reserved' || claim.settledAt !== undefined) return false;
				writeJson(file, { ...claim, stage: 'sending' });
				return true;
			});
		} catch {
			return false;
		}
	};
	return { sending, release: () => finish(false), unknown: () => finish(true) };
}

/** Once the old process has actually ended, its control inputs cannot arrive later. */
export function settleExitedAgyInputs(config: Config): void {
	const dir = directory(config);
	try {
		const gone = readdirSync(dir).filter((name) => name !== 'lock' && SAFE.test(name)).flatMap((name) => {
			const file = join(dir, name);
			const claim = readClaim(file);
			return claim?.run && !stillRuns(claim.run) ? [{ file, id: claim.id }] : [];
		});
		if (!gone.length) return;
		withLock(dir, () => {
			for (const { file, id } of gone) if (readClaim(file)?.id === id) unlinkSync(file);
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
		return claim !== null && claim.settledAt === undefined && !unsent(claim);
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
