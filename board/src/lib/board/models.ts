// A controller's model and effort: the choices the board offers, the client arguments that carry
// them, and how a switch is shown and checked against the turns that follow it. Shared by the
// server and the page.
import type { ActingVia, SentEntry } from './answers.ts';
import type { RestartActivity } from './types.ts';
import type { LaunchClient } from './launch.ts';
import { CLAUDE_MODE_LABEL, CODEX_MODE_LABEL, codexPermissionArgs, isCodexMode, type CodexMode } from './permissions.ts';

export interface ClientOptions {
	models: string[];
	efforts: string[];
}

export type ModelOptions = Record<LaunchClient, ClientOptions>;

/** The built-in lists; `LAT_BOARD_MODEL_OPTIONS` replaces any of them. Only what the forms offer:
 *  the board never checks that a model is really available. The host's own models are added to them
 *  (`model-config.ts`). */
export const DEFAULT_MODEL_OPTIONS: ModelOptions = {
	claude: {
		models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'],
		efforts: ['low', 'medium', 'high', 'xhigh']
	},
	codex: {
		models: ['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.2-astra'],
		efforts: ['low', 'medium', 'high', 'xhigh']
	},
	// The model families `agy models` lists, each without its effort suffix: `--model` takes the
	// family and `--effort` its level. The server reads `agy models` again (`agy-models.ts`).
	agy: {
		models: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'claude-opus-5-5', 'claude-sonnet-5-5'],
		efforts: ['low', 'medium', 'high', 'xhigh', 'max']
	}
};

/** A model and effort to use. Null leaves that one as it is: the client's default for a new
 *  controller, the current setting for a switch or a wake. A Codex agent's switch may carry a
 *  permission mode instead (`permissions.ts`); missing or null keeps the current one. */
export interface ModelChoice {
	model: string | null;
	effort: string | null;
	/** A Codex mode, or Claude's bypass permissions: a restart that adds what turns it on, for a
	 *  session started without it (`permission-switch.ts`). */
	permission?: CodexMode | ClaudeBypass | null;
}

export type ClaudeBypass = 'bypassPermissions';

export const NO_CHOICE: ModelChoice = { model: null, effort: null };

export const chose = (choice: ModelChoice | undefined | null): choice is ModelChoice =>
	!!choice && (choice.model !== null || choice.effort !== null || !!choice.permission);

/** Whether the choice holds only values the lists offer this client; a permission mode only Codex's three. */
export function offered(options: ClientOptions, choice: ModelChoice, client?: string): boolean {
	if (choice.permission && !(client === 'codex' ? isCodexMode(choice.permission) : client === 'claude' && choice.permission === 'bypassPermissions')) return false;
	return (choice.model === null || options.models.includes(choice.model)) && (choice.effort === null || options.efforts.includes(choice.effort));
}

/**
 * The client arguments for a choice. Claude and agy take `--model` and `--effort`. Codex only ever gets
 * `-c` overrides: an explicit `--model` would beat every later `-c model=`, and of several `-c`
 * for one key the last counts, so a switch can still override what the board set before.
 */
export function modelArgs(client: LaunchClient, choice: ModelChoice): string[] {
	const args: string[] = [];
	if (client === 'claude' || client === 'agy') {
		if (choice.model !== null) args.push('--model', choice.model);
		if (choice.effort !== null) args.push('--effort', choice.effort);
	} else {
		if (choice.model !== null) args.push('-c', `model=${JSON.stringify(choice.model)}`);
		if (choice.effort !== null) args.push('-c', `model_reasoning_effort=${JSON.stringify(choice.effort)}`);
		if (choice.permission && isCodexMode(choice.permission)) args.push(...codexPermissionArgs(choice.permission));
	}
	return args;
}

/**
 * The settings a resume carries: the choice, and when it changes the model but keeps the effort,
 * the effort the latest turn used, so the new model does not fall back to its own default. That
 * carried effort is not something the user chose. Left out when it is not known.
 */
