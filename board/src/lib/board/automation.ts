// The 自動化 tab's tasks as the board keeps them, and the rules every part reads them by: which
// period a time falls in, whether a day is inside a task's run window, when the next automatic try
// is due and what a task's state this period is. Pure: every day, period and set time is read in
// Asia/Taipei whatever the host's zone, times are kept as UTC milliseconds, and the page only words
// what the server sent.
import type { UnattendedScope } from './unattended.ts';
import type { EventSettings, EventTaskView, RunHandoff } from './event-tasks.ts';
import { CLIENT_LABEL, type LaunchClient } from './launch.ts';

/** Monday is 1, Sunday 7: a week runs Monday to Sunday and a weekly window never wraps past Sunday. */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type AutomationSchedule =
	| { type: 'monthly'; fromDay: number; toDay: number }
	| { type: 'weekly'; fromWeekday: Weekday; toWeekday: Weekday }
	| { type: 'hourly'; minute: number }
	| DailySchedule;

/** Every N days (#692): the days cut into blocks of `everyDays` from `startDate`, each block one
 *  period run on its first day only. Without `everyDays` (every task saved before #692, and every
 *  N = 1 task) it is every day, with no start date. */
export interface DailySchedule {
	type: 'daily';
	/** 2–365; absent means 1. */
	everyDays?: number;
	/** YYYY-MM-DD in Asia/Taipei, the first block's first day; present exactly when `everyDays` is. */
	startDate?: string;
}

export const MAX_EVERY_DAYS = 365;
export const MAX_RUN_LIMIT = 9999;
export const HOURLY_AGENT_NOTICE = '一整天最多跑 24 次，每次都會使用額度。';
/** A daily schedule's N: 1 when not set. */
export const everyDaysOf = (schedule: DailySchedule) => schedule.everyDays ?? 1;

export type ScheduleType = AutomationSchedule['type'];

/** A check that costs no model quota, run after a command task ends. */
export type FixedCheck = { type: 'file'; path: string } | { type: 'output'; text: string };

export interface CommandSpec {
	command: string;
	/** As the user typed it; `~` is the board user's home. */
	folder: string;
	checks: FixedCheck[];
}

export type AgentClient = LaunchClient;
export const AGENT_EFFORTS = ['low', 'medium', 'high'] as const;
export const AGY_AUTOMATION_EFFORTS = [...AGENT_EFFORTS, 'xhigh', 'max'] as const;
export type AgentEffort = (typeof AGY_AUTOMATION_EFFORTS)[number] | null;

export interface AgentSpec {
	client: AgentClient;
	model: string;
	effort: AgentEffort;
	folder: string;
	/** The task brief: relative to the folder, or absolute. */
	brief: string;
	/** Set: the run opens a LAT controller that starts its round in unattended mode with this grant
	 *  (#625). The user filling it on the board is the user turning the grant on for that round. */
	unattended?: TaskUnattended;
	/** `demo`: the agent publishes its report as a demo web page and puts the board address in its
	 *  final reply (#708). Absent is 口頭: it reports in its final reply, as before. */
	report?: 'demo';
}

/** An agent task's unattended grant, as the user filled it on the form. Its time limit is the
 *  task's own limit in whole hours (`grantHours`); quota running out always stops it. */
export interface TaskUnattended {
	goal: string;
	done: string[];
	scope: UnattendedScope;
}

/** The grant's time limit for a task's limit: whole hours, rounded up. */
export const grantHours = (limitMinutes: number) => Math.ceil(limitMinutes / 60);

export interface ReviewSpec {
	/** 跑完後請 Agent 檢查. */
	enabled: boolean;
	/** One item per line of the form's box. */
	checklist: string[];
	/** The checking agent: by default the other client than the task's own agent. */
	client: AgentClient;
	/** Empty only while the check is off and none was chosen. */
	model: string;
	effort: AgentEffort;
}

/** The checking agent's client when none is chosen: the other one than the task's agent; a command task's is Codex. */
export const defaultReviewClient = (kind: 'command' | 'agent', agentClient?: AgentClient): AgentClient =>
	kind === 'agent' && agentClient === 'codex' ? 'claude' : 'codex';

/** Each client's model a checking agent starts with until one is chosen, from the host's model
 *  settings (`model-config.ts`); why they could not be read otherwise. */
export type ReviewModels = Record<Exclude<AgentClient, 'agy'>, string> | { failure: string };

/** What `GET /api/models` answers: the models the 自動化 form offers. */
export interface TaskModels {
	models: Record<AgentClient, string[]>;
	agyEfforts?: NonNullable<AgentEffort>[];
	review: ReviewModels;
	/** What is wrong with the host's model settings; null when nothing is. */
	notice: string | null;
}

export const EFFORT_TEXT: Record<NonNullable<AgentEffort>, string> = { low: '低', medium: '中', high: '高', xhigh: '極高', max: '最高' };
export const effortName = (effort: AgentEffort) => effort === null ? '用預設' : EFFORT_TEXT[effort];
export const clientName = (client: AgentClient) => CLIENT_LABEL[client];

export interface AutomationAgyProcess {
	pid: number;
	ticks: number;
	boot: string;
}

export interface AutomationAgyPrompt {
	text: string;
	sentAt: number;
	confirmed?: true;
}

