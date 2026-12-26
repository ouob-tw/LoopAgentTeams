// The accounts' quotas for the 額度 tab, read on a timer and shared by every page. Claude's come
// from claude-swap's cached list, which reads its own files only and never goes online. Codex's
// come from CPA (CLIProxyAPI), which pools the Codex accounts: its management API lists them, and
// asks ChatGPT for each one's usage with the token it holds, so the board sends CPA its management
// key and nothing else, and no token ever reaches the board. Only the fields of board/quota.ts are
// kept from either source, and a Codex turn answered 429 learns from CPA's list only whether every
// account's quota is spent (`codexQuotaSpent`): no key, token, host path or upstream text leaves
// this module. The one write to CPA: an account CPA still keeps cooling for its quota after the
// usage just read says the quota is back has that cooldown cleared (`staleQuotaCooldowns`,
// ouob-tw/LoopAgentTeams-work#796), a few times a day at most; each try writes one log line with
// its time and result. Each account's reset credits (重置次數) are read with its usage, and the
// page may redeem one (`redeem`, ouob-tw/LoopAgentTeams-work#822): the credit IDs stay here, and
// each redeem writes one log line with its time and result. The page may also change an account
// in CPA (`change`, ouob-tw/LoopAgentTeams-work#926): its weight, or whether CPA uses it, each
// change read back from CPA's list and logged with its time and result. Each account may have a weekly
// reserve (`setReserve`, ouob-tw/LoopAgentTeams-work#931), kept by the board (codex-reserve.ts): at
// each read the reserve rule may turn an account off or on again in CPA by that same change, logged
// the same way with its cause; nothing else here writes a log. Logging a Codex account in through CPA
// (ouob-tw/LoopAgentTeams-work#1109) is codex-login.ts, on this module's requests to CPA.
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { CHANGE_REASONS, RESERVE_NOTE, RESERVE_REASONS, RESET_REASONS, SIGN_IN_NOTE, WEIGHT_MAX, WEIGHT_MIN, weeklyWindow, type AccountChange, type AccountChangeResult, type AccountReserve, type QuotaAccount, type QuotaGroup, type QuotaSnapshot, type QuotaState, type QuotaWindow, type RedeemResult, type ReserveResult, type ResetCredits } from '../board/quota.ts';
import { decideReserve, handOn, isReservePercent, memoryReserveStore, type ReserveRecord, type ReserveStore } from './codex-reserve.ts';
import { runCommand } from './external.ts';
import { log } from './log.ts';

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

export const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
export const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const time = (value: unknown) => {
	if (typeof value !== 'string') return null;
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? null : parsed;
};