export function resumeChoice(choice: ModelChoice, current: CurrentSettings | null): ModelChoice {
	if (choice.model === null || choice.effort !== null) return choice;
	return { model: choice.model, effort: current?.effort ?? null };
}

/** Whether a choice changes the model and keeps the effort, so the current effort is carried. */
export const carriesEffort = (choice: ModelChoice) => choice.model !== null && choice.effort === null;

/** What a switch's resume sends: its choice, with the carried effort when it keeps the effort. */
export function switchResumeChoice(view: Pick<SentSwitch, 'to' | 'from' | 'carriedEffort'>): ModelChoice {
	if (!carriesEffort(view.to)) return view.to;
	return { model: view.to.model, effort: view.carriedEffort !== undefined ? view.carriedEffort : (view.from?.effort ?? null) };
}

/** What an open switch's 繼續切換 says about the effort it will carry; null when it carries none. */
export function carryNote(view: Pick<SentSwitch, 'to' | 'from' | 'carriedEffort'>): string | null {
	if (!carriesEffort(view.to)) return null;
	const effort = switchResumeChoice(view).effort;
	return effort === null ? EFFORT_UNKNOWN_TEXT : `思考強度沿用上一回合的 ${effort}`;
}

export const EFFORT_UNKNOWN_TEXT = '無法確認目前的思考強度，換模型後可能改用該模型的預設';

/** Whether Codex launch arguments name a model outright (`--model`, `-m`, `--model=…`, `--oss`):
 *  hcom repeats them on every resume, and they beat any `-c model=`, so its model cannot change. */
export function fixedModel(args: string[]): boolean {
	for (const arg of args) {
		if (arg === '--') return false;
		if (arg === '--model' || arg.startsWith('--model=') || arg === '--oss' || /^-m(?:$|[^-])/.test(arg)) return true;
	}
	return false;
}

/** The model and effort of the latest turn, and when that turn started; read by the helper from
 *  the client's own record. A field it could not tell is null. */
export interface CurrentSettings {
	model: string | null;
	effort: string | null;
	time: string | null;
}

export type NativeModelPair = { model: string; effort: string };

/** What `GET /api/model` answers for one controller. */
export interface ModelStatus {
	resumeCommand?: string;
	currentSettings?: ModelChoice;
	client: string;
	/** What the forms offer this client; null for a client the board cannot switch. */
	options: ClientOptions | null;
	/** What is wrong with the host's model settings, for beside the model menu; null when nothing is. */
	notice: string | null;
	/** Whether the controller's client is in hcom's agent list; null when the list could not be read. */
	running: boolean | null;
	/** hcom's status of the running client, e.g. `listening`. */
	status: string | null;
	/** Why the agent list could not be read. */
	reason: string | null;
	/** Codex only: whether its launch arguments fix the model, or that they could not be read. */
	lock: 'free' | 'fixed' | 'unknown' | null;
	lockReason: string | null;
}

/** What a wake is given of the model and effort picked ('' or missing keeps the current one). They
 *  apply only when the client is known not to be running, and a model fixed at launch stays. */
export function wakeChoice(status: ModelStatus | undefined, model: string | undefined, effort: string | undefined): ModelChoice {
	if (status?.running !== false || status.options === null) return NO_CHOICE;
	return { model: status.lock === 'fixed' ? null : model || null, effort: effort || null };
}

/** What `GET /api/agents/model` answers for one agent of the Herdr 分頁. */
export interface AgentModelStatus {
	resumeCommand?: string;
	currentSettings?: ModelChoice;
	/** What the form offers its client; null for a client the board cannot switch. */
	options: ClientOptions | null;
	/** What is wrong with the host's model settings, for beside the model menu; null when nothing is. */
	notice: string | null;
	/** Codex linked to hcom only: whether its launch arguments fix the model, or that they could not be read. */
	lock: 'free' | 'fixed' | 'unknown' | null;
	lockReason: string | null;
}