/** What the form edits. A task that succeeds in a period does not run again that period: fixed, not a field. */
export interface AutomationTaskInput {
	name: string;
	schedule: AutomationSchedule;
	/** HH:MM in Asia/Taipei, present for schedules other than hourly. */
	time?: string;
	maxRuns?: number;
	limitMinutes: number;
	kind: 'command' | 'agent';
	command?: CommandSpec;
	agent?: AgentSpec;
	review: ReviewSpec;
	/** 觸發方式: absent is 週期 (every task before #763, read as it is); `event` is a 事件任務, made only
	 *  from an approved controller's proposal. An event task is an agent task whose run is its 開新
	 *  Agent handoff; its `schedule` and `time` are fixed fillers nothing schedules by. */
	trigger?: 'event';
	/** Set exactly when `trigger` is `event`. */
	event?: EventSettings;
}

/** Where a task came from when it was not the user's own 新增任務: an agent's 任務提案 the user
 *  approved with the board's passkey (#760). Kept through edits; only the brief part goes once the
 *  brief path is changed. */
export interface TaskSource {
	kind: 'proposal';
	proposalId: string;
	/** The proposer as the board verified it when the proposal came in. */
	proposer: { name: string; client: AgentClient | 'agy'; role: 'controller' | 'agent' | 'unknown'; folder: string; sessionId: string | null };
	proposedAt: string;
	approvedAt: string;
	/** The logged-in device that approved, and the board passkey it signed with. */
	deviceId: string;
	passkeyId: string;
	/** An agent task's brief as approved: the board's own copy, which the task's brief path names
	 *  while this is here (核准時的版本); `from` is where the agent had it. */
	brief?: { path: string; from: string; sha256: string };
}

export interface AutomationTask extends AutomationTaskInput {
	id: string;
	paused: boolean;
	createdAt: string;
	updatedAt: string;
	source?: TaskSource;
	runLimit?: { cycle: string; since: number; used: number };
	/** The earliest eligible set time, recorded when an hourly schedule starts or a task is reactivated. */
	eligibleAt?: number;
	completedAt?: number;
}

/** 自動、手動、預覽、沿用原紀錄、事件: `event` is an event task's handoff, whatever caused it (its
 *  `handoff.event.cause`). */
export type RunTrigger = 'auto' | 'manual' | 'preview' | 'carried' | 'event';

/** `skipped`: an automatic try came due while the task still ran; it is recorded and counts as the day's try. */
export type RunStatus = 'running' | 'success' | 'failed' | 'timeout' | 'stopped' | 'config-error' | 'quota' | 'skipped';

export interface CheckResult {
	/** The check as the user reads it, e.g. 檔案存在：backup/db.gz. */
	label: string;
	ok: boolean;
	/** Why it did not pass, when there is more to say than the label. */
	detail?: string;
}

/** One run as its record says now; the record file holds it as a line at the start and one at the end. */
export interface AutomationRun {
	id: string;
	taskId: string;
	trigger: RunTrigger;
	/** The period the run belongs to: the one its start fell in, kept whatever happens after. */
	period: string;
	startedAt: number;
	endedAt?: number;
	status: RunStatus;
	/** The allowance and ordinal committed with a scheduled start, before dispatch. */
	runCharge?: { cycle: string; ordinal: number };
	/** A command's exit code; null when it was ended by a signal. */
	exitCode?: number | null;
	/** The command's process. */
	pid?: number;
	/** An agent run's HCOM name, once hcom gave it. */
	agentName?: string;
	/** When hcom gave the name: a launch with no session long after this failed to start (#702). */
	launchedAt?: number;
	/** An agent run's session, once hcom listed it: its page on the board. */
	sessionId?: string;
	agyProcess?: AutomationAgyProcess;
	agyPrompt?: AutomationAgyPrompt;
	agyWaitingForTerminal?: boolean;
	/** The Herdr workspace its agent opened in, for a resume there. */
	agentWorkspace?: string;
	/** Replies of the conversation at or before this position came before the latest resume. */
	judgeAfter?: number;
	/** Old records only: the codex-multi-auth account the run's agent ran on, before CPA (#710); new runs never write it. */
	codexAccount?: number;
	/** Old records only: each switch of Codex account the run made, in words; new runs never write it. */
	accountSwitches?: string[];
	/** What the board did on the way about the Codex usage limit, in words (額度用完，已原地續作). */
	quotaNotes?: string[];
	/** The continue message sent after the first usage limit (#710): see `QuotaContinue`. */
	quotaContinue?: QuotaContinue | null;
	/** The agent could not be closed after the run ended: why. */
	closeError?: string;
	checks?: CheckResult[];
	/** Why it failed or was cut short, in words for the user. */
	reason?: string;
	/** Where the kept output is, relative to the board's automation folder. */
	output?: string;
	/** The output was longer than what is kept: only its end is. */
	outputTruncated?: boolean;
	/** 沿用原紀錄: the project's own done marker this record stands for. */
	marker?: string;
	/** The checking agent's work on a run that succeeded, while it checks and once it judged; a fail makes a red card. */
	review?: RunReview;
	/** The questions the agent asked while it ran (ASK: …) and the answers it got (#605); the checking agent reads them. */
	asks?: RunAsk[];
	/** A first check that judged FAIL sent the run back to its agent once (#690): that round. */
	fix?: RunFix;
	/** Once the agent replied: the first check, while `review` is the second, final one. */
	firstReview?: RunReview;
	/** An event task's handoff attempt (#763): written before its agent is launched. */
	handoff?: RunHandoff;
	/** A check made before the schedule runs a period again after a run of it failed (#751): it
	 *  starts no task agent. Success once it found the period's results there; skipped otherwise,
	 *  and the rerun follows. */
	precheck?: RunPrecheck;
}

/** How a period's failed run was looked at again before a rerun (#751): by the checking agent against
 *  the checklist (`review`), or, with no checklist, by the failed run's conversation's last reply. */
