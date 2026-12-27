// The 自動化 tab's tasks on the server: one JSON file per task in the board state directory's
// `automation` folder, written whole and atomically; one record file per task that only ever grows
// (a line when a run starts and one when it ends); the output a command printed, cut to its end.
// A command task's run is a child process in the task's folder. The scheduler checks every minute, in
// Asia/Taipei: it starts the day's one automatic try, stops runs past their limit and records the
// periods whose window passed with no run (missed), and tells `notify` so red cards and pushes can
// follow. An agent task's run opens an agent through `agents` and is watched to its end there
// (`automation-agent.ts`); one still open when the board starts again is watched on. While its agent
// waits on a question (ASK:, 等你回覆) the run stays running: the question and its answer go into
// the run's record, `notify` hears of both for the yellow card and its push, and the answer the user
// writes on the board is sent to the agent here (`reply`).
import { ensureStateDir, withLock, writeAtomic, writeJson } from './state-file.ts';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { isLaunchClient } from '../board/launch.ts';
import {
	AGENT_EFFORTS,
	AGY_AUTOMATION_EFFORTS,
	defaultReviewClient,
	type ReviewModels,
	FIX_LIMIT_MINUTES,
	MAX_EVERY_DAYS,
	MAX_RUN_LIMIT,
	accountedRuns,
	chargeForStart,
	dueToday,
	endedWindows,
	exhausted,
	hasEligibleTime,
	ASK_SOURCE,
	isCompleted,
	isOpen,
	nextAutoAt,
	openAsk,
	openMissed,
	parseDate,
	periodOf,
	pastLimit,
	precheckDue,
	succeeded,
	taskState,
	TIME_ZONE,
	type AgentSpec,
	type AutomationRun,
	type AutomationSchedule,
	type AutomationSnapshot,
	type AutomationTask,
	type AutomationTaskInput,
	type BrokenTask,
	type CheckResult,
	type CommandSpec,
	type FixedCheck,
	type MissedPeriod,
	type RunAsk,
	type RunFix,
	type RunReview,
	type RunTrigger,
	dateOf,
	grantHours,
	type TaskSource,
	type TaskState,
	type TaskUnattended,
	type Weekday
} from '../board/automation.ts';
import { ACTING_VIA_TEXT, type ActingVia } from '../board/answers.ts';
import { actingVia } from './acting.ts';
import type { Approval } from '../board/task-proposals.ts';
import { SCOPE_KEYS, type UnattendedScope } from '../board/unattended.ts';
import {
	CONTROLLER_CONTINUE,
	controllerGoesOn,
	controllerMessage,
	cutReason,
	decideQuestion,
	firstMessage,
	quotaUnknown,
	reportNote,
	GONE_AT_RESTART,
	runTag,
	verdictOf,
	watchAgent,
	type AgentEnd,
	type AgentHost,
	type Cut
} from './automation-agent.ts';
import { appendSent, readLines, type AutomationTaskSave } from './sent-log.ts';
import { createFolderTrust, type TrustFiles } from './folder-trust.ts';
import { FIX_CONTINUE_MESSAGE, fixMessage, judgeReview, REVIEW_CONTINUE_MESSAGE, reviewBrief, reviewMessage, reviewTag } from './automation-review.ts';
import { closingOf, deadlineOf, EVENT_STATE_TEXT, EVENT_UNCHANGEABLE, eventState, latestHandoff, type EventEnd, type EventOccurrence, type EventTaskState, type EventTaskView, type EventWait, type EventAway, type RunHandoff } from '../board/event-tasks.ts';
import type { EventWaiting } from '../board/types.ts';
import { clearPause, EVENT_TASK_REASON, isConnected, isEventWait, readPauses, writePause } from './paused.ts';
import { checkEvent, handoffNote, lookAt, resumeNote, startWait, taipeiText } from './event-tasks.ts';
import { log } from './log.ts';
import { findRecorded, type RecordedSession } from '../board/run-sessions.ts';

/** How much of a command's output is kept: its last part, which says how it ended. */
export const OUTPUT_KEEP_CHARS = 32_000;
/** How many runs each task sends to the pages, newest first. */
const RUNS_SHOWN = 20;
/** How much of the reply of an agent sent back to fix its run is kept in the record. */
const FIX_REPLY_KEEP_CHARS = 20_000;
/** A command's process group gets this long to end after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5_000;

/** Field name → what is wrong with it, worded for the form. */
export type FieldErrors = Record<string, string>;

/** Who saved a task: a signed-in device, or the Morari pass acting for the user (ADR 0017). */
export type SavedBy =
	| {
			deviceId: string;
			/** Set when it was asked for by voice (#1121). */
			via?: ActingVia;
			/** A task made from an approved 任務提案: the proposal, beside the device that approved it. */
			proposalId?: string;
	  }
	| { deviceId?: undefined; via: ActingVia };

/** Who a request that saves a task is: its device, with what it came through, or the pass, which has none. */
export const savedByRequest = (locals: App.Locals): SavedBy | undefined =>
	locals.viaPass ? { via: 'morari' } : locals.device ? { deviceId: locals.device.id, ...(locals.via ? { via: locals.via } : {}) } : undefined;

/** `folderUntrusted`: an agent task whose client has not trusted its folder (#703); saved all the same. */
export type Saved = { ok: true; task: AutomationTask; folderUntrusted?: true } | { ok: false; status: number; errors: FieldErrors };
/** A save's answer: the task, with `folderUntrusted: true` beside its fields when the form should warn. */
export const savedBody = (saved: Extract<Saved, { ok: true }>) => (saved.folderUntrusted ? { ...saved.task, folderUntrusted: true } : saved.task);
export type Started = { ok: true; run: AutomationRun } | { ok: false; status: number; message: string };

/** What red cards and pushes are made from: a run that ended, or the periods one check found missed
 *  for one task (all of them in one event, however many). */
export type AutomationEvent =
	| { type: 'run-ended'; task: AutomationTask; run: AutomationRun }
	/** The run's agent asked the user its `index`th question (in `run.asks`) and waits. */
	| { type: 'asked'; task: AutomationTask; run: AutomationRun; index: number }
	/** The question the run's agent waited on was answered: it goes on. */
	| { type: 'answered'; task: AutomationTask; run: AutomationRun }
	| { type: 'missed'; task: AutomationTask; periods: MissedPeriod[] }
	/** An event task's push (#763): a timeout handoff began, a handoff failed or its outcome is not
	 *  known after a restart, or the task expired while paused. No red card. */
	| { type: 'event-notice'; task: AutomationTask; notice: EventNotice; run?: AutomationRun; controller?: string };

/** `controller-waiting` (#764): a 接回原主控 task ended or was deleted with its controller still
 *  away; `expired-paused` names the controller too when it was. */
export type EventNotice = 'deadline' | 'handoff-failed' | 'handoff-unknown' | 'expired-paused' | 'controller-waiting';
/** An event task's push sentence. */
export const EVENT_NOTICE_TEXT: Record<EventNotice, string> = {
	deadline: '等到期限，事件沒有發生；看板照樣接手',
	'handoff-failed': '接手失敗，請到任務頁按重試接手',
	'handoff-unknown': '接手結果不明，請先確認對話是否收到訊息，再重試',
	'expired-paused': '已到期（暫停中），沒有接手',
	'controller-waiting': '事件任務已結束'
};

/** The words a controller still away adds: the user decides whether to resume it or end its round. */
export const controllerWaitingText = (name: string) => `主控 ${name} 仍在等待，事件任務已結束`;

/** An event task's push sentence, with the away controller when there was one. */
export function eventNoticeText(notice: EventNotice, controller?: string): string {
	if (!controller) return EVENT_NOTICE_TEXT[notice];
	return notice === 'controller-waiting' ? controllerWaitingText(controller) : `${EVENT_NOTICE_TEXT[notice]}；${controllerWaitingText(controller)}`;
}

export interface Automation {
	snapshot(): AutomationSnapshot;
	/** `by`: the signed-in device that sent the form, written to the action log with the task's
	 *  unattended grant; an unattended task's runs start only from such a save.
	 *  `models`: what a checker sent without a model gets. */
	create(input: unknown, by?: SavedBy, models?: ReviewModels): Saved;
	update(id: string, input: unknown, by?: SavedBy, models?: ReviewModels): Saved;
	/** The task of an approved 任務提案 (#760), under the ID the approval fixed, made from the saved
	 *  approval alone through the 新增任務 checks, its save logged as by the approving device. An
	 *  agent task's brief becomes the board's own copy of the approved text. A task already under
	 *  that ID is left as it is (`existed`). A failed check is a 400; a file that could not be
	 *  written, a 500, which a later try may get past. */
	createApproved(approval: Approval): { ok: true; task: AutomationTask; existed: boolean } | { ok: false; status: number; errors: FieldErrors };
	setPaused(id: string, paused: boolean): AutomationTask | null;
	/** 立即執行: refused while the same task runs. Resolves once the run has started, not ended.
	 *  An event task has 立即觸發 instead. */
	runNow(id: string): Started;
	/** 立即觸發: an event task waiting for its event hands over now, as on the event, recorded as
	 *  使用者手動觸發. Refused in any other state. */
	triggerNow(id: string): Started;
	/** 重試接手: the event task's last handoff, 接手失敗 or 接手結果不明, tried again with the same
	 *  event, as a new attempt. Refused while a handoff or its run is going. */
	retryHandoff(id: string): Started;
	/** 送出回覆: the answer to the question the task's run waits on, sent to its agent as a message
	 *  from the user and kept in the run's record. Refused when nothing waits or it cannot be sent. */
	reply(id: string, text: unknown): Promise<Started>;
	/** 停止這次: ends the task's running run, recorded as stopped; false when none runs. */
	stop(id: string): boolean | null;
	/** 沿用原紀錄: this period counts as done, standing for the project's own done marker. Only the
	 *  API offers it, never a button. */
	carry(id: string, marker: unknown): Started;
	/** 這期就算了: the task's open missed periods are no longer shown; the number dismissed. */
	dismissMissed(id: string): number | null;
	/** 刪除任務: the task and everything kept for it (runs, missed periods, outputs, checker briefs).
	 *  Refused while a run of it is unfinished (running, waiting on an answer, being checked). */
	remove(id: string): { ok: true } | { ok: false; status: number; message: string };
	/** 為事件任務暫停並關閉自己 (#764): the verified controller that proposed this 接回原主控 task goes
	 *  away until its event: its away file and 事件等待 record are written (again, when it is away
	 *  already: `existed`). `where.close` closes its client `closeAfterMs` later, unless by then it is
	 *  no longer away or its event is already being handed to it; a delivery waits for that close. */
	away(controller: AwayController, taskId: unknown, where: AwayPlace): Away;
	/** The controllers with a 事件等待 record now, by session: the task each waits for, whether its
	 *  client is closed already, or still. */
	aways(): Map<string, EventWaiting>;
	/** The kept output of one run; null when there is none. */
	output(taskId: string, runId: string): string | null;
	/** One run as its record says now, from all the task's runs, not only the latest the pages get
	 *  (#857); null when the task or run is unknown. */
	run(taskId: string, runId: string): AutomationRun | null;
	/** The run conversation recorded under this session ID (a task agent's, a fix round's or a
	 *  checker's) in any task's runs (#857); null for any other ID. */
	recorded(sessionId: string): RecordedSession | null;
	/** Resolves once every run started so far has ended (tests and closing). */
	idle(): Promise<void>;
	close(): void;
}

/** The controller asking to go away, as the task-proposal acceptor verified it. */
export interface AwayController {
	name: string;
	client: string;
	role: string;
	sessionId: string | null;
	pid: number;
	startTime: number;
}

/** Where the controller ran when it went away, and how to close it. */
export interface AwayPlace {
	pane: string | null;
	workspace: string | null;
	closeAfterMs: number;
	close(away: EventAway, beforeDispatch?: () => boolean): Promise<void>;
}

export type Away =
	| { ok: true; task: AutomationTask; away: EventAway; existed: boolean }
	| { ok: false; status: number; error: 'not-found' | 'not-yours' | 'not-resume' | 'ended' | 'busy' | 'other-wait' | 'no-place' | 'board'; message: string };

const ID = /^[a-z0-9-]{1,64}$/;
const newId = () => randomBytes(5).toString('hex');

export { writeAtomic, writeFirst } from './state-file.ts';

