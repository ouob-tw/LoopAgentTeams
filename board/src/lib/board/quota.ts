// The 額度 tab's data: every Claude and Codex account and agy's signed-in one with its quota
// windows, as the server last read them from claude-swap's cached list, CPA's management API and
// `agy usage`, and how the tab words them.
// Only these fields ever reach a page: no token, no key, no upstream response text.

export type QuotaClient = 'claude' | 'codex' | 'agy';

/** One quota window: 5 小時, 7 天, or a model's own. */
export interface QuotaWindow {
	label: string;
	/** Percent used, 0–100; null when nothing was recorded for it. */
	used: number | null;
	/** When it resets, in milliseconds; null when not known. */
	resetsAt: number | null;
}

export interface QuotaPlan {
	label: string;
	/** `live`: current (Claude's account in use, whose plan claude-swap recorded when switching to it;
	 *  Codex's, as CPA has it now); `recorded`: only as last seen in use (Claude's
	 *  other accounts). */
	source: 'live' | 'recorded';
	observedAt: number | null;
}

/** A pooled account's state as CPA routes it: `ready` 可用, `cooling` 冷卻中 (skipped for now), `disabled`
 *  停用, `unknown` 狀態不明 (CPA's list did not say). Only Codex accounts have one. */
export type QuotaStateKind = 'ready' | 'cooling' | 'disabled' | 'unknown';

export interface QuotaState {
	kind: QuotaStateKind;
	/** Why it is cooling, in one of the board's fixed words; never CPA's own text. */
	note?: string;
}

/** Why an account whose login CPA can no longer renew is cooling. */
export const SIGN_IN_NOTE = '需要重新登入';

export interface QuotaAccount {
	email: string;
	current: boolean;
	/** null when no plan was ever recorded: none is shown. */
	plan: QuotaPlan | null;
	/** Empty when no usage was ever recorded: 沒有紀錄. */
	windows: QuotaWindow[];
	/** When the windows were read, in milliseconds; null without any. */
	observedAt: number | null;
	/** Why the account has no windows, when that is not simply no record. */
	note?: string;
	/** Codex: how CPA routes the account now. */
	state?: QuotaState;
	/** Codex: CPA says the account must be logged in again, whatever else its state is. */
	signIn?: true;
	/** Codex and agy: the latest usage read failed; the windows, if any, are the last good ones, read at `observedAt`. */
	unreadable?: true;
	/** Codex: the account's rate-limit reset credits (重置次數), read with its usage. */
	resets?: ResetCredits;
	/** Codex: what the page sends to redeem one of this account's credits or to change the account
	 *  (its weight, or whether CPA uses it); a hash, not CPA's own index, so it means nothing outside
	 *  this board. */
	resetKey?: string;
	/** Codex: the account's weight in CPA's weighted round robin, as CPA lists it (1 when none is
	 *  set); null when the list's value is not a number. */
	weight?: number | null;
	/** Codex: the account's weekly reserve (ouob-tw/LoopAgentTeams-work#931), as the board keeps it. */
	reserve?: AccountReserve;
}

/** An account's weekly reserve: CPA stops using it once its weekly quota left is at or under
 *  `percent`, and uses it again once the weekly window resets above it. `held`: the reserve rule
 *  turned it off (保留中); `exception`: turned on by hand while under the reserve, left on until the
 *  weekly reset; `problem`: why the rule did nothing now, in fixed words. */
export interface AccountReserve {
	/** null: no reserve. */
	percent: number | null;
	held: boolean;
	exception: boolean;
	problem?: string;
}

/** One credit that can still be redeemed: its name as ChatGPT gives it, and when it expires.
 *  `key` names it to a redeem: a hash of ChatGPT's ID, nothing it can be read from. */
export interface ResetCredit {
	key: string;
	title: string | null;
	expiresAt: number | null;
}

/** An account's reset credits: how many ChatGPT says are left, and those that can be redeemed,
 *  soonest to expire first; or why they cannot be read, in one of RESET_REASONS. */