export interface RunPrecheck {
	/** The failed run whose period it is. */
	of: string;
	by: 'review' | 'reply';
	/** `reply`: when the DONE that came after the failure was written. */
	repliedAt?: number;
}

/** Run statuses that a rerun of the period is checked before (#751): the agent may have been taken
 *  back and finished the work after the board judged it. A success whose check ended without a pass
 *  is one too. */
export const PRECHECKED: readonly RunStatus[] = ['failed', 'timeout', 'quota', 'stopped'];

/** The one continue message a run's Codex agent got after its first usage limit: the conversation's
 *  position when it was sent, and the position of the user input that read it, once seen. */
export interface QuotaContinue {
	after: number;
	/** How many times the screen showed the usage-limit text when it was sent: more later is a new stop. */
	shown?: number;
	read?: number;
}

/** How long the agent sent back after a failed check has, unless the task says otherwise. */
export const FIX_LIMIT_MINUTES = 30;

/** The round a first check that judged FAIL opens (#690): the task's own agent resumed with the items
 *  that failed, to fix each within the task's own grant or dispute it. Its reply goes to a second
 *  check; with no reply (could not resume, past its limit, out of quota, stopped) the first FAIL stands. */
export interface RunFix {
	/** `fixing` counts as the task still running; `replied` is followed by the second check. */
	status: 'fixing' | 'replied' | 'failed';
	startedAt: number;
	endedAt?: number;
	limitMinutes: number;
	/** The agent as hcom lists it once resumed; the run's own session and workspace otherwise. */
	agentName?: string;
	sessionId?: string;
	agyProcess?: AutomationAgyProcess;
	agyWaitingForTerminal?: boolean;
	judgeAfter?: number;
	/** When the agent was resumed with the failed items: only replies after that count. */
	resumedAt?: number;
	codexAccount?: number;
	accountSwitches?: string[];
	quotaNotes?: string[];
	quotaContinue?: QuotaContinue | null;
	closeError?: string;
	/** The agent's last reply: each item fixed or disputed. */
	reply?: string;
	/** Why it ended with no reply. */
	reason?: string;
	ended?: 'stopped' | 'timeout' | 'quota';
}

/** One question of a run's agent and the answer it got. */
export interface RunAsk {
	question: string;
	askedAt: number;
	answer?: string;
	answeredAt?: number;
	/** Where the answer came from: the board or the agent's terminal. */
	source?: string;
}

/** The checking agent's verdict on one checklist item. */
export interface ReviewItem {
	label: string;
	ok: boolean;
	reason?: string;
}

/** `checking` counts as the task still running. `error`: it ended without a verdict (past the limit,
 *  gone, out of quota, could not start, replied in another form, stopped). */
export type ReviewStatus = 'checking' | 'pass' | 'fail' | 'error';

/** The checking agent of a run: its settings when it started, its agent kept as a run's own is,
 *  and its verdict item by item. */
export interface RunReview {
	status: ReviewStatus;
	startedAt: number;
	endedAt?: number;
	client: AgentClient;
	model: string;
	effort: AgentEffort;
	/** Its brief, relative to the board's automation folder. */
	brief?: string;
	agentName?: string;
	launchedAt?: number;
	sessionId?: string;
	agyProcess?: AutomationAgyProcess;
	agyPrompt?: AutomationAgyPrompt;
	agyWaitingForTerminal?: boolean;
	agentWorkspace?: string;
	judgeAfter?: number;
	codexAccount?: number;
	accountSwitches?: string[];
	quotaNotes?: string[];
	quotaContinue?: QuotaContinue | null;
	closeError?: string;
	items?: ReviewItem[];
	/** Why it ended without a verdict, or why a PASS was not taken as one. */
	reason?: string;
	/** How a check with no verdict ended, when it was 停止這次, past the limit or out of quota: its
	 *  label and card say so as a run's would. */
	ended?: 'stopped' | 'timeout' | 'quota';
}

/** A period's run window: its first moment and the moment after its last day. */
export interface RunWindow {
	period: string;
	from: number;
	to: number;
}

/** A period whose whole window passed with no run at all, while the task was not paused. */
export interface MissedPeriod extends RunWindow {
	recordedAt: number;
	/** 這期就算了: no longer shown. */
	dismissedAt?: number;
}

/** A task's state this period, as the list's pill shows it. */
/** `asking`: the run's agent asked the user something (ASK:) and waits for the answer. */
export type TaskState = 'running' | 'asking' | 'paused' | 'done' | 'completed' | 'failed' | 'check-failed' | 'missed' | 'waiting';

export interface AutomationTaskView {
	task: AutomationTask;
	state: TaskState;
	/** When the next automatic try is due; null when paused or none is in sight. */
	nextAt: number | null;
	/** Newest first, the latest few. */
	runs: AutomationRun[];
	/** Missed periods still to be handled (not dismissed, no run since), oldest first. */
	missed: MissedPeriod[];
	/** An agent task whose client has not trusted its folder (#703). The board trusts it itself
	 *  before a run starts, and asks the user first when the folder holds extra settings (#775). Absent when trusted or when the client's settings cannot tell. */
	folderUntrusted?: true;
	/** An event task's wait and what it offers; absent for a 週期 task. */
	event?: EventTaskView;
}

/** A task file the board could not read: shown as an error, never taken for an empty task. */
export interface BrokenTask {
	file: string;
	error: string;
}

export interface AutomationSnapshot {
	/** Grows with every change, so a page keeps only the newest of two it hears. */
	revision: number;
	/** Asia/Taipei: every time shown is in it. */
	timeZone: string;
	tasks: AutomationTaskView[];
	broken: BrokenTask[];
}

