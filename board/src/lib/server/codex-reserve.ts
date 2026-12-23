// Each Codex account's weekly reserve (ouob-tw/LoopAgentTeams-work#931): CPA has none, so the board
// keeps it. The percent the user set, whether the reserve rule is what turned the account off, and a
// hand-made exception until the weekly reset are kept in one file in the board's state directory, by
// the account's reset key (a hash, nothing CPA's index can be read from), so a restarted board knows
// which accounts it may turn on again. `decideReserve` is the rule alone; the Codex reader applies it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { remaining, RESERVE_MAX, RESERVE_MIN, RESERVE_REASONS, waiting, type QuotaWindow } from '../board/quota.ts';
import { writeJson } from './state-file.ts';

const FILE = 'codex-reserve.json';

export interface ReserveRecord {
	/** null: no reserve. */
	percent: number | null;
	/** The reserve rule turned the account off; only such an account is turned on again by it. */
	held?: boolean;
	/** The rule has asked CPA to turn the account off and CPA has not confirmed it yet: recorded
	 *  before the change is sent, so a board that stops or cannot write the file afterwards still
	 *  knows. Found off at the next read it becomes `held`; found on it is dropped. */
	holding?: boolean;
	/** Turned on by hand while under the reserve: not turned off by the rule before this time, the
	 *  weekly window's reset as read then. */
	exceptionUntil?: number;
}

export interface ReserveStore {
	get(key: string): ReserveRecord | undefined;
	/** undefined forgets the account. Kept only once it is saved: false, and the record as it was,
	 *  when it could not be. */
	set(key: string, record: ReserveRecord | undefined): boolean;
}

export const isReservePercent = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= RESERVE_MIN && value <= RESERVE_MAX;

/** A record as read from the file; undefined for anything else. */
function recordOf(value: unknown): ReserveRecord | undefined {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
	const { percent, held, holding, exceptionUntil } = value as Record<string, unknown>;
	if (percent !== null && !isReservePercent(percent)) return undefined;
	return {
		percent,
		...(held === true ? { held: true } : {}),
		...(holding === true ? { holding: true } : {}),
		...(typeof exceptionUntil === 'number' && Number.isFinite(exceptionUntil) ? { exceptionUntil } : {})
	};
}

const empty = (record: ReserveRecord) => record.percent === null && !record.held && !record.holding && record.exceptionUntil === undefined;

/** The board's reserves in memory, for tests and a board without a state directory. */
export function memoryReserveStore(initial: Record<string, ReserveRecord> = {}): ReserveStore {
	const records = new Map(Object.entries(initial));
	return {
		get: (key) => records.get(key),
		set(key, record) {
			if (!record || empty(record)) records.delete(key);
			else records.set(key, record);
			return true;
		}
	};
}

/** The reserves kept in `codex-reserve.json`: read once, written whole on every change. A file that
 *  cannot be read starts empty; a record that makes no sense is left out. */
export function fileReserveStore(stateDir: string): ReserveStore {
	const path = join(stateDir, FILE);
	const initial: Record<string, ReserveRecord> = {};
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8')) as { accounts?: unknown } | null;
		const accounts = parsed?.accounts;
		if (typeof accounts === 'object' && accounts !== null && !Array.isArray(accounts))
			for (const [key, value] of Object.entries(accounts)) {
				const record = recordOf(value);
				if (record && /^[0-9a-f]{16}$/.test(key)) initial[key] = record;
			}
	} catch {
		// No file yet, or one that cannot be read: no reserves.
	}
	const records = new Map(Object.entries(initial));
	return {
		get: (key) => records.get(key),
		set(key, record) {
			const kept = !record || empty(record) ? undefined : record;
			if (JSON.stringify(records.get(key) ?? null) === JSON.stringify(kept ?? null)) return true;
			const next = new Map(records);
			if (kept) next.set(key, kept);
			else next.delete(key);
			// Written first: a record that could not be saved is not used either.
			try {
				writeJson(path, { accounts: Object.fromEntries(next) }, '\t');
			} catch {
				return false;
			}
			if (kept) records.set(key, kept);
			else records.delete(key);
			return true;
		}
	};
}