/**
 * Where a switch stands. The client is stopped and resumed with the new settings: `stopping` logged
 * before the stop ran; `stop-failed`
 * the stop command failed; `stop-unknown` it ran out of time or the client could not be seen to be
 * gone; `stopped` gone, not resumed yet; `resuming` resumed, its session not seen yet;
 * `resume-failed` the resume failed or was found over without the session showing up; `done` the
 * session showed up again; `abandoned` the user gave up the whole switch from the Herdr 分頁,
 * wherever it was. `refused` nothing was done. `sent` and `failed` are only on switches
 * logged before Claude was switched this way, when `/model` and `/effort` were typed in.
 */
export type SwitchState =
	| 'sent'
	| 'failed'
	| 'refused'
	| 'stopping'
	| 'agy-disconnecting'
	| 'agy-disconnected'
	| 'agy-arrived'
	| 'stop-failed'
	| 'stop-unknown'
	| 'stopped'
	| 'resuming'
	| 'resume-failed'
	| 'done'
	| 'abandoned';

/** One switch in the board's sent log. Later lines move a Codex switch on; see `SwitchView`. */
export interface AgySwitchRun {
	pid: number;
	ticks: number;
	pane: string;
	workspace: string;
	folder: string;
	name: string;
	modelArgs?: string[];
	mode: string;
	skip: boolean;
	sandbox: boolean;
	settings: boolean;
}

export interface SentSwitch {
	id: string;
	requestId?: string;
	kind: 'switch';
	agyRun?: AgySwitchRun;
	/** Complete pair requested from a running Claude or Codex. */
	nativePair?: NativeModelPair;
	/** An acknowledged terminal model change whose resulting model could not be read. */
	nativeModelUnproven?: true;
	/** Foreground client processes that received an in-place command. */
	nativeRuns?: { pid: number; ticks: number }[];
	/** When a later, successful resume supplied a different pair. */
	nativeAt?: string;
	time: string;
	controllerId: string;
	hcomName: string;
	client: string;
	/** What the latest turn used before the switch; null when it could not be read. */
	from: CurrentSettings | null;
	to: ModelChoice;
	/** `restart` stopped and resumed; null refused. `inject` only on older Claude switches, typed in. */
	route: 'inject' | 'restart' | 'in-place' | null;
	state: SwitchState;
	error: string | null;
	/** The Herdr pane the Codex client ran in before the stop: it must be gone before a resume. */
	pane: string | null;
	/** The effort the resume carries because `to` changes the model and keeps the effort, read from
	 *  the record when the settings were chosen or the client was last stopped; null when it could
	 *  not be read. Missing when nothing is carried, and on switches logged before this was kept. */
	carriedEffort?: string | null;
	/** Set on a switch asked for on the Herdr 分頁: where Herdr listed the agent then, so it is
	 *  still listed, and resumed there, while its switch is open and Herdr no longer lists it. */
	agent?: SwitchAgent;
	/** Set when the client had no saved conversation yet, so there is nothing to resume: it is
	 *  started afresh instead, with the arguments hcom kept for it (read before the stop, which
	 *  makes hcom forget them) and the new settings after them, in a tab named and placed like
	 *  its old one. */
	relaunch?: SwitchRelaunch;
	/** The shell split off beside the client's pane before the stop, which keeps its tab, and that
	 *  tab's place, for the client to come back in; missing when none was. */
	holdPane?: string;
	/** Set once hcom said it has no PID for the client, so the board ends it itself (`untracked-stop.ts`). */
	untracked?: true;
	/** The processes that must be gone, and the shell whose pane is closed then, while the board ends it. */
	ending?: { shellPid: number | null; processes: { pid: number; ticks: number }[] };
	/** The client's own launch arguments, read from its command line before it was ended, for the
	 *  resume to give again: hcom has none to repeat. */
	keptArgs?: string[];
	/** Set when the Morari pass made it for the user (ADR 0017); absent for the user's own. */
	via?: ActingVia;
}