/** The zone every day, period and set time is read in, whatever the host's own. */
export const TIME_ZONE = 'Asia/Taipei';
/** Asia/Taipei has kept UTC+8 with no daylight saving since 1980, so its days are fixed offsets of UTC. */
const OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;

export const EMPTY_AUTOMATION: AutomationSnapshot = { revision: 0, timeZone: TIME_ZONE, tasks: [], broken: [] };

const WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日'];
export const weekdayName = (day: number) => WEEKDAY_NAMES[day - 1] ?? '?';

/** The run window as the list shows it: 每月 1–5 日 10:00, 每週一至三 09:00, 每天 03:00, 每 2 天 07:00. */
export function scheduleText(schedule: AutomationSchedule, time?: string): string {
	if (schedule.type === 'hourly') return `每小時第 ${schedule.minute} 分`;
	if (schedule.type === 'daily') return everyDaysOf(schedule) > 1 ? `每 ${schedule.everyDays} 天 ${time}` : `每天 ${time}`;
	if (schedule.type === 'weekly') {
		const { fromWeekday: from, toWeekday: to } = schedule;
		return `每週${weekdayName(from)}${from === to ? '' : `至${weekdayName(to)}`} ${time}`;
	}
	const { fromDay: from, toDay: to } = schedule;
	return `每月 ${from === to ? from : `${from}–${to}`} 日 ${time}`;
}

export const kindText = (kind: AutomationTask['kind']) => (kind === 'command' ? '指令' : 'Agent');

/** A calendar day in Asia/Taipei. */
interface Day {
	year: number;
	/** 1–12. */
	month: number;
	day: number;
	weekday: Weekday;
}

const pad = (value: number) => String(value).padStart(2, '0');

function dayOf(time: number): Day {
	const date = new Date(time + OFFSET_MS);
	const weekday = date.getUTCDay();
	return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), weekday: (weekday === 0 ? 7 : weekday) as Weekday };
}

/** The first moment of a day in Asia/Taipei; a day past the month's end runs on into the next. */
const dayStart = (year: number, month: number, day: number) => Date.UTC(year, month - 1, day) - OFFSET_MS;
const startOf = (day: Day) => dayStart(day.year, day.month, day.day);
const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const dayId = (day: Day) => `${day.year}-${pad(day.month)}-${pad(day.day)}`;
const HOUR_MS = 3_600_000;
const hourStart = (time: number) => Math.floor((time + OFFSET_MS) / HOUR_MS) * HOUR_MS - OFFSET_MS;

/** A YYYY-MM-DD that names a real day: its first moment in Asia/Taipei, else null. */
export function parseDate(text: string): number | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	if (!match) return null;
	const [year, month, day] = match.slice(1).map(Number);
	// Date.UTC reads years 0–99 as 1900–1999: those are not taken.
	if (year < 1000 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
	return dayStart(year, month, day);
}

/** The day `time` falls in, as YYYY-MM-DD in Asia/Taipei: a new every-N-days task's start date. */
export const dateOf = (time: number) => dayId(dayOf(time));

/** The first moment of an every-N-days schedule's start date; null for every day (N = 1). */
function blocksStart(schedule: AutomationSchedule): number | null {
	if (schedule.type !== 'daily' || everyDaysOf(schedule) < 2 || !schedule.startDate) return null;
	return parseDate(schedule.startDate);
}

/** Whether an every-N-days schedule has begun by `time`: false only before its start date. */
export function scheduleStarted(schedule: AutomationSchedule, time: number): boolean {
	const start = blocksStart(schedule);
	return start === null || startOf(dayOf(time)) >= start;
}

/** The N-day block a time falls in: its first day's first moment, and whether the block starts on
 *  or after the start date (blocks before it are counted back from it and have no run window). */
function blockOf(schedule: DailySchedule, time: number): { first: number; started: boolean } {
	const today = startOf(dayOf(time));
	const every = everyDaysOf(schedule);
	const start = blocksStart(schedule);
	if (start === null) return { first: today, started: true };
	const index = Math.floor(Math.round((today - start) / DAY_MS) / every);
	return { first: start + index * every * DAY_MS, started: index >= 0 };
}

/** The period a time falls in: the month (2026-11), the week by its Monday (2026-W11-09) or the
 *  every-N-days block by its first day (2026-11-13; with N = 1 the day itself). */
export function periodOf(schedule: AutomationSchedule, time: number): string {
	const day = dayOf(time);
	if (schedule.type === 'hourly') return `${dayId(day)}T${pad(Math.floor((time - startOf(day)) / HOUR_MS))}`;
	if (schedule.type === 'monthly') return `${day.year}-${pad(day.month)}`;
	if (schedule.type === 'daily') return dayId(dayOf(blockOf(schedule, time).first));
	const monday = dayOf(dayStart(day.year, day.month, day.day - (day.weekday - 1)));
	return `${monday.year}-W${pad(monday.month)}-${pad(monday.day)}`;
}

/** The run window of the period a time falls in: its first moment and the moment after its last
 *  day. A month shorter than the window ends it on its last day. An every-N-days block's window is
 *  its first day; a block before the start date has an empty one. */