/** `~` and `~/…` are the board user's home; anything else is taken as typed. */
export function expandHome(path: string, home = homedir()): string {
	if (path === '~') return home;
	return path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

export const isDirectory = (path: string) => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};
const isFile = (path: string) => {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const integer = (value: unknown) => {
	const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
	return Number.isInteger(number) ? number : NaN;
};

/** An agent task's unattended grant as the form sent it: absent or null is none. A list's lines
 *  may come as one text, as the form's box holds them. */
function taskUnattended(given: unknown, errors: FieldErrors): TaskUnattended | undefined {
	if (given === undefined || given === null) return undefined;
	const body = (typeof given === 'object' ? given : {}) as Record<string, any>;
	const goal = text(body.goal);
	if (!goal) errors.unattendedGoal = '請填這一輪的目標';
	const done = (Array.isArray(body.done) ? body.done : String(body.done ?? '').split('\n')).map(text).filter(Boolean);
	if (!done.length) errors.unattendedDone = '做完條件至少寫一條';
	const scopeGiven = body.scope && typeof body.scope === 'object' ? body.scope : {};
	const scope = Object.fromEntries(SCOPE_KEYS.map((key) => [key, scopeGiven[key] === true])) as UnattendedScope;
	return { goal, done, scope };
}

/** How a task's fields are checked beyond the form's rules: `paths` checks folders and briefs
 *  exist; an event task's `submit` and `approve` are its proposal arriving and its approval
 *  (`checkEvent`). */
export interface CheckMode {
	paths?: boolean;
	submit?: { at: number; procDir: string };
	approve?: { at: number };
	/** What a checker without a model gets; not needed for a task saved before, which has one. */
	reviewModels?: ReviewModels;
}

/** Check a form's fields; the task as it will be saved, or every field that is wrong. */
export function validateTask(input: unknown, home = homedir(), mode: CheckMode = {}): { task: AutomationTaskInput } | { errors: FieldErrors } {
	const { paths = true } = mode;
	const body = (input && typeof input === 'object' ? input : {}) as Record<string, any>;
	if (body.trigger === 'event') {
		if (body.maxRuns !== undefined) return { errors: { maxRuns: '最大次數只適用於週期任務' } };
		return validateEventTask(body, home, mode);
	}
	if (body.trigger !== undefined) return { errors: { trigger: '觸發方式要是週期（不填）或 event' } };
	const errors: FieldErrors = {};

	const name = text(body.name);
	if (!name) errors.name = '請填名稱';
	else if (name.length > 80) errors.name = '名稱最多 80 個字';

	let schedule: AutomationSchedule = { type: 'daily' };
	const given = body.schedule ?? {};
	if (given.type === 'hourly') {
		const minute = integer(given.minute);
		if (!(minute >= 0 && minute <= 59)) errors.minute = '分鐘請填 0 到 59 的整數';
		schedule = { type: 'hourly', minute };
	} else if (given.type === 'monthly') {
		const fromDay = integer(given.fromDay);
		const toDay = integer(given.toDay);
		if (!(fromDay >= 1 && fromDay <= 31) || !(toDay >= 1 && toDay <= 31)) errors.days = '日期要填 1 到 31';
		else if (fromDay > toDay) errors.days = '開始日不能晚於結束日';
		schedule = { type: 'monthly', fromDay, toDay };
	} else if (given.type === 'weekly') {
		const fromWeekday = integer(given.fromWeekday);
		const toWeekday = integer(given.toWeekday);
		if (!(fromWeekday >= 1 && fromWeekday <= 7) || !(toWeekday >= 1 && toWeekday <= 7)) errors.weekdays = '請選星期一到星期日';
		else if (fromWeekday > toWeekday) errors.weekdays = '一週從星期一算到星期日，開始的星期不能晚於結束的星期';
		schedule = { type: 'weekly', fromWeekday: fromWeekday as Weekday, toWeekday: toWeekday as Weekday };
	} else if (given.type === 'daily') {
		// Every N days (#692): N = 1 is saved as a plain daily schedule, as every task before it was.
		const everyDays = given.everyDays === undefined ? 1 : integer(given.everyDays);
		if (!(everyDays >= 1 && everyDays <= MAX_EVERY_DAYS)) errors.everyDays = `天數要填 1 到 ${MAX_EVERY_DAYS} 的整數`;
		else if (everyDays > 1) {
			const startDate = text(given.startDate);
			if (!startDate) errors.startDate = '請填從哪天起算';
			else if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) errors.startDate = '起算日請寫成 YYYY-MM-DD，例如 2026-11-22';
			else if (parseDate(startDate) === null) errors.startDate = `沒有這一天：${startDate}`;
			schedule = { type: 'daily', everyDays, startDate };
		}
	} else errors.schedule = '請選每月、每週、每 N 天或每小時';

	let timeText: string | undefined;
	if (schedule.type === 'hourly') {
		if (Object.hasOwn(body, 'time')) errors.time = '每小時排程只填第幾分鐘';
	} else {
		const time = /^(\d{1,2}):(\d{2})$/.exec(text(body.time));
		if (!time || Number(time[1]) > 23 || Number(time[2]) > 59) errors.time = '時間請寫成 00:00 到 23:59，例如 09:30';
		else timeText = `${time[1].padStart(2, '0')}:${time[2]}`;
	}

	const maxRuns = body.maxRuns as number | undefined;
	if (maxRuns !== undefined && (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > MAX_RUN_LIMIT)) {
		errors.maxRuns = `最大次數請填 1 到 ${MAX_RUN_LIMIT} 的整數`;
	}

	const limitMinutes = integer(body.limitMinutes);
	if (!(limitMinutes >= 1 && limitMinutes <= 1440)) errors.limitMinutes = '上限請填 1 到 1440 分鐘';

	const folderOf = (value: unknown, key: string) => {
		const folder = text(value);
		const full = expandHome(folder, home);
		if (!folder) errors[key] = '請填工作資料夾';
		else if (!isAbsolute(full)) errors[key] = '請填完整路徑，以 / 或 ~ 開頭';
		else if (paths && !isDirectory(full)) errors[key] = `找不到這個資料夾：${folder}`;
		return { folder, full };
	};

	let command: CommandSpec | undefined;
	let agent: AgentSpec | undefined;
	if (body.kind === 'command') {
		const given = body.command ?? {};
		const line = text(given.command);
		if (!line) errors.command = '請填要跑的指令';
		const { folder } = folderOf(given.folder, 'folder');
		const checks: FixedCheck[] = [];
		for (const check of Array.isArray(given.checks) ? given.checks : []) {
			if (check?.type === 'file' && text(check.path)) checks.push({ type: 'file', path: text(check.path) });
			else if (check?.type === 'output' && text(check.text)) checks.push({ type: 'output', text: text(check.text) });
			else errors.checks = '固定檢查要填檔案路徑或要找的字';
		}
		command = { command: line, folder, checks };
	} else if (body.kind === 'agent') {
		const given = body.agent ?? {};
		const client = given.client;
		if (!isLaunchClient(client)) errors.client = '請選 Claude、Codex 或 Antigravity';
		const model = text(given.model);
		if (client !== 'agy' && !model) errors.model = '請填模型';
		const effort = client === 'agy' ? given.effort ?? null : given.effort;
		if (!taskEffortAllowed(client, effort)) errors.effort = '請選強度';
		const { folder, full } = folderOf(given.folder, 'folder');
		const brief = text(given.brief);
		if (!brief) errors.brief = '請填任務說明檔';
		else if (paths && !errors.folder && !isFile(resolve(full, expandHome(brief, home)))) errors.brief = `資料夾裡找不到這個檔案：${brief}`;
		const unattended = taskUnattended(given.unattended, errors);
		if (given.report !== undefined && given.report !== 'oral' && given.report !== 'demo') errors.report = '請選回報方式';
		agent = { client, model, effort, folder, brief, ...(unattended ? { unattended } : {}), ...(given.report === 'demo' ? { report: 'demo' as const } : {}) };
	} else errors.kind = '請選這個任務是指令還是 Agent';

	const reviewGiven = body.review ?? {};
	const checklist = (Array.isArray(reviewGiven.checklist) ? reviewGiven.checklist : String(reviewGiven.checklist ?? '').split('\n'))
		.map(text)
		.filter(Boolean);
	// The checker's settings are checked only while it is on; off, anything unusable falls back to the defaults.
	const enabled = reviewGiven.enabled === true;
	const fallbackClient = defaultReviewClient(body.kind, agent?.client);
	const givenClient = reviewGiven.client ?? fallbackClient;
	const clientOk = isLaunchClient(givenClient);
	if (enabled && !clientOk) errors.reviewClient = '請選檢查用 Claude、Codex 或 Antigravity';
	const reviewClient: AgentSpec['client'] = clientOk ? givenClient : fallbackClient;
	const defaults = mode.reviewModels;
	const known = reviewClient !== 'agy' && defaults && !('failure' in defaults) ? defaults[reviewClient] : '';
	let reviewModel = reviewGiven.model === undefined ? known : text(reviewGiven.model);
	if (reviewClient !== 'agy' && !reviewModel) {
		if (enabled) errors.reviewModel = reviewGiven.model === undefined && defaults && 'failure' in defaults ? `${defaults.failure}。請填檢查用的模型` : '請填檢查用的模型';
		else reviewModel = known;
	}
	let reviewEffort = reviewGiven.effort ?? (reviewClient === 'agy' ? null : 'medium');
	if (!taskEffortAllowed(reviewClient, reviewEffort)) {
		if (enabled) errors.reviewEffort = '請選檢查的強度';
		else reviewEffort = reviewClient === 'agy' ? null : 'medium';
	}
	const review = { enabled, checklist, client: reviewClient, model: reviewModel, effort: reviewEffort };
	if (review.enabled && checklist.length === 0) errors.checklist = '請 Agent 檢查時，驗收清單至少寫一條';

	if (Object.keys(errors).length) return { errors };
	return {
		task: { name, schedule, ...(timeText === undefined ? {} : { time: timeText }), ...(maxRuns === undefined ? {} : { maxRuns }), limitMinutes, kind: body.kind, ...(command ? { command } : { agent }), review }
	};
}

function taskEffortAllowed(client: unknown, effort: unknown): boolean {
	return (client === 'agy' && effort === null) ||
		(client === 'agy' ? AGY_AUTOMATION_EFFORTS : AGENT_EFFORTS).some((level) => level === effort);
}

/** An event task's fields (#763): an agent task's name, limit and agent, which its 開新 Agent
 *  handoff runs with, beside its event settings. No schedule, no unattended grant, no checker. */
function validateEventTask(body: Record<string, any>, home: string, mode: CheckMode): { task: AutomationTaskInput } | { errors: FieldErrors } {
	const errors: FieldErrors = {};
	if (body.handoff === 'resume') return validateResumeTask(body, errors, mode);
	const { trigger: _trigger, event: _event, deadlineMinutes: _deadline, repeat: _repeat, handoff: _handoff, ...fields } = body;
	const base = validateTask({ ...fields, schedule: EVENT_SCHEDULE, time: EVENT_TIME, review: undefined }, home, { paths: mode.paths, reviewModels: mode.reviewModels });
	if ('errors' in base) Object.assign(errors, base.errors);
	if (body.kind !== 'agent') errors.kind = '事件任務由開新 Agent 接手：kind 要是 agent';
	if (body.agent?.unattended !== undefined && body.agent?.unattended !== null) errors.unattended = '事件任務開新 Agent 接手時不附無人模式授權';
	if (body.review?.enabled === true) errors.review = '事件任務開新 Agent 接手時不附跑完後的檢查';
	const event = checkEvent(body, errors, mode);
	if (Object.keys(errors).length || !event || 'errors' in base) return { errors };
	return { task: { ...base.task, trigger: 'event', event } };
}

/** A 接回原主控 event task (#764): its name and event settings only. The controller that proposed
 *  it is the one handed back to, so there is no Agent to set up, no brief and no limit. */
function validateResumeTask(body: Record<string, any>, errors: FieldErrors, mode: CheckMode): { task: AutomationTaskInput } | { errors: FieldErrors } {
	const name = text(body.name);
	if (!name) errors.name = '請填名稱';
	else if (name.length > 80) errors.name = '名稱最多 80 個字';
	if (body.kind !== undefined && body.kind !== 'agent') errors.kind = '接回原主控不用填 kind';
	if (body.command !== undefined || body.agent !== undefined) errors.agent = '接回原主控接手的是提案的主控自己，不用填 agent 或 command';
	if (body.review?.enabled === true) errors.review = '事件任務不附跑完後的檢查';
	const event = checkEvent(body, errors, mode);
	if (Object.keys(errors).length || !event) return { errors };
	const review = { enabled: false, checklist: [], client: defaultReviewClient('agent'), model: '', effort: 'medium' as const };
	return { task: { name, schedule: EVENT_SCHEDULE, time: EVENT_TIME, limitMinutes: RESUME_LIMIT_MINUTES, kind: 'agent', review, trigger: 'event', event } };
}

/** What a 接回原主控 task keeps in the limit every task has: its handoff ends at the delivery, so
 *  nothing is ever cut by it. */
const RESUME_LIMIT_MINUTES = 1440;

/** A saved event task as its proposal sent it: the event settings, kept together on the task
 *  (`event: { event, deadlineMinutes, … }`), beside the other fields again, so it is checked as
 *  one. Any other task as it is. */
export function asProposed(task: AutomationTaskInput): Record<string, unknown> {
	if (task?.trigger !== 'event' || !task.event || typeof task.event !== 'object') return task as unknown as Record<string, unknown>;
	return { ...task, ...task.event };
}

/** What an event task keeps in the schedule fields every task has: nothing schedules by them. */
const EVENT_SCHEDULE: AutomationSchedule = { type: 'daily' };
const EVENT_TIME = '00:00';

/** An event task cannot be edited (#758): deleted and proposed again instead. */
export { EVENT_UNCHANGEABLE };

/** An event task's state as the pill every task has reads it. */
const EVENT_TASK_STATE: Record<EventTaskState, TaskState> = {
	waiting: 'waiting',
	paused: 'paused',
	handing: 'running',
	running: 'running',
	failed: 'failed',
	unknown: 'failed',
	done: 'done',
	expired: 'done',
	'expired-paused': 'done'
};

/** A 接回原主控 task (#764): it hands back to the controller that proposed it. */
const resumes = (task: AutomationTask) => task.event?.handoff === 'resume';

/** When an event task's wait and deadline start: its approval. */
const waitStart = (task: AutomationTask) => {
	const approved = task.source ? Date.parse(task.source.approvedAt) : NaN;
	return Number.isNaN(approved) ? Date.parse(task.createdAt) : approved;
};

/** A task file as read back: every field as a saved task has it, or why it cannot be used. Folders
 *  and briefs that went missing since are not checked here: that is the run's settings error. */
function parseTask(raw: string, file: string, home: string): AutomationTask | string {
	let value: any;
	try {
		value = JSON.parse(raw);
	} catch (error) {
		return `不是完整的 JSON：${(error as Error).message}`;
	}
	if (!value || typeof value !== 'object') return '內容不是一個任務';
	const versioned = value.version !== undefined;
	if (versioned) {
		if (value.version !== 2 || !value.task || typeof value.task !== 'object') return '不支援這個任務檔版本';
		value = value.task;
	}
	if (value.id !== file.replace(/\.json$/, '')) return '檔名和裡面的任務編號不一致';
	for (const key of ['createdAt', 'updatedAt']) if (typeof value[key] !== 'string') return `少了 ${key}`;
	const checked = validateTask(asProposed(value), home, { paths: false });
	if ('errors' in checked) return `欄位不對：${Object.keys(checked.errors).join('、')}`;
	const { runLimit, eligibleAt, completedAt } = value;
	if (versioned !== (checked.task.maxRuns !== undefined) ||
		(versioned && (!runLimit || typeof runLimit.cycle !== 'string' || !Number.isFinite(runLimit.since) || !Number.isSafeInteger(runLimit.used) || runLimit.used < 0)) ||
		(eligibleAt !== undefined && !Number.isFinite(eligibleAt)) ||
		(completedAt !== undefined && (!versioned || !Number.isFinite(completedAt)))) return '最大次數的任務紀錄無法讀取';
	return {
		...checked.task, id: value.id, paused: value.paused === true, createdAt: value.createdAt, updatedAt: value.updatedAt,
		...(isSource(value.source) ? { source: value.source } : {}),
		...(versioned ? { runLimit } : {}),
		...(eligibleAt === undefined ? {} : { eligibleAt }),
		...(completedAt === undefined ? {} : { completedAt })
	};
}

const isSource = (value: any): value is TaskSource =>
	value?.kind === 'proposal' &&
	typeof value.proposalId === 'string' &&
	typeof value.proposer?.name === 'string' &&
	['approvedAt', 'proposedAt', 'deviceId', 'passkeyId'].every((key) => typeof value[key] === 'string') &&
	(value.brief === undefined || ['path', 'from', 'sha256'].every((key) => typeof value.brief[key] === 'string'));

/** The runs as the record says now: the lines of a run merged in order. A line that cannot be read
 *  (the end of one cut off by a crash) is left out. */
export function readRuns(file: string): AutomationRun[] {
	let raw: string;
	try {
		raw = readFileSync(file, 'utf8');
	} catch {
		return [];
	}
	const runs = new Map<string, AutomationRun>();
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as AutomationRun;
			if (typeof entry.id !== 'string') continue;
			runs.set(entry.id, { ...runs.get(entry.id), ...entry });
		} catch {
			// A torn line.
		}
	}
	return [...runs.values()].sort((a, b) => b.startedAt - a.startedAt);
}

