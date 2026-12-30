// Unattended mode as the board shows and edits it. lat-unattended.py owns the settings, the grant
// and every check; here is only what a page needs: one controller's state from `status --json`,
// the settings files from `settings --json`, and the words for them.
import { cardsFrom, type DelegatedCard } from './delegated.ts';

export type UnattendedMode = 'manual' | 'unattended';
/** Where a value comes from, as lat-unattended names the layers. */
export type UnattendedLayer = 'controller' | 'project' | 'global' | 'default';

export const SCOPE_KEYS = ['ticket_confirmation', 'assume_defaults', 'prototype_decide'] as const;
export type ScopeKey = (typeof SCOPE_KEYS)[number];
export type UnattendedScope = Record<ScopeKey, boolean>;

/** What the advisors may decide, as the form and the settings say it to the user. */
export const SCOPE_LABEL: Record<ScopeKey, string> = {
	ticket_confirmation: '短流程的票，照你說過的話代為確認',
	assume_defaults: '選得回頭的預設值，記成「假設」',
	prototype_decide: '能先做示意頁的，就先做，不問你'
};
/** The tool's `--scope` word of each. */
export const SCOPE_WORD: Record<ScopeKey, string> = {
	ticket_confirmation: 'ticket-confirmation',
	assume_defaults: 'assume-defaults',
	prototype_decide: 'prototype'
};

export const MODE_LABEL: Record<UnattendedMode, string> = { manual: '人工確認', unattended: '無人模式' };

/** The badge's 「來自…」 of the layer the mode comes from. */
export const FROM_LABEL: Record<UnattendedLayer, string> = {
	controller: '這個主控',
	project: '這個專案',
	global: '全域預設',
	default: '初始值'
};

export interface GrantVersion {
	version: number;
	goal: string;
	done: string[];
	scope: UnattendedScope;
	stop: { quota: boolean; max_hours: number };
	source: string;
	started_at: string;
	ended_at: string | null;
}

/** One controller's unattended mode, as the board snapshot carries it. */
export type UnattendedView =
	/** Not known; an ended round's controller carries only its review, as nothing else can change any more (#638). */
	| { state: 'unknown'; review?: ReviewSummary }
	| { state: 'error'; reason: string }
	| {
			/** `active`: a grant is in effect. `none`: manual, or the grant ended. */
			state: 'active' | 'none';
			mode: UnattendedMode;
			/** The layer the mode comes from. */
			layer: UnattendedLayer;
			scope: UnattendedScope;
			maxHours: number;
			/** Each layer's own mode; null where a layer sets none. The project's may be follow-global. */
			layerModes: { controller: string | null; project: string | null; global: string | null };
			version: GrantVersion | null;
			endsAt: string | null;
			/** The settings have errors, so the mode counts as manual. */
			problems: string[];
			/** This round's review as the status read found it; absent before the round had a grant. */
			review?: ReviewSummary;
	  };

/** What the status read knows of a round's review: enough for the tab to show, and to tell when its content changed. */
export type ReviewSummary =
	| { state: 'none' }
	| { state: 'error'; reason: string }
	| {
			state: 'ok';
			path: string;
			count: number;
			/** Questions asked during the grant still unanswered (#664); 0 from a helper that does not count them. */
			askedOpen: number;
			stamp: number;
			delegated: DelegatedCard[];
			/** The round's advisor-resolved decisions (#984), with or without a grant. */
			/** Every 代決 of the round, also those a grant ending took off the strip. */
			roundDelegated: DelegatedCard[];
			settlements: DelegatedCard[];
	  };

/** Whether the controller is in unattended mode: what the roster's 無人 mark and the badge show. */
export const isUnattended = (view: UnattendedView | undefined): boolean => view?.state === 'active';

const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const textOf = (value: unknown) => (typeof value === 'string' ? value : null);
const LAYERS: UnattendedLayer[] = ['controller', 'project', 'global', 'default'];