export interface SwitchRelaunch {
	/** The client arguments hcom started it with; for a `session` relaunch, `resume <session>` and
	 *  the stored ones that do not fix the permission, with the latest turn's model and effort. */
	args: string[];
	/** Set on a Codex permission switch: the conversation this fresh launch resumes. hcom and Herdr
	 *  only tell it is that session after its first turn, which the launch sends; until then hcom
	 *  lists it under a name of its own, and gives it back its old one with that turn. */
	session?: string;
	/** The hcom tag the session's agent had, given to the launch so its name comes back with it. */
	tag?: string;
	/** The old tab's label, to give the new tab; null when Herdr's tab list did not have it. */
	tabLabel: string | null;
	/** The old tab's place among its workspace's tabs, counted from 0; null when not known. */
	tabIndex: number | null;
}

/** An agent of the Herdr 分頁 as its switch keeps it. */
export interface SwitchAgent {
	name: string;
	folder: string;
	workspace: string;
	workspaceLabel: string | null;
	workspaceNumber: number | null;
}

export interface SwitchView extends SentSwitch {
	nativeFinishedAt?: string;
	/** A Codex switch that is not over: 「繼續切換」 picks it up again. */
	open: boolean;
	/** When the settings last went out: typed in, or the latest resume that carried them. Only a
	 *  turn after this can show whether they took. Null while nothing went out. */
	appliedAt: string | null;
	/** The resume that carries this switch's settings, the latest one. */
	wakeId: string | null;
	/** When the user gave the switch up; null unless `abandoned`. */
	abandonedAt?: string | null;
	/** The HCOM name of the client a relaunch started; null until one did. */
	relaunchedName?: string | null;
	/** When the switch last went to `resuming`. */
	resumingAt?: string | null;
	agyFinishedAt?: string;
}

/** What `POST /api/model` takes. Both null on a switch that is open continues it as it is. */
export interface SwitchRequest extends ModelChoice {
	controllerId: string;
}

/** What `POST /api/model` answers. */
export type SwitchRecovery =
	| { state: 'missing' }
	| { state: 'pending'; operationId: string }
	| { state: 'finished'; answer: SwitchResponse; time: string; requestIds?: string[] };

export const AGY_ALREADY_SET_TEXT = '已是這個設定';

export interface SwitchResponse {
	operationId?: string;
	alreadySet?: ModelChoice;
	ok: boolean;
	reason: string | null;
	entry: SwitchView | null;
	/** The open resume attempt the user may give up, when it is what stopped this switch. */
	abandon: string | null;
	logError: string | null;
}

export const NOT_RUNNING_REASON = '主控目前沒有在跑，請在喚醒時一起選';
export const BUSY_REASON = '主控正在工作或狀態不明，等這回合結束再改';
export const OWN_PANE_REASON =
	'hcom 記的主控窗格就是看板自己所在的 Herdr 窗格，停止會關掉看板的窗格，沒有切換；請到 Herdr 查看主控實際在哪個分頁';
export const FIXED_MODEL_REASON = '這個 Codex 主控啟動時指定了模型，接回後無法換模型，只能改思考強度';
export const LOCK_UNKNOWN_TEXT = '無法確認這個主控能否換模型';
export const NOT_OFFERED_REASON = '這個模型或思考強度不在這個 client 的選項裡，沒有送出';
export const SWITCH_UNSETTLED_REASON = '這個主控有一次模型切換還沒確認已停止，請先按指令列模型標籤旁的 ⚠，再按「繼續切換」，沒有送出';
export const WAKE_RUNNING_CHOICE_REASON = '主控還在跑，模型與思考強度請直接在指令列的模型標籤上切換，沒有送出';

export const SWITCH_STATE_TEXT: Record<SwitchState, string> = {
	sent: '已送出切換',
	failed: '切換沒有送出',
	refused: '沒有切換',
	stopping: '正在停止主控，結果不明',
	'agy-disconnecting': '暫停通訊結果不明',
	'agy-disconnected': '通訊已暫停，尚未確認原程序結束',
	'agy-arrived': '新程序已出現，尚未確認設定',
	'stop-failed': '停止失敗，沒有接回',
	'stop-unknown': '停止結果不明，沒有接回',
	stopped: '已停止，尚未接回',
	resuming: '已停止並接回，等主控出現',
	'resume-failed': '接回失敗，主控目前沒有在跑',
	done: '已接回',
	abandoned: '已放棄這次切換'
};