/** A command's output as it comes: its end kept for saving, and whether each text the checks look for
 *  appeared anywhere in it, however long it grew. Bytes are decoded per stream, so a character split
 *  between two chunks is whole. */
export function outputCollector(sought: readonly string[]) {
	const overlap = Math.max(0, ...sought.map((text) => text.length - 1));
	const found = new Set<string>();
	let kept = '';
	let dropped = 0;
	let tail = '';
	const take = (text: string) => {
		if (!text) return;
		const window = tail + text;
		for (const wanted of sought) if (!found.has(wanted) && window.includes(wanted)) found.add(wanted);
		tail = overlap ? window.slice(-overlap) : '';
		kept += text;
		if (kept.length > OUTPUT_KEEP_CHARS * 2) {
			dropped += kept.length - OUTPUT_KEEP_CHARS;
			kept = kept.slice(kept.length - OUTPUT_KEEP_CHARS);
		}
	};
	const decoders = new Map<string, StringDecoder>();
	return {
		add(stream: string, chunk: Buffer) {
			if (!decoders.has(stream)) decoders.set(stream, new StringDecoder('utf8'));
			take(decoders.get(stream)!.write(chunk));
		},
		/** The end of the output, saying how much was left out before it. */
		end(extra = ''): { text: string; truncated: boolean; has: (text: string) => boolean } {
			for (const decoder of decoders.values()) take(decoder.end());
			take(extra);
			const over = kept.length - OUTPUT_KEEP_CHARS;
			const lost = dropped + Math.max(0, over);
			const text = over > 0 ? kept.slice(over) : kept;
			return { text: lost ? `（前面省略 ${lost} 字）\n${text}` : text, truncated: lost > 0, has: (wanted) => found.has(wanted) };
		}
	};
}

/** A task's missed periods as their record says now, merged by period; torn lines left out. */
export function readMissed(file: string): MissedPeriod[] {
	let raw: string;
	try {
		raw = readFileSync(file, 'utf8');
	} catch {
		return [];
	}
	const found = new Map<string, MissedPeriod>();
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as MissedPeriod;
			if (typeof entry.period === 'string') found.set(entry.period, { ...found.get(entry.period), ...entry });
		} catch {
			// A torn line.
		}
	}
	return [...found.values()].sort((a, b) => a.from - b.from);
}

/** Whether the file's last line has no line end: what a crash in the middle of an append leaves. */
function endsTorn(file: string): boolean {
	let fd: number;
	try {
		fd = openSync(file, 'r');
	} catch {
		return false;
	}
	try {
		const size = fstatSync(fd).size;
		if (size === 0) return false;
		const last = Buffer.alloc(1);
		readSync(fd, last, 0, 1, size - 1);
		return last[0] !== 0x0a;
	} finally {
		closeSync(fd);
	}
}

/** Run the fixed checks on how a command ended; `printed` says whether the output held a text. */
export function runChecks(checks: readonly FixedCheck[], folder: string, printed: (text: string) => boolean): CheckResult[] {
	return checks.map((check) => {
		if (check.type === 'file') {
			const ok = existsSync(resolve(folder, check.path));
			return { label: `檔案存在：${check.path}`, ok, ...(ok ? {} : { detail: '找不到這個檔案' }) };
		}
		const ok = printed(check.text);
		return { label: `輸出含「${check.text}」`, ok, ...(ok ? {} : { detail: '輸出裡沒有這段字' }) };
	});
}