/** `lat-unattended status --json` of one controller, as the board keeps it. */
export function unattendedFrom(entry: unknown): UnattendedView {
	const given = record(entry);
	if (given.status !== 'ok') return { state: 'error', reason: textOf(given.reason) ?? '無人模式工具的輸出不是預期的格式' };
	const settings = record(given.settings);
	const value = (key: string) => record(settings[key]).value;
	const layer = textOf(record(settings.mode).layer) as UnattendedLayer;
	const state = given.state;
	const modes = record(given.layer_modes);
	if ((state !== 'active' && state !== 'none') || !LAYERS.includes(layer) || typeof value('max_hours') !== 'number') {
		return { state: 'error', reason: '無人模式工具的輸出不是預期的格式' };
	}
	return {
		state,
		mode: value('mode') === 'unattended' ? 'unattended' : 'manual',
		layer,
		scope: Object.fromEntries(SCOPE_KEYS.map((key) => [key, value(key) === true])) as UnattendedScope,
		maxHours: value('max_hours') as number,
		layerModes: { controller: textOf(modes.controller), project: textOf(modes.project), global: textOf(modes.global) },
		version: given.version ? (given.version as GrantVersion) : null,
		endsAt: textOf(given.ends_at),
		problems: Array.isArray(given.problems) ? given.problems.filter((item) => typeof item === 'string') : [],
		...reviewOf(given.review)
	};
}

function reviewOf(value: unknown): { review?: ReviewSummary } {
	const given = record(value);
	if (given.state === 'none') return { review: { state: 'none' } };
	if (given.state === 'error') return { review: { state: 'error', reason: textOf(given.reason) ?? '讀不出回顧' } };
	if (given.state !== 'ok' || typeof given.path !== 'string' || typeof given.count !== 'number') return {};
	return {
		review: {
			state: 'ok',
			path: given.path,
			count: given.count,
			askedOpen: typeof given.asked_open === 'number' ? given.asked_open : 0,
			stamp: typeof given.stamp === 'number' ? given.stamp : 0,
			delegated: cardsFrom(given.delegated),
			roundDelegated: cardsFrom(given.round_delegated),
			settlements: cardsFrom(given.settlements)
		}
	};
}

/** What one layer's own mode says, in the status card's line of layers. */
export function layerModeText(mode: string | null): string {
	if (mode === 'unattended' || mode === 'manual') return MODE_LABEL[mode];
	if (mode === 'follow-global') return '跟全局';
	return '沒有另外設';
}

/** One settings file's [unattended], as `settings --json` prints it. */
export interface UnattendedLayerFile {
	path: string;
	exists: boolean;
	sha256: string;
	problems: string[];
	values: Partial<{ mode: string; ticket_confirmation: boolean; assume_defaults: boolean; prototype_decide: boolean; max_hours: number }>;
}

export interface UnattendedSettings {
	global: UnattendedLayerFile;
	projects: (UnattendedLayerFile & { root: string; name: string })[];
	initial: { mode: UnattendedMode; ticket_confirmation: boolean; assume_defaults: boolean; prototype_decide: boolean; max_hours: number };
}

/** What the form sends. */
export interface GrantForm {
	goal: string;
	/** One condition per line. */
	done: string;
	scope: UnattendedScope;
	maxHours: number;
}

export const doneLines = (done: string) =>
	done
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);

/** Why the form cannot be sent yet; null when it can. */
export function formProblem(form: GrantForm): string | null {
	const missing = [!form.goal.trim() && '這一輪的目標', !doneLines(form.done).length && '怎麼算做完'].filter(Boolean);
	if (missing.length) return `還沒寫${missing.join('和')}，主控要靠它判斷什麼時候算做完。`;
	if (!Number.isInteger(form.maxHours) || form.maxHours < 1) return '時間上限要是 1 以上的整數小時。';
	return null;
}

/** What the goal and the conditions start as when there is no version to change (#1157). */
export const DEFAULT_GOAL = '完成用戶訊息';
export const DEFAULT_DONE = '依照用戶說過的話核對需求是否都完成';

/** The form for turning it on, from the settings in effect and the default template; for 修改,
 *  from the version in effect. */
export function formFor(view: Extract<UnattendedView, { mode: UnattendedMode }>, editing: boolean): GrantForm {
	const from = editing && view.version ? view.version : null;
	return {
		goal: from?.goal ?? DEFAULT_GOAL,
		done: from?.done.join('\n') ?? DEFAULT_DONE,
		scope: { ...(from?.scope ?? view.scope) },
		maxHours: from?.stop.max_hours ?? view.maxHours
	};
}