/** The same for an agent of the Herdr 分頁. */
export const AGENT_SWITCH_STATE_TEXT: Record<SwitchState, string> = {
	...SWITCH_STATE_TEXT,
	stopping: '正在停止 Agent，結果不明',
	resuming: '已停止並接回，等 Agent 出現',
	'resume-failed': '接回失敗，Agent 目前沒有在跑'
};

export function switchStateText({ route, state }: Pick<SentSwitch, 'route' | 'state'>, forAgent = false): string {
	if (route === 'in-place') {
		if (state === 'sent') return '待確認';
		if (state === 'done') return '已套用';
	}
	return (forAgent ? AGENT_SWITCH_STATE_TEXT : SWITCH_STATE_TEXT)[state];
}

export const AGENT_BUSY_REASON = 'Agent 正在工作或狀態不明，要等它這一回合做完才能切換';
export const AGENT_NOT_RUNNING_REASON = 'hcom 的 Agent 清單裡沒有這個 Agent，沒有切換';
export const AGENT_FIXED_MODEL_REASON =
	'這個 Codex Agent 啟動時指定了模型（--model、-m 或 --oss），接回後無法換模型，只能改思考強度';
export const AGENT_NOT_LINKED_SWITCH_REASON = '這個 Agent 沒有接 HCOM，看板只能替有接 HCOM 的 Agent 切換模型與思考強度';
export const AGENT_PAUSED_SWITCH_REASON = '這個 Agent 暫停通訊中，先按「恢復通訊」接回 HCOM 才能切換模型與思考強度';
export const AGENT_NO_HOOKS_SWITCH_REASON = '這個 Agent 沒有經 hcom 啟動，先按「重新啟動並接回 HCOM」才能切換模型與思考強度';
export const AGENT_HCOM_UNKNOWN_SWITCH_REASON =
	'HCOM 連線無法確認：hcom 的清單讀不到，不知道這個 Agent 有沒有接 HCOM，沒有切換；讀到清單後就能切換。';
export const AGENT_SWITCH_OWN_PANE_REASON = '這個 Agent 所在的 Herdr 窗格就是看板自己所在的窗格，停止會連看板一起關掉，沒有切換。';
/** Why an agent with a switch left unfinished takes nothing else; the reason a refusal gives adds that nothing ran. */
export const SWITCHING_TEXT = '切換中…';
export function restartActivityText(activity: RestartActivity | undefined): string | null {
	return activity === 'switch' ? SWITCHING_TEXT : activity === 'relink' ? '重新啟動中…' : null;
}

export const AGENT_SWITCH_UNFINISHED_TEXT = '這個 Agent 的模型切換未完成，處理完之前只能繼續切換或放棄切換';
export const AGENT_SWITCH_UNFINISHED_REASON = `${AGENT_SWITCH_UNFINISHED_TEXT}，沒有執行。`;
export const AGENT_NO_OPEN_SWITCH_REASON = '這個 Agent 沒有未完成的切換，不用放棄。';

/** What a switch from the Herdr 分頁 does, asked before it is sent. */
export const agentSwitchConfirmText = (choice: ModelChoice) =>
	`切換為${choiceText(choice)}？看板會停止這個 Agent，再以新設定在新分頁接回同一段對話，原分頁會關掉。還沒有對話的 Agent 沒有可接回的內容，會改用新設定重新啟動（HCOM 名稱會換新）。`;

export const AGENT_CONTINUE_CONFIRM_TEXT = '繼續這次切換？看板會先查證它停到哪裡，需要時再停止或接回這個 Agent。';
export const AGENT_ABANDON_CONFIRM_TEXT =
	'放棄這次切換？看板之後不會再停止或接回它，也不會執行任何指令；它若已不在 Herdr 的清單上，就會從清單消失。';