/** A window's name by its length. */
function windowLabel(minutes: number): string {
	if (minutes === 7 * 24 * 60) return '7 天';
	if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)} 天`;
	if (minutes % 60 === 0) return `${minutes / 60} 小時`;
	return `${minutes} 分鐘`;
}

/** A version as a reason may show it: a number, nothing taken from a file's text. */
const versionText = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '不明');

/** ChatGPT's plan IDs the tab names; any other text from CPA or ChatGPT is not shown. */
const PLAN_LABELS: Record<string, string> = {
	free: 'Free',
	go: 'Go',
	plus: 'Plus',
	pro: 'Pro',
	prolite: 'Pro Lite',
	team: 'Team',
	business: 'Business',
	enterprise: 'Enterprise',
	edu: 'Edu'
};
const planLabel = (value: unknown) => (typeof value === 'string' && Object.hasOwn(PLAN_LABELS, value) ? PLAN_LABELS[value] : null);

// CPA's management API, v8 layout. The host runs CPA v8.1.38 (what is said of v8.1.2 below was read
// there; v8.1.38 has the same paths, requests and fields the board uses, compared by source, but its
// cooldown reset clears quota cooldowns only, ouob-tw/LoopAgentTeams-work#1109), which serves both /v0/management and
// /v8/management; v8 is the layout its docs build on (v0 is kept for old clients, near deprecation)
// and the one its config file already uses, and its credentials list has every runtime field the
// tab reads. Checked against that CPA's real answers (ouob-tw/LoopAgentTeams-work#711): `status` of a healthy credential is
// `active` (the docs' examples say `ready`), and ChatGPT's usage endpoint answers with
// `rate_limit.primary_window` / `secondary_window`, each `used_percent`, `limit_window_seconds` and
// `reset_at` in seconds; a plan with one window (Pro Lite: 7 days) has `secondary_window: null`.
const CREDENTIALS_PATH = '/v8/management/credentials';
const API_CALL_PATH = '/v8/management/requests/api-call';
/** Clears every cooldown of one account: `POST {"auth_index"}`, answered 200
 *  `{"status":"ok","auth_index","models"}`, 400, 404 `auth not found`, 500 or 503. Read from CPA
 *  v8.1.2's source (`ResetQuota` in internal/api/handlers/management/quota.go, routed in
 *  internal/api/server_management_v8.go; v0's `/reset-quota` is the same handler); never sent to
 *  the real CPA by a test. */
const RESET_PATH = '/v8/management/routing/cooldown/reset';
/** An account's weight: `PATCH {"name", "weight"}`, the name as the list gives it (CPA finds the
 *  file by its ID or file name only). `weight` an integer up to 1000000 (0 and below leave it out);
 *  answered 200 `{"status":"ok"}`, 400 for a value it refuses, 404 `auth file not found`. Whether
 *  CPA uses it: `PATCH {"name", "auth_index", "disabled"}` (both name and index must match),
 *  answered 200 `{"status":"ok","disabled"}`, 400, 404. Read from CPA v8.1.2's source
 *  (`PatchAuthFileFields` and `PatchAuthFileStatus` in
 *  internal/api/handlers/management/auth_files_fields.go) and checked against that CPA in a
 *  container of its own with made-up accounts (ouob-tw/LoopAgentTeams-work#926). */
const FIELDS_PATH = '/v8/management/credentials/fields';
const STATUS_PATH = '/v8/management/credentials/status';
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
/** ChatGPT's reset credits, read and redeemed as Codex does (openai/codex
 *  codex-rs/backend-client/src/client/rate_limit_resets.rs and types.rs): the list answers
 *  `{available_count, credits: [{id, reset_type, status, granted_at, expires_at?, title?, ...}]}`,
 *  checked against a real answer (#822: `status` `available`, times as RFC 3339 with microseconds).
 *  The redeem takes `{redeem_request_id, credit_id}` and answers `{code, windows_reset}`, `code`
 *  one of REDEEM_CODES; never sent to the real CPA by a test. */
const RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
const RESET_CONSUME_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume';
const REDEEM_CODES = new Set(['reset', 'nothing_to_reset', 'no_credit', 'already_redeemed']);
/** A credit's name is cut to this many characters. */
const TITLE_MAX = 60;

/** Each account's usage is asked of ChatGPT at most this often; between, its last answer stands. */
export const CODEX_USAGE_INTERVAL_MS = 5 * 60_000;
export const CPA_TIMEOUT_MS = 15_000;

/** How often the board may clear one account's cooldown: tries an hour apart at least, and at most
 *  three in any 24 hours, a failed one counted too. Kept in memory by `auth_index`, so a restarted
 *  board starts counting afresh. */
export const RESET_SPACING_MS = 60 * 60_000;
export const RESET_LIMIT = 3;
export const RESET_WINDOW_MS = 24 * 60 * 60_000;

/** What the Codex group says when CPA cannot be read: fixed words, never a path, key or CPA's text. */
export const CPA_REASONS = {
	unset: 'CPA 未設定',
	keyFile: 'CPA 金鑰檔讀不到',
	unreachable: 'CPA 連不上',
	rejected: 'CPA 金鑰被拒',
	remoteOff: 'CPA 未開放遠端管理',
	garbled: 'CPA 回應看不懂'
} as const;

/** A management request CPA answered 403: remote management off, or the key refused (banned). */
export const forbidden = (body: unknown) => (isRecord(body) && body.error === 'remote management disabled' ? CPA_REASONS.remoteOff : CPA_REASONS.rejected);

/** The `status` values of a credential CPA routes to. */
export const CPA_READY_STATUSES = new Set(['active', 'ready']);

/** How CPA routes a credential, and why not when it does not, in the board's fixed words. */
export function cpaState(row: Json): QuotaState {
	const status = text(row.status)?.toLowerCase() ?? null;
	if (row.disabled === true || status === 'disabled') return { kind: 'disabled' };
	const cooling = row.unavailable === true || (status !== null && !CPA_READY_STATUSES.has(status));
	// Available only when the list says so in full: a missing or odd field leaves it unknown.
	if (!cooling) return status !== null && row.disabled === false && row.unavailable === false ? { kind: 'ready' } : { kind: 'unknown' };
	const note =
		row.requires_sign_in === true
			? SIGN_IN_NOTE
			: row.quota_blocked === true
				? '額度用完'
				: status === 'refreshing' || status === 'pending'
					? '正在更新登入'
					: status === 'error'
						? '上次請求出錯'
						: '暫停使用';
	return { kind: 'cooling', note };
}

/** A usage window with every field the tab shows; null when one is missing or not a number. */
function usageWindow(value: unknown): QuotaWindow | null {
	if (!isRecord(value)) return null;
	const used = number(value.used_percent);
	const seconds = number(value.limit_window_seconds);
	const resetAt = number(value.reset_at);
	if (used === null || seconds === null || seconds <= 0 || resetAt === null) return null;
	return { label: windowLabel(seconds / 60), used, resetsAt: resetAt * 1000 };
}

interface Usage {
	windows: QuotaWindow[];
	plan: string | null;
	/** ChatGPT says in full that the account may be used: `allowed` true, `limit_reached` false and
	 *  every window from 0 to under 100%. Anything missing or odd is no. */
	open: boolean;
}

/** The windows ChatGPT's usage answer has; null when it is not one. The second window may be
 *  `null` (a plan with one window); missing or malformed, the whole answer is unreadable. */
function parseUsage(body: unknown): Usage | null {
	if (!isRecord(body) || !isRecord(body.rate_limit)) return null;
	const limit = body.rate_limit;
	const primary = usageWindow(limit.primary_window);
	if (!primary) return null;
	const secondary = limit.secondary_window === null ? null : usageWindow(limit.secondary_window);
	if (limit.secondary_window !== null && !secondary) return null;
	const windows = secondary ? [primary, secondary] : [primary];
	const open = limit.allowed === true && limit.limit_reached === false && windows.every((window) => window.used !== null && window.used >= 0 && window.used < 100);
	return { windows, plan: planLabel(body.plan_type), open };
}

/** A credit as the server keeps it: the page gets all but the ID. */
interface Credit {
	id: string;
	key: string;
	title: string | null;
	expiresAt: number | null;
}

/** The reset credits ChatGPT's answer lists as redeemable (`status` `available`), soonest to expire
 *  first, those with no end last; null when the answer is not one. */
export function parseResetCredits(body: unknown): { count: number; credits: Credit[] } | null {
	if (!isRecord(body) || !Array.isArray(body.credits)) return null;
	const count = number(body.available_count);
	if (count === null || count < 0 || !Number.isInteger(count)) return null;
	const credits: Credit[] = [];
	for (const credit of body.credits) {
		if (!isRecord(credit)) return null;
		if (credit.status !== 'available') continue;
		const id = text(credit.id);
		if (id === null) return null;
		const expiresAt = credit.expires_at === undefined || credit.expires_at === null ? null : time(credit.expires_at);
		if (expiresAt === null && credit.expires_at !== undefined && credit.expires_at !== null) return null;
		const title = text(credit.title)?.replace(/\s+/g, ' ') ?? null;
		credits.push({ id, key: hashKey('credit', id), title: title && title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title, expiresAt });
	}
	// A count that is not the number of credits listed as available: the answer contradicts itself.
	if (count !== credits.length) return null;
	credits.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
	return { count, credits };
}

/** A name the page may hold for an account (CPA's index) or a credit (ChatGPT's ID): a hash, nothing it can be read from. */
export const hashKey = (kind: 'account' | 'credit', value: string) => createHash('sha256').update(`lat-board-reset:${kind}:${value}`).digest('hex').slice(0, 16);

interface UsageMemory {
	/** When ChatGPT was last asked for this account's usage, whatever came of it. */
	askedAt: number;
	failed: boolean;
	good: { windows: QuotaWindow[]; plan: string | null; observedAt: number } | null;
	/** The reset credits as last read with the usage; null before any. */
	resets: ResetCredits | null;
	/** The redeemable credits of that read, IDs and all; empty when it failed. */
	credits: Credit[];
	/** When CPA's list last had the account. An account left out for a while keeps its memory, so
	 *  coming back within 5 minutes is not asked again and keeps its last good numbers. */
	listedAt: number;
}

/** How long an account CPA no longer lists is remembered. */
const FORGET_AFTER_MS = 24 * 60 * 60_000;

/** What one usage ask came to: the windows, a failure of that account alone, or a management
 *  refusal that stops the whole group. */
type UsageRead = { ok: true; usage: Usage } | { ok: false; refusal?: string };

/** What one request through api-call came to: ChatGPT's status and body, CPA unreachable or its
 *  answer not one of api-call's, or a management refusal that stops the whole group. */
type ApiCall = { ok: true; status: number; body: string } | { ok: false; refusal?: string; unreachable?: true };

/** What a request through api-call needs of CPA's list read: where, the key and its hash. */
type CpaSession = Pick<Extract<Credentials, { ok: true }>, 'base' | 'key' | 'keyHash'>;

export interface CpaSettings {
	/** The management API's base, as `http://127.0.0.1:8317`; null when not set. */
	url: string | null;
	/** The file holding the management key alone; null when not set. */
	keyFile: string | null;
}

export type Answer = { ok: true; status: number; body: unknown } | { ok: false };

export async function ask(base: string, key: string, path: string, body?: unknown, timeoutMs = CPA_TIMEOUT_MS, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = body === undefined ? 'GET' : 'POST'): Promise<Answer> {
	try {
		const response = await fetch(base + path, {
			method,
			headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs)
		});
		const raw = await response.text();
		let parsed: unknown = null;
		try {
			parsed = JSON.parse(raw);
		} catch {
			// Left null: only the status counts.
		}
		return { ok: true, status: response.status, body: parsed };
	} catch {
		return { ok: false };
	}
}

/** What is kept for each CPA the board is set up with, by its settings object: the 額度 tab and the
 *  turns that ask whether the quota is spent share it. */
interface CpaMemory {
	/** The hash of a key CPA refused; it is not sent again until the key file changes: five refusals
	 *  in a row ban the host for 30 minutes. */
	refused: string | null;
	/** The credentials list being read. Whoever asks meanwhile gets that one, so reads side by side
	 *  send a wrong key once. */
	reading: Promise<Credentials> | null;
	/** How many list reads have started, and the number of the one under way. */
	started: number;
	readingId: number;
}
const cpaMemories = new WeakMap<CpaSettings, CpaMemory>();
export function cpaMemory(settings: CpaSettings): CpaMemory {
	let memory = cpaMemories.get(settings);
	if (!memory) cpaMemories.set(settings, (memory = { refused: null, reading: null, started: 0, readingId: 0 }));
	return memory;
}

