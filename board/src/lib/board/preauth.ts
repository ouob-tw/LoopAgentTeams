// The pre-authorization settings as the board edits and shows them. The helper owns the files, their
// checks and their comments; here is only what the page needs: one layer's values, what the form
// changes from them, and what the merged result comes to in words.
export const PREAUTH_ACTIONS = [
	{ name: 'merge', label: '合併', branches: true, target: false },
	{ name: 'push', label: '推送', branches: true, target: false },
	{ name: 'deploy-test', label: '部署測試版', branches: false, target: true },
	{ name: 'deploy-preview', label: '部署預覽版', branches: false, target: false },
	{ name: 'deploy-prod', label: '部署正式版', branches: false, target: false },
	{ name: 'install-host', label: '更新主機技能', branches: false, target: false },
	{ name: 'appearance', label: '外觀修改', branches: false, target: false }
] as const;
export type PreauthAction = (typeof PREAUTH_ACTIONS)[number];

/** The five that a project with [branch_targets] no longer takes from [actions.*], and the others. */
const SUPERSEDED: readonly string[] = ['merge', 'push', 'deploy-test', 'deploy-preview', 'deploy-prod'];
export const BRANCH_ACTIONS = PREAUTH_ACTIONS.filter(({ name }) => SUPERSEDED.includes(name));
export const OTHER_ACTIONS = PREAUTH_ACTIONS.filter(({ name }) => !SUPERSEDED.includes(name));

/** The switches of one branch in [branch_targets], and the action each lets through. */
export const SWITCHES = [
	{ key: 'auto_merge', action: 'merge', label: '自動合併' },
	{ key: 'auto_push', action: 'push', label: '自動推送' },
	{ key: 'auto_deploy', action: 'deploy', label: '自動部署' }
] as const;
export type BranchSwitch = (typeof SWITCHES)[number]['key'];
export type SwitchAction = (typeof SWITCHES)[number]['action'];

/** Changes that act on the site locks, not on a settings file. Each is sent alone. */
export const LOCK_CHANGES = ['unlock_site', 'repair_site_lock', 'reset_corrupt_locks'] as const;