export function windowOf(schedule: AutomationSchedule, time: number): RunWindow {
	const day = dayOf(time);
	const period = periodOf(schedule, time);
	if (schedule.type === 'hourly') {
		const from = hourStart(time);
		return { period, from, to: from + HOUR_MS };
	}
	if (schedule.type === 'daily') {
		// Only the block's first day is its window; a block before the start date has none (from = to).
		const { first, started } = blockOf(schedule, time);
		return { period, from: first, to: started ? first + DAY_MS : first };
	}
	if (schedule.type === 'weekly') {
		const monday = startOf(day) - (day.weekday - 1) * DAY_MS;
		return { period, from: monday + (schedule.fromWeekday - 1) * DAY_MS, to: monday + schedule.toWeekday * DAY_MS };
	}
	const last = daysInMonth(day.year, day.month);
	const from = dayStart(day.year, day.month, Math.min(schedule.fromDay, last));
	return { period, from, to: dayStart(day.year, day.month, Math.min(schedule.toDay, last)) + DAY_MS };
}

/** Whether a day is inside the run window; the window's last day counts to its end. */
export function inWindow(schedule: AutomationSchedule, time: number): boolean {
	const { from, to } = windowOf(schedule, time);
	return time >= from && time < to;
}

/** How far back a check looks: a board off for years still starts in a moment. */
const LOOK_BACK_DAYS = 3_660;

/** The windows that ended after `after` and by `upTo`, oldest first, from the last LOOK_BACK_DAYS days. */
export function endedWindows(schedule: AutomationSchedule, after: number, upTo: number): RunWindow[] {
	if (schedule.type === 'hourly') return [];
	const found = new Map<string, RunWindow>();
	const first = Math.max(after, upTo - LOOK_BACK_DAYS * DAY_MS);
	for (let time = startOf(dayOf(first)); time <= upTo; time += DAY_MS) {
		const window = windowOf(schedule, time + DAY_MS / 2);
		if (window.to > window.from && window.to > after && window.to <= upTo) found.set(window.period, window);
	}
	return [...found.values()];
}

/** The set time on the day `time` falls in. */
function atTime(time: number, hhmm: string): number {
	const [hours, minutes] = hhmm.split(':').map(Number);
	return startOf(dayOf(time)) + (hours * 60 + minutes) * 60_000;
}

/** Whether two times fall on the same day in Asia/Taipei. */
export const sameDay = (a: number, b: number) => startOf(dayOf(a)) === startOf(dayOf(b));

/** Runs that settle a period: any run but a preview that ended in success, and passed its check when it had one. */
export const succeeded = (run: AutomationRun) => run.trigger !== 'preview' && run.status === 'success' && (!run.review || run.review.status === 'pass');
/** The run is still going: running, or its checking agent is still at it. Either way the task is busy. */
export const isOpen = (run: Pick<AutomationRun, 'status' | 'review' | 'fix'>) => run.status === 'running' || run.review?.status === 'checking' || run.fix?.status === 'fixing';

export const exhausted = (task: AutomationTask) => task.maxRuns !== undefined && (task.runLimit?.used ?? 0) >= task.maxRuns;

export const isCompleted = (task: AutomationTask, runs: readonly AutomationRun[], prechecking = false) =>
	exhausted(task) && !prechecking && !runs.some(isOpen);

export const runLimitText = (task: AutomationTask) => `已跑 ${task.runLimit?.used ?? 0}／${task.maxRuns} 次`;

export function chargeForStart(task: AutomationTask, trigger: RunTrigger): AutomationRun['runCharge'] {
	if (trigger !== 'auto' || !task.runLimit) return undefined;
	return { cycle: task.runLimit.cycle, ordinal: task.runLimit.used + 1 };
}

/** Recover a start written just before a restart. The checkpoint also survives log retention. */
export function accountedRuns(limit: NonNullable<AutomationTask['runLimit']>, runs: readonly AutomationRun[]): number {
	let used = limit.used;
	for (const run of runs) {
		const charge = run.runCharge;
		if (charge?.cycle === limit.cycle && Number.isSafeInteger(charge.ordinal) && run.trigger === 'auto' && !run.precheck) {
			used = Math.max(used, charge.ordinal);
		}
	}
	return used;
}
/** The question a running run's agent waits on: its last one, while unanswered. */
export function openAsk(run: Pick<AutomationRun, 'status' | 'asks'>): RunAsk | undefined {
	const last = run.status === 'running' ? run.asks?.at(-1) : undefined;
	return last && last.answeredAt === undefined ? last : undefined;
}
/** How long a run waited on the user: each question from asked to answered, an unanswered one up to
 *  `now`. Spans are kept inside the run's start and `now`, so a clock that went back takes off nothing. */
export function waitedMs(run: Pick<AutomationRun, 'startedAt' | 'asks'>, now: number): number {
	let waited = 0;
	for (const ask of run.asks ?? []) {
		const from = Math.max(ask.askedAt, run.startedAt);
		const to = Math.min(ask.answeredAt ?? now, now);
		if (to > from) waited += to - from;
	}
	return waited;
}
/** How long a run's agent has worked: from its start to `now`, less the time it waited on the user
 *  (#675). The limit counts only this; the record's asks carry it over a board restart. */