/** CPA's credentials list, with what further requests need; or why it cannot be read. */
export type Credentials = { ok: true; base: string; key: string; keyHash: string; files: unknown[] } | { ok: false; reason: string };

/** CPA's credentials list, shared with a read already under way. With `after`, a read numbered
 *  `after` or lower is waited out instead: the answer comes from a request started later. */
export async function readCredentials(settings: CpaSettings, after = -1): Promise<Credentials> {
	const memory = cpaMemory(settings);
	while (memory.reading && memory.readingId <= after) await memory.reading;
	if (memory.reading) return memory.reading;
	const id = ++memory.started;
	memory.readingId = id;
	return (memory.reading = fetchCredentials(settings, memory).finally(() => {
		if (memory.readingId === id) memory.reading = null;
	}));
}

async function fetchCredentials(settings: CpaSettings, memory: CpaMemory): Promise<Credentials> {
	if (!settings.url || !settings.keyFile) return { ok: false, reason: CPA_REASONS.unset };
	let key: string;
	try {
		key = (await readFile(settings.keyFile, 'utf8')).split('\n')[0].trim();
	} catch {
		return { ok: false, reason: CPA_REASONS.keyFile };
	}
	if (!key) return { ok: false, reason: CPA_REASONS.keyFile };
	const keyHash = createHash('sha256').update(key).digest('hex');
	if (memory.refused === keyHash) return { ok: false, reason: CPA_REASONS.rejected };
	const base = settings.url.replace(/\/+$/, '');
	const list = await ask(base, key, CREDENTIALS_PATH);
	if (!list.ok) return { ok: false, reason: CPA_REASONS.unreachable };
	if (list.status === 401) {
		memory.refused = keyHash;
		return { ok: false, reason: CPA_REASONS.rejected };
	}
	// Not counted toward CPA's ban: tried again at the next read.
	if (list.status === 403) return { ok: false, reason: forbidden(list.body) };
	if (list.status !== 200 || !isRecord(list.body) || !Array.isArray(list.body.files)) return { ok: false, reason: CPA_REASONS.garbled };
	// Another request may have had this very key refused while the list was on its way: that stands,
	// and the list is not used, so nothing sends the key again.
	if (memory.refused === keyHash) return { ok: false, reason: CPA_REASONS.rejected };
	memory.refused = null;
	return { ok: true, base, key, keyHash, files: list.body.files };
}

export const isCodex = (row: Json) => row.provider === 'codex' || row.type === 'codex';

/** An account's weight as CPA's list has it: none set is CPA's default, 1; null when not a number. */
export function weightOf(row: Json): number | null {
	if (row.weight === undefined || row.weight === null) return 1;
	const weight = number(row.weight);
	return weight !== null && Number.isInteger(weight) ? weight : null;
}

/** Whether CPA may use the account: anything but disabled counts, as `cpaState` words it. */
const inUse = (row: Json) => cpaState(row).kind !== 'disabled';
/** Whether the list says in full that CPA uses the account: `disabled` false and no `disabled` status. */
const surelyOn = (row: Json) => row.disabled === false && inUse(row);

/** The cooldown reasons a spent account may have. Only the account's own `credential_quota` proves
 *  it: CPA v8.1.2 gives a model `quota` for any plain 429 too, such as a short rate limit, and a
 *  spent account always gets its own unless `model-level-cooling` is on for Codex
 *  (ouob-tw/LoopAgentTeams-work#795). */
const QUOTA_REASONS = new Set<unknown>(['credential_quota', 'quota']);

/** Whether the list says this account is out of quota now, with no other reason keeping it from
 *  serving the model. */
function quotaCooling(row: Json, model: string, now: number): boolean {
	const status = text(row.status)?.toLowerCase() ?? '';
	// A spent account is listed as `error`. Any other state, or a login to redo, is a reason of its own.
	if (row.disabled !== false || row.requires_sign_in !== false || !(status === 'error' || CPA_READY_STATUSES.has(status))) return false;
	if (!Array.isArray(row.cooldowns)) return false;
	let spent = false;
	for (const cooldown of row.cooldowns) {
		if (!isRecord(cooldown)) return false;
		if (cooldown.scope === 'model') {
			if (text(cooldown.model_key) === null) return false;
			if (cooldown.model_key !== model) continue;
		} else if (cooldown.scope !== 'credential') return false;
		const until = time(cooldown.retry_at);
		if (until === null) return false;
		if (until <= now) continue;
		if (!QUOTA_REASONS.has(cooldown.reason)) return false;
		if (cooldown.scope === 'credential' && cooldown.reason === 'credential_quota') spent = true;
	}
	return spent;
}

/** Whether CPA says every Codex account in use is itself out of quota, so none can serve the model.
 *  Anything short of that is no: CPA not set or unreadable, data that makes no sense, no account in
 *  use, one that can serve it, one with only the model limited, or one cooling for another reason.
 *  Asks CPA only for its list, never ChatGPT. */
export async function codexQuotaSpent(settings: CpaSettings, model: string, now: () => number): Promise<boolean> {
	const list = await readCredentials(settings);
	if (!list.ok) return false;
	const rows = list.files.filter(isRecord);
	// A row that cannot be told from a Codex account may be one.
	if (rows.length < list.files.length || rows.some((row) => text(row.provider) === null && text(row.type) === null)) return false;
	const inUse = rows.filter((row) => isCodex(row) && cpaState(row).kind !== 'disabled');
	return inUse.length > 0 && inUse.every((row) => quotaCooling(row, model, now()));
}

/** An account CPA keeps from serving for its quota alone, as a fixed text to tell two reads of it
 *  apart; null when the board must leave it be. All of: a Codex account in use that needs no new
 *  login, in a state a spent account has; exactly one account-wide cooldown, `credential_quota`,
 *  not over; every other one a model's, for `quota` or `credential_quota`, ending at the very same
 *  `retry_at` as the account's. Anything missing, odd or else is null.
 *
 *  From CPA v8.1.2's source (ouob-tw/LoopAgentTeams-work#796): a spent account's cooldown is spread
 *  to its models with its own end, and the model that used it up shows `quota`. A model ending
 *  later has a limit of its own, whatever its label says. Accepted by the user
 *  (ZAMIDA-COOLDOWN-LIMIT r1): the reset clears every cooldown of the account, also one of
 *  another reason hidden under the quota one, which no field of the list shows. */
export function staleQuotaCooldowns(row: Json, now: number): string | null {
	const status = text(row.status)?.toLowerCase() ?? '';
	if (!isCodex(row) || row.disabled !== false || row.requires_sign_in !== false || !(status === 'error' || CPA_READY_STATUSES.has(status))) return null;
	if (!Array.isArray(row.cooldowns)) return null;
	let accountEnd: string | null = null;
	const seen: string[] = [];
	for (const cooldown of row.cooldowns) {
		if (!isRecord(cooldown) || typeof cooldown.retry_at !== 'string' || time(cooldown.retry_at) === null) return null;
		if (cooldown.scope === 'credential') {
			if (accountEnd !== null || cooldown.reason !== 'credential_quota' || cooldown.model_key !== undefined) return null;
			accountEnd = cooldown.retry_at;
		} else if (cooldown.scope !== 'model' || text(cooldown.model_key) === null || !QUOTA_REASONS.has(cooldown.reason)) return null;
		seen.push(JSON.stringify([cooldown.scope, cooldown.model_key ?? null, cooldown.reason, cooldown.retry_at]));
	}
	if (accountEnd === null || (time(accountEnd) as number) <= now) return null;
	for (const cooldown of row.cooldowns as Json[]) if (cooldown.retry_at !== accountEnd) return null;
	return seen.sort().join('\n');
}