export function createAutomation(options: {
	/** The board state directory's `automation` folder. */
	dir: string;
	now(): number;
	home?: string;
	/** How often the scheduler checks; a minute unless a test wants it faster. */
	tickMs?: number;
	/** Every change, and every turn of a state as time passes, goes to the open pages. */
	publish(snapshot: AutomationSnapshot): void;
	/** Runs that ended and periods found missed, for red cards and pushes. */
	notify?(event: AutomationEvent): void;
	/** How agent tasks' runs open, watch and close their agents; without it agent tasks do not run. */
	agents?: AgentHost;
	/** The board state folder, whose action log (`sent-log.jsonl`) gets each save of a task and
	 *  each run of an unattended one; the folder above `dir` unless given. */
	stateDir?: string;
	/** The LAT skill folder an unattended task's controller runs `lat-unattended.py` from. */
	latDir?: string;
	/** The clients' settings files an agent task's folder trust is read from, never written;
	 *  `~/.claude.json` and `~/.codex/config.toml` under `home` unless given. */
	trustFiles?: TrustFiles;
	/** Where an event task's process is looked up (`/proc` unless a test gives its own). */
	procDir?: string;
	/** The pause folder the board and LAT's stall watcher share: a 接回原主控 task's controller that
	 *  closed itself to wait has its 事件等待 record there (#764). Without it none can. */
	pausedDir?: string;
	/** The preview board's view of production's automation (#1041): `dir` is the live board's, read
	 *  again at each look, never written; no scheduler, no run, no notice. */
	readOnly?: boolean;
}): Automation {
	const { dir, now } = options;
	const stateDir = options.stateDir ?? dirname(dir);
	const home = options.home ?? homedir();
	const trustOf = createFolderTrust(options.trustFiles ?? { claude: join(home, '.claude.json'), codex: join(home, '.codex/config.toml') });
	/** Read again each time the list is built: trusting the folder later clears the warning, no restart. */
	const folderUntrusted = (task: AutomationTask): true | undefined =>
		task.agent && trustOf(task.agent.client, expandHome(task.agent.folder, home)) === 'untrusted' ? true : undefined;
	const runsDir = join(dir, 'runs');
	const outputDir = join(dir, 'output');
	/** Approved 任務提案 briefs, one per task: the text the user approved, which its runs read. */
	const approvedDir = join(dir, 'approved');
	const approvedBrief = (taskId: string) => join(approvedDir, `${taskId}.md`);
	const missedDir = join(dir, 'missed');
	/** Event tasks' waits, one file each (`EventWait`). */
	const eventsDir = join(dir, 'events');
	const waitFile = (taskId: string) => join(eventsDir, `${taskId}.json`);
	const procDir = options.procDir ?? '/proc';
	/** 接回原主控 tasks' controllers away until their event, one file each (`EventAway`). */
	const awayDir = join(dir, 'away');
	const awayFile = (taskId: string) => join(awayDir, `${taskId}.json`);
	/** The away controllers as their files say, by task: read once at the start, then kept here. */
	const awayCache = new Map<string, EventAway>();
	/** Closes of controllers that just went away, by task: a delivery waits for its task's. */
	const closings = new Map<string, Promise<void>>();
	/** When the scheduler last checked: periods that ended after it and by now are looked at for missed. */
	const checkedFile = join(dir, 'checked-at.txt');
	if (!options.readOnly) for (const folder of [runsDir, outputDir, missedDir, eventsDir, awayDir]) ensureStateDir(folder);

	const tasks = new Map<string, AutomationTask>();
	let broken: BrokenTask[] = [];
	const runs = new Map<string, AutomationRun[]>();
	const missed = new Map<string, MissedPeriod[]>();
	const waits = new Map<string, EventWait>();
	/** Runs whose answer the board is sending now: what their agent's conversation shows meanwhile is
	 *  that answer, not one typed in its terminal. */
	const replying = new Set<string>();
	/** How to stop each run going now, by run: past the limit (the scheduler) or on 停止這次. */
	const stoppers = new Map<string, (why: Cut) => void>();
	/** Children running now, by task. */
	const children = new Map<string, Promise<void>>();
	/** Tasks whose failed run's last reply is being read before a rerun (#751). */
	const prechecking = new Set<string>();
	/** Failed runs whose last reply was read and did not settle their period: their rerun is the
	 *  scheduler's next try, with its usual rules (#751). */
	const probed = new Set<string>();
	/** Their process groups: a command ends with the board, as the spec has it. */
	const groups = new Set<number>();
	const endGroups = () => {
		for (const pid of groups) {
			try {
				process.kill(-pid, 'SIGTERM');
			} catch {
				// Already gone.
			}
		}
	};
	process.once('exit', endGroups);
	let revision = Date.now();
	let closed = false;
	let lastSent = '';

	const runsFile = (taskId: string) => join(runsDir, `${taskId}.jsonl`);
	const missedFile = (taskId: string) => join(missedDir, `${taskId}.jsonl`);
	const taskFile = (taskId: string) => join(dir, `${taskId}.json`);

	function load(): void {
		broken = [];
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch (error) {
			// The live board has made no task yet: none to show.
			if (options.readOnly && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
			throw error;
		}
		for (const file of names.filter((name) => name.endsWith('.json')).sort()) {
			let raw: string;
			try {
				raw = readFileSync(join(dir, file), 'utf8');
			} catch (error) {
				broken.push({ file, error: (error as Error).message });
				continue;
			}
			const task = parseTask(raw, file, home);
			if (typeof task === 'string') broken.push({ file, error: task });
			else {
				const own = readRuns(runsFile(task.id));
				tasks.set(task.id, task);
				runs.set(task.id, own);
				if (task.runLimit) {
					const used = accountedRuns(task.runLimit, own);
					if (used !== task.runLimit.used) {
						const recovered = { ...task, runLimit: { ...task.runLimit, used } };
						if (options.readOnly) tasks.set(task.id, recovered);
						else save(recovered);
					}
				}
				missed.set(task.id, readMissed(missedFile(task.id)));
				if (task.event) waits.set(task.id, readWait(task));
			}
		}
	}

	/** An event task's wait as its file says; one missing or unreadable starts again from now, so
	 *  nothing before it counts. */
	function readWait(task: AutomationTask): EventWait {
		try {
			const wait = JSON.parse(readFileSync(waitFile(task.id), 'utf8')) as EventWait;
			if (wait?.version === 1 && typeof wait.since === 'number') return wait;
		} catch {
			// Started again below.
		}
		const fresh = startWait(task.event!.event, Math.max(now(), waitStart(task)));
		if (options.readOnly) waits.set(task.id, fresh);
		else writeWait(task.id, fresh);
		return fresh;
	}

	function writeWait(taskId: string, wait: EventWait): void {
		writeJson(waitFile(taskId), wait);
		waits.set(taskId, wait);
	}

	/** The controller away for this task, as its file says; null when there is none (or it cannot be read). */
	function loadAway(taskId: string): EventAway | null {
		try {
			const away = JSON.parse(readFileSync(awayFile(taskId), 'utf8')) as EventAway;
			if (away?.version === 1 && away.taskId === taskId && typeof away.sessionId === 'string' && typeof away.hcomName === 'string') return away;
		} catch {
			// None.
		}
		return null;
	}
	const readAway = (taskId: string): EventAway | null => awayCache.get(taskId) ?? null;

	function writeAway(away: EventAway): void {
		writeJson(awayFile(away.taskId), away);
		awayCache.set(away.taskId, away);
	}

	/** The 事件等待 record of an away controller, written whole into the shared pause folder. */
	function writeAwayPause(away: EventAway): void {
		const dir = options.pausedDir!;
		withLock(dir, () => writePause(dir, { session_id: away.sessionId, hcom_name: away.hcomName, client: away.client, pane: away.pane, paused_at: away.pausedAt, reason: EVENT_TASK_REASON, task_id: away.taskId }));
	}

	/** The controller is back or will not be: its away file and its 事件等待 record go (a record of
	 *  another kind, or another task's, is left). The away it was, or null. */
	function endAway(taskId: string, why: string): EventAway | null {
		const away = readAway(taskId);
		if (!away) return null;
		const dir = options.pausedDir;
		if (dir) withLock(dir, () => {
			const record = readPauses(dir).get(away.sessionId);
			if (isEventWait(record) && record.task_id === taskId) clearPause(dir, away.sessionId);
		});
		rmSync(awayFile(taskId), { force: true });
		awayCache.delete(taskId);
		log('INFO', 'automation', 'event_task_away_ended', { task_id: taskId, controller: away.hcomName, why });
		return away;
	}

	function record(run: AutomationRun, fields: Partial<AutomationRun> = run): AutomationRun {
		const file = runsFile(run.taskId);
		// A line cut off by a crash is left alone: the new one starts on a line of its own.
		appendFileSync(file, (endsTorn(file) ? '\n' : '') + JSON.stringify({ id: run.id, ...fields }) + '\n', { mode: 0o600 });
		const list = runs.get(run.taskId) ?? [];
		const index = list.findIndex((entry) => entry.id === run.id);
		const merged = { ...(index >= 0 ? list[index] : run), ...fields } as AutomationRun;
		if (index >= 0) list[index] = merged;
		else list.unshift(merged);
		list.sort((a, b) => b.startedAt - a.startedAt);
		runs.set(run.taskId, list);
		const task = tasks.get(run.taskId);
		if (task?.runLimit) {
			const used = accountedRuns(task.runLimit, [merged]);
			const counted = used === task.runLimit.used ? task : { ...task, runLimit: { ...task.runLimit, used } };
			const next = withCompletion(counted, now());
			if (next !== task) save(next);
		}
		return merged;
	}

	/** A missed period's line: a line per change, merged by period, as the run records are. */
	function recordMissed(taskId: string, entry: MissedPeriod): void {
		const file = missedFile(taskId);
		appendFileSync(file, (endsTorn(file) ? '\n' : '') + JSON.stringify(entry) + '\n', { mode: 0o600 });
		const list = (missed.get(taskId) ?? []).filter((other) => other.period !== entry.period);
		missed.set(taskId, [...list, entry].sort((a, b) => a.from - b.from));
	}

	/** Read only: the tasks and their records as the live board's files say now. */
	function reread(): void {
		if (!options.readOnly) return;
		for (const map of [tasks, runs, missed, waits]) map.clear();
		load();
	}

	function snapshot(): AutomationSnapshot {
		reread();
		const at = now();
		return {
			revision,
			timeZone: TIME_ZONE,
			tasks: [...tasks.values()]
				.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
				.map((task) => {
					const own = runs.get(task.id) ?? [];
					const recorded = missed.get(task.id) ?? [];
					const untrusted = folderUntrusted(task);
					const event = eventView(task, own);
					if (event) return { task, state: EVENT_TASK_STATE[event.state], nextAt: null, runs: own.slice(0, RUNS_SHOWN), missed: [], event, ...(untrusted ? { folderUntrusted: untrusted } : {}) };
					return { task, state: taskState(task, own, at, recorded, prechecking.has(task.id)), nextAt: nextAutoAt(task, own, at), runs: own.slice(0, RUNS_SHOWN), missed: openMissed(recorded, own), ...(untrusted ? { folderUntrusted: untrusted } : {}) };
				}),
			broken
		};
	}

	/** An event task's wait as the pages show it; undefined for a 週期 task. */
	function eventView(task: AutomationTask, own: AutomationRun[]): EventTaskView | undefined {
		const wait = task.event && waits.get(task.id);
		if (!wait) return undefined;
		const state = eventState(task.paused, wait, own, isOpen);
		return {
			state,
			since: wait.since,
			deadlineAt: deadlineOf(waitStart(task), task.event!),
			...(wait.readError ? { readError: wait.readError } : {}),
			...(wait.ended ? { ended: wait.ended } : {}),
			canTrigger: state === 'waiting' && !busy(task.id),
			canRetry: (state === 'failed' || state === 'unknown') && !busy(task.id)
		};
	}

	/** Tell the pages; with `changed` false only when what they show would differ. */
	function publish(changed = true): void {
		if (closed) return;
		if (changed) revision++;
		const next = snapshot();
		const shown = JSON.stringify({ ...next, revision: 0 });
		if (!changed && shown === lastSent) return;
		if (!changed) next.revision = ++revision;
		lastSent = shown;
		options.publish(next);
	}

	// A run the record says is running belongs to a board process that has ended: a command's
	// process ended with it.
	load();
	/** Agent runs the board was watching when it stopped: watched on once everything is set up. */
	const adopted: [AutomationTask, AutomationRun][] = [];
	/** Checking agents the board was watching when it stopped: watched on the same way. */
	const adoptedReviews: [AutomationTask, AutomationRun][] = [];
	/** Task agents sent back to fix a failed check when it stopped (#690): watched on the same way. */
	const adoptedFixes: [AutomationTask, AutomationRun][] = [];
	// Read only: a run left running or halfway handed over is the live board's to settle.
	for (const [taskId, list] of options.readOnly ? [] : runs) {
		const task = tasks.get(taskId);
		for (let run of list) {
			if (run.handoff?.status === 'handing' && task) {
				// Stopped halfway through a handoff: never sent again. This attempt's own delivery
				// evidence makes it 已接手; without it the outcome is not known, whatever hcom shows now.
				const evidence = run.handoff.evidence ?? (run.sessionId ? { sessionId: run.sessionId } : undefined);
				if (evidence && resumes(task)) {
					// A delivery to the controller is its whole run: ended with its evidence.
					run = record(run, { handoff: { ...run.handoff, status: 'handed', evidence, settledAt: now(), next: startWait(task.event!.event, now()) }, ...(run.status === 'running' ? { status: 'success', endedAt: now() } : {}) });
					continue;
				}
				if (evidence) run = record(run, { handoff: { ...run.handoff, status: 'handed', evidence, settledAt: now() } });
				else {
					const reason = '看板在接手途中停止，查不到這一次已送到的證據';
					const unknown = record(run, { handoff: { ...run.handoff, status: 'unknown', reason, settledAt: now() }, ...(run.status === 'running' ? { status: 'failed', endedAt: now(), reason } : {}) });
					options.notify?.({ type: 'event-notice', task, notice: 'handoff-unknown', run: unknown });
					continue;
				}
			}
			if (run.fix?.status === 'fixing' && task) {
				if (options.agents && task.agent) adoptedFixes.push([task, run]);
				else {
					const cut = record(run, { fix: { ...run.fix, status: 'failed', endedAt: now(), reason: '看板重啟中斷' } });
					options.notify?.({ type: 'run-ended', task, run: cut });
				}
				continue;
			}
			if (run.review?.status === 'checking' && task) {
				if (options.agents) adoptedReviews.push([task, run]);
				else {
					const cut = record(run, { review: { ...run.review, status: 'error', endedAt: now(), reason: '看板重啟中斷' } });
					options.notify?.({ type: 'run-ended', task, run: cut });
				}
				continue;
			}
			if (run.status !== 'running' || !task) continue;
			if (task.kind === 'agent' && options.agents && task.agent) {
				adopted.push([task, run]);
				continue;
			}
			const cut = record(run, { endedAt: now(), status: 'failed', reason: '看板重啟中斷' });
			options.notify?.({ type: 'run-ended', task, run: cut });
		}
	}
	if (!options.readOnly) {
		for (const task of tasks.values()) {
			if (!task.runLimit) continue;
			// A restart between the final record line and the task write recovers the transition time.
			const at = (runs.get(task.id) ?? []).reduce((latest, run) => Math.max(latest, run.endedAt ?? 0, run.review?.endedAt ?? 0, run.fix?.endedAt ?? 0), Date.parse(task.updatedAt) || now());
			const next = withCompletion(task, at);
			if (next !== task) save(next);
		}
	}
	if (!options.readOnly) rebuildAways();
	lastSent = JSON.stringify({ ...snapshot(), revision: 0 });

	/**
	 * At the start, before anything else reads the pause folder again: each away controller's
	 * 事件等待 record written again from its away file, so one the board was handing back when it
	 * stopped is not taken for gone. One already handed back since it went away (the board stopped
	 * before removing it) is ended instead; so is one whose task is gone or no longer waits.
	 */
	function rebuildAways(): void {
		let names: string[] = [];
		try {
			names = readdirSync(awayDir).filter((name) => name.endsWith('.json'));
		} catch {
			return;
		}
		for (const name of names) {
			const taskId = name.slice(0, -'.json'.length);
			const task = tasks.get(taskId);
			const away = loadAway(taskId);
			if (!away) {
				rmSync(awayFile(taskId), { force: true });
				continue;
			}
			awayCache.set(taskId, away);
			if (!task || !resumes(task)) {
				endAwaySafely(taskId, 'task-gone');
				continue;
			}
			const last = latestHandoff(runs.get(taskId) ?? []);
			if (last?.handoff.status === 'handed' && (last.handoff.settledAt ?? 0) >= Date.parse(away.pausedAt)) {
				endAwaySafely(taskId, 'handed');
				continue;
			}
			// Ended while it was away (the board stopped before removing it): the user hears now.
			if (waits.get(taskId)?.ended) {
				if (endAwaySafely(taskId, 'ended')) options.notify?.({ type: 'event-notice', task, notice: 'controller-waiting', controller: away.hcomName });
				continue;
			}
			if (!options.pausedDir) continue;
			try {
				writeAwayPause(away);
				log('INFO', 'automation', 'event_task_away_rebuilt', { task_id: taskId, controller: away.hcomName });
			} catch (error) {
				log('ERROR', 'automation', 'event_task_away_unsaved', { task_id: taskId, controller: away.hcomName, error: (error as Error).message });
			}
		}
	}

	/** A task's unattended grant as its saves and runs log it: the form's fields and the hours. */
	const grantOf = (task: AutomationTask) => (task.agent?.unattended ? { ...task.agent.unattended, maxHours: grantHours(task.limitMinutes) } : null);

	/** Log a save sent by a signed-in device or the Morari pass before it is written: what an
	 *  unattended run's grant is checked against. Nothing is saved when the log cannot be written. */
	function logSave(task: AutomationTask, by: SavedBy | undefined): Saved | null {
		if (!by) return null;
		try {
			appendSent(stateDir, {
				kind: 'automation-task-save',
				id: randomUUID(),
				time: new Date(now()).toISOString(),
				taskId: task.id,
				taskName: task.name,
				...(by.via ? { via: by.via } : {}),
				...(by.deviceId === undefined ? {} : { deviceId: by.deviceId, ...(by.proposalId ? { proposalId: by.proposalId } : {}) }),
				unattended: grantOf(task)
			});
			return null;
		} catch (error) {
			return { ok: false, status: 500, errors: { task: `操作紀錄寫不進去，沒有儲存：${(error as Error).message}` } };
		}
	}

	/** The save an unattended run's grant comes from: the latest one of the task, by a signed-in
	 *  device that is no test login or by the Morari pass, holding the grant the task has now; or
	 *  why there is none. */
	function grantSave(task: AutomationTask): AutomationTaskSave | string {
		const saved = readLines(stateDir, now()).findLast((line): line is AutomationTaskSave => line.kind === 'automation-task-save' && line.taskId === task.id);
		const again = '請在看板打開這個任務重新儲存';
		if (!saved || 'testDevice' in saved) return `無人模式的設定沒有在看板儲存的紀錄，${again}`;
		if (JSON.stringify(saved.unattended) !== JSON.stringify(grantOf(task))) return `任務檔的無人模式設定和最後一次在看板儲存的不同，${again}`;
		return saved;
	}

	function withCompletion(task: AutomationTask, at: number): AutomationTask {
		if (isCompleted(task, runs.get(task.id) ?? [], prechecking.has(task.id))) {
			return task.completedAt === undefined ? { ...task, completedAt: at } : task;
		}
		if (task.completedAt === undefined) return task;
		const { completedAt, ...active } = task;
		return active;
	}

	function save(task: AutomationTask): void {
		// Older boards require top-level task fields. A versioned task must appear broken there.
		writeJson(taskFile(task.id), task.runLimit ? { version: 2, task } : task, '\t');
		tasks.set(task.id, task);
		if (!runs.has(task.id)) runs.set(task.id, []);
	}

	const freshRunLimit = (at: number) => ({ cycle: randomUUID(), since: at, used: 0 });

	function execute(task: AutomationTask, run: AutomationRun, spec: CommandSpec): Promise<void> {
		const folder = expandHome(spec.folder, home);
		const outputName = join('output', task.id, `${run.id}.txt`);
		ensureStateDir(join(outputDir, task.id));
		return new Promise<void>((done) => {
			const output = outputCollector(spec.checks.flatMap((check) => (check.type === 'output' ? [check.text] : [])));
			let cut: Cut | null = null;
			const child = spawn('bash', ['-c', spec.command], { cwd: folder, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
			child.stdout.on('data', (chunk: Buffer) => output.add('stdout', chunk));
			child.stderr.on('data', (chunk: Buffer) => output.add('stderr', chunk));
			const signal = (name: NodeJS.Signals) => {
				try {
					process.kill(-child.pid!, name);
				} catch {
					// Already gone.
				}
			};
			// Past the limit, counted from the run's start by the scheduler's clock.
			stoppers.set(run.id, (why) => {
				stoppers.delete(run.id);
				cut = why;
				signal('SIGTERM');
				setTimeout(() => signal('SIGKILL'), KILL_GRACE_MS).unref?.();
			});
			let ended = false;
			const end = (code: number | null, error?: Error) => {
				if (ended) return;
				ended = true;
				stoppers.delete(run.id);
				const kept = output.end(error ? `\n${error.message}` : '');
				try {
					writeAtomic(join(dir, outputName), kept.text);
				} catch {
					// The record still says how it ended.
				}
				const checks = runChecks(spec.checks, folder, kept.has);
				const status = cut ?? (code === 0 && checks.every((check) => check.ok) && !error ? 'success' : 'failed');
				const finished = record(run, {
					endedAt: now(),
					status,
					exitCode: code,
					checks,
					output: outputName,
					outputTruncated: kept.truncated,
					...(cut ? { reason: cutReason(cut, task.limitMinutes) } : error ? { reason: `指令沒有啟動：${error.message}` } : {}),
					...reviewStart(task, status)
				});
				publish();
				options.notify?.({ type: 'run-ended', task, run: finished });
				done();
			};
			child.on('error', (error) => end(null, error));
			// What the command left running in the background ends with the run, before the run counts as
			// over: nothing of it may outlive the limit or overlap the next run.
			const endLeftovers = async () => {
				try {
					process.kill(-child.pid!, 'SIGTERM');
				} catch {
					return;
				}
				// True once nothing in the group is left; a forced stop also takes a moment to land.
				const goneWithin = async (ms: number) => {
					const deadline = Date.now() + ms;
					while (Date.now() < deadline) {
						await new Promise((wait) => setTimeout(wait, 100));
						try {
							process.kill(-child.pid!, 0);
						} catch {
							return true;
						}
					}
					return false;
				};
				if (await goneWithin(KILL_GRACE_MS)) return;
				signal('SIGKILL');
				await goneWithin(KILL_GRACE_MS);
			};
			child.on('close', (code) => {
				// The command itself has ended: the limit no longer applies to the cleanup after it.
				stoppers.delete(run.id);
				void endLeftovers().then(() => {
					groups.delete(child.pid!);
					end(code);
				});
			});
			if (child.pid) {
				groups.add(child.pid);
				record(run, { pid: child.pid });
			}
		});
	}

	/** Which tasks the board can run: agent tasks need the agents' host. Tasks it cannot run are
	 *  neither started by the schedule nor counted as missed. */
	const runnable = (task: AutomationTask) => (task.kind === 'command' ? task.command !== undefined : task.agent !== undefined && options.agents !== undefined);
	/** A 週期 task: the schedule starts its tries and counts its missed periods. */
	const scheduled = (task: AutomationTask) => !task.event;
	function busy(taskId: string): boolean {
		return children.has(taskId) || (runs.get(taskId) ?? []).some(isOpen);
	}

	/** A run of the task beginning at `at`, in the period that time falls in. */
	const newRun = (task: AutomationTask, trigger: RunTrigger, at: number): AutomationRun => ({
		id: `${at.toString(36)}-${newId()}`,
		taskId: task.id,
		trigger,
		period: periodOf(task.schedule, at),
		startedAt: at,
		status: 'running'
	});

	/** Start a run now and record it; a folder or brief gone since saving is a settings error, not a crash.
	 *  An event task's handoff attempt is written with the run's first line, before anything is launched. */
	function start(task: AutomationTask, trigger: RunTrigger, at = now(), handoff?: RunHandoff, id?: string): AutomationRun {
		const base: AutomationRun = { ...newRun(task, trigger, at), ...(id ? { id } : {}), ...(handoff ? { handoff } : {}) };
		const configError = (reason: string) => {
			const run = record(base, { ...base, endedAt: at, status: 'config-error', reason });
			ended(task, run);
			return run;
		};
		const folder = expandHome((task.command ?? task.agent)!.folder, home);
		if (!isDirectory(folder)) return configError(`找不到工作資料夾：${(task.command ?? task.agent)!.folder}`);
		const brief = task.agent ? resolve(folder, expandHome(task.agent.brief, home)) : '';
		if (task.agent && !isFile(brief)) return configError(`資料夾裡找不到任務說明檔：${task.agent.brief}`);
		// The run log commits the ordinal, and record checkpoints it in the task before dispatch.
		const charge = chargeForStart(task, trigger);
		if (charge) base.runCharge = charge;
		const run = record(base);
		let job: Promise<void>;
		if (task.command) {
			job = execute(task, run, task.command);
		} else {
			job = runAgent(task, run, folder, brief, handoff && handoffNote(task, handoff.event));
		}
		children.set(task.id, job.then(() => review(task, run, false)).finally(() => children.delete(task.id)));
		return run;
	}

	/** The run as its record says now. */
	const latest = (run: AutomationRun) => (runs.get(run.taskId) ?? []).find((entry) => entry.id === run.id) ?? run;

	/** End an agent run: its record, the pages, red cards and pushes. */
	function finish(task: AutomationTask, run: AutomationRun, end: AgentEnd): void {
		const at = now();
		// A handed-over event task waits again from this end: the wait it starts, Log position and
		// all, goes in the same record line, so a board stopped before it is saved loses nothing.
		const handoff = latest(run).handoff;
		const next = task.event && handoff?.status === 'handed' ? { handoff: { ...handoff, next: startWait(task.event.event, at) } } : {};
		const finished = record(run, { endedAt: at, ...end, ...next, ...reviewStart(task, end.status) });
		publish();
		ended(task, finished);
	}

	/** A run ended. A handoff attempt still 接手中 never got its delivery evidence: 接手失敗, with
	 *  the run's reason and a push, and no red card for the run; any other run makes its card and
	 *  push as before. An event task then moves on (收尾規則, waiting again). */
	function ended(task: AutomationTask, run: AutomationRun): void {
		if (run.handoff?.status === 'handing') {
			const failed = record(run, { handoff: { ...run.handoff, status: 'failed', reason: run.reason ?? '原因不明', settledAt: now() } });
			publish();
			options.notify?.({ type: 'event-notice', task, notice: 'handoff-failed', run: failed });
		} else options.notify?.({ type: 'run-ended', task, run });
		if (task.event) advance(task, now());
	}

	/** Note fields an agent run's watch learned. A handoff attempt's first session is this attempt's
	 *  delivery evidence: 已接手 in the same record line. */
	function noted(task: AutomationTask, run: AutomationRun, fields: Partial<AutomationRun>): void {
		const handoff = latest(run).handoff;
		const handed = handoff?.status === 'handing' && fields.sessionId ? { handoff: { ...handoff, status: 'handed' as const, evidence: { sessionId: fields.sessionId }, settledAt: now() } } : {};
		record(run, { ...fields, ...handed });
		if ('handoff' in handed) advance(task, now());
		publish();
	}

	/** Watch an agent run's agent to its end; a run the board took over when it started is `adopted`. */
	async function watch(task: AutomationTask, run: AutomationRun, adopted: boolean, cut: () => Cut | null): Promise<void> {
		const host = options.agents!;
		if (!run.agentName) {
			// The board stopped between the launch and its name: hcom's list knows the run's tag.
			const listed = await host.list();
			const found = listed.ok ? listed.agents.filter((agent) => agent.tag === runTag(task.id, run.id)) : [];
			const [first] = found;
			if (!first || (task.agent!.client === 'agy' && (found.length !== 1 || first.client !== 'agy')))
				return finish(task, run, { status: 'failed', reason: quotaUnknown(task.agent!.client, GONE_AT_RESTART) });
			run = record(run, { agentName: first.name });
			publish();
		}
		const ended = await watchAgent(host, {
			get run() {
				return latest(run);
			},
			spec: task.agent!,
			tag: runTag(task.id, run.id),
			limitMinutes: task.limitMinutes,
			now,
			cut,
			note: (fields) => noted(task, run, fields),
			closing: () => closed,
			adopted,
			// An unattended controller's turn waiting on its agents goes on; one ending DECIDE: <ID> r<N>
			// waits for the user like a manual run's ASK: (#665).
			...(task.agent!.unattended ? { goesOn: controllerGoesOn, ending: 'DONE、FAILED 或 DECIDE', continueMessage: CONTROLLER_CONTINUE } : {}),
			asking: {
				tags: task.agent!.unattended ? ['DECIDE'] : undefined,
				waiting: () => openAsk(latest(run)) !== undefined,
				replying: () => replying.has(run.id),
				asked: (said) => {
					// The new LAT's DECIDE: names question IDs: the user sees their titles (#936).
					const question = task.agent!.unattended ? decideQuestion(said, expandHome(task.agent!.folder, home)) : said;
					const asks = [...(latest(run).asks ?? []), { question, askedAt: now() }];
					const asked = record(run, { asks });
					publish();
					options.notify?.({ type: 'asked', task, run: asked, index: asks.length - 1 });
				},
				resumed: (input) => void answer(task, run, input ?? '（在 Agent 的終端繼續，看板沒讀到回覆內容）', ASK_SOURCE.terminal)
			}
		}).catch(async (error: Error): Promise<AgentEnd> => {
			// Whatever broke, the agent is not left running.
			const now = latest(run);
			const closeError = await host.close({ sessionId: now.sessionId ?? null, name: now.agentName!, client: task.agent!.client, agyProcess: now.agyProcess, workspace: now.agentWorkspace }).catch((failed: Error) => failed.message);
			return { status: 'failed', reason: quotaUnknown(task.agent!.client, `看板追蹤這個 Agent 時出錯：${error.message}`), ...(closeError ? { closeError } : {}) };
		});
		if (ended) finish(task, run, ended);
	}

	/** Keep the answer to the question the run waits on: it goes on, and its yellow card goes. */
	function answer(task: AutomationTask, run: AutomationRun, text: string, source: string): AutomationRun | null {
		const current = latest(run);
		if (!openAsk(current)) return null;
		const asks: RunAsk[] = [...current.asks!];
		asks[asks.length - 1] = { ...asks.at(-1)!, answer: text, answeredAt: now(), source };
		const answered = record(current, { asks });
		publish();
		options.notify?.({ type: 'answered', task, run: answered });
		return answered;
	}

	/** An agent run: the Codex account first, then the agent, watched to its end. */
	async function runAgent(task: AutomationTask, run: AutomationRun, folder: string, brief: string, note?: string): Promise<void> {
		const host = options.agents!;
		const spec = task.agent!;
		let cut: Cut | null = null;
		stoppers.set(run.id, (why) => (cut ??= why));
		try {
			if (cut) return finish(task, run, { status: cut, reason: cutReason(cut, task.limitMinutes) });
			const tag = runTag(task.id, run.id);
			const report = spec.report === 'demo' ? reportNote(task.id, dateOf(now())) : '';
			// An event task's handoff: what happened comes before the brief (#763).
			let prompt = note ? `${note}\n\n${firstMessage(brief, report)}` : firstMessage(brief, report);
			if (spec.unattended) {
				// The grant the controller turns on: logged before it opens, from the user's latest save.
				const saved = grantSave(task);
				if (typeof saved === 'string') return finish(task, run, { status: 'config-error', reason: saved });
				try {
					appendSent(stateDir, { kind: 'unattended-task-run', id: run.id, time: new Date(now()).toISOString(), taskId: task.id, taskName: task.name, tag, save: saved.id, ...saved.unattended! });
				} catch (error) {
					return finish(task, run, { status: 'failed', reason: `操作紀錄寫不進去，沒有開主控：${(error as Error).message}` });
				}
				prompt = controllerMessage(spec.client, { taskName: task.name, runId: run.id, stateDir, latDir: options.latDir ?? join(home, '.agents/skills/lat'), brief, report });
			}
			if (spec.client === 'agy') record(run, { agyPrompt: { text: prompt, sentAt: Date.now() } });
			const launched = await host
				.launch({ ...spec, folder, prompt, tag, taskId: task.id, halted: () => cut ?? (pastLimit(latest(run), task.limitMinutes, now()) ? 'timeout' : null) })
				.catch((error: Error) => ({ ok: false as const, reason: error.message, cut: undefined }));
			if (!launched.ok && launched.cut) return finish(task, run, { status: launched.cut, reason: cutReason(launched.cut, task.limitMinutes) });
			if (!launched.ok) return finish(task, run, { status: 'failed', reason: quotaUnknown(spec.client, `開不了 Agent：${launched.reason}`) });
			record(run, { agentName: launched.name, launchedAt: now(), ...(launched.workspace ? { agentWorkspace: launched.workspace } : {}) });
			publish();
			await watch(task, latest(run), false, () => cut);
		} finally {
			stoppers.delete(run.id);
		}
	}

	/** A run that succeeded with 跑完後請 Agent 檢查 on goes on as checking, in the same record line as its end. */
	function reviewStart(task: AutomationTask, status: AutomationRun['status']): { review?: RunReview } {
		if (status !== 'success' || !task.review.enabled || !options.agents) return {};
		const { client, model, effort } = task.review;
		return { review: { status: 'checking', startedAt: now(), client, model, effort } };
	}

	/** The checking agent of a run that succeeded: its brief, the Codex account, the agent opened like
	 *  a task's own and watched to its verdict, then closed. With the limit, 停止這次, a restart and
	 *  the quota handled as a task's agent's are. A run with no check due is left alone. */
	async function review(task: AutomationTask, run: AutomationRun, adopted: boolean): Promise<void> {
		const host = options.agents;
		if (!host || latest(run).review?.status !== 'checking') return;
		/** The second check follows the task agent's reply to a first one that judged FAIL (#690). */
		const round = latest(run).firstReview ? 2 : 1;
		/** A check before a rerun (#751): of the period's failed run, and it settles the run itself. */
		const precheck = latest(run).precheck;
		/** Set when this check's FAIL sends the run back to its agent: the round that follows. */
		let fixing = false;
		const update = (fields: Partial<RunReview>) => {
			const current = latest(run);
			return record(current, { review: { ...current.review!, ...fields } });
		};
		const settle = (fields: Partial<RunReview>) => {
			const current = latest(run);
			const review = { ...current.review!, endedAt: now(), ...fields };
			// Its PASS is the period's success; otherwise the rerun follows, unless the user stopped it.
			const finished = record(current, precheck ? { review, endedAt: now(), status: fields.status === 'pass' ? 'success' : fields.ended === 'stopped' ? 'stopped' : 'skipped' } : { review });
			publish();
			options.notify?.({ type: 'run-ended', task, run: finished });
		};
		const settleEnd = (end: AgentEnd) => {
			if (end.judged?.verdict === 'fail' && round === 1 && !precheck && task.kind === 'agent' && task.agent) {
				// A first FAIL of an agent task goes back to its agent once; the run stays open, with no
				// card or push until the round and the second check are over.
				const current = latest(run);
				const fix: RunFix = { status: 'fixing', startedAt: now(), limitMinutes: FIX_LIMIT_MINUTES };
				record(current, {
					review: { ...current.review!, endedAt: now(), status: 'fail', items: end.judged.items, ...(end.judged.reason ? { reason: end.judged.reason } : {}), ...(end.closeError ? { closeError: end.closeError } : {}) },
					fix
				});
				publish();
				fixing = true;
				return;
			}
			settle(
				end.judged
					? { status: end.judged.verdict, items: end.judged.items, ...(end.judged.reason ? { reason: end.judged.reason } : {}), ...(end.closeError ? { closeError: end.closeError } : {}) }
					: { status: 'error', reason: `檢查沒有做完：${end.reason ?? '原因不明'}`, ...(end.status === 'stopped' || end.status === 'timeout' || end.status === 'quota' ? { ended: end.status } : {}), ...(end.closeError ? { closeError: end.closeError } : {}) }
			);
		};
		let cut: Cut | null = null;
		stoppers.set(run.id, (why) => (cut ??= why));
		const checker = latest(run).review!;
		const spec: AgentSpec = { client: checker.client, model: checker.model, effort: checker.effort, folder: (task.agent ?? task.command)!.folder, brief: '' };
		try {
			const folder = expandHome(spec.folder, home);
			if (!adopted) {
				if (!isDirectory(folder)) return settle({ status: 'error', reason: `檢查沒有做完：找不到工作資料夾 ${spec.folder}` });
				// Before a rerun the brief is about the period's failed run, not this one.
				const current = (precheck && (runs.get(task.id) ?? []).find((entry) => entry.id === precheck.of)) || latest(run);
				const briefName = join('review', task.id, `${run.id}${round === 2 ? '-2' : ''}.md`);
				const transcript = task.kind === 'agent' && current.sessionId ? await host.transcript(task.agent!.client, current.sessionId).catch(() => null) : undefined;
				const briefPath = join(dir, briefName);
				try {
					writeAtomic(
						briefPath,
						reviewBrief({
							task,
							run: current,
							folder,
							...(task.agent ? { taskBrief: resolve(folder, expandHome(task.agent.brief, home)) } : {}),
							...(current.output ? { output: join(dir, current.output) } : {}),
							transcript,
							...(precheck ? { precheck: { at: latest(run).startedAt } } : {}),
							...(round === 2 && current.firstReview ? { recheck: { first: current.firstReview, reply: current.fix?.reply ?? '（看板沒有讀到回應內容）' } } : {})
						})
					);
				} catch {
					return settle({ status: 'error', reason: quotaUnknown(spec.client, '檢查沒有做完：寫不進檢查說明檔，沒有啟動檢查者') });
				}
				const prompt = reviewMessage(briefPath);
				update({ brief: briefName, ...(spec.client === 'agy' && { agyPrompt: { text: prompt, sentAt: Date.now() } }) });
				if (cut) return settleEnd({ status: cut, reason: cutReason(cut, task.limitMinutes) });
				const launched = await host
					.launch({ ...spec, folder, brief: briefPath, prompt, tag: reviewTag(task.id, run.id, round), taskId: task.id, halted: () => cut ?? (now() - latest(run).review!.startedAt >= task.limitMinutes * 60_000 ? 'timeout' : null) })
					.catch((error: Error) => ({ ok: false as const, reason: error.message, cut: undefined }));
				if (!launched.ok && launched.cut) return settleEnd({ status: launched.cut, reason: cutReason(launched.cut, task.limitMinutes) });
				if (!launched.ok) return settle({ status: 'error', reason: quotaUnknown(spec.client, `檢查沒有做完：開不了檢查 Agent：${launched.reason}`) });
				update({ agentName: launched.name, launchedAt: now(), ...(launched.workspace ? { agentWorkspace: launched.workspace } : {}) });
				publish();
			} else if (!checker.agentName) {
				// The board stopped between the launch and its name: hcom's list knows the checker's tag.
				const listed = await host.list();
				const found = listed.ok ? listed.agents.filter((agent) => agent.tag === reviewTag(task.id, run.id, round)) : [];
				const [first] = found;
				if (!first || (spec.client === 'agy' && (found.length !== 1 || first.client !== 'agy')))
					return settle({ status: 'error', reason: quotaUnknown(spec.client, `檢查沒有做完：${GONE_AT_RESTART}`) });
				update({ agentName: first.name });
				publish();
			}
			// The checker is watched as a run of its own: its start, agent and account are the review's.
			// It never asks, so the run's questions stay out: its limit takes no wait off (#675).
			const view = (): AutomationRun => {
				const current = latest(run);
				const own = current.review!;
				return {
					...current,
					asks: undefined,
					startedAt: own.startedAt,
					agentName: own.agentName,
					launchedAt: own.launchedAt,
					sessionId: own.sessionId,
					agyProcess: own.agyProcess,
					agyPrompt: own.agyPrompt,
					agyWaitingForTerminal: own.agyWaitingForTerminal,
					agentWorkspace: own.agentWorkspace,
					judgeAfter: own.judgeAfter,
					quotaNotes: own.quotaNotes,
					quotaContinue: own.quotaContinue
				};
			};
			const ended = await watchAgent(host, {
				get run() {
					return view();
				},
				spec,
				tag: reviewTag(task.id, run.id, round),
				limitMinutes: task.limitMinutes,
				now,
				cut: () => cut,
				note: (fields) => {
					update(fields as Partial<RunReview>);
					publish();
				},
				closing: () => closed,
				adopted,
				judge: judgeReview(task.review.checklist),
				ending: 'PASS 或 FAIL',
				continueMessage: REVIEW_CONTINUE_MESSAGE
			}).catch(async (error: Error): Promise<AgentEnd> => {
				const own = view();
				const closeError = await host.close({ sessionId: own.sessionId ?? null, name: own.agentName!, client: spec.client, agyProcess: own.agyProcess, workspace: own.agentWorkspace }).catch((failed: Error) => failed.message);
				return { status: 'failed', reason: quotaUnknown(spec.client, `看板追蹤檢查 Agent 時出錯：${error.message}`), ...(closeError ? { closeError } : {}) };
			});
			if (ended) settleEnd(ended);
		} finally {
			stoppers.delete(run.id);
		}
		if (fixing) await fix(task, run, false);
	}

	/** The round a first check that judged FAIL opens (#690): the task's agent resumed in its own
	 *  conversation with the items that failed, watched to its reply like a run's agent (its own limit,
	 *  停止這次, a restart, the Codex quota), then closed. Its reply opens the second check; with none
	 *  the first FAIL stands, with the reason. */
	async function fix(task: AutomationTask, run: AutomationRun, adopted: boolean): Promise<void> {
		const host = options.agents;
		const spec = task.agent;
		if (!host || !spec || latest(run).fix?.status !== 'fixing') return;
		const limitMinutes = latest(run).fix!.limitMinutes;
		const update = (fields: Partial<RunFix>) => {
			const current = latest(run);
			return record(current, { fix: { ...current.fix!, ...fields } });
		};
		const fail = (reason: string, ended?: AgentEnd['status'], closeError?: string) => {
			const finished = update({
				status: 'failed',
				endedAt: now(),
				reason: ended === undefined ? quotaUnknown(spec.client, reason) : reason,
				...(ended === 'stopped' || ended === 'timeout' || ended === 'quota' ? { ended } : {}),
				...(closeError ? { closeError } : {})
			});
			publish();
			options.notify?.({ type: 'run-ended', task, run: finished });
		};
		let cut: Cut | null = null;
		stoppers.set(run.id, (why) => (cut ??= why));
		/** The reply that ended the round: what the second check reads. */
		let reply: string | null = null;
		let closeError: string | undefined;
		try {
			const sessionId = latest(run).sessionId;
			if (!adopted) {
				if (!sessionId) return fail('接不回任務 Agent：看板不知道它的對話');
				if (cut) return fail(cutReason(cut, limitMinutes), cut);
				// Its replies so far say nothing about the round: only one after the resume ends it. With no
				// position to judge after, its old DONE could pass for a reply, so it is not resumed.
				const before = await host.lastReply(spec.client, sessionId).catch((error: Error) => ({ ok: false as const, reason: error.message }));
				if (!before.ok) return fail(`接不回任務 Agent：讀不到它的對話（${before.reason}）`);
				update({ judgeAfter: before.seq });
				let folder: string | undefined;
				if (spec.client === 'agy') {
					try {
						folder = realpathSync(expandHome(spec.folder, home));
					} catch {
						return fail(`接不回 Antigravity：找不到或讀不到原本的工作資料夾 ${spec.folder}`);
					}
					if (!isDirectory(folder)) return fail(`接不回 Antigravity：原本的工作資料夾不存在 ${spec.folder}`);
				}
				const failed = await host
					.resume(sessionId, spec.client, latest(run).agentWorkspace ?? null, fixMessage(latest(run).review!, { unattended: spec.unattended !== undefined }), folder)
					.catch((error: Error) => error.message);
				if (failed) return fail(`接不回任務 Agent 原本的對話：${failed}`);
				const listed = await host.list();
				const found = listed.ok ? listed.agents.find((agent) => agent.sessionId === sessionId && (spec.client !== 'agy' || agent.client === 'agy')) : undefined;
				update({ agentName: found?.name ?? latest(run).agentName, resumedAt: now() });
				publish();
			} else if (latest(run).fix!.resumedAt === undefined || latest(run).fix!.judgeAfter === undefined) {
				// The board stopped before the resume was recorded: nothing says the agent got the failed items,
				// and its old DONE must not pass for a reply. One that did come back is closed.
				const listed = await host.list();
				const found = listed.ok && sessionId ? listed.agents.find((agent) => agent.sessionId === sessionId) : undefined;
				const closeError = found ? await host.close({ sessionId: sessionId ?? null, name: found.name, client: spec.client, agyProcess: latest(run).fix?.agyProcess, workspace: latest(run).agentWorkspace }).catch((error: Error) => error.message) : null;
				return fail('看板重啟時還沒確定接回任務 Agent，交回修正中斷', undefined, closeError ?? undefined);
			}
			// Watched as a run of its own: its start, agent and account are the round's.
			const view = (): AutomationRun => {
				const current = latest(run);
				const own = current.fix!;
				return {
					...current,
					asks: undefined,
					startedAt: own.startedAt,
					agentName: own.agentName ?? current.agentName,
					launchedAt: own.resumedAt ?? own.startedAt,
					sessionId: own.sessionId ?? current.sessionId,
					agyProcess: own.agyProcess,
					agyPrompt: undefined,
					agyWaitingForTerminal: own.agyWaitingForTerminal,
					judgeAfter: own.judgeAfter,
					quotaNotes: own.quotaNotes,
					quotaContinue: own.quotaContinue
				};
			};
			const ended = await watchAgent(host, {
				get run() {
					return view();
				},
				spec,
				tag: runTag(task.id, run.id),
				limitMinutes,
				now,
				cut: () => cut,
				note: (fields) => {
					update(fields as Partial<RunFix>);
					publish();
				},
				closing: () => closed,
				adopted,
				judge: (text) => {
					const verdict = verdictOf(text);
					if (verdict) reply = text;
					return verdict;
				},
				ending: 'DONE 或 FAILED',
				continueMessage: FIX_CONTINUE_MESSAGE,
				...(spec.unattended ? { goesOn: controllerGoesOn } : {})
			}).catch(async (error: Error): Promise<AgentEnd> => {
				const own = view();
				const failed = await host.close({ sessionId: own.sessionId ?? null, name: own.agentName!, client: spec.client, agyProcess: own.agyProcess, workspace: own.agentWorkspace }).catch((problem: Error) => problem.message);
				return { status: 'failed', reason: `看板追蹤任務 Agent 時出錯：${error.message}`, ...(failed ? { closeError: failed } : {}) };
			});
			// The board is closing: the round is watched on when it starts again.
			if (!ended) return;
			if (reply === null) return fail(ended.reason ?? '原因不明', ended.status, ended.closeError);
			closeError = ended.closeError;
		} finally {
			stoppers.delete(run.id);
		}
		const answered = reply as string;
		const current = latest(run);
		const { client, model, effort } = task.review;
		record(current, {
			fix: {
				...current.fix!,
				status: 'replied',
				endedAt: now(),
				reply: answered.length > FIX_REPLY_KEEP_CHARS ? `${answered.slice(0, FIX_REPLY_KEEP_CHARS)}\n（太長，後面省略）` : answered,
				...(closeError ? { closeError } : {})
			},
			firstReview: current.review,
			review: { status: 'checking', startedAt: now(), client, model, effort }
		});
		publish();
		await review(task, run, false);
	}

	/** Before the schedule runs a period again after a run of it failed (#751): whether the period's
	 *  results are there already. With a checklist, a run of its own opens the checking agent on the
	 *  failed run, and its PASS is the period's success; without one, a DONE the failed run's agent
	 *  wrote after the failure is. Otherwise the rerun starts as usual. False when there is nothing to
	 *  check, and the caller starts the rerun. */
	function precheck(task: AutomationTask, failed: AutomationRun): boolean {
		const host = options.agents;
		if (!host) return false;
		if (task.review.enabled && task.review.checklist.length) {
			const at = now();
			const { client, model, effort } = task.review;
			const run = record({ ...newRun(task, 'auto', at), status: 'success', precheck: { of: failed.id, by: 'review' }, review: { status: 'checking', startedAt: at, client, model, effort } });
			children.set(task.id, review(task, run, false).finally(() => children.delete(task.id)));
			return true;
		}
		const { sessionId, endedAt } = failed;
		if (task.kind !== 'agent' || !task.agent || !sessionId || endedAt === undefined || probed.has(failed.id)) return false;
		prechecking.add(task.id);
		// The period and settings as the check started: the read may end after the period does.
		const at = now();
		const probe = host
			.lastReply(task.agent.client, sessionId)
			.catch(() => null)
			.then((reply) => {
				prechecking.delete(task.id);
				children.delete(task.id);
				if (closed || !tasks.has(task.id)) return;
				const repliedAt = reply?.ok && reply.text !== null && typeof reply.time === 'number' && reply.time > endedAt && verdictOf(reply.text)?.status === 'success' ? reply.time : null;
				// Not settled: the next check starts the rerun if it is still due then.
				if (repliedAt === null) {
					probed.add(failed.id);
					const current = tasks.get(task.id)!;
					const next = withCompletion(current, now());
					if (next !== current) {
						save(next);
						publish();
					}
					return;
				}
				const passed = record({ ...newRun(task, 'auto', at), period: failed.period, endedAt: now(), status: 'success', sessionId, precheck: { of: failed.id, by: 'reply', repliedAt } });
				publish();
				options.notify?.({ type: 'run-ended', task, run: passed });
			});
		children.set(task.id, probe);
		return true;
	}

	/** Watch on the agent runs the board was watching when it stopped. */
	function adopt(): void {
		for (const [task, run] of adopted) {
			let cut: Cut | null = null;
			stoppers.set(run.id, (why) => (cut ??= why));
			const job = watch(task, run, true, () => cut)
				.finally(() => stoppers.delete(run.id))
				.then(() => review(task, run, false));
			children.set(task.id, job.finally(() => children.delete(task.id)));
		}
		for (const [task, run] of adoptedReviews) children.set(task.id, review(task, run, true).finally(() => children.delete(task.id)));
		for (const [task, run] of adoptedFixes) children.set(task.id, fix(task, run, true).finally(() => children.delete(task.id)));
	}

	/** Hand an event task over: a run of its own (trigger `event`) with the attempt written first as
	 *  接手中, then its new Agent opened as an agent task's run is. A retry passes the attempt it
	 *  follows: same occurrence and event, the next attempt number. */
	function handOff(task: AutomationTask, event: EventOccurrence, after?: RunHandoff): AutomationRun {
		const at = now();
		const id = `${at.toString(36)}-${newId()}`;
		const handoff: RunHandoff = { occurrence: after?.occurrence ?? id, attempt: (after?.attempt ?? 0) + 1, event, status: 'handing' };
		log('INFO', 'automation', 'event_task_handoff', { task_id: task.id, cause: event.cause, attempt: handoff.attempt });
		if (event.cause === 'deadline' && !after) options.notify?.({ type: 'event-notice', task, notice: 'deadline' });
		if (!options.agents) {
			// Not reachable from the board, which always has the agents' host: failed, not lost.
			const run = record({ ...newRun(task, 'event', at), id, handoff, endedAt: at, status: 'failed', reason: '看板沒有開 Agent 的能力' });
			ended(task, run);
			return latest(run);
		}
		if (resumes(task)) {
			// 接回原主控: the attempt's run is its delivery, written before anything is sent.
			const run = record({ ...newRun(task, 'event', at), id, handoff });
			children.set(task.id, deliver(task, run).finally(() => children.delete(task.id)));
			return latest(run);
		}
		return start(task, 'event', at, handoff, id);
	}

	/**
	 * 接回原主控 (#764): the event message to the controller that proposed the task. One hcom lists on
	 * its link gets it as an HCOM message, never a second copy; otherwise its conversation is resumed
	 * in its Herdr workspace with it. hcom's message ID, or the session hcom reported started, is this
	 * attempt's evidence, written with 已接手 and the run's end in one line: the delivery is the whole
	 * handoff, so a reusable task waits again from it. A list that cannot be read sends nothing
	 * (接手失敗); a send or resume that may have gone out is 接手結果不明. The 事件等待 record goes
	 * only once it is 已接手.
	 */
	async function deliver(task: AutomationTask, run: AutomationRun): Promise<void> {
		const host = options.agents!;
		const handoffOf = () => latest(run).handoff!;
		const fail = (reason: string) => {
			const failed = record(run, { endedAt: now(), status: 'failed', reason });
			publish();
			ended(task, failed);
		};
		const unsure = (reason: string) => {
			const at = now();
			const unknown = record(run, { endedAt: at, status: 'failed', reason, handoff: { ...handoffOf(), status: 'unknown', reason, settledAt: at } });
			publish();
			options.notify?.({ type: 'event-notice', task, notice: 'handoff-unknown', run: unknown });
			advance(task, now());
		};
		const handed = (evidence: NonNullable<RunHandoff['evidence']>) => {
			const at = now();
			const done = record(run, { endedAt: at, status: 'success', handoff: { ...handoffOf(), status: 'handed', evidence, settledAt: at, next: startWait(task.event!.event, at) } });
			try {
				endAway(task.id, 'handed');
			} catch (error) {
				// Left for the next start, which ends an away handed back since.
				log('ERROR', 'automation', 'event_task_away_unremoved', { task_id: task.id, error: (error as Error).message });
			}
			publish();
			ended(task, done);
		};
		try {
			// A controller the board is closing now is resumed once it is closed, not messaged as it goes.
			await closings.get(task.id);
			const sessionId = task.source?.proposer.sessionId;
			if (!sessionId) return fail('不知道原主控的 session，沒辦法接回');
			// In turn with the user's sends, wakes and switches of it, from the list read to the record
			// gone: a wake at the same moment never resumes it a second time.
			await host.inTurn(sessionId, () => handBack(sessionId));
		} catch (error) {
			// What broke may have sent it already.
			return unsure(`看板接回時出錯：${(error as Error).message}`);
		}
		async function handBack(sessionId: string): Promise<void> {
			const text = resumeNote(task, handoffOf().event);
			const away = readAway(task.id);
			const proposer = task.source?.proposer;
			if (proposer?.client === 'agy') {
				const prompt = (id: string) => `${text}\n事件接手編號 ${id}`;
				const current = () => !closed && tasks.has(task.id) && readAway(task.id) === away &&
					latestHandoff(runs.get(task.id) ?? [])?.id === run.id && handoffOf().status === 'handing';
				const previous = (runs.get(task.id) ?? []).flatMap((attempt) =>
					attempt.id !== run.id && attempt.handoff?.occurrence === handoffOf().occurrence && attempt.handoff.inputAt !== undefined
						? [{ id: attempt.id, text: prompt(attempt.id), at: attempt.handoff.inputAt }] : []);
				const resumed = await host.resumeController(sessionId, 'agy', away?.workspace ?? null, prompt(run.id), {
					id: run.id,
					taskId: task.id,
					folder: proposer.folder,
					closing: away?.closeDispatched ? away.agyProcess : undefined,
					current, previous, inputAt: () => handoffOf().inputAt,
					sending: () => {
						if (!current()) return false;
						record(run, { handoff: { ...handoffOf(), inputAt: Date.now() } });
						return true;
					}
				});
				if (resumed.transcriptAttempt) return handed({ sessionId, transcriptAttempt: resumed.transcriptAttempt });
				if (resumed.outcome === 'pending') return unsure(`接手結果不明：${resumed.reason ?? '原因不明'}`);
				return fail(`接手失敗：${resumed.reason ?? '原因不明'}`);
			}
			const listed = await host.list();
			if (!listed.ok) return fail(`讀不到 hcom 的 Agent 清單，不確定原主控是否還開著，沒有接回也沒有傳訊：${listed.reason}`);
			const own = listed.agents.filter((agent) => agent.sessionId === sessionId);
			const running = own.find((agent) => isConnected(agent));
			if (running) {
				const sent = await host.message(running.name, text, sessionId);
				if (sent.ok) return handed({ ...(sent.messageId ? { messageId: sent.messageId } : {}), to: running.name });
				return sent.unsure ? unsure(`HCOM 訊息可能已經送到：${sent.reason}`) : fail(`HCOM 訊息沒有送到 @${running.name}：${sent.reason}`);
			}
			// Listed but not on its link (still starting, or going): a resume could make a second one.
			if (own.length) return fail(`原主控在 hcom 的清單上是「${own[0].status ?? '狀態不明'}」，不確定它是否還開著，沒有接回也沒有傳訊`);
			// Its HCOM link paused from the board: it still runs in Herdr, so a resume would make a second one.
			const pause = options.pausedDir ? readPauses(options.pausedDir).get(sessionId) : undefined;
			if (pause && !isEventWait(pause)) return fail('原主控的 HCOM 通訊被暫停了，它還開著；請先在看板恢復它的通訊，再按重試接手');
			const resumed = await host.resumeController(sessionId, away?.client ?? '', away?.workspace ?? null, text);
			if (resumed.outcome === 'started') return handed({ sessionId, resumed: { name: resumed.name } });
			if (resumed.outcome === 'pending') return unsure(`接回還沒確定：${resumed.reason ?? '原因不明'}`);
			return fail(`接回失敗：${resumed.reason ?? '原因不明'}`);
		}
	}

	/** End an event task for good. */
	function endWait(task: AutomationTask, wait: EventWait, status: EventEnd, at: number): void {
		writeWait(task.id, { ...wait, ended: { status, at } });
		log('INFO', 'automation', 'event_task_ended', { task_id: task.id, status });
		// A controller still away is no longer handed back: its 事件等待 record goes, and the user hears.
		const away = endAwaySafely(task.id, status);
		if (status === 'expired-paused') options.notify?.({ type: 'event-notice', task, notice: 'expired-paused', ...(away ? { controller: away.hcomName } : {}) });
		else if (away) options.notify?.({ type: 'event-notice', task, notice: 'controller-waiting', controller: away.hcomName });
	}

	/** `endAway` that never throws: a record that cannot be removed now is tried again at the next start. */
	function endAwaySafely(taskId: string, why: string): EventAway | null {
		try {
			return endAway(taskId, why);
		} catch (error) {
			log('ERROR', 'automation', 'event_task_away_unremoved', { task_id: taskId, error: (error as Error).message });
			return readAway(taskId);
		}
	}

	/**
	 * Move an event task on at `at`; true when something changed. In order: an ended task stays
	 * ended; the latest attempt 接手中, 接手失敗 or 接手結果不明 waits (for its run, for 重試接手);
	 * one 已接手 ends the task when the 收尾規則 says so, else waits for its run to end and then
	 * waits again from that end (past the deadline it is 已到期, with no timeout handoff). Paused at
	 * the deadline is 已到期（暫停中）. Then the event is looked at; seen, it is handed over, even
	 * past the deadline; otherwise a deadline passed hands over as 等到期限，事件沒有發生.
	 */
	function advance(task: AutomationTask, at: number): boolean {
		let wait = waits.get(task.id);
		if (!wait || wait.ended || closed) return false;
		const settings = task.event!;
		const deadlineAt = deadlineOf(waitStart(task), settings);
		const last = latestHandoff(runs.get(task.id) ?? []);
		if (last && last.handoff.status !== 'handed') return false;
		if (last) {
			const closing = closingOf(settings, last.handoff, deadlineAt);
			if (closing) {
				endWait(task, wait, closing, at);
				return true;
			}
			if (isOpen(last)) return false;
			const runEnd = last.endedAt ?? at;
			if (wait.since < runEnd) {
				// Waiting again from the end of the run: what happened while it ran does not count.
				wait = last.handoff.next ?? startWait(settings.event, runEnd);
				// The run went on past the deadline: no timeout handoff. Only a board that was off
				// when the run ended still looks once for an event between that end and the deadline.
				if (runEnd >= deadlineAt || task.paused) {
					if (at >= deadlineAt || runEnd >= deadlineAt) {
						endWait(task, wait, task.paused ? 'expired-paused' : 'expired', at);
						return true;
					}
				} else if (at >= deadlineAt) {
					// The run's job is still finishing: looked at on the next check.
					if (busy(task.id)) return false;
					// The Log position is the one marked at the run's end, so lines written since are seen.
					const look = lookAt(settings.event, wait, at, procDir);
					if (look.occurred) {
						handOff(task, look.occurred);
						writeWait(task.id, look.wait);
					} else endWait(task, wait, 'expired', at);
					return true;
				}
				writeWait(task.id, wait);
			}
		}
		if (busy(task.id)) return false;
		if (task.paused) {
			if (at < deadlineAt) return false;
			endWait(task, wait, 'expired-paused', at);
			return true;
		}
		const look = lookAt(settings.event, wait, at, procDir);
		const changed = JSON.stringify(look.wait) !== JSON.stringify(wait);
		if (look.occurred) {
			// The handoff's run is on record before a Log offset past the matched line is: a board
			// stopped in between never loses the event.
			handOff(task, look.occurred);
			if (changed) writeWait(task.id, look.wait);
			return true;
		}
		if (changed) writeWait(task.id, look.wait);
		if (at >= deadlineAt) {
			handOff(task, { cause: 'deadline', at, details: [`期限：${taipeiText(deadlineAt)}（台灣時間）`] });
			return true;
		}
		return changed;
	}

	function readChecked(): number | null {
		try {
			const time = Date.parse(readFileSync(checkedFile, 'utf8').trim());
			return Number.isNaN(time) ? null : time;
		} catch {
			return null;
		}
	}

	/** Record the periods of one task whose window ended after `after` and by `at` with no run at all. */
	function findMissed(task: AutomationTask, after: number, at: number): MissedPeriod[] {
		const own = runs.get(task.id) ?? [];
		const known = new Set((missed.get(task.id) ?? []).map((entry) => entry.period));
		const found: MissedPeriod[] = [];
		const created = Date.parse(task.createdAt) || after;
		for (const window of endedWindows(task.schedule, after, at)) {
			// A window the task was added part way through is not counted against it.
			if (known.has(window.period) || window.from < created || !hasEligibleTime(task, window)) continue;
			// Any run of the period, whatever it ended in, means the board was there for it.
			if (own.some((run) => run.period === window.period && (run.trigger === 'auto' || run.trigger === 'manual' || succeeded(run)))) continue;
			const entry: MissedPeriod = { ...window, recordedAt: at };
			recordMissed(task.id, entry);
			found.push(entry);
		}
		return found;
	}

	/** One check: stop runs past their limit, record missed periods, start the tries that are due. A
	 *  try whose set time this hour or day has passed starts on the first check after a restart too;
	 *  one whose time has not come waits for it (#701). */
	function check(): void {
		if (closed) return;
		const at = now();
		let changed = false;
		for (const list of runs.values()) {
			for (const run of list) {
				const task = tasks.get(run.taskId);
				if (run.status === 'running' && task && pastLimit(run, task.limitMinutes, at)) stoppers.get(run.id)?.('timeout');
			}
		}
		const checked = readChecked();
		if (checked !== null && checked < at) {
			for (const task of tasks.values()) {
				if (task.paused || exhausted(task) || !runnable(task) || !scheduled(task)) continue;
				const found = findMissed(task, checked, at);
				if (!found.length) continue;
				changed = true;
				options.notify?.({ type: 'missed', task, periods: found });
			}
		}
		// Follows the clock back too, so a later check never starts from a time that has not come.
		if (checked !== at) writeAtomic(checkedFile, new Date(at).toISOString() + '\n');
		for (const task of tasks.values()) {
			if (task.event) {
				if (advance(task, at)) changed = true;
				continue;
			}
			if (!runnable(task)) continue;
			const own = runs.get(task.id) ?? [];
			// A check before a rerun is not the day's try: the rerun waits for its verdict (#751).
			if (prechecking.has(task.id) || own.some((run) => run.precheck && isOpen(run))) continue;
			const due = dueToday(task, own, at);
			if (due === null || at < due) continue;
			changed = true;
			if (busy(task.id)) {
				record({ ...newRun(task, 'auto', at), endedAt: at, status: 'skipped', reason: own.some((run) => openAsk(run)) ? '上一次還在等你回覆' : '上一次還在跑' });
			} else {
				const failed = precheckDue(task, own, at);
				if (!failed || !precheck(task, failed)) start(task, 'auto', at);
			}
		}
		publish(changed);
	}

	// Read only, the tick just reads again, soon enough that a page keeps up with the live board.
	const ticker = options.readOnly
		? setInterval(() => publish(false), Math.min(options.tickMs ?? 60_000, 4_000))
		: setInterval(() => check(), options.tickMs ?? 60_000);
	ticker.unref?.();
	// Right after the board starts, once whatever builds on the automation has it: the runs it
	// watched first, so a try due now never starts beside one still running.
	const firstCheck = setImmediate(() => {
		if (options.readOnly) return;
		adopt();
		check();
	});

	const savedAs = (task: AutomationTask): Saved => (folderUntrusted(task) ? { ok: true, task, folderUntrusted: true } : { ok: true, task });

	/** An edited task's source: kept, but no longer with its approved brief once the brief path
	 *  names another file (`dropped`: that copy, to remove once the edit is saved). */
	function keptSource(source: TaskSource | undefined, task: AutomationTaskInput): { source?: TaskSource; dropped?: string } {
		if (!source?.brief) return { source };
		const agent = task.agent;
		if (agent && resolve(expandHome(agent.folder, home), expandHome(agent.brief, home)) === source.brief.path) return { source };
		const { brief, ...rest } = source;
		return { source: rest, dropped: brief.path };
	}

	return {
		snapshot,
		create(input, by, models) {
			// 新增任務 offers no event task: one is made only from a controller's approved proposal.
			if ((input as { trigger?: unknown } | null)?.trigger === 'event') return { ok: false, status: 400, errors: { trigger: '事件任務只能由 LAT 主控提案、在看板核准後建立' } };
			const checked = validateTask(input, home, { reviewModels: models });
			if ('errors' in checked) return { ok: false, status: 400, errors: checked.errors };
			const time = now();
			const at = new Date(time).toISOString();
			let id = newId();
			while (tasks.has(id)) id = newId();
			const task: AutomationTask = {
				id, ...checked.task, paused: false, createdAt: at, updatedAt: at,
				...(checked.task.maxRuns === undefined ? {} : { runLimit: freshRunLimit(time) }),
				...(checked.task.schedule.type === 'hourly' ? { eligibleAt: time } : {})
			};
			const unlogged = logSave(task, by);
			if (unlogged) return unlogged;
			save(task);
			publish();
			return savedAs(task);
		},
		update(id, input, by, models) {
			const before = tasks.get(id);
			if (!before) return { ok: false, status: 404, errors: { task: '這個任務已不存在' } };
			if (before.event || (input as { trigger?: unknown } | null)?.trigger === 'event') return { ok: false, status: 409, errors: { task: EVENT_UNCHANGEABLE } };
			const checked = validateTask(input, home, { reviewModels: models });
			if ('errors' in checked) return { ok: false, status: 400, errors: checked.errors };
			const { source, dropped } = keptSource(before.source, checked.task);
			const at = now();
			const runLimit = checked.task.maxRuns === undefined ? undefined : before.runLimit ?? freshRunLimit(at);
			const schedule = checked.task.schedule;
			let eligibleAt = before.eligibleAt;
			if (schedule.type === 'hourly') {
				if (before.schedule.type !== 'hourly' || before.schedule.minute !== schedule.minute) eligibleAt = at;
			} else if (before.schedule.type === 'hourly') {
				eligibleAt = undefined;
			}
			let task: AutomationTask = {
				id, ...checked.task, paused: before.paused, createdAt: before.createdAt, updatedAt: new Date(at).toISOString(),
				...(source ? { source } : {}), ...(runLimit ? { runLimit } : {}),
				...(eligibleAt === undefined ? {} : { eligibleAt }),
				...(before.completedAt === undefined ? {} : { completedAt: before.completedAt })
			};
			if (exhausted(before) && !exhausted(task)) task.eligibleAt = at;
			task = withCompletion(task, at);
			const unlogged = logSave(task, by);
			if (unlogged) return unlogged;
			save(task);
			if (dropped) rmSync(dropped, { force: true });
			publish();
			return savedAs(task);
		},
		createApproved(approval) {
			const id = approval.taskId;
			const existing = tasks.get(id);
			if (existing) return { ok: true, task: existing, existed: true };
			if (!ID.test(id)) return { ok: false, status: 400, errors: { task: '任務編號不對' } };
			if (existsSync(taskFile(id))) return { ok: false, status: 409, errors: { task: '這個任務編號已有一個讀不出來的任務檔' } };
			let input: AutomationTaskInput = approval.task;
			let brief: TaskSource['brief'];
			try {
				if (approval.brief && input.agent) {
					writeAtomic(approvedBrief(id), approval.brief.text);
					brief = { path: approvedBrief(id), from: approval.brief.path, sha256: createHash('sha256').update(approval.brief.text).digest('hex') };
					input = { ...input, agent: { ...input.agent, brief: brief.path } };
				}
			} catch (error) {
				return { ok: false, status: 500, errors: { brief: `核准的說明檔寫不進看板：${(error as Error).message}` } };
			}
			const dropCopy = () => brief && rmSync(brief.path, { force: true });
			// An event task's time must still be ahead of the approval and within its deadline.
			const approvedAt = Date.parse(approval.source.approvedAt);
			const checked = validateTask(asProposed(input), home, { approve: { at: Number.isNaN(approvedAt) ? now() : approvedAt } });
			if ('errors' in checked) {
				dropCopy();
				return { ok: false, status: 400, errors: checked.errors };
			}
			const time = now();
			const at = new Date(time).toISOString();
			const task: AutomationTask = {
				id, ...checked.task, paused: false, createdAt: at, updatedAt: at,
				source: { ...approval.source, ...(brief ? { brief } : {}) },
				...(checked.task.maxRuns === undefined ? {} : { runLimit: freshRunLimit(time) }),
				...(checked.task.schedule.type === 'hourly' ? { eligibleAt: time } : {})
			};
			const unlogged = logSave(task, { deviceId: approval.source.deviceId, proposalId: approval.source.proposalId });
			if (unlogged && !unlogged.ok) {
				dropCopy();
				return unlogged;
			}
			try {
				// The wait first: a task file is never there without its wait. It starts at the approval.
				if (task.event) writeWait(id, startWait(task.event.event, waitStart(task)));
				save(task);
			} catch (error) {
				dropCopy();
				rmSync(waitFile(id), { force: true });
				waits.delete(id);
				return { ok: false, status: 500, errors: { task: `任務檔寫不進去：${(error as Error).message}` } };
			}
			if (task.event) advance(task, now());
			publish();
			return { ok: true, task, existed: false };
		},
		setPaused(id, paused) {
			const before = tasks.get(id);
			if (!before) return null;
			const at = now();
			const task = { ...before, paused, updatedAt: new Date(at).toISOString() };
			if (task.schedule.type === 'hourly' && before.paused && !paused) task.eligibleAt = at;
			save(task);
			const wait = waits.get(id);
			// Resumed: the event counts from now; what happened while paused does not.
			if (task.event && wait && !wait.ended && before.paused && !paused) writeWait(id, startWait(task.event.event, now()));
			if (task.event) advance(task, now());
			publish();
			return task;
		},
		triggerNow(id) {
			const task = tasks.get(id);
			if (!task) return { ok: false, status: 404, message: '這個任務已不存在' };
			if (!task.event) return { ok: false, status: 409, message: '立即觸發只給事件任務；週期任務請按立即執行' };
			const view = eventView(task, runs.get(id) ?? []);
			if (view?.state === 'failed' || view?.state === 'unknown') return { ok: false, status: 409, message: '上一次接手沒有成功，請按重試接手' };
			if (!view?.canTrigger) return { ok: false, status: 409, message: `只有等待中的事件任務能立即觸發；現在是${EVENT_STATE_TEXT[view?.state ?? 'waiting']}` };
			const run = handOff(task, { cause: 'manual', at: now(), details: [] });
			publish();
			return { ok: true, run: latest(run) };
		},
		retryHandoff(id) {
			const task = tasks.get(id);
			if (!task) return { ok: false, status: 404, message: '這個任務已不存在' };
			if (!task.event) return { ok: false, status: 409, message: '只有事件任務能重試接手' };
			const last = latestHandoff(runs.get(id) ?? []);
			const view = eventView(task, runs.get(id) ?? []);
			if (!last || !view?.canRetry) return { ok: false, status: 409, message: busy(id) ? '接手正在進行，等它結束' : '只有接手失敗或接手結果不明時能重試接手' };
			log('INFO', 'automation', 'event_task_retry', { task_id: id, occurrence: last.handoff.occurrence, after: last.handoff.status });
			const run = handOff(task, last.handoff.event, last.handoff);
			publish();
			return { ok: true, run: latest(run) };
		},
		runNow(id) {
			const task = tasks.get(id);
			if (!task) return { ok: false, status: 404, message: '這個任務已不存在' };
			if (task.event) return { ok: false, status: 409, message: '事件任務請按立即觸發' };
			const running = (runs.get(id) ?? []).find(isOpen);
			if (running && openAsk(running)) return { ok: false, status: 409, message: '這個任務正在等你回覆，回覆或停止這次之後再執行' };
			if (running || children.has(id)) {
				const since = running ? new Date(running.startedAt).toLocaleTimeString('zh-TW', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: false }) : '';
				return { ok: false, status: 409, message: `這個任務正在跑${since ? `（${since} 開始）` : ''}，等這次結束再執行` };
			}
			if (!runnable(task)) return { ok: false, status: 409, message: '這個任務的設定不完整，不能執行' };
			const run = start(task, 'manual');
			publish();
			return { ok: true, run: (runs.get(id) ?? []).find((entry) => entry.id === run.id) ?? run };
		},
		async reply(id, input) {
			const task = tasks.get(id);
			if (!task) return { ok: false, status: 404, message: '這個任務已不存在' };
			const answerText = typeof input === 'string' ? input.trim() : '';
			if (!answerText) return { ok: false, status: 400, message: '請先寫回覆內容' };
			const run = (runs.get(id) ?? []).find((candidate) => openAsk(candidate));
			if (!run) return { ok: false, status: 409, message: '這個任務現在沒有在等你回覆，可能已經接著做了' };
			if (!run.sessionId || !options.agents) return { ok: false, status: 409, message: '還不知道這個 Agent 的對話，沒有送出；請打開 Agent 看即時畫面直接回覆' };
			if (replying.has(run.id)) return { ok: false, status: 409, message: '上一個回覆還在送，請稍等' };
			replying.add(run.id);
			const voice = actingVia() === 'voice';
			try {
				const agy = task.agent?.client === 'agy';
				if (agy) {
					const input = await options.agents.inputAfter('agy', run.sessionId, run.judgeAfter ?? -1);
					if (input) {
						const recorded = answer(task, run, input.text, ASK_SOURCE.terminal);
						return recorded ? { ok: true, run: recorded } : { ok: false, status: 409, message: '這次執行已不再等待回覆' };
					}
					if (!run.agentName || !run.agyProcess) return { ok: false, status: 409, message: '無法確認原本的 Antigravity 程序，請到 Herdr 查看。' };
				}
				const failed = await options.agents.send(run.sessionId, answerText, agy ? {
					target: { sessionId: run.sessionId, name: run.agentName!, tag: runTag(task.id, run.id), client: 'agy', agyProcess: run.agyProcess, workspace: run.agentWorkspace, folder: task.agent!.folder },
					cycle: `${run.id}-reply-${openAsk(run)!.askedAt}`
				} : undefined).catch((error: Error) => error.message);
				if (failed) return { ok: false, status: 502, message: `回覆沒有送到 Agent：${failed}` };
				const answered = answer(task, run, answerText, voice ? ACTING_VIA_TEXT.voice : ASK_SOURCE.board);
				// The run ended (past its limit, 停止這次) while the answer was on its way: nobody reads it.
				if (!answered) return { ok: false, status: 409, message: '送出時這次執行已經結束，回覆沒有記下' };
				return { ok: true, run: answered };
			} finally {
				replying.delete(run.id);
			}
		},
		stop(id) {
			if (!tasks.has(id)) return null;
			const running = (runs.get(id) ?? []).find(isOpen);
			const stopper = running && stoppers.get(running.id);
			if (!stopper) return false;
			stopper('stopped');
			return true;
		},
		carry(id, marker) {
			const task = tasks.get(id);
			if (!task) return { ok: false, status: 404, message: '這個任務已不存在' };
			const path = text(marker);
			if (!path) return { ok: false, status: 400, message: '請寫出原本的完成標記路徑（marker）' };
			const at = now();
			const run = record({ ...newRun(task, 'carried', at), endedAt: at, status: 'success', marker: path, reason: `沿用原紀錄：${path}` });
			publish();
			return { ok: true, run };
		},
		remove(id) {
			if (!tasks.has(id)) return { ok: false, status: 404, message: '這個任務已不存在' };
			if (busy(id)) return { ok: false, status: 409, message: '這個任務還有一次沒跑完，等它結束或按停止這次之後再刪除' };
			const task = tasks.get(id)!;
			// A controller away for it is no longer handed back: its 事件等待 record goes, and the user hears.
			const away = endAwaySafely(id, 'removed');
			if (away) options.notify?.({ type: 'event-notice', task, notice: 'controller-waiting', controller: away.hcomName });
			// The task file first: should the rest fail, what is left is never read as a task.
			rmSync(taskFile(id), { force: true });
			tasks.delete(id);
			runs.delete(id);
			missed.delete(id);
			waits.delete(id);
			try {
				for (const path of [runsFile(id), missedFile(id), join(outputDir, id), join(dir, 'review', id), approvedBrief(id), waitFile(id), awayFile(id)]) rmSync(path, { recursive: true, force: true });
			} finally {
				// The pages hear the task is gone even when a record of it could not be removed.
				publish();
			}
			return { ok: true };
		},
		dismissMissed(id) {
			if (!tasks.has(id)) return null;
			const open = openMissed(missed.get(id) ?? [], runs.get(id) ?? []);
			const at = now();
			for (const entry of open) recordMissed(id, { ...entry, dismissedAt: at });
			if (open.length) publish();
			return open.length;
		},
		away(controller, taskId, where) {
			const refuse = (status: number, error: Extract<Away, { ok: false }>['error'], message: string): Away => {
				log('WARNING', 'automation', 'event_task_away_refused', { task_id: typeof taskId === 'string' ? taskId : null, controller: controller.name, error });
				return { ok: false, status, error, message };
			};
			if (options.readOnly || !options.pausedDir) return refuse(500, 'board', '看板沒有暫停紀錄資料夾，不能寫事件等待');
			const task = typeof taskId === 'string' && ID.test(taskId) ? tasks.get(taskId) : undefined;
			if (!task?.event) return refuse(404, 'not-found', '找不到這個事件任務');
			const proposer = task.source?.proposer;
			if (controller.role !== 'controller' || !controller.sessionId || proposer?.sessionId !== controller.sessionId ||
				((controller.client === 'agy' || proposer.client === 'agy') && proposer.client !== controller.client))
				return refuse(403, 'not-yours', '只有註冊這個事件任務的主控能為它暫停並關閉自己');
			if (!resumes(task)) return refuse(409, 'not-resume', '這個事件任務由開新 Agent 接手：請照一般方式結束本輪再關掉自己，不寫事件等待');
			const view = eventView(task, runs.get(task.id) ?? []);
			if (view?.ended) return refuse(409, 'ended', `這個事件任務已經結束：${EVENT_STATE_TEXT[view.state]}`);
			if (view?.state === 'handing' || busy(task.id)) return refuse(409, 'busy', '這個事件任務正在接手，看板正把事件交給你；不用關掉自己');
			// One pause record per session: a controller waits for one task at a time, and one whose link is paused waits for nothing.
			const other = [...awayCache.values()].find((entry) => entry.sessionId === controller.sessionId && entry.taskId !== task.id);
			if (other) return refuse(409, 'other-wait', `你已經在等事件任務 ${other.taskId}；一個主控一次只等一個事件任務`);
			const record = readPauses(options.pausedDir).get(controller.sessionId);
			if (record && !(isEventWait(record) && record.task_id === task.id)) return refuse(409, 'other-wait', '看板記著你的 HCOM 通訊已暫停，不能再寫事件等待');
			if (!where.workspace) return refuse(409, 'no-place', '看板的 Herdr 清單上找不到你，不知道之後要在哪個工作區接回你；不要關掉自己，稍後再試');
			const before = readAway(task.id);
			if (controller.client === 'agy' && closings.has(task.id) && before?.agyProcess?.pid === controller.pid && before.agyProcess.ticks === controller.startTime)
				return { ok: true, task, away: before, existed: true };
			const away: EventAway = { version: 1, taskId: task.id, sessionId: controller.sessionId, hcomName: controller.name, client: controller.client, pane: where.pane, workspace: where.workspace, pausedAt: new Date(now()).toISOString(),
				...(controller.client === 'agy' && { agyProcess: { pid: controller.pid, ticks: controller.startTime } }) };
			try {
				// The away file first: a record is always written again from it at the next start.
				writeAway(away);
				writeAwayPause(away);
			} catch (error) {
				// As it was: the controller is told not to close, so nothing says it is away.
				try {
					if (before) writeAway(before);
					else {
						rmSync(awayFile(task.id), { force: true });
						awayCache.delete(task.id);
					}
				} catch {
					// Read again at the next start.
				}
				return refuse(500, 'board', `事件等待寫不進去，不要關掉自己：${(error as Error).message}`);
			}
			log('INFO', 'automation', 'event_task_away', { task_id: task.id, controller: away.hcomName, existed: before !== null });
			const closing = new Promise<void>((done) => setTimeout(done, where.closeAfterMs).unref?.())
				.then(async () => {
					const still = readAway(task.id);
					// Handed back, deleted or ended meanwhile, or its event is on its way to it now: left open.
					if (closed || (away.agyProcess ? still !== away : still?.pausedAt !== away.pausedAt) || busy(task.id)) return void log('INFO', 'automation', 'event_task_away_left_open', { task_id: task.id, controller: away.hcomName });
					await where.close(away, away.agyProcess && (() => {
						if (closed || readAway(task.id) !== away || busy(task.id)) return false;
						writeAway({ ...away, closeDispatched: true });
						return true;
					}));
				})
				.catch((error: Error) => log('ERROR', 'automation', 'event_task_away_unclosed', { task_id: task.id, controller: away.hcomName, reason: error.message }))
				.finally(() => {
					if (closings.get(task.id) === closing) closings.delete(task.id);
				});
			closings.set(task.id, closing);
			publish();
			return { ok: true, task, away, existed: before !== null };
		},
		aways() {
			const found = new Map<string, EventWaiting>();
			// Read only, the shared 事件等待 record alone says so: it names the task.
			if (options.readOnly) {
				for (const [sessionId, record] of options.pausedDir ? readPauses(options.pausedDir) : []) {
					if (isEventWait(record)) found.set(sessionId, { taskId: record.task_id!, taskName: tasks.get(record.task_id!)?.name ?? record.task_id!, since: record.paused_at });
				}
				return found;
			}
			if (!awayCache.size || !options.pausedDir) return found;
			const records = readPauses(options.pausedDir);
			for (const away of awayCache.values()) {
				const task = tasks.get(away.taskId);
				const record = records.get(away.sessionId);
				if (task && isEventWait(record) && record.task_id === task.id) found.set(away.sessionId, { taskId: task.id, taskName: task.name, since: away.pausedAt });
			}
			return found;
		},
		output(taskId, runId) {
			if (!ID.test(taskId)) return null;
			reread();
			const run = (runs.get(taskId) ?? []).find((entry) => entry.id === runId);
			if (!run?.output) return null;
			try {
				return readFileSync(join(dir, run.output), 'utf8');
			} catch {
				return null;
			}
		},
		run(taskId, runId) {
			reread();
			return (runs.get(taskId) ?? []).find((entry) => entry.id === runId) ?? null;
		},
		recorded(sessionId) {
			reread();
			return findRecorded(sessionId, [...tasks.values()].map((task) => ({ task, runs: runs.get(task.id) ?? [] })));
		},
		idle: async () => {
			while (children.size) await Promise.all(children.values());
		},
		close() {
			closed = true;
			clearInterval(ticker);
			clearImmediate(firstCheck);
			process.off('exit', endGroups);
			endGroups();
		}
	};
}