export const workedMs = (run: Pick<AutomationRun, 'startedAt' | 'asks'>, now: number) => Math.max(0, now - run.startedAt - waitedMs(run, now));
/** The run has worked its limit: the one rule every place that stops a run past its limit goes by. */
export const pastLimit = (run: Pick<AutomationRun, 'startedAt' | 'asks'>, limitMinutes: number, now: number) => workedMs(run, now) >= limitMinutes * 60_000;
/** Whole minutes in words: `25 分鐘`, `5 小時`, `2 小時 5 分鐘`. */
export function spanText(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 60_000));
	const hours = Math.floor(total / 60);
	const minutes = total % 60;
	return hours ? `${hours} 小時${minutes ? ` ${minutes} 分鐘` : ''}` : `${minutes} 分鐘`;
}
/** A running run's time so far: worked minutes, and the waiting left out when there was any. */
export function workedText(run: Pick<AutomationRun, 'startedAt' | 'asks'>, now: number): string {
	const waited = waitedMs(run, now);
	const worked = `已跑 ${Math.max(0, Math.floor(workedMs(run, now) / 60_000))} 分鐘`;
	return waited >= 60_000 ? `${worked}（扣掉等你回覆 ${spanText(waited)}）` : worked;
}
/** Where an answer came from, as the record shows it: the board's reply box or the agent's own terminal. */
export const ASK_SOURCE = { board: '看板', terminal: '終端' } as const;
/** The first line of a question: a yellow card's title and the start of its push. */
export const askFirstLine = (question: string) => question.trim().split('\n')[0].trim();
/** Its check ended without a pass: failed, or could not judge (stopped by the user aside, unless a
 *  first check had failed already). Not while its agent is still sent back to fix it. */
export const reviewFailed = (run: Pick<AutomationRun, 'status' | 'review' | 'fix' | 'firstReview'>) =>
	run.status === 'success' &&
	run.fix?.status !== 'fixing' &&
	(run.review?.status === 'fail' || (run.review?.status === 'error' && (run.review.ended !== 'stopped' || run.firstReview !== undefined)));
/** What a run's label says: its own status, or how its check ended when that went otherwise than a pass. */
export function runLabel(run: Pick<AutomationRun, 'status' | 'review' | 'asks' | 'fix' | 'firstReview' | 'precheck'>): { text: string; key: string } {
	if (openAsk(run)) return { text: STATE_TEXT.asking, key: 'asking' };
	if (run.precheck && run.review?.status === 'checking') return { text: '▶ 重跑前核對中', key: 'running' };
	if (run.precheck && run.status === 'skipped') return { text: run.review?.status === 'fail' ? '↻ 核對沒過，重跑' : '↻ 核對沒做完，重跑', key: 'skipped' };
	const review = run.status === 'success' ? run.review : undefined;
	if (!review || review.status === 'pass') return { text: RUN_STATUS_TEXT[run.status], key: run.status };
	if (run.fix?.status === 'fixing') return { text: '↻ 交回修正中', key: 'running' };
	if (review.status === 'checking') return { text: run.firstReview ? '▶ 第二次檢查中' : '▶ 檢查中', key: 'running' };
	if (review.status === 'error' && review.ended && !(review.ended === 'stopped' && run.firstReview)) return { text: RUN_STATUS_TEXT[review.ended], key: review.ended };
	return { text: STATE_TEXT['check-failed'], key: 'check-failed' };
}
/** An automatic try made on the day `time` falls in: whatever it ended in, it is the day's one. */
/** A check before a rerun (#751) counts while it is open or when the user stopped it: the rerun then
 *  waits for the next day, which checks again. */
export const triedOn = (runs: readonly AutomationRun[], time: number) => runs.some((run) => run.trigger === 'auto' && (!run.precheck || run.status === 'stopped' || isOpen(run)) && sameDay(run.startedAt, time));

/** The failed run of the period at `now` whose results are to be checked before a rerun (#751): the
 *  period's latest run, when it failed and no check of it was made since. Null on a first try. */
export function precheckDue(task: AutomationTask, runs: readonly AutomationRun[], now: number): AutomationRun | null {
	if (task.schedule.type === 'hourly') return null;
	const period = periodOf(task.schedule, now);
	const own = runs.filter((run) => run.period === period && run.trigger !== 'preview' && run.trigger !== 'carried');
	const latest = own.filter((run) => !run.precheck && run.status !== 'skipped').reduce<AutomationRun | undefined>((last, run) => (!last || run.startedAt > last.startedAt ? run : last), undefined);
	if (!latest || isOpen(latest)) return null;
	const checkEnded = latest.status === 'success' && latest.review !== undefined && latest.review.status !== 'pass';
	if (!PRECHECKED.includes(latest.status) && !checkEnded) return null;
	// One the user stopped did not look: the next day's rerun is checked again.
	return own.some((run) => run.precheck?.of === latest.id && run.status !== 'stopped') ? null : latest;
}

/** The set time of the current hour or day's try. A time already passed is due now, so a restart
 *  catches up. The caller checks whether a previous run is still open. */
export function dueToday(task: AutomationTask, runs: readonly AutomationRun[], now: number): number | null {
	if (task.paused || exhausted(task)) return null;
	if (task.schedule.type === 'hourly') return hourlyDueAt(task, runs, now);
	if (!inWindow(task.schedule, now) || triedOn(runs, now)) return null;
	const period = periodOf(task.schedule, now);
	if (runs.some((run) => run.period === period && succeeded(run))) return null;
	const due = setTime(task, now);
	return eligibleForSchedule(task, due) ? due : null;
}

const eligibleForSchedule = (task: AutomationTask, due: number) => task.eligibleAt === undefined || due >= task.eligibleAt;

const setTime = (task: AutomationTask, time: number) => task.schedule.type === 'hourly'
	? hourStart(time) + task.schedule.minute * 60_000
	: atTime(time, task.time!);

export const hasEligibleTime = (task: AutomationTask, window: RunWindow) => eligibleForSchedule(task, setTime(task, window.to - 1));

/** The hour's only automatic try, including a current-hour catch-up after restart. */
function hourlyDueAt(task: AutomationTask, runs: readonly AutomationRun[], hour: number): number | null {
	const due = setTime(task, hour);
	if (!eligibleForSchedule(task, due)) return null;
	const period = periodOf(task.schedule, hour);
	return runs.some((run) => run.period === period && (run.trigger === 'auto' || succeeded(run))) ? null : due;
}