/** What a clear came to; the log has this word and CPA's status, nothing of CPA's text. */
type ResetResult = 'ok' | 'refused' | 'forbidden' | 'not_found' | 'failed' | 'unreachable' | 'garbled';

interface CodexReaderOptions {
	now(): number;
	/** Called once a clear went through, so the tab is read again at once. */
	onReset?(): void;
	/** Where each clear's line goes; the board's log by default. */
	log?(level: 'INFO' | 'WARNING', message: string, fields: Record<string, unknown>): void;
	/** How long the clear may take; CPA_TIMEOUT_MS by default. */
	resetTimeoutMs?: number;
	/** Called once a redeem is over, so the tab reads that account again at once. */
	onRedeem?(): void;
	/** Called once a change was sent to CPA, whatever came of it, so the tab reads CPA again at once;
	 *  also once a reserve was saved or the reserve rule changed an account. */
	onChange?(): void;
	/** Where the accounts' reserves are kept; in memory by default. */
	reserves?: ReserveStore;
	/** The preview board (#1041): CPA is only read. No cooldown cleared and no reserve rule; the
	 *  reserves shown are those `reserves` reads, the live board's. */
	readOnly?: boolean;
}

/** The Codex group's reader, and the redeem of one account's reset credit. */
export interface CodexQuotaReader {
	(): Promise<QuotaGroup>;
	/** Redeems the soonest-expiring credit of the last read of the account `resetKey` names, if it is
	 *  still the one `creditKey` names (the one the page showed); else `changed`, nothing sent. One at
	 *  a time per account; its usage and credits are read again at the next read, which `onRedeem` asks for. */
	redeem(resetKey: string, creditKey: string): Promise<RedeemResult>;
	/** Changes the account `resetKey` names in CPA, one change at a time per account, and reads it
	 *  back from CPA's list; `onChange` has the tab read again after any change sent. */
	change(resetKey: string, change: AccountChange): Promise<AccountChangeResult>;
	/** Sets the weekly reserve of the account `resetKey` names, 0–100 or null for none; the tab is
	 *  read again at once, so the rule applies to it from then on. */
	setReserve(resetKey: string, percent: number | null): Promise<ReserveResult>;
	/** Has the account's usage asked of ChatGPT again at the next read, whenever it was last asked and
	 *  whatever a read on its way now brings: it was just logged in again (codex-login.ts). */
	reread(authIndex: string): void;
}

/** The Codex group from CPA. Keeps each account's last good usage, so a failed read shows it with
 *  its time; asks ChatGPT for an account at most every CODEX_USAGE_INTERVAL_MS. An account whose
 *  usage this very read says is open while CPA keeps it cooling for its quota alone has the
 *  cooldown cleared after the group is returned, so the clear never holds up the tab. */