export const settingsText = (settings: Partial<ModelChoice> | null | undefined) =>
	`${settings?.model ?? '模型不明'}・${settings?.effort ?? '思考強度不明'}`;

/** A choice as a switch shows it: what it changes, and that the rest is kept. */
export const choiceText = (choice: ModelChoice) =>
	choice.permission
		? `權限 ${isCodexMode(choice.permission) ? CODEX_MODE_LABEL[choice.permission] : CLAUDE_MODE_LABEL[choice.permission]}`
		: `模型 ${choice.model ?? '保持目前'}・思考強度 ${choice.effort ?? '保持目前'}`;

/** Settings sent: what was chosen, and the effort carried with a new model, not chosen (none
 *  when it carries none). */
export type Applied = { time: string; to: ModelChoice; carriedEffort?: string | null; native?: true; verified?: boolean };

/** The latest settings sent to the controller: a switch typed in or resumed, or a wake that
 *  resumed with a choice. Entries come newest first. */
export function lastApplied(entries: readonly SentEntry[]): Applied | null {
	for (const entry of entries) {
		if (entry.kind === 'wake' && entry.nativeSettings && (entry.outcome === 'started' || entry.closed === 'succeeded'))
			return { time: entry.nativeSettings.time, to: entry.nativeSettings.pair, native: true };
		if (entry.kind === 'switch' && entry.route === 'in-place' && (entry.state === 'sent' || entry.state === 'done')) {
			return { time: entry.nativeAt ?? entry.appliedAt ?? entry.time, to: entry.nativePair ?? entry.to,
				native: true, verified: entry.state === 'done' };
		}
		if (entry.kind === 'switch' && (entry.state === 'sent' || entry.state === 'resuming' || entry.state === 'done')) {
			return { time: entry.appliedAt ?? entry.time, to: entry.to, carriedEffort: entry.carriedEffort };
		}
		if (
			entry.kind === 'wake' &&
			!entry.switchId &&
			entry.route === 'resume' &&
			(entry.outcome === 'started' || entry.outcome === 'pending') &&
			chose(entry.choice)
		) {
			return { time: entry.time, to: entry.choice, carriedEffort: entry.carriedEffort };
		}
	}
	return null;
}

/**
 * What the record says about the latest settings sent: `waiting` until a turn started after them;
 * then `took` when every chosen value is what that turn used, or `missed` with what it used.
 */
export function switchCheck(applied: Applied | null, current: CurrentSettings | null): 'waiting' | 'took' | 'missed' | null {
	if (!applied) return null;
	if (!current?.time || Date.parse(current.time) <= Date.parse(applied.time)) return applied.verified ? 'took' : 'waiting';
	const { model, effort } = applied.to;
	return (model === null || model === current.model) && (effort === null || effort === current.effort) ? 'took' : 'missed';
}

export const SWITCH_WAITING_TEXT = '已送出，待確認';

/**
 * The settings to show as the controller's: the latest turn's, except while the latest settings
 * sent wait for a turn after them (the switch took the client down and back up, but the record
 * still ends with the turn before). Then what was sent, with `waiting`: the effort carried with it
 * when it was not chosen, the rest from that turn.
 */
export function shownSettings(
	applied: Applied | null,
	current: CurrentSettings | null | undefined
): { settings: CurrentSettings | null | undefined; waiting: boolean } {
	const check = switchCheck(applied, current ?? null);
	const nativeVerified = applied?.native && applied.verified && (!current?.time || Date.parse(current.time) <= Date.parse(applied.time));
	if (!applied || (check !== 'waiting' && !nativeVerified)) return { settings: current, waiting: false };
	const effort = applied.to.effort ?? applied.carriedEffort ?? current?.effort ?? null;
	return {
		settings: { model: applied.to.model ?? current?.model ?? null, effort, time: current?.time ?? null },
		waiting: check === 'waiting'
	};
}
export const SWITCH_MISSED_TEXT = '切換沒有生效';