/** The next automatic try: the first day from today inside the window whose period has not
 *  succeeded, at the set time; today only while no automatic try was made today. */
export function nextAutoAt(task: AutomationTask, runs: readonly AutomationRun[], now: number): number | null {
	if (task.paused || exhausted(task)) return null;
	if (task.schedule.type === 'hourly') {
		const first = hourStart(Math.max(now, task.eligibleAt ?? now));
		// At most one hour precedes the eligibility boundary, plus one hour per run already tried.
		for (let offset = 0; offset <= runs.length + 1; offset++) {
			const due = hourlyDueAt(task, runs, first + offset * HOUR_MS);
			if (due !== null) return due;
		}
		return null;
	}
	const done = new Set(runs.filter(succeeded).map((run) => run.period));
	const triedToday = triedOn(runs, now);
	const today = startOf(dayOf(now));
	// An every-N-days task with a start date still ahead looks from that day on.
	const start = blocksStart(task.schedule);
	const from = start !== null && start > today ? start : today;
	// A month window is at most a month away, an N-day block at most a year, with periods that
	// succeeded skipped on the way.
	for (let offset = 0; offset < 800; offset++) {
		const noon = from + offset * DAY_MS + DAY_MS / 2;
		if (!inWindow(task.schedule, noon) || done.has(periodOf(task.schedule, noon))) continue;
		if (from === today && offset === 0 && triedToday) continue;
		const due = setTime(task, noon);
		if (eligibleForSchedule(task, due)) return due;
	}
	return null;
}

const FAILED: readonly RunStatus[] = ['failed', 'timeout', 'stopped', 'config-error', 'quota'];

/** The missed periods still to show: not dismissed, and no 立即執行 (or 沿用原紀錄) since the window
 *  ended. A later automatic try does not count: only the user handles a miss. */
export function openMissed(missed: readonly MissedPeriod[], runs: readonly AutomationRun[]): MissedPeriod[] {
	const latest = Math.max(-Infinity, ...runs.filter((run) => run.trigger === 'manual' || run.trigger === 'carried').map((run) => run.startedAt));
	return missed.filter((entry) => entry.dismissedAt === undefined && latest < entry.to).sort((a, b) => a.from - b.from);
}

/** The task's state this period: running first, then paused; else done once a run of this period
 *  succeeded (a later failure does not undo it), missed while a missed period is still open,
 *  failed when this period's latest run failed. */
export function taskState(task: AutomationTask, runs: readonly AutomationRun[], now: number, missed: readonly MissedPeriod[] = [], prechecking = false): TaskState {
	if (runs.some((run) => openAsk(run))) return 'asking';
	if (runs.some(isOpen) || (prechecking && exhausted(task))) return 'running';
	if (exhausted(task)) return 'completed';
	if (task.paused) return 'paused';
	// Before an every-N-days start date no period of it has begun: runs made before (under an
	// earlier schedule) are not its own, whatever their period is called (#692 QA).
	if (!scheduleStarted(task.schedule, now)) return openMissed(missed, runs).length ? 'missed' : 'waiting';
	const period = periodOf(task.schedule, now);
	const own = runs.filter((run) => run.period === period && run.trigger !== 'preview' && run.status !== 'skipped');
	if (own.some(succeeded)) return 'done';
	if (openMissed(missed, runs).length) return 'missed';
	const latest = own.reduce<AutomationRun | undefined>((last, run) => (!last || run.startedAt > last.startedAt ? run : last), undefined);
	if (latest?.review?.status === 'error' && (latest.review.ended === 'quota' || latest.review.ended === 'timeout')) return 'failed';
	if (latest && reviewFailed(latest)) return 'check-failed';
	if (latest && FAILED.includes(latest.status)) return 'failed';
	return 'waiting';
}

/** A missed window as the list words it: 11/8–11/10, or 11/13 for one day; the year is added when
 *  it is not the year of `reference` (the newest window in the same line). */
export function windowText(entry: { from: number; to: number }, reference: number): string {
	const first = dayOf(entry.from);
	const last = dayOf(entry.to - 1);
	const thisYear = dayOf(reference).year;
	const text = (day: Day, withYear: boolean) => `${withYear ? `${day.year}/` : ''}${day.month}/${day.day}`;
	const start = text(first, first.year !== thisYear);
	if (startOf(first) === startOf(last)) return start;
	return `${start}–${text(last, last.year !== first.year)}`;
}

/** How many missed windows a line names before it only counts the rest. */
export const MISSED_NAMED = 3;

/** The missed windows named in a line, oldest first: the first few, each year shown against the newest's. */
export function missedNames(missed: readonly MissedPeriod[]): string[] {
	const reference = missed.at(-1)!.to - 1;
	return missed.slice(0, MISSED_NAMED).map((entry) => windowText(entry, reference));
}

/** The list card's line for the missed periods (oldest first), short enough for a phone's card:
 *  the window when there is one, else how many; the task's page names them. */
export function missedText(missed: readonly MissedPeriod[]): string {
	if (missed.length === 1) return `${missedNames(missed)[0]} 看板沒開，這期沒跑`;
	return `看板沒開，錯過 ${missed.length} 期，沒有自動補跑`;
}

export const STATE_TEXT: Record<TaskState, string> = {
	running: '▶ 執行中',
	asking: '? 等你回覆',
	paused: '‖ 已暫停',
	done: '✓ 本期已完成',
	completed: '✓ 已完成',
	failed: '✕ 失敗',
	'check-failed': '✕ 檢查未過',
	missed: '! 本期錯過',
	waiting: '… 等待中'
};