export type ResetCredits = { ok: true; count: number; credits: ResetCredit[] } | { ok: false; reason: string };

/** Why an account's reset credits cannot be read: fixed words, never ChatGPT's or CPA's text. */
export const RESET_REASONS = {
	unreachable: 'CPA 連不上',
	upstream: 'ChatGPT 回錯',
	garbled: 'ChatGPT 回應看不懂'
} as const;

/** What a redeem came to: ChatGPT's four answers, or the board's own. */
export type RedeemCode = 'reset' | 'nothing_to_reset' | 'no_credit' | 'already_redeemed' | 'busy' | 'gone' | 'changed' | 'failed';

/** A redeem's answer to the page: the code, and with `failed` why, in fixed words. */
export interface RedeemResult {
	code: RedeemCode;
	reason?: string;
}

export const REDEEM_TEXT: Record<RedeemCode, string> = {
	reset: '已重置，5 小時與每週額度歸零',
	nothing_to_reset: '額度本來就沒用，不需重置；次數沒有用掉',
	no_credit: '沒有可用的重置次數',
	already_redeemed: '這一次已經兌換過了',
	busy: '這個帳號正在兌換中',
	gone: '找不到這個帳號，請等額度更新後再試',
	changed: '可用的重置已經變了，沒有送出；請看過新的再按一次',
	failed: '兌換失敗'
};

/** The line a redeem's result shows. */
export const redeemText = (result: RedeemResult) => (result.code === 'failed' && result.reason ? `${REDEEM_TEXT.failed}：${result.reason}` : REDEEM_TEXT[result.code]);

/** The weights a page may set for a Codex account: CPA's own bounds, integers up to 1000000 (CPA
 *  takes 0 and below too, as leaving the account out, which 停用 does in words the page shows). */
export const WEIGHT_MIN = 1;
export const WEIGHT_MAX = 1_000_000;

/** Why a typed weight cannot be saved, in the words the page shows; null when it can. */
export function weightProblem(typed: string): string | null {
	const value = typed.trim();
	if (!value) return `請輸入 ${WEIGHT_MIN}–${WEIGHT_MAX} 的整數`;
	if (!/^[+-]?\d+$/.test(value)) return '要是整數';
	const weight = Number(value);
	if (weight < WEIGHT_MIN || weight > WEIGHT_MAX) return `範圍是 ${WEIGHT_MIN}–${WEIGHT_MAX}`;
	return null;
}

/** One change to a Codex account in CPA (ouob-tw/LoopAgentTeams-work#926): its weight, or whether CPA
 *  uses it. Turning off the last account in use needs `confirmLast`. */
export type AccountChange = { weight: number } | { enabled: boolean; confirmLast?: boolean };

/** What a change came to. `ok` carries the account as CPA's list reads after it; `last`: it would
 *  turn off the last account in use and was not confirmed, nothing sent; `gone`: CPA does not have
 *  the account; `busy`: a change of it is under way; `failed`: not made, and why in fixed words;
 *  `unsure`: CPA took it, but its list could not be read after, and why. */
export type AccountChangeResult =
	| { code: 'ok'; weight: number | null; enabled: boolean }
	| { code: 'last' }
	| { code: 'gone' }
	| { code: 'busy' }
	| { code: 'failed'; reason: string }
	| { code: 'unsure'; reason: string };

/** Why a change failed beyond CPA_REASONS: fixed words, never CPA's own text. */
export const CHANGE_REASONS = {
	refusedValue: 'CPA 不接受這個值',
	failed: 'CPA 回錯',
	mismatch: 'CPA 讀回的值不一樣'
} as const;

const CHANGE_TEXT: Record<Exclude<AccountChangeResult['code'], 'failed' | 'unsure'>, string> = {
	ok: '已儲存',
	last: '這是唯一啟用中的帳號，需要再確認一次',
	gone: '找不到這個帳號，請等額度更新後再試',
	busy: '這個帳號正在更新中'
};