export function createCodexQuotaReader(settings: CpaSettings, options: CodexReaderOptions): CodexQuotaReader {
	const usage = new Map<string, UsageMemory>();
	const cpa = cpaMemory(settings);
	/** The times of each account's clears in the last RESET_WINDOW_MS, by `auth_index`. */
	const tries = new Map<string, number[]>();
	/** Accounts whose clear is under way. */
	const clearing = new Set<string>();
	const writeLog = options.log ?? ((level, message, fields) => log(level, 'board.quota', message, fields));
	const reserves = options.reserves ?? memoryReserveStore();
	/** The reserve rule's last failed change of an account, by `auth_index`: why, shown on the page, and
	 *  when, so it is tried again only after CODEX_USAGE_INTERVAL_MS. */
	const reserveFailed = new Map<string, { reason: string; at: number }>();
	/** Accounts the reserve rule is changing. */
	const reserving = new Set<string>();
	/** For each account changed, the number of the list read that read it back: a list started before
	 *  it may show the account as it was, so the reserve rule leaves the account be at that read. */
	const changedAt = new Map<string, number>();
	/** A record without the rule's marks. */
	const plain = ({ percent }: { percent: number | null }) => ({ percent });
	/** The rule's records the store could not save (a full disk, a state directory gone read-only):
	 *  used from memory instead, saved again at each read, and shown on the account's row. Never one
	 *  the user typed: a reserve that cannot be saved is refused (`setReserve`). */
	const unsaved = new Map<string, ReserveRecord | undefined>();
	const stored = (key: string) => (unsaved.has(key) ? unsaved.get(key) : reserves.get(key));
	function save(key: string, record: ReserveRecord | undefined): boolean {
		let saved = false;
		try {
			saved = reserves.set(key, record);
		} catch {
			// A store that throws is one that did not save.
		}
		if (saved) {
			unsaved.delete(key);
			return true;
		}
		if (!unsaved.has(key)) writeLog('WARNING', 'codex_reserve_save', { result: 'failed' });
		unsaved.set(key, record);
		return false;
	}

	function mayTry(authIndex: string, now: number): boolean {
		const recent = (tries.get(authIndex) ?? []).filter((at) => now - at < RESET_WINDOW_MS);
		return recent.length < RESET_LIMIT && recent.every((at) => now - at >= RESET_SPACING_MS);
	}

	/** One account's clear; 401 marks the key refused for every reader, as a list read does. */
	async function reset(list: Extract<Credentials, { ok: true }>, authIndex: string): Promise<{ result: ResetResult; status?: number }> {
		const answer = await ask(list.base, list.key, RESET_PATH, { auth_index: authIndex }, options.resetTimeoutMs);
		if (!answer.ok) return { result: 'unreachable' };
		const { status } = answer;
		if (status === 401) {
			cpa.refused = list.keyHash;
			return { result: 'refused', status };
		}
		if (status === 403) return { result: 'forbidden', status };
		if (status === 404) return { result: 'not_found', status };
		if (status !== 200) return { result: 'failed', status };
		const done = isRecord(answer.body) && answer.body.status === 'ok' && answer.body.auth_index === authIndex;
		return { result: done ? 'ok' : 'garbled', status };
	}

	/** Clears each account found stale in a read, one after another. Before each, CPA's list is read
	 *  anew, by a request started after the usage answer: a cooldown that changed meanwhile (a new
	 *  429, say) or a list that cannot be read is left be, untried. */
	async function clearStale(found: { authIndex: string; cooldowns: string; usageOf: number }[]): Promise<void> {
		let cleared = false;
		try {
			for (const { authIndex, cooldowns, usageOf } of found) {
				const list = await readCredentials(settings, cpa.started);
				if (!list.ok) return;
				const row = list.files.find((each): each is Json => isRecord(each) && text(each.auth_index) === authIndex);
				const now = options.now();
				if (!row || staleQuotaCooldowns(row, now) !== cooldowns || !mayTry(authIndex, now)) continue;
				// Redeemed or logged in again since its usage was read: that usage says nothing any more.
				if (usageGeneration(authIndex) !== usageOf) continue;
				// The key refused by another request since this list came back: not sent again.
				if (cpa.refused === list.keyHash) return;
				tries.set(authIndex, [...(tries.get(authIndex) ?? []), now]);
				const { result, status } = await reset(list, authIndex);
				writeLog(result === 'ok' ? 'INFO' : 'WARNING', 'cpa_cooldown_reset', { result, ...(status === undefined ? {} : { http_status: status }) });
				if (result === 'ok') cleared = true;
				if (result === 'refused') return;
			}
		} finally {
			for (const { authIndex } of found) clearing.delete(authIndex);
			if (cleared) options.onReset?.();
		}
	}

	/** One request for an account through CPA's api-call. CPA refusing the management request itself
	 *  (401, 403) stops the group; 401 also marks the key refused. ChatGPT's own status is the
	 *  account's alone. */
	async function apiCall({ base, key, keyHash }: CpaSession, row: Json, authIndex: string, method: 'GET' | 'POST', url: string, data?: string): Promise<ApiCall> {
		// Refused meanwhile, by a clear or a quota check: not sent again.
		if (cpa.refused === keyHash) return { ok: false, refusal: CPA_REASONS.rejected };
		const idToken = isRecord(row.id_token) ? row.id_token : {};
		const accountId = text(idToken.chatgpt_account_id);
		const answer = await ask(base, key, API_CALL_PATH, {
			auth_index: authIndex,
			method,
			url,
			// CPA puts the account's own token in place of $TOKEN$; the board never sees it.
			header: {
				Authorization: 'Bearer $TOKEN$',
				Accept: 'application/json',
				...(accountId ? { 'Chatgpt-Account-Id': accountId } : {}),
				...(data === undefined ? {} : { 'Content-Type': 'application/json' })
			},
			...(data === undefined ? {} : { data })
		});
		if (!answer.ok) return { ok: false, unreachable: true };
		if (answer.status === 401) {
			cpa.refused = keyHash;
			return { ok: false, refusal: CPA_REASONS.rejected };
		}
		if (answer.status === 403) return { ok: false, refusal: forbidden(answer.body) };
		if (answer.status !== 200 || !isRecord(answer.body) || typeof answer.body.status_code !== 'number' || typeof answer.body.body !== 'string') return { ok: false };
		return { ok: true, status: answer.body.status_code, body: answer.body.body };
	}

	/** ChatGPT's answer to a redeem: one of its four codes, with `windows_reset` a count. */
	const redeemAnswer = (body: unknown): RedeemResult => {
		if (!isRecord(body) || typeof body.code !== 'string' || !REDEEM_CODES.has(body.code)) return { code: 'failed', reason: RESET_REASONS.garbled };
		const windows = number(body.windows_reset);
		if (windows === null || windows < 0 || !Number.isInteger(windows)) return { code: 'failed', reason: RESET_REASONS.garbled };
		return { code: body.code as RedeemResult['code'] };
	};

	const json = (raw: string): unknown => {
		try {
			return JSON.parse(raw);
		} catch {
			return null;
		}
	};

	/** One account's usage. */
	async function readUsage(session: CpaSession, row: Json, authIndex: string): Promise<UsageRead> {
		const call = await apiCall(session, row, authIndex, 'GET', USAGE_URL);
		if (!call.ok) return call.refusal ? { ok: false, refusal: call.refusal } : { ok: false };
		const usage = call.status === 200 ? parseUsage(json(call.body)) : null;
		return usage ? { ok: true, usage } : { ok: false };
	}

	/** One account's reset credits, or why not in RESET_REASONS' words. */
	async function readResets(session: CpaSession, row: Json, authIndex: string): Promise<{ resets: ResetCredits; credits: Credit[] } | { refusal: string }> {
		const call = await apiCall(session, row, authIndex, 'GET', RESET_CREDITS_URL);
		if (!call.ok) {
			if (call.refusal) return { refusal: call.refusal };
			return { resets: { ok: false, reason: call.unreachable ? RESET_REASONS.unreachable : CPA_REASONS.garbled }, credits: [] };
		}
		if (call.status !== 200) return { resets: { ok: false, reason: RESET_REASONS.upstream }, credits: [] };
		const parsed = parseResetCredits(json(call.body));
		if (!parsed) return { resets: { ok: false, reason: RESET_REASONS.garbled }, credits: [] };
		return {
			resets: { ok: true, count: parsed.count, credits: parsed.credits.map(({ key, title, expiresAt }) => ({ key, title, expiresAt })) },
			credits: parsed.credits
		};
	}

	/** The accounts of the last read by their reset key. */
	let resetKeys = new Map<string, string>();
	/** Accounts whose redeem is under way. */
	const redeeming = new Set<string>();
	/** Counted per account when a redeem is sent and again when it ends: a read on its way at either
	 *  moment has its answer shown but is asked again at the next read, so it never stands in for the
	 *  read after the redeem. */
	const redeemed = new Map<string, number>();
	/** Which usage an account's numbers are of: moved on by a redeem and by a new login. */
	const usageGeneration = (authIndex: string) => redeemed.get(authIndex) ?? 0;

	async function redeem(resetKey: string, creditKey: string): Promise<RedeemResult> {
		const authIndex = resetKeys.get(resetKey);
		let result: RedeemResult = { code: 'failed' };
		let sent = false;
		try {
			if (authIndex === undefined) return (result = { code: 'gone' });
			if (redeeming.has(authIndex)) return (result = { code: 'busy' });
			redeeming.add(authIndex);
			try {
				const offered = () => usage.get(authIndex)?.credits[0];
				if (!offered()) return (result = { code: 'no_credit' });
				if (offered()?.key !== creditKey) return (result = { code: 'changed' });
				const list = await readCredentials(settings);
				if (!list.ok) return (result = { code: 'failed', reason: list.reason });
				const row = list.files.find((each): each is Json => isRecord(each) && isCodex(each) && text(each.auth_index) === authIndex);
				if (!row) return (result = { code: 'gone' });
				// A read may have come in while CPA's list was on its way: checked again right before sending.
				const credit = offered();
				if (!credit || credit.key !== creditKey) return (result = { code: 'changed' });
				sent = true;
				redeemed.set(authIndex, (redeemed.get(authIndex) ?? 0) + 1);
				const call = await apiCall(list, row, authIndex, 'POST', RESET_CONSUME_URL, JSON.stringify({ redeem_request_id: randomUUID(), credit_id: credit.id }));
				if (!call.ok) return (result = { code: 'failed', reason: call.refusal ?? (call.unreachable ? RESET_REASONS.unreachable : CPA_REASONS.garbled) });
				if (call.status !== 200) return (result = { code: 'failed', reason: RESET_REASONS.upstream });
				result = redeemAnswer(json(call.body));
				// Used or gone upstream: not offered again before the account is read anew.
				const memory = usage.get(authIndex);
				if (memory && result.code !== 'nothing_to_reset' && result.code !== 'failed') memory.credits = memory.credits.filter((each) => each.id !== credit.id);
				return result;
			} finally {
				redeeming.delete(authIndex);
				if (sent) {
					// Counted again when it ends: a read that began after the send may still have answers from before the redeem.
					redeemed.set(authIndex, (redeemed.get(authIndex) ?? 0) + 1);
					// Read again at the next read, whatever came of it: a redeem that timed out may have gone through.
					const memory = usage.get(authIndex);
					if (memory) memory.askedAt = -Infinity;
				}
			}
		} finally {
			writeLog(result.code === 'failed' ? 'WARNING' : 'INFO', 'codex_reset_redeem', { result: result.code });
			if (sent) options.onRedeem?.();
		}
	}

	/** The accounts of the last good read, shown while CPA refuses the key; null before any. */
	let lastGood: QuotaAccount[] | null = null;
	/** Why the group cannot be read. A refused key keeps the last good accounts in sight, each with
	 *  its own time and its CPA state unknown, whether the list, a usage ask or a clear was refused:
	 *  the same 401 for the same key. A ban's 403 is worded the same and kept the same way. Any other
	 *  reason (not set, key file, unreachable, remote management off, garbled) shows alone, as before
	 *  #796: a failed clear never leads to one of those. Never read well yet: the reason alone. */
	const failed = (reason: string): QuotaGroup =>
		reason === CPA_REASONS.rejected && lastGood ? { ok: false, reason, accounts: lastGood.map((account) => ({ ...account, state: { kind: 'unknown' } })) } : { ok: false, reason };

	async function readCodex(): Promise<QuotaGroup> {
		const reading = readCredentials(settings);
		// The number of the list read this answer comes from (readCredentials picks it before any wait).
		const listId = cpa.readingId;
		const list = await reading;
		if (!list.ok) return failed(list.reason);
		const rows = list.files.filter((row): row is Json => isRecord(row) && isCodex(row));
		const now = options.now();
		// The rule's records that could not be saved before: tried again.
		for (const [key, record] of [...unsaved]) save(key, record);
		const accounts: QuotaAccount[] = [];
		const stale: { authIndex: string; cooldowns: string; usageOf: number }[] = [];
		const reserveChanges: { authIndex: string; action: 'disable' | 'enable'; usageOf: number }[] = [];
		const keys = new Map<string, string>();
		for (const row of rows) {
			const authIndex = text(row.auth_index);
			let memory = authIndex ? usage.get(authIndex) : undefined;
			if (authIndex) {
				if (!memory || now - memory.askedAt >= CODEX_USAGE_INTERVAL_MS) {
					const redeems = redeemed.get(authIndex) ?? 0;
					const read = await readUsage(list, row, authIndex);
					if (read.ok === false && read.refusal) return failed(read.refusal);
					const good = read.ok ? { windows: read.usage.windows, plan: read.usage.plan, observedAt: now } : (memory?.good ?? null);
					const resets = await readResets(list, row, authIndex);
					if ('refusal' in resets) return failed(resets.refusal);
					// A redeem sent while this read was on its way: its answers may be from before it, so
					// they are shown but asked again at the next read, and the credits it may redeem stay
					// those it had (the redeem takes its own out of them).
					const fresh = (redeemed.get(authIndex) ?? 0) === redeems;
					const credits = fresh ? resets.credits : (usage.get(authIndex)?.credits ?? []);
					memory = { askedAt: fresh ? now : -Infinity, failed: !read.ok, good, resets: resets.resets, credits, listedAt: now };
					// Only an answer from this very read counts, never one remembered.
					const cooldowns = read.ok && read.usage.open ? staleQuotaCooldowns(row, now) : null;
					if (!options.readOnly && fresh && cooldowns !== null && !clearing.has(authIndex) && mayTry(authIndex, now)) stale.push({ authIndex, cooldowns, usageOf: redeems });
				}
				memory.listedAt = now;
				usage.set(authIndex, memory);
			}
			const good = memory?.good ?? null;
			const state = cpaState(row);
			let reserve: AccountReserve | undefined;
			if (authIndex) {
				const key = hashKey('account', authIndex);
				// Read before a change of it went through, or while the rule changes it: left as it is.
				// So too when its usage was read before a redeem or a new login that has ended since.
				const settling = reserving.has(authIndex) || memory?.askedAt === -Infinity || listId < (changedAt.get(authIndex) ?? -1);
				const decision = options.readOnly ? { action: null, record: stored(key), problem: undefined } : decideReserve({
					record: stored(key),
					weekly: good ? weeklyWindow(good.windows) : null,
					readable: !!memory && !memory.failed && !!good,
					on: state.kind === 'unknown' ? null : state.kind !== 'disabled',
					now
				});
				if (settling) {
					decision.action = null;
					decision.record = stored(key);
				} else if (JSON.stringify(decision.record ?? null) !== JSON.stringify(stored(key) ?? null)) save(key, decision.record);
				const failure = reserveFailed.get(authIndex);
				if (failure && now - failure.at >= CODEX_USAGE_INTERVAL_MS) reserveFailed.delete(authIndex);
				if (decision.action && !reserving.has(authIndex) && !reserveFailed.has(authIndex)) reserveChanges.push({ authIndex, action: decision.action, usageOf: usageGeneration(authIndex) });
				const record = decision.record;
				if (record) {
					const problem = reserveFailed.get(authIndex)?.reason ?? (unsaved.has(key) ? RESERVE_REASONS.unsaved : decision.problem);
					reserve = { percent: record.percent, held: !!record.held && state.kind === 'disabled', exception: record.exceptionUntil !== undefined, ...(problem ? { problem } : {}) };
				}
			}
			const idToken = isRecord(row.id_token) ? row.id_token : {};
			const plan = planLabel(idToken.plan_type) ?? good?.plan ?? null;
			accounts.push({
				email: text(row.email) ?? '（沒有 email）',
				// CPA pools the accounts: none is the one in use.
				current: false,
				plan: plan ? { label: plan, source: 'live', observedAt: now } : null,
				windows: good?.windows ?? [],
				observedAt: good?.observedAt ?? null,
				...(row.requires_sign_in === true ? { signIn: true as const } : {}),
				state: reserve?.held ? { kind: 'disabled', note: RESERVE_NOTE } : state,
				weight: weightOf(row),
				...(reserve ? { reserve } : {}),
				...(!memory || memory.failed ? { unreadable: true as const } : {}),
				// Without CPA's index the account cannot be asked for its credits at all.
				...(memory?.resets ? { resets: memory.resets } : authIndex ? {} : { resets: { ok: false as const, reason: CPA_REASONS.garbled } }),
				...(authIndex ? { resetKey: hashKey('account', authIndex) } : {})
			});
			if (authIndex) keys.set(hashKey('account', authIndex), authIndex);
		}
		resetKeys = keys;
		for (const [id, memory] of usage) if (now - memory.listedAt > FORGET_AFTER_MS) usage.delete(id);
		for (const [id, times] of tries) {
			const recent = times.filter((at) => now - at < RESET_WINDOW_MS);
			if (recent.length) tries.set(id, recent);
			else tries.delete(id);
		}
		if (stale.length) {
			for (const { authIndex } of stale) clearing.add(authIndex);
			void clearStale(stale);
		}
		if (reserveChanges.length) {
			for (const { authIndex } of reserveChanges) reserving.add(authIndex);
			void applyReserve(reserveChanges);
		}
		lastGood = accounts;
		return { ok: true, accounts };
	}

	/** Accounts whose change is asked for or under way. */
	const changing = new Set<string>();
	/** Changes run one after another, each from a list read after the one before: two accounts
	 *  turned off side by side never both see the other still in use. */
	let changeTurn: Promise<unknown> = Promise.resolve();

	/** What CPA's answer to a change came to; 401 marks the key refused for every reader. */
	function changeAnswer(list: Extract<Credentials, { ok: true }>, answer: Answer, wanted: AccountChange): AccountChangeResult | null {
		if (!answer.ok) return { code: 'failed', reason: CPA_REASONS.unreachable };
		if (answer.status === 401) {
			cpa.refused = list.keyHash;
			return { code: 'failed', reason: CPA_REASONS.rejected };
		}
		if (answer.status === 403) return { code: 'failed', reason: forbidden(answer.body) };
		if (answer.status === 404) return { code: 'gone' };
		if (answer.status === 400) return { code: 'failed', reason: CHANGE_REASONS.refusedValue };
		if (answer.status !== 200) return { code: 'failed', reason: CHANGE_REASONS.failed };
		if (!isRecord(answer.body) || answer.body.status !== 'ok') return { code: 'failed', reason: CPA_REASONS.garbled };
		// The on/off answer repeats what it set.
		if ('enabled' in wanted && answer.body.disabled !== !wanted.enabled) return { code: 'unsure', reason: CPA_REASONS.garbled };
		return null;
	}

	/** Who asked for a change: the page, or the reserve rule (which may turn off the last account in
	 *  use, ouob-tw/LoopAgentTeams-work#931 D87, and is sent only while `still` holds, checked on a list
	 *  read in its turn). */
	type Origin = { by: 'user' } | { by: 'reserve'; still(row: Json): boolean };

	/** One change of an account in CPA, in its turn after any under way, read back from CPA's list. */
	async function apply(authIndex: string, wanted: AccountChange, origin: Origin): Promise<{ result: AccountChangeResult; sent: boolean; status?: number }> {
		let sent = false;
		let status: number | undefined;
		changing.add(authIndex);
		const turn = changeTurn;
		let done!: () => void;
		changeTurn = new Promise<void>((resolve) => (done = resolve));
		const end = (result: AccountChangeResult) => ({ result, sent, ...(status === undefined ? {} : { status }) });
		try {
			await turn;
			// A list started now: not one read before an earlier change went through.
			const list = await readCredentials(settings, cpa.started);
			if (!list.ok) return end({ code: 'failed', reason: list.reason });
			const rows = list.files.filter((each): each is Json => isRecord(each) && isCodex(each));
			const row = rows.find((each) => text(each.auth_index) === authIndex);
			const name = row ? text(row.name) : null;
			if (!row || name === null) return end({ code: 'gone' });
			if (origin.by === 'reserve' && !origin.still(row)) return end({ code: 'busy' });
			if (origin.by === 'user' && 'enabled' in wanted && !wanted.enabled && !wanted.confirmLast && inUse(row) && !rows.some((each) => each !== row && surelyOn(each))) return end({ code: 'last' });
			// The key refused by another request since this list came back: not sent again.
			if (cpa.refused === list.keyHash) return end({ code: 'failed', reason: CPA_REASONS.rejected });
			sent = true;
			const answer =
				'weight' in wanted
					? await ask(list.base, list.key, FIELDS_PATH, { name, weight: wanted.weight }, CPA_TIMEOUT_MS, 'PATCH')
					: await ask(list.base, list.key, STATUS_PATH, { name, auth_index: authIndex, disabled: !wanted.enabled }, CPA_TIMEOUT_MS, 'PATCH');
			if (answer.ok) status = answer.status;
			const refused = changeAnswer(list, answer, wanted);
			if (refused) return end(refused);
			// Read back by a request started after the change: that is what the tab shows next.
			// Every list started before now may have been read before CPA took the change.
			changedAt.set(authIndex, cpa.started + 1);
			const after = await readCredentials(settings, cpa.started);
			if (!after.ok) return end({ code: 'unsure', reason: after.reason });
			const fresh = after.files.find((each): each is Json => isRecord(each) && isCodex(each) && text(each.auth_index) === authIndex);
			// On or off only as the list says in full: `disabled` itself, never a missing field read as
			// on, nor a row whose `disabled` and status disagree.
			if (!fresh || typeof fresh.disabled !== 'boolean' || (fresh.disabled === false) !== inUse(fresh)) return end({ code: 'unsure', reason: CPA_REASONS.garbled });
			const read = { weight: weightOf(fresh), enabled: fresh.disabled === false };
			const matches = 'weight' in wanted ? read.weight === wanted.weight : read.enabled === wanted.enabled;
			return end(matches ? { code: 'ok', ...read } : { code: 'failed', reason: CHANGE_REASONS.mismatch });
		} finally {
			changing.delete(authIndex);
			done();
		}
	}

	/** A change from the page turns the reserve rule's hold into the user's: off by hand is never turned
	 *  on by the rule; on by hand while under the reserve stays on until the weekly reset. */
	function handMade(authIndex: string, enabled: boolean) {
		const key = hashKey('account', authIndex);
		const record = stored(key);
		if (!record) return;
		if (!enabled) return void save(key, plain(record));
		// Judged on the last good weekly numbers, even when the latest read of them failed.
		const good = usage.get(authIndex)?.good;
		save(key, handOn(record, good ? weeklyWindow(good.windows) : null, options.now()));
	}

	async function change(resetKey: string, wanted: AccountChange): Promise<AccountChangeResult> {
		const field = 'weight' in wanted ? 'weight' : 'enabled';
		const authIndex = resetKeys.get(resetKey);
		let result: AccountChangeResult = { code: 'failed', reason: CHANGE_REASONS.failed };
		let sent = false;
		let status: number | undefined;
		try {
			if (authIndex === undefined) return (result = { code: 'gone' });
			if (changing.has(authIndex)) return (result = { code: 'busy' });
			if ('weight' in wanted && !(Number.isInteger(wanted.weight) && wanted.weight >= WEIGHT_MIN && wanted.weight <= WEIGHT_MAX)) return (result = { code: 'failed', reason: CHANGE_REASONS.refusedValue });
			({ result, sent, status } = await apply(authIndex, wanted, { by: 'user' }));
			if (result.code === 'ok' && 'enabled' in wanted) handMade(authIndex, wanted.enabled);
			return result;
		} finally {
			writeLog(result.code === 'ok' || result.code === 'last' ? 'INFO' : 'WARNING', 'cpa_account_change', { field, result: result.code, ...(status === undefined ? {} : { http_status: status }) });
			if (sent) options.onChange?.();
		}
	}

	/** The reserve rule's changes from one read, one after another, each sent only if the account is
	 *  still as the rule found it: in use and not excepted to turn off, held and off to turn on. A
	 *  failure is shown with why and not tried again for CODEX_USAGE_INTERVAL_MS. */
	async function applyReserve(found: { authIndex: string; action: 'disable' | 'enable'; usageOf: number }[]): Promise<void> {
		let sent = false;
		try {
			for (const { authIndex, action, usageOf } of found) {
				// Redeemed or logged in again since the usage it was judged on: the next read judges it afresh.
				if (usageGeneration(authIndex) !== usageOf) continue;
				const key = hashKey('account', authIndex);
				const enabled = action === 'enable';
				const still = (row: Json) => {
					if (usageGeneration(authIndex) !== usageOf) return false;
					const record = stored(key);
					if (!record) return false;
					return enabled ? !!record.held && !inUse(row) : !record.held && record.exceptionUntil === undefined && record.percent !== null && inUse(row);
				};
				// A disable is marked before it is sent: a board that stops, or cannot save, once CPA took it
				// still finds the account its own to turn on again (codex-reserve.ts `holding`).
				const before = stored(key);
				if (!enabled && before) save(key, { ...before, holding: true });
				const outcome = await apply(authIndex, { enabled }, { by: 'reserve', still });
				sent ||= outcome.sent;
				const { result } = outcome;
				const record = stored(key);
				// Never sent: no longer on its way. Sent but not ok (refused, unreachable, garbled, unsure),
				// CPA may still have taken it: the mark stays for the next read to settle from CPA's list.
				if (result.code !== 'ok' && !enabled && record?.holding && !outcome.sent) {
					const { holding: _, ...rest } = record;
					save(key, rest);
				}
				if (result.code === 'busy') continue;
				if (result.code === 'ok') {
					reserveFailed.delete(authIndex);
					if (record) save(key, enabled ? plain(record) : { ...plain(record), held: true });
				} else {
					const why = 'reason' in result ? result.reason : CHANGE_REASONS.failed;
					reserveFailed.set(authIndex, { reason: `${enabled ? RESERVE_REASONS.enableFailed : RESERVE_REASONS.disableFailed}：${why}`, at: options.now() });
				}
				writeLog(result.code === 'ok' ? 'INFO' : 'WARNING', 'cpa_account_change', { field: 'enabled', cause: 'reserve', action, result: result.code, ...(outcome.status === undefined ? {} : { http_status: outcome.status }) });
			}
		} finally {
			for (const { authIndex } of found) reserving.delete(authIndex);
			if (sent) options.onChange?.();
		}
	}

	async function setReserve(resetKey: string, percent: number | null): Promise<ReserveResult> {
		const authIndex = resetKeys.get(resetKey);
		if (authIndex === undefined) return { code: 'gone' };
		if (percent !== null && !isReservePercent(percent)) return { code: 'failed', reason: CHANGE_REASONS.refusedValue };
		const record = stored(resetKey);
		let saved = false;
		try {
			saved = reserves.set(resetKey, { ...(record ?? {}), percent });
		} catch {
			// Not saved.
		}
		// Not saved: not used either; the reserve stays what it was.
		if (!saved) {
			writeLog('WARNING', 'codex_reserve_set', { result: 'failed' });
			return { code: 'failed', reason: RESERVE_REASONS.unsaved };
		}
		unsaved.delete(resetKey);
		writeLog('INFO', 'codex_reserve_set', { result: 'ok', reserve: percent });
		options.onChange?.();
		return { code: 'ok', percent };
	}

	function reread(authIndex: string) {
		// As after a redeem: an answer already on its way is from before the login.
		redeemed.set(authIndex, (redeemed.get(authIndex) ?? 0) + 1);
		const memory = usage.get(authIndex);
		if (memory) memory.askedAt = -Infinity;
	}

	return Object.assign(readCodex, { redeem, change, setReserve, reread });
}