/** The lists as `LAT_BOARD_MODEL_OPTIONS` gives them: a JSON object with `claude` and `codex`
 *  entries, each of which may give `models` and `efforts`; what it leaves out stays built in. */
export function parseModelOptions(text: string | undefined): ModelOptions {
	if (!text) return DEFAULT_MODEL_OPTIONS;
	const parsed: unknown = JSON.parse(text);
	const fail = () => {
		throw new Error('LAT_BOARD_MODEL_OPTIONS must be a JSON object like {"claude": {"models": [...], "efforts": [...]}}');
	};
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) fail();
	const given = parsed as Record<string, unknown>;
	const result = structuredClone(DEFAULT_MODEL_OPTIONS);
	for (const client of Object.keys(given)) {
		if (client !== 'claude' && client !== 'codex' && client !== 'agy') fail();
		const lists = given[client] as Record<string, unknown>;
		if (typeof lists !== 'object' || lists === null || Array.isArray(lists)) fail();
		for (const key of Object.keys(lists)) {
			const list = lists[key];
			if ((key !== 'models' && key !== 'efforts') || !Array.isArray(list) || list.some((value) => typeof value !== 'string' || !value)) fail();
			result[client as LaunchClient][key as keyof ClientOptions] = list as string[];
		}
	}
	return result;
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** A model as a short name, as Claude Code's status line shows it: `claude-opus-5-5` as
 *  `Opus 5.5`, `gpt-6.1-sol` as `GPT-6.1 Sol`. A date or `[…]` suffix is dropped; an id of
 *  another shape stays as it is. */
export function modelShort(id: string): string {
	const bare = id.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
	const claude = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(bare);
	if (claude) return `${capital(claude[1])} ${claude[2].replaceAll('-', '.')}`;
	const gpt = /^gpt-(\d+(?:\.\d+)*)((?:-[a-z]+)*)$/.exec(bare);
	if (gpt) return [`GPT-${gpt[1]}`, ...gpt[2].split('-').filter(Boolean).map(capital)].join(' ');
	return id;
}

const EFFORT_SHORT: Record<string, string> = { low: 'L', medium: 'M', high: 'H', xhigh: 'XH', max: 'MX' };

/** An effort as one or two letters: `high` as `H`, `xhigh` as `XH`. Another level takes its first
 *  letter, or its first two when that letter is taken (`minimal` as `Mi`). */
export function effortShort(level: string): string {
	if (EFFORT_SHORT[level]) return EFFORT_SHORT[level];
	const letter = level.charAt(0).toUpperCase();
	return Object.values(EFFORT_SHORT).some((short) => short.startsWith(letter)) ? capital(level.slice(0, 2)) : letter;
}

/** What a client started without a model or effort argument uses, as its settings files give it;
 *  null where they give none, or could not be read. */
export interface ClientDefaults {
	model: string | null;
	effort: string | null;
	/** Claude only: the effort `modelSettings` gives a model, by model ID; it beats `effort` for that model. */
	modelEfforts: Record<string, string>;
}

/** What `GET /api/launches/defaults` answers for a folder. */
export type LaunchDefaults = Record<LaunchClient, ClientDefaults>;

export const DEFAULT_UNREADABLE_TEXT = '讀不到 client 設定，交給 client 內建預設';

/** The effort a client uses by default with this model (its own default model when null). */
export function defaultEffort(defaults: ClientDefaults, model: string | null): string | null {
	const used = model ?? defaults.model;
	return (used !== null && defaults.modelEfforts[used]) || defaults.effort;
}

/**
 * Whether the command line reads the latest settings again with new board data, for a controller
 * whose conversation is not open: while a switch waits for its next turn, and while no turn has
 * been read yet, since a new controller is first read before its first turn starts.
 */
export const readsCurrentAgain = (current: CurrentSettings | null | undefined, waiting: boolean) => waiting || current === null;