/** The line a change's result shows. */
export function changeText(result: AccountChangeResult): string {
	if (result.code === 'failed') return `沒有儲存：${result.reason}`;
	if (result.code === 'unsure') return `已送出，但讀不回結果：${result.reason}`;
	return CHANGE_TEXT[result.code];
}

/** The reserve a page may set: an integer percent of the weekly quota, 0–100; empty is none. */
export const RESERVE_MIN = 0;
export const RESERVE_MAX = 100;

/** Why a typed reserve cannot be saved, in the words the page shows; null when it can (empty is no reserve). */
export function reserveProblem(typed: string): string | null {
	const value = typed.trim().replace(/%$/, '').trim();
	if (!value) return null;
	if (!/^[+-]?\d+$/.test(value)) return `要是 ${RESERVE_MIN}–${RESERVE_MAX} 的整數，或留空不保留`;
	const percent = Number(value);
	if (percent < RESERVE_MIN || percent > RESERVE_MAX) return `範圍是 ${RESERVE_MIN}–${RESERVE_MAX}，或留空不保留`;
	return null;
}

/** A typed reserve as sent: the percent, or null for none. Only for one `reserveProblem` passed. */
export const reserveValue = (typed: string): number | null => {
	const value = typed.trim().replace(/%$/, '').trim();
	return value ? Number(value) : null;
};

/** What saving a reserve came to: `ok` with the reserve kept; `gone`: the board does not have the account. */
export type ReserveResult = { code: 'ok'; percent: number | null } | { code: 'gone' } | { code: 'failed'; reason: string };

/** Why the reserve rule did nothing now, or failed: fixed words, never CPA's text. */
export const RESERVE_REASONS = {
	unreadable: '讀不到每週用量，暫不自動切換',
	noWeekly: '沒有每週額度，保留不適用',
	unknown: 'CPA 狀態不明，暫不自動切換',
	disableFailed: '自動停用失敗',
	enableFailed: '自動啟用失敗',
	unsaved: '看板存不了保留設定'
} as const;

/** The state word an account the reserve rule turned off shows on its card. */
export const RESERVE_NOTE = '保留額度';

/** The line saving a reserve shows. */
export function reserveText(result: ReserveResult): string {
	if (result.code === 'ok') return result.percent === null ? '已儲存：不保留' : `已儲存：剩 ${result.percent}% 以下停用`;
	if (result.code === 'gone') return CHANGE_TEXT.gone;
	return `沒有儲存：${result.reason}`;
}

/** The weekly window of an account's windows, by its length (7 天); null without one. */
export const weeklyWindow = (windows: QuotaWindow[]) => windows.find((window) => window.label === '7 天') ?? null;

/** The day and time a credit expires, on Taiwan's clock, with the year when it is not this one's. */
export function expiryText(expiresAt: number | null, now: number): string {
	if (expiresAt === null) return '沒有到期日';
	const at = taipei(expiresAt);
	const year = at.day.split('-')[0];
	return `${year === taipei(now).day.split('-')[0] ? at.date : `${year}/${at.date}`} ${at.clock} 到期`;
}

/** A group that cannot be read now says why. `accounts`, when given, are those of the last good
 *  read, each with its own time, and are not current: kept only while CPA refuses the board's key
 *  (ouob-tw/LoopAgentTeams-work#796), so the other accounts stay in sight. */
export type QuotaGroup = { ok: true; accounts: QuotaAccount[] } | { ok: false; reason: string; accounts?: QuotaAccount[] };

export interface QuotaSnapshot {
	/** When the server read the sources. */
	readAt: number;
	claude: QuotaGroup;
	codex: QuotaGroup;
	/** Absent on a host without agy: the tab shows no such group. */
	agy?: QuotaGroup;
}

export const STATE_TEXT: Record<QuotaStateKind, string> = { ready: '可用', cooling: '冷卻中', disabled: '停用', unknown: '狀態不明' };

/** What an account whose latest usage read failed shows. */
export const UNREADABLE_TEXT = '額度查不到';