/** What `cswap list --json --cached-only` printed, for the tab; see claude-swap's schema version 1.
 *  A reason never repeats the command's own words, which reach every page: only its exit, and what
 *  an error type it is known to report means. */
export function parseClaudeList(stdout: string, code: number | null, timedOut: boolean): QuotaGroup {
	const ended = timedOut ? '逾時' : code === null ? '沒有正常結束' : `結束碼 ${code}`;
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		// argparse's exit for an argument it does not know: a claude-swap from before the cached list.
		if (code === 2) return { ok: false, reason: 'claude-swap 尚未提供唯讀額度指令（需更新 claude-swap）' };
		return { ok: false, reason: `claude-swap 沒有回答（${ended}）` };
	}
	if (!isRecord(parsed)) return { ok: false, reason: 'claude-swap 的回答看不懂' };
	if (parsed.schemaVersion !== 1) return { ok: false, reason: `claude-swap 的資料版本不符（是 ${versionText(parsed.schemaVersion)}，看板認得 1）` };
	if (isRecord(parsed.error)) return { ok: false, reason: `claude-swap 讀取失敗${parsed.error.type === 'ConfigError' ? '：它的檔案讀不出來或格式不對' : ''}` };
	if (code !== 0 || !Array.isArray(parsed.accounts)) return { ok: false, reason: `claude-swap 沒有回答（${ended}）` };
	return {
		ok: true,
		// An account held out with `cswap disable` is not in use: the tab leaves it out.
		accounts: parsed.accounts.filter((row) => isRecord(row) && row.disabled !== true).map((row): QuotaAccount => {
			const fresh = row.usageStatus === 'ok' && isRecord(row.usage);
			const usage = fresh ? (row.usage as Json) : isRecord(row.lastGoodUsage) ? row.lastGoodUsage : null;
			const observedAt = fresh ? time(row.usageFetchedAt) : usage ? time(row.lastGoodFetchedAt) : null;
			const plan = isRecord(row.plan) ? row.plan : {};
			// claude-swap records a plan when it switches to, adds or confirms an account: the one in use's
			// is its current plan, another's as last seen in use.
			const label = text(plan.id) && plan.id !== 'unknown' ? text(plan.label) : null;
			const planAt = time(plan.observedAt);
			const windows: QuotaWindow[] = [];
			const add = (label: string, value: unknown) => {
				if (!isRecord(value)) return;
				windows.push({ label, used: number(value.pct), resetsAt: time(value.resetsAt) });
			};
			if (usage) {
				add('5 小時', usage.fiveHour);
				add('7 天', usage.sevenDay);
				for (const scoped of Array.isArray(usage.scoped) ? usage.scoped : []) {
					if (isRecord(scoped)) add(text(scoped.name) ?? '模型專屬', scoped);
				}
			}
			return {
				email: text(row.email) ?? '（沒有 email）',
				current: row.active === true,
				plan: label && planAt !== null ? { label, source: row.active === true ? 'live' : 'recorded', observedAt: planAt } : null,
				windows,
				observedAt,
				...(row.usageStatus === 'api_key' ? { note: 'API 金鑰帳號，沒有額度時段' } : {})
			};
		})
	};
}