export const RUN_STATUS_TEXT: Record<RunStatus, string> = {
	running: '▶ 執行中',
	success: '✓ 成功',
	failed: '✕ 失敗',
	timeout: '✕ 逾時',
	stopped: '■ 已停止',
	'config-error': '✕ 設定錯誤',
	quota: '✕ 額度用完',
	skipped: '↷ 跳過'
};

export const TRIGGER_TEXT: Record<RunTrigger, string> = {
	auto: '自動',
	manual: '手動',
	preview: '預覽',
	carried: '沿用原紀錄',
	event: '事件'
};

/** Formats a time in the given zone (Asia/Taipei for the board): 11/05 09:00, or 09:00 alone. */
export function timeFormat(timeZone: string) {
	const date = new Intl.DateTimeFormat('en-US', { timeZone, month: '2-digit', day: '2-digit' });
	const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false });
	return {
		day: (time: number) => date.format(time),
		clock: (time: number) => clock.format(time),
		full: (time: number) => `${date.format(time)} ${clock.format(time)}`
	};
}

/** The checking agent's result in one short line; empty when the run had none. */
export function reviewText(review: RunReview | undefined): string {
	if (!review) return '';
	const items = review.items ?? [];
	const failed = items.filter((item) => !item.ok).length;
	if (review.status === 'checking') return '檢查中';
	if (review.status === 'pass') return `檢查通過（${items.length} 條都過）`;
	if (review.status === 'fail') return failed ? `檢查未過（${failed} 條沒過）` : '檢查未過';
	return '檢查沒有做完';
}

/** A run's checks in one short line, the round sent back to its agent included (#690). */
export function runReviewText(run: Pick<AutomationRun, 'review' | 'fix' | 'firstReview'>): string {
	if (run.fix?.status === 'fixing') return '第一次檢查未過，已交回任務 Agent 修正';
	if (run.firstReview && run.review) return run.review.status === 'checking' ? '第一次檢查未過，任務 Agent 已回應，第二次檢查中' : `第一次檢查未過，第二次${reviewText(run.review)}`;
	if (run.fix?.status === 'failed') return `${reviewText(run.review)}，交回修正沒有完成`;
	return reviewText(run.review);
}

/** Why a run ended as it did, in one short line. */
export function runReason(run: AutomationRun): string {
	if (run.precheck) return precheckText(run);
	if (run.reason) return run.reason;
	if (run.status === 'success') return run.checks?.length ? `${run.checks.length} 項檢查都通過` : run.agentName ? 'Agent 回覆 DONE' : '結束碼 0';
	const failed = run.checks?.filter((check) => !check.ok) ?? [];
	if (run.exitCode !== undefined && run.exitCode !== 0) return run.exitCode === null ? '被中止' : `結束碼 ${run.exitCode}`;
	if (failed.length) return `檢查沒過：${failed.map((check) => check.label).join('、')}`;
	return RUN_STATUS_TEXT[run.status].slice(2);
}

/** A check before a rerun (#751) in one short line: what it found and what the schedule did. */
export function precheckText(run: Pick<AutomationRun, 'status' | 'review' | 'precheck'>): string {
	if (run.review?.status === 'checking') return '這期之前判失敗，重跑前先請檢查官核對成果是否已在';
	if (run.status === 'success') {
		if (run.precheck?.repliedAt !== undefined) return `重跑前核對通過：判失敗後 Agent 在 ${timeFormat(TIME_ZONE).full(run.precheck.repliedAt)} 回覆 DONE，這期不重跑`;
		return '重跑前核對通過：這期的成果已在，不重跑';
	}
	if (run.status === 'stopped') return '重跑前核對被停止，今天不重跑，明天重跑前再核對';
	return run.review?.status === 'fail' ? '重跑前核對沒過，照常重跑' : '重跑前核對沒有做完，照常重跑';
}

/** The list card's last line: how the latest run ended, or that there has been none. */
export function lastRunText(run: AutomationRun | undefined, timeZone: string, now?: number): string {
	if (!run) return '還沒跑過';
	const at = timeFormat(timeZone);
	const asked = openAsk(run);
	if (asked) return `${at.full(run.startedAt)} 開始，${at.clock(asked.askedAt)} 起等你回覆`;
	if (run.status === 'running' && now !== undefined) {
		// After a wait the working time and the wait taken off fill the line: the start is on the task's page.
		return waitedMs(run, now) >= 60_000 ? workedText(run, now) : `${at.full(run.startedAt)} 開始，${workedText(run, now)}`;
	}
	const replied = run.status === 'running' ? run.asks?.at(-1)?.answeredAt : undefined;
	if (replied !== undefined) return `${at.full(run.startedAt)} 開始，${at.clock(replied)} 你已回覆，繼續中`;
	if (run.status === 'running') return `${at.full(run.startedAt)} 開始，執行中`;
	const when = at.full(run.endedAt ?? run.startedAt);
	if (run.precheck) return run.review?.status === 'checking' ? `${at.full(run.startedAt)} 開始，重跑前核對中` : `${when} ${run.status === 'success' ? '完成，重跑前核對通過' : precheckText(run)}`;
	if (run.status === 'success' && run.review && (run.fix || run.firstReview)) return `${when} 做完，${runReviewText(run)}`;
	if (run.status === 'success' && run.review && run.review.status !== 'pass') return `${when} 做完，但${run.review.status === 'checking' ? '還在檢查' : reviewText(run.review)}`;
	if (run.status === 'success') return `${when} 完成，${run.review ? reviewText(run.review) : runReason(run)}`;
	return `${when} ${RUN_STATUS_TEXT[run.status].slice(2)}：${runReason(run)}`;
}