/** Past this age a reading's time turns yellow. */
export const STALE_MS: Record<QuotaClient, number> = { claude: 3 * 60_000, codex: 15 * 60_000, agy: 15 * 60_000 };

export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The account in use first, the others in their own order. */
export const ordered = (accounts: QuotaAccount[]) => [...accounts.filter((account) => account.current), ...accounts.filter((account) => !account.current)];

/** The time a group's header shows: the account in use's reading, or with none in use the newest. */
export function groupObservedAt(accounts: QuotaAccount[]): number | null {
	const current = accounts.find((account) => account.current);
	if (current) return current.observedAt;
	const times = accounts.flatMap((account) => (account.observedAt === null ? [] : [account.observedAt]));
	return times.length ? Math.max(...times) : null;
}

export const isStale = (at: number | null, now: number, client: QuotaClient) => at !== null && now - at > STALE_MS[client];

/** How long ago, in the largest whole unit: 剛剛, 5 分鐘前, 2 小時前, 3 天前. */
export function agoText(at: number, now: number): string {
	const age = Math.max(0, now - at);
	if (age < MINUTE) return '剛剛';
	if (age < HOUR) return `${Math.floor(age / MINUTE)} 分鐘前`;
	if (age < DAY) return `${Math.floor(age / HOUR)} 小時前`;
	return `${Math.floor(age / DAY)} 天前`;
}

export const updatedText = (at: number | null, now: number) => (at === null ? '沒有紀錄' : `${agoText(at, now)}更新`);

/** What is left of a window as shown, 0–100: 100 − the used percent rounded (81.5 used leaves 18). */
export const remaining = (used: number) => 100 - Math.round(Math.min(100, Math.max(0, used)));

/** 20% left and under is a warning, 5% left and under the danger color; judged on the number shown. */
export const level = (left: number) => (left <= 5 ? 'danger' : left <= 20 ? 'warn' : null);

export const percentText = (used: number) => `${remaining(used)}%`;

/** A window whose reset has passed: its number is the last window's, not this one's. */
export const waiting = (window: QuotaWindow, now: number) => window.resetsAt !== null && window.resetsAt <= now;

const TAIPEI = 'Asia/Taipei';
const taipeiParts = new Intl.DateTimeFormat('en-US', { timeZone: TAIPEI, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** A moment's calendar day and clock time in Taiwan, whatever the browser's time zone. */
function taipei(time: number) {
	const part = Object.fromEntries(taipeiParts.formatToParts(time).map(({ type, value }) => [type, value]));
	return { day: `${part.year}-${part.month}-${part.day}`, date: `${part.month}/${part.day}`, clock: `${part.hour}:${part.minute}` };
}

/** A moment on Taiwan's clock: today's time alone, another day's with its date. */
export function clockText(time: number, now: number): string {
	const at = taipei(time);
	return at.day === taipei(now).day ? at.clock : `${at.date} ${at.clock}`;
}

/** When a window resets, on Taiwan's clock: `clockText` with 重置. */
export const resetText = (resetsAt: number, now: number) => `${clockText(resetsAt, now)} 重置`;

/** A group's header while it shows kept data: the clock time of the last good read in Taiwan's
 *  time, nothing that sounds fresh (ouob-tw/LoopAgentTeams-work#796, P1710). */
export const keptText = (at: number | null, now: number) => (at === null ? '沒有紀錄' : `資料停在 ${clockText(at, now)}`);

/** The plan as the card shows it: faded with its age when only recorded; null (nothing shown) when unknown. */
export function planView(plan: QuotaPlan | null, now: number): { text: string; recorded: boolean; title?: string } | null {
	if (!plan) return null;
	if (plan.source === 'live') return { text: plan.label, recorded: false };
	const days = plan.observedAt === null ? null : Math.floor(Math.max(0, now - plan.observedAt) / DAY);
	return {
		text: plan.label,
		recorded: true,
		title: `上次使用時記錄${days === null ? '' : days === 0 ? '（今天）' : `（${days} 天前）`}`
	};
}
