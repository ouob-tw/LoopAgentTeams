// The 額度 tab's Antigravity (agy) group: the signed-in account's quota from agy's own `agy usage
// --json`, which asks Google itself; the board never reads agy's login file, and only the fields
// of board/quota.ts are kept. agy knows one account at a time. A read takes agy a few seconds
// online, so it is kept 5 minutes (1 after a failure) however often the poller asks.
import type { QuotaAccount, QuotaGroup, QuotaWindow } from '../board/quota.ts';
import { runCommand } from './external.ts';

export const AGY_USAGE_INTERVAL_MS = 5 * 60_000;
export const AGY_RETRY_MS = 60_000;
const READ_TIMEOUT_MS = 15_000;

/** Why the group cannot be read: fixed words, never agy's own text. */
export const AGY_REASONS = {
	signedOut: 'agy 沒有登入',
	failed: 'agy 沒有回答',
	garbled: 'agy 的回答看不懂'
} as const;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const WINDOWS: Record<string, { label: string; order: number }> = { '5h': { label: '5 小時', order: 0 }, weekly: { label: '7 天', order: 1 } };
/** A group's short name by its buckets' ID prefix, Gemini's left out; a group the board does not
 *  know keeps agy's name. */
const GROUP_NAMES: Record<string, string> = { gemini: '', '3p': 'Claude' };
const NAME_MAX = 24;

/** The windows in `agy usage --json` output, each model group's 5 小時 before its 7 天; null when it
 *  is not the shape the board knows. */
type UsageWindow = QuotaWindow & { prefix: string; window: string; remaining: number | null };

function usageWindows(stdout: string): UsageWindow[] | null {
	let body: unknown;
	try {
		body = JSON.parse(stdout);
	} catch {
		return null;
	}
	const command = isRecord(body) ? body.command : null;
	const data = isRecord(command) ? command.data : null;
	const groups = isRecord(data) ? data.groups : null;
	if (!Array.isArray(groups)) return null;
	const windows: UsageWindow[] = [];
	for (const group of groups) {
		if (!isRecord(group) || !Array.isArray(group.buckets)) return null;
		const found: (UsageWindow & { order: number })[] = [];
		for (const bucket of group.buckets) {
			if (!isRecord(bucket) || typeof bucket.id !== 'string' || typeof bucket.window !== 'string') return null;
			const prefix = bucket.id.split('-')[0];
			const name = Object.hasOwn(GROUP_NAMES, prefix) ? GROUP_NAMES[prefix] : (typeof group.name === 'string' ? group.name : prefix).slice(0, NAME_MAX);
			const known = Object.hasOwn(WINDOWS, bucket.window) ? WINDOWS[bucket.window] : { label: bucket.window.slice(0, NAME_MAX), order: 2 };
			const resets = typeof bucket.reset_time === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(bucket.reset_time)
				? Date.parse(bucket.reset_time) : NaN;
			// agy's JSON leaves out empty values, so a spent window may come without its 0; it still has
			// a reset time, which a window with nothing known has not.
			const left = bucket.remaining_fraction ?? (Number.isFinite(resets) ? 0 : null);
			const remaining = typeof left === 'number' && left >= 0 && left <= 1 ? left : null;
			found.push({
				prefix,
				window: bucket.window,
				remaining,
				label: name ? `${name} ${known.label}` : known.label,
				used: remaining === null ? null : (1 - remaining) * 100,
				resetsAt: Number.isFinite(resets) ? resets : null,
				order: known.order
			});
		}
		windows.push(...found.sort((a, b) => a.order - b.order).map(({ order: _, ...window }) => window));
	}
	return windows.length ? windows : null;
}

export function parseAgyUsage(stdout: string): QuotaWindow[] | null {
	return usageWindows(stdout)?.map(({ label, used, resetsAt }) => ({ label, used, resetsAt })) ?? null;
}

export type AgyRecoveryWindow = { window: '5h' | 'weekly'; remaining: number; resetsAt: number | null };

// A real agy request hit its cap at 0.674% remaining. Require at least 1% in both windows
// and stronger evidence for the previously limited windows.
const USABLE = 0.01;
const REFILLED = 0.05;

export const limitingAgyWindows = (windows: AgyRecoveryWindow[]) =>
	windows.filter(({ remaining }) => remaining < USABLE);