const CLAUDE_LIST_ARGS = ['list', '--json', '--cached-only'];

export async function readClaudeQuota(command: string[], timeoutMs: number): Promise<QuotaGroup> {
	const result = await runCommand(command, CLAUDE_LIST_ARGS, { timeoutMs });
	if (result.code === null && !result.timedOut && !result.stdout) return { ok: false, reason: '找不到或無法啟動 cswap 指令' };
	return parseClaudeList(result.stdout, result.code, result.timedOut);
}

interface QuotaSources {
	claude(): Promise<QuotaGroup>;
	codex(): Promise<QuotaGroup>;
	/** Left out on a host without agy. */
	agy?(): Promise<QuotaGroup>;
}

interface QuotaPoller {
	/** The last reading; null until the first one is done. */
	current(): QuotaSnapshot | null;
	/** Read again now, or right after the read under way. */
	refresh(): void;
	close(): void;
}

/** Read the sources now and then every `intervalMs`; a read still under way is not started again.
 *  `onRead` gets every reading, `onChange` each that differs from the one before. */
export function createQuotaPoller(sources: QuotaSources, options: { intervalMs: number; now(): number; onChange(snapshot: QuotaSnapshot): void; onRead?(snapshot: QuotaSnapshot): void }): QuotaPoller {
	let latest: QuotaSnapshot | null = null;
	let reading = false;
	let again = false;
	let closed = false;
	// The error's own words stay on the server, as a reason's do.
	const settle = (read: () => Promise<QuotaGroup>) => read().catch((): QuotaGroup => ({ ok: false, reason: '讀取失敗（看板內部錯誤）' }));
	async function poll() {
		if (reading || closed) return;
		reading = true;
		try {
			const [claude, codex, agy] = await Promise.all([settle(sources.claude), settle(sources.codex), sources.agy && settle(sources.agy)]);
			const next: QuotaSnapshot = { readAt: options.now(), claude, codex, ...(agy ? { agy } : {}) };
			const changed = !latest || JSON.stringify({ ...latest, readAt: 0 }) !== JSON.stringify({ ...next, readAt: 0 });
			latest = next;
			if (!closed) options.onRead?.(next);
			if (changed && !closed) options.onChange(next);
		} finally {
			reading = false;
			if (again && !closed) {
				again = false;
				void poll();
			}
		}
	}
	void poll();
	const timer = setInterval(() => void poll(), options.intervalMs);
	return {
		current: () => latest,
		refresh() {
			if (reading) again = true;
			else void poll();
		},
		close() {
			closed = true;
			clearInterval(timer);
		}
	};
}