export interface ReserveInput {
	record: ReserveRecord | undefined;
	/** The weekly window of the account's last good usage, however old; null when it has none. */
	weekly: QuotaWindow | null;
	/** The latest usage read of the account went through. */
	readable: boolean;
	/** Whether CPA uses the account; null when its state is not known. */
	on: boolean | null;
	now: number;
}

export interface ReserveDecision {
	/** What to ask of CPA now; null for nothing. */
	action: 'disable' | 'enable' | null;
	/** The record as it stands now, before the action is made: the reader marks `held` once CPA took it. */
	record: ReserveRecord | undefined;
	/** Why nothing was done though a reserve is set. */
	problem?: string;
}

/** The weekly window's reset, or a week on when it does not say: how long a hand-made exception lasts. */
const WEEK_MS = 7 * 24 * 60 * 60_000;
export const exceptionEnd = (weekly: QuotaWindow | null, now: number) => (weekly?.resetsAt != null && weekly.resetsAt > now ? weekly.resetsAt : now + WEEK_MS);

/** Whether the weekly quota left, as the tab shows it, is at or under the reserve. */
export const underReserve = (weekly: QuotaWindow, percent: number) => weekly.used !== null && remaining(weekly.used) <= percent;

/** A held account turned on by hand: an exception until the weekly reset, unless the last good weekly
 *  numbers (however old the latest read) show it above its reserve. Not known, or waiting for the new
 *  window: an exception all the same, for a week at most, so the rule never undoes the hand at once. */
export function handOn(record: ReserveRecord, weekly: QuotaWindow | null, now: number): ReserveRecord {
	const { held: _, holding: __, exceptionUntil: ___, ...rest } = record;
	if (rest.percent === null) return rest;
	const known = weekly !== null && weekly.used !== null && !waiting(weekly, now);
	if (known && !underReserve(weekly, rest.percent)) return rest;
	return { ...rest, exceptionUntil: exceptionEnd(known ? weekly : null, now) };
}

/** The reserve rule for one account at one read. Turns off an account in use at or under its reserve,
 *  unless turned on by hand this week; turns on again only an account it turned off itself, once the
 *  weekly quota left is above the reserve (or the reserve is gone). An account found on though the
 *  rule had turned it off was turned on by hand: an exception until the weekly reset when still under.
 *  Usage not read now, no weekly window, a window waiting for its new numbers or a state not known:
 *  nothing, and why. */
export function decideReserve({ record, weekly, readable, on, now }: ReserveInput): ReserveDecision {
	if (!record) return { action: null, record };
	let next: ReserveRecord = { ...record };
	if (next.exceptionUntil !== undefined && now >= next.exceptionUntil) {
		const { exceptionUntil: _, ...rest } = next;
		next = rest;
	}
	const settled = (action: ReserveDecision['action'], problem?: string): ReserveDecision => ({ action, record: empty(next) ? undefined : next, ...(problem ? { problem } : {}) });
	if (on === null) return settled(null, next.percent === null ? undefined : RESERVE_REASONS.unknown);
	if (next.holding) {
		// A disable sent but not confirmed: off, it went through; on, it did not.
		const { holding: _, ...rest } = next;
		next = on ? rest : { ...rest, held: true };
	}
	if (next.held && on) {
		// Turned on again by hand (here or in CPA itself): no longer the rule's to turn on.
		const { held: _, ...rest } = next;
		next = handOn(rest, weekly, now);
		return settled(null);
	}
	if (next.percent === null) return settled(next.held && !on ? 'enable' : null);
	if (!readable) return settled(null, RESERVE_REASONS.unreadable);
	if (!weekly) return settled(null, RESERVE_REASONS.noWeekly);
	if (weekly.used === null || waiting(weekly, now)) return settled(null, RESERVE_REASONS.unreadable);
	const under = underReserve(weekly, next.percent);
	if (on && under && next.exceptionUntil === undefined) return settled('disable');
	if (!on && next.held && !under) return settled('enable');
	return settled(null);
}

/** Another board's reserves as its file says at each look, never written (#1041). */
export function readonlyReserveStore(stateDir: string): ReserveStore {
	return { get: (key) => fileReserveStore(stateDir).get(key), set: () => false };
}