export function agyRecoveryReset(limits: AgyRecoveryWindow[]): number | null {
	return limits.length && limits.every(({ resetsAt }) => resetsAt !== null)
		? Math.max(...limits.map(({ resetsAt }) => resetsAt!)) : null;
}

export function agyHasRecovered(limits: AgyRecoveryWindow[], windows: AgyRecoveryWindow[]): boolean {
	// The panel proves that one window refused work. If usage was unreadable at that point,
	// require a clear refill in both because the limiting window was never identified.
	if (!limits.length) return windows.every(({ remaining }) => remaining >= REFILLED);
	return limitingAgyWindows(windows).length === 0 && limits.every((limit) =>
		windows.some(({ window, remaining, resetsAt }) => window === limit.window &&
			(remaining >= REFILLED || (resetsAt !== null && limit.resetsAt !== null && resetsAt > limit.resetsAt))));
}

export async function readAgyRecoveryQuota(command: string[]) {
	const run = await runCommand(command, ['usage', '--json'], { timeoutMs: READ_TIMEOUT_MS, env: agyEnv() });
	const windows = run.failure ? null : usageWindows(run.stdout);
	return (model: string): AgyRecoveryWindow[] | null => {
		const group = /^Gemini\b/.test(model) ? 'gemini' : /^(?:Claude|GPT)\b/.test(model) ? '3p' : null;
		if (!group) return null;
		const matching = windows?.flatMap(({ prefix, window, remaining, resetsAt }) =>
			prefix === group && (window === '5h' || window === 'weekly') && remaining !== null
				? [{ window, remaining, resetsAt } satisfies AgyRecoveryWindow] : []);
		return matching?.length === 2 && matching[0].window !== matching[1].window ? matching : null;
	};
}

/** The email in `agy login --status` output; null when it names none. */
export const parseAgyEmail = (stdout: string) => /^Signed in as (\S+@[^\s()]+?)\.?(?:\s|$)/m.exec(stdout)?.[1] ?? null;

/** agy keeps its login in the desktop keyring, or in a file under SSH. A login made over SSH is
 *  unseen from a background service, which has no SSH session, so agy is told there is one. */
export const agyEnv = (): NodeJS.ProcessEnv => ({ ...process.env, SSH_CONNECTION: process.env.SSH_CONNECTION || 'lat-board' });

export function createAgyQuotaReader(command: string[], options: { now(): number }): () => Promise<QuotaGroup> {
	let last: { at: number; group: QuotaGroup; failed: boolean } | null = null;
	/** The last account read well, shown on as 額度查不到 while the same account's reads fail. */
	let good: QuotaAccount | null = null;
	const run = (args: string[]) => runCommand(command, args, { timeoutMs: READ_TIMEOUT_MS, env: agyEnv() });

	async function read(): Promise<{ group: QuotaGroup; failed: boolean }> {
		// One after the other: each may refresh the login, and the account must be the usage's.
		const status = await run(['login', '--status']);
		const email = status.failure ? null : parseAgyEmail(status.stdout);
		if (!email) {
			const signedOut = status.ended === 'exit' && /not signed in/i.test(status.stderr + status.stdout);
			if (signedOut) good = null;
			const reason = signedOut ? AGY_REASONS.signedOut : status.failure ? AGY_REASONS.failed : AGY_REASONS.garbled;
			return { group: good ? { ok: true, accounts: [{ ...good, unreadable: true }] } : { ok: false, reason }, failed: true };
		}
		const usage = await run(['usage', '--json']);
		const windows = usage.failure ? null : parseAgyUsage(usage.stdout);
		if (windows) {
			good = { email, current: true, plan: null, windows, observedAt: options.now() };
			return { group: { ok: true, accounts: [good] }, failed: false };
		}
		if (good?.email !== email) good = null;
		return { group: { ok: true, accounts: [{ ...(good ?? { email, current: true, plan: null, windows: [], observedAt: null }), unreadable: true }] }, failed: true };
	}

	return async () => {
		if (last && options.now() - last.at < (last.failed ? AGY_RETRY_MS : AGY_USAGE_INTERVAL_MS)) return last.group;
		const result = await read();
		last = { at: options.now(), ...result };
		return result.group;
	};
}