/** The limits on new charges (#1047), in US dollars. */
export const SPEND_FIELDS = [
	{ key: 'per_case_usd', label: '單次' },
	{ key: 'per_month_usd', label: '每月' }
] as const;
export type SpendKey = (typeof SPEND_FIELDS)[number]['key'];
/** What the user agreed to (D173), offered while the global file has no limit; only a press writes it. */
export const SPEND_SUGGESTED: Record<SpendKey, number> = { per_case_usd: 5, per_month_usd: 20 };
export const usd = (amount: number) => `US$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;

export const ALLOW_CHOICES = [
	{ value: 'allow', label: '允許', mark: '✓' },
	{ value: 'ask', label: '要問', mark: '?' },
	{ value: 'inherit', label: '沿用全域', mark: '↑' }
] as const;

export type AllowChoice = (typeof ALLOW_CHOICES)[number]['value'];

export type PreauthScope = 'global' | 'project';

/** One 「以後都自動同意」 of the user (#1071), as the project file keeps it; closed ones stay for the count. */
export interface PreauthAlways {
	branch?: string;
	target?: string;
	kinds: string[];
	/** The question the user answered. */
	source: string;
	at: string;
	/** The layers whose setting to ask the card showed. */
	over?: PreauthScope[];
	closed_at?: string;
}

/** What it lets through, as the card said it (`KINDS` in lat_preauth_always.py). */
export const ALWAYS_KINDS: Record<string, string> = {
	unset: '沒有預先授權設定',
	'allow-false': '設定寫明要問',
	'branch-list': '分支不在允許清單',
	'missing-record': '審查或驗收紀錄不齊',
	'no-ticket': '提交沒有本專案的票號'
};

/** One open standing yes of a branch, and whether it lets its action through now. */
export interface BranchAlways {
	id: string;
	action: SwitchAction;
	/** With `deploy`: the site it is for. */
	site: string | null;
	kinds: string[];
	source: string;
	at: string;
	in_effect: boolean;
}

/** One [branch_targets.<branch>]. */
export interface BranchTarget extends Record<BranchSwitch, boolean> {
	site: string | null;
	require_full_suite: boolean | null;
	hours?: string;
	timezone?: string;
	/** A push here releases, so its switch cannot be turned on. */
	push_always_asks: boolean;
	always: BranchAlways[];
}

/** One shared or locked site; `status` is null while nothing holds it. */
export interface SiteLock {
	shared: boolean;
	status: 'locked' | 'deploying' | null;
	branch: string | null;
	commit: string | null;
	revision: number | null;
	locked_at: string | null;
	locked_by: string | null;
	last_error: string | null;
	corrupt: boolean;
	error: string | null;
}

/** The project's site lock file; `file_sha256` is null when it cannot be read. */
export interface SiteLocks {
	file_sha256: string | null;
	file_corrupt: boolean;
	file_error: string | null;
	sites: Record<string, SiteLock>;
}

/** One settings file as `board preauth-read` prints it; no settings when `problems` has any. */
export interface PreauthLayer {
	path: string;
	exists: boolean;
	sha256: string;
	problems: string[];
	actions: Record<string, { allow?: boolean; branches?: string[]; target?: string; always?: PreauthAlways[] }>;
	advisor: { may_settle?: string[]; must_ask?: string[] };
	/** The limits in effect from this file; absent from an older helper, an unset one left out. */
	spend?: Partial<Record<SpendKey, number>>;
	/** Only in a project file with [branch_targets] and no errors. */
	sites?: Record<string, { url: string; production: boolean }>;
	branch_targets?: Record<string, BranchTarget>;
}

/** One value in effect and the layer it comes from. */
export interface PreauthOrigin {
	value: unknown;
	layer: PreauthScope;
	source: string | null;
}

/** All of `board preauth-read`: each file, and the merged result (empty when a file has errors). */
export interface PreauthSettings {
	/** No `project` when no controller was asked for, or its workspace is not a folder (or a repo Git cannot read). Outside Git it is the folder's own .lat/preauth.toml. */
	layers: { global: PreauthLayer; project?: PreauthLayer };
	problems: string[];
	effective: { actions: Record<string, Record<string, PreauthOrigin>>; advisor: Record<string, PreauthOrigin> };
	/** This Asia/Taipei month's booked charges; `used_usd` is null when the record cannot be read. */
	spend?: { month: string; used_usd: number | null; unknown?: string[] };
	/** The project file has an [advisor] section, which is not in effect. */
	project_advisor: boolean;
	/** `legacy`: the project's branches still use [actions.*]. Absent from an older helper. */
	schema_mode?: 'legacy' | 'branch_targets';
	site_locks?: SiteLocks | null;
}

export interface PreauthForm {
	/** `close`: the branches or targets whose standing yes is being closed. */
	actions: Record<string, { allow: AllowChoice; branches: string[]; close: string[] }>;
	may_settle: string[];
	must_ask: string[];
	/** As typed; empty is unset. */
	spend: Record<SpendKey, string>;
}

/** What a save sends: only changed keys, where null deletes the key. */
export interface PreauthChanges {
	actions?: Record<string, { allow?: boolean | null; branches?: string[] | null; close?: string[] }>;
	advisor?: { may_settle?: string[] | null; must_ask?: string[] | null };
	/** A string is what was typed and is no amount: the helper refuses it and says so. */
	spend?: Partial<Record<SpendKey, number | string | null>>;
}

/** One press on the branch table, sent as it is. */
export type TableChange =
	| { branch_targets: Record<string, Partial<Record<BranchSwitch, boolean>>> }
	| { close_branch_always: { branch: string; action: SwitchAction } };
export type LockChange =
	| { unlock_site: { site: string; expected_revision: number } }
	| { repair_site_lock: { site: string; expected_file_sha256: string } }
	| { reset_corrupt_locks: { confirm: true; expected_file_sha256: string } };

/** How a site's lock reads on its branches' rows; null while nothing holds it. */
export function lockLook(lock: SiteLock | undefined, file: SiteLocks): { state: 'file' | 'entry' | 'failed' | 'deploying' | 'locked'; text: string; holder: string; bad: boolean; detail?: string } | null {
	if (file.file_corrupt) return { state: 'file', text: '鎖檔已損毀', holder: '', bad: true };
	if (!lock) return null;
	if (lock.corrupt) return { state: 'entry', text: '鎖已損毀', holder: '', bad: true, detail: lock.error ?? undefined };
	if (!lock.status) return null;
	const holder = `${lock.branch} ${lock.commit?.slice(0, 7)}`;
	if (lock.status === 'locked') return { state: 'locked', text: '驗收中', holder, bad: false };
	if (lock.last_error) return { state: 'failed', text: '部署失敗', holder, bad: true, detail: lock.last_error };
	return { state: 'deploying', text: '部署中', holder, bad: false };
}

/** One way to end a lock: what the second press sends, and the words around both. */
export interface LockEnd {
	change: LockChange;
	/** What goes, and what that leads to. */
	what: string[];
	label: string;
	confirm: string;
	doing: string;
	done: string;
	unknown: string;
}

/** What ends this site's lock, naming the lock as it was read; a damaged file is reset as a whole. */
export function lockEnd(site: string, lock: SiteLock | undefined, file: SiteLocks): LockEnd | null {
	if (file.file_corrupt || !lock) return null;
	if (lock.corrupt) {
		return !file.file_sha256 ? null : {
			change: { repair_site_lock: { site, expected_file_sha256: file.file_sha256 } },
			what: [`只移除 ${site} 損毀的鎖，其他站點的鎖不變。`, `修復後其他分支可以部署到 ${site}。`],
			label: '修復單站鎖', confirm: '確認修復', doing: '修復中…', done: '已修復', unknown: '未確認修復結果'
		};
	}
	if (!lock.status || lock.revision === null) return null;
	return {
		change: { unlock_site: { site, expected_revision: lock.revision } },
		what: [`鎖定：${lock.branch} ${lock.commit?.slice(0, 7)}（鎖版本 ${lock.revision}）`, `解鎖後其他分支可以部署到 ${site}。`],
		label: '結束驗收／解鎖', confirm: '確認解鎖', doing: '解鎖中…', done: '已解鎖', unknown: '未確認解鎖結果'
	};
}

/** Setting a damaged lock file aside; not while it cannot be read, as nothing then names what is there. */
export function resetEnd(file: SiteLocks): LockEnd | null {
	if (!file.file_corrupt || !file.file_sha256) return null;
	const shared = Object.keys(file.sites).filter((name) => file.sites[name].shared);
	return {
		change: { reset_corrupt_locks: { confirm: true, expected_file_sha256: file.file_sha256 } },
		what: [`受影響的共用站點：${shared.join('、') || '無'}`, '損毀的檔案會留下備份，這些站點的鎖全部清空。'],
		label: '備份並重設鎖檔', confirm: '確認重設', doing: '重設中…', done: '已重設鎖檔', unknown: '未確認重設結果'
	};
}

export function formFrom(layer: PreauthLayer): PreauthForm {
	const choice = (allow: boolean | undefined): AllowChoice => (allow === undefined ? 'inherit' : allow ? 'allow' : 'ask');
	return {
		actions: Object.fromEntries(
			PREAUTH_ACTIONS.map(({ name }) => [name, { allow: choice(layer.actions[name]?.allow), branches: [...(layer.actions[name]?.branches ?? [])], close: [] }])
		),
		may_settle: [...(layer.advisor.may_settle ?? [])],
		must_ask: [...(layer.advisor.must_ask ?? [])],
		spend: Object.fromEntries(SPEND_FIELDS.map(({ key }) => [key, String(layer.spend?.[key] ?? '')])) as Record<SpendKey, string>
	};
}

/** The list as it will be saved, or undefined when that is what the file has; empty deletes the key. */
function changedList(saved: string[] | undefined, edited: string[]): string[] | null | undefined {
	const items = edited.map((item) => item.trim()).filter(Boolean);
	const unchanged = (saved ?? []).map((item) => item.trim()).filter(Boolean);
	if (JSON.stringify(items) === JSON.stringify(unchanged)) return undefined;
	return items.length ? items : null;
}

/** Each layer sends only what the board edits there: [advisor] is the global's. */
export function changesFrom(layer: PreauthLayer, form: PreauthForm, scope: PreauthScope): PreauthChanges {
	const changes: PreauthChanges = {};
	for (const { name, branches } of PREAUTH_ACTIONS) {
		const saved = layer.actions[name] ?? {};
		const edited = form.actions[name];
		const allow = edited.allow === 'inherit' ? undefined : edited.allow === 'allow';
		const action: NonNullable<PreauthChanges['actions']>[string] = {};
		if (allow !== saved.allow) action.allow = allow ?? null;
		const list = branches ? changedList(saved.branches, edited.branches) : undefined;
		if (list !== undefined) action.branches = list;
		if (scope === 'project' && edited.close.length) action.close = [...edited.close];
		if (Object.keys(action).length) (changes.actions ??= {})[name] = action;
	}
	if (scope === 'global') {
		for (const key of ['may_settle', 'must_ask'] as const) {
			const list = changedList(layer.advisor[key], form[key]);
			if (list !== undefined) (changes.advisor ??= {})[key] = list;
		}
	}
	for (const { key } of SPEND_FIELDS) {
		const text = form.spend[key].trim();
		const saved = layer.spend?.[key];
		const amount = Number(text);
		if (text === '' ? saved === undefined : amount === saved) continue;
		(changes.spend ??= {})[key] = text === '' ? null : Number.isFinite(amount) ? amount : text;
	}
	return changes;
}

const LAYER_LABELS = { project: '專案', global: '全域' } as const;

const fromLayer = (origin: PreauthOrigin) => `來自${LAYER_LABELS[origin.layer]}`;

/** What ends up happening for one action. `fromGlobal`: the global file decides it. */
export interface PreauthOutcome {
	asks: boolean;
	text: string;
	note: string;
	fromGlobal: boolean;
}

/** The answer `lat.py preauth check` would give, as far as settings alone tell: the fixed conditions
 *  and whether it is inside a time window are for when it runs. It wants a branch from the list, so
 *  an empty list is as good as none, but only that a target is written, even blank. `broken` means a
 *  file has errors, which makes every query ask. */
export function outcomeOf(name: string, values: Record<string, PreauthOrigin> = {}, broken = false): PreauthOutcome {
	const asks = (note: string, fromGlobal = false): PreauthOutcome => ({ asks: true, text: '會問你', note, fromGlobal });
	if (broken) return asks('設定檔有錯');
	const { allow } = values;
	const whole = standingOf(name, values).find((entry) => entry.branch === undefined && entry.inEffect);
	if (whole && allow?.value !== true) return { asks: false, text: '不問直接做', note: '自動同意', fromGlobal: false };
	if (!allow) return asks('沒有設定');
	const fromGlobal = allow.layer === 'global';
	if (allow.value !== true) return asks(fromLayer(allow), fromGlobal);
	const { branches, target } = PREAUTH_ACTIONS.find((action) => action.name === name)!;
	if (branches && !(values.branches?.value as string[] | undefined)?.length) return asks('缺分支清單', fromGlobal);
	if (target && !values.target) return asks('缺測試環境', fromGlobal);
	return { asks: false, text: '不問直接做', note: `${fromLayer(allow)}${values.hours ? '，時段外會問你' : ''}`, fromGlobal };
}

/** The open standing yeses of one action, and whether each gives the permission now, as `in_effect` in
 *  lat_preauth_always.py: only past reasons its card showed, and for the target set today. */
export function standingOf(name: string, values: Record<string, PreauthOrigin> = {}): (PreauthAlways & { place: string; inEffect: boolean })[] {
	const { allow, always, branches, target } = values;
	const counts = (entry: PreauthAlways) => {
		const covers = (kind: string) => entry.kinds.includes(kind);
		if (!allow ? !covers('unset') : allow.value !== true && !(covers('allow-false') && entry.over?.includes(allow.layer))) return false;
		if (entry.branch === undefined) return entry.target === ((target?.value as string | undefined) ?? '');
		return !branches ? covers('unset') : (branches.value as string[]).includes(entry.branch) || covers('branch-list');
	};
	return ((always?.value ?? []) as PreauthAlways[])
		.filter((entry) => !entry.closed_at)
		.map((entry) => ({
			...entry,
			place: entry.branch ?? entry.target ?? '',
			inEffect: counts(entry)
		}));
}

/** The form after a refused save: back to the file, except what was edited after that save was sent. */
export function revertedForm(saved: PreauthForm, sent: PreauthForm, now: PreauthForm): PreauthForm {
	const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
	const form = structuredClone(saved);
	for (const { name } of PREAUTH_ACTIONS) {
		if (!same(sent.actions[name].allow, now.actions[name].allow)) form.actions[name].allow = now.actions[name].allow;
		if (!same(sent.actions[name].branches, now.actions[name].branches)) form.actions[name].branches = now.actions[name].branches;
		if (!same(sent.actions[name].close, now.actions[name].close)) form.actions[name].close = now.actions[name].close;
	}
	for (const { key } of SPEND_FIELDS) if (sent.spend[key] !== now.spend[key]) form.spend[key] = now.spend[key];
	form.may_settle = revertedList(saved.may_settle, sent.may_settle, now.may_settle);
	form.must_ask = revertedList(saved.must_ask, sent.must_ask, now.must_ask);
	return form;
}

/** Back to the file when nothing changed since it was sent; row by row while the rows are the same
 *  ones. If rows were added or removed as well, the list stays as shown, for its next save to write. */
function revertedList(saved: string[], sent: string[], now: string[]): string[] {
	if (JSON.stringify(sent) === JSON.stringify(now)) return saved;
	if (saved.length !== sent.length || sent.length !== now.length) return now;
	return now.map((row, index) => (row !== sent[index] ? row : saved[index]));
}

/** One value in effect, as the page shows it under an action. */
export interface PreauthValue {
	text: string;
	note: string;
	fromGlobal: boolean;
}

export function valueOf(origin: PreauthOrigin | undefined): PreauthValue {
	if (!origin) return { text: '', note: '未設定', fromGlobal: false };
	const { value, layer } = origin;
	return { text: (Array.isArray(value) ? value.join('、') : String(value)) || '（空）', note: fromLayer(origin), fromGlobal: layer === 'global' };
}
