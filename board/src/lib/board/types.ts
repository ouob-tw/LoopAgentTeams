import type { AgyTerminal } from './permissions.ts';
// The board's data model, shared by the server and the UI.
import type { HerdrPlace } from './format.ts';
import type { LaunchCard } from './launch.ts';
import type { SwitchView } from './models.ts';
import type { ClosedList } from './closed-agents.ts';
import type { BoardAsk } from './board-asks.ts';
import type { LedgerView } from './ledger.ts';
import type { UnattendedView } from './unattended.ts';
import { awayShortText, awayText } from './event-tasks.ts';

/** Checked top to bottom; the first row that holds wins. */
export type ControllerStatus = 'idle' | 'closed' | 'waiting' | 'delivered' | 'working';

export const STATUS_LABEL: Record<ControllerStatus, string> = {
	idle: '閒置',
	closed: '已關閉',
	waiting: '等你',
	delivered: '已交付',
	working: '進行中'
};

/**
 * Whether the controller is not at work: 閒置 (its LAT round deactivated, its conversation still in
 * hcom's list) or 已關閉 (its conversation gone from that list, deactivated or not). Both are
 * handled alike: woken instead of typed into, their questions not listed, on the roster only while
 * one of their reports is not yet archived.
 */
export function isInactive(status: ControllerStatus): boolean {
	return status === 'idle' || status === 'closed';
}

/** Whether the board wakes the controller instead of typing into it: its LAT round is over (no
 *  pane of LAT's own) or its client is gone. An ended one whose agent is at work shows 工作中, and
 *  is still woken. One closed for its event task is not: only the task brings it back. */
export function needsWake(controller: Pick<Controller, 'status' | 'herdr' | 'eventWait'>): boolean {
	if (controller.eventWait) return false;
	return isInactive(controller.status) || controller.herdr === null;
}

/** Whether the controller's questions can be answered: it runs, or will again after its event task. */
export const takesAnswers = (controller: Pick<Controller, 'status' | 'eventWait' | 'session_status'>): boolean =>
	controller.session_status !== 'inactive' && (!isInactive(controller.status) || !!controller.eventWait);

/** What the roster shows as a controller's current phase. */
export function phaseText(controller: Pick<Controller, 'phase' | 'eventWait'>): string {
	if (controller.eventWait) return awayText(controller.eventWait.taskName);
	if (controller.phase === null) return '尚無回報';
	return controller.phase || '（最新回報沒有摘要）';
}

/** `phaseText` as a roster card shows it, where room is short: 等：<task> for an event wait (#862). */
export function cardPhaseText(controller: Pick<Controller, 'phase' | 'eventWait'>): string {
	return controller.eventWait ? awayShortText(controller.eventWait.taskName) : phaseText(controller);
}

export type ReportTag = 'DECIDE' | 'HELP' | 'DONE' | 'NO REPLY' | '';

/** One line of a controller report record, as the turn-end hook wrote it. */
export interface Report {
	time: string;
	session_id: string;
	hcom_name: string;
	client: string;
	workspace: string;
	round: number;
	tag: ReportTag;
	summary: string;
	message: string;
	final: boolean;
}

export interface HelperOption {
	letter: string;
	label: string;
	/** The Markdown written under the option. */
	impact: string;
	recommended: boolean;
}

/** One question as the panel helper's `board list` prints it. */
export interface HelperQuestion {
	id: string;
	revision: number;
	title: string;
	status: 'pending' | 'submitted' | 'recorded';
	context: string;
	/** The question's full explanation; absent from helpers that do not write it yet. */
	details?: string | null;
	/** The question's demo links; absent when it has none. */
	visuals?: string[];
	/** What each of `visuals` shows, by position, empty for an unlabeled one; absent when none has a label. */
	visual_labels?: string[];
	kind: 'single' | 'multi' | 'text';
	options: HelperOption[];
	recommendation: string;
	answer: string;
	note: string;
	asked_at: string | null;
	recorded_at: string | null;
	section_sha256: string;
	/** Whether answering it through the LINE agent pass needs the owner's consent (`ConsentClass`
	 *  in answers.ts). The board fills in `unclassified` for a helper that does not say. */
	consent_class?: 'ordinary' | 'consent' | 'unclassified';
}

/** One bound controller as the panel helper's `board list` prints it. */
export interface HelperController {
	hcom_name: string;
	client: string;
	session_id: string;
	workspace: string;
	questions_path: string;
	herdr_workspace: string;
	herdr_tab: string;
	herdr_pane: string;
	session_status?: string;
	notification_pending: boolean;
	error: string | null;
	questions: HelperQuestion[];
}

/** The event task a controller waits for. */
export interface EventWaiting {
	taskId: string;
	taskName: string;
	/** When its 事件等待 record was written. */
	since: string;
}

export type RestartActivity = 'switch' | 'relink';

export interface Controller {
	/** Work the board is still doing on this conversation. */
	restartActivity?: RestartActivity;
	/** The controller's session ID. */
	id: string;
	hcomName: string;
	/** Folder name of the workspace root. */
	project: string;
	workspace: string;
	client: string;
	status: ControllerStatus;
	session_status?: string;
	/** Summary of the latest report; null when there is no report yet. */
	phase: string | null;
	/** Questions waiting for an answer that has not been sent. */
	pendingCount: number;
	/** Whether its client is running: bound and not closed, or ended in LAT but still in hcom's
	 *  list, as a woken one is until it binds again. */
	running: boolean;
	/** Its HCOM link is paused from the board: still a running controller, reached through Herdr. */
	paused: boolean;
	/** Closed for its 接回原主控 event task (事件等待, #764, #783): the task it waits for. Only while
	 *  its client is gone, as the server's `eventWaitOf` tells; its status is then `closed`. */
	eventWait?: EventWaiting | null;
	/** Where the controller runs in Herdr; null once it is idle or closed. */
	herdr: { workspace: string; tab: string; pane: string } | null;
	/** Herdr location from the same roster read; a string explains a failed read. */
	herdrPlace?: HerdrPlace | string | null;
	lastReportAt: string | null;
	/** What the controller recorded it is responsible for; null until it recorded it. */
	duty: Duty | null;
	/** Its work ledger, from the path in its session record. */
	ledger: LedgerView;
	/** Its unattended mode and grant; `unknown` for a controller no longer bound. */
	unattended: UnattendedView;
	/** Why some of this controller's sources could not be read; null when all were. */
	error: string | null;
}

/** A controller's duty, as it recorded it with `lat.py session duty`. */
export interface Duty {
	/** One line: what the controller is responsible for. */
	text: string;
	/** What the user will see once it is done, as the controller expects. */
	expected: string;
	/** The summary of its latest DONE report since it recorded the duty; null before there is one. */
	delivered: string | null;
}

/** Where an inbox item comes from. The owner is carried by the item itself, so an archived
 *  report still shows it after its controller has left the roster. */
interface ItemOwner {
	/** Unique among everything the board lists; safe to use as a list key. */
	key: string;
	/** The owning controller's session ID. */
	controllerId: string;
	hcomName: string;
	project: string;
	workspace: string;
}

/** The chat message that asked a question: its report's time and text. */
export type AskingMessage = Pick<Report, 'time' | 'message'>;

/** A question of an active controller that the controller has not recorded yet, or one answered
 *  and recorded (`question.status` is `recorded`), which the inbox no longer lists. */
export interface InboxQuestion extends ItemOwner {
	kind: 'question';
	/** When it was asked; null for a question written before the helper recorded that. */
	time: string | null;
	title: string;
	/** Still waiting for an answer to be sent. */
	unsent: boolean;
	/** The answer is sent, but the notification to the controller has not been delivered. */
	notifyFailed: boolean;
	/** The answer is sent, and its controller, closed for its event task, reads it once it is back. */
	readOnReturn?: boolean;
	question: HelperQuestion;
	/** The chat message (report) that asked this revision; null when none is found. */
	askedIn: AskingMessage | null;
}

/** A DONE report, or an old one tagged HELP (#786). */
export interface InboxReport extends ItemOwner {
	kind: 'report';
	tag: 'DONE' | 'HELP';
	time: string;
	/** The summary of the tag line. */
	title: string;
	message: string;
	/** When it was marked read on any device; null while unread. */
	readAt: string | null;
	/** Archived 7 days after it was issued: it can no longer be marked read or unread. */
	archived: boolean;
}

export type InboxItem = InboxQuestion | InboxReport;

/** Whether the question was answered and its controller recorded the answer. */
export const isAnswered = (item: InboxItem): boolean => item.kind === 'question' && item.question.status === 'recorded';

export function itemLabel(item: InboxItem): string {
	// A settlement the advisors made reads apart from the user's own answer, with its count (#1047), and so
	// does a question its controller withdrew (#1065).
	if (item.kind === 'question') return isAnswered(item) ? (/^(?:參謀 \d+:\d+ 定案|已撤回(?=，沒有答覆。))/.exec(item.question.answer)?.[0] ?? '已回答') : '待決';
	return item.tag === 'HELP' ? '求助' : '完成';
}

export interface BoardSnapshot {
	generatedAt: string;
	/** Counts up with every snapshot the server builds, from its start time so one built after a
	 *  restart is newer too. A snapshot reaches the page by the stream and by refresh answers in any
	 *  order; one not newer than the page shows is left out. */
	revision: number;
	controllers: Controller[];
	/** Bound controllers whose client is closed and whose reports are all archived: off the roster,
	 *  but controllers on the Herdr tab, opened and woken as one. */
	offRoster: Controller[];
	/** Controller launches not yet bound, newest first: each a card at the top of the roster until
	 *  its controller is on it (`launchCards`). */
	launching: LaunchCard[];
	/** Questions and unarchived reports, in source order; the page sorts them. The inbox lists the
	 *  questions and the unread reports; the read ones are among the processed items too. */
	inbox: InboxItem[];
	/** Keys of the active controllers' questions that are recorded, and so no longer in the inbox. */
	recordedKeys: string[];
	/** The answer and note each of `recordedKeys` was recorded with, by key: a question that has
	 *  just left the inbox shows them before the answered list is read again. */
	recordedAnswers: Record<string, { answer: string; note: string }>;
	/** Keys of the answered questions whose controller, closed for its event task, reads the answer
	 *  once it is back, as far as the board's data shows (`readOnReturnKeys` in `model.ts`). */
	readOnReturnKeys: string[];
	/** How many items are processed: read or archived reports and answered questions. They are
	 *  fetched separately. */
	processedCount: number;
	/** Every agent Herdr lists, by workspace number and status; see `Agent`. */
	agents: Agent[];
	/** Every Herdr workspace, as Herdr numbers them: the Herdr tab shows one without agents too. */
	workspaces: HerdrWorkspace[];
	/** The agents of the Herdr tab's 已關閉 section. */
	closed: ClosedList;
	/** The board asks in the shared folder, oldest first: each shows on its agent's page. */
	asks: BoardAsk[];
	/** Agents' requests to share a demo without the login, oldest first: each a card in the inbox
	 *  until the user confirms it with a passkey or rejects it. */
	demoShareRequests: DemoShareRequest[];
	/** Source failures that cannot be attributed to one controller. */
	errors: string[];
}

/** An agent's request to share the demo `name` without the login (`demo.py share`): who asked, as
 *  the agent wrote it (empty when it did not say), when, and the published folder it is about,
 *  which a confirmation names so it shares only that version. */
export interface DemoShareRequest {
	name: string;
	by: string;
	at: string;
	folder: string;
}

/** The controllers of the roster, then those off it. */
export const everyController = (snapshot: Pick<BoardSnapshot, 'controllers' | 'offRoster'>): Controller[] => [...snapshot.controllers, ...snapshot.offRoster];

/** One Herdr workspace, as `herdr workspace list` gives it. */
export interface HerdrWorkspace {
	id: string;
	label: string;
	number: number;
}

/** What an agent on the Herdr tab is doing, from what needs the user most to least. */
export const AGENT_STATUSES = ['blocked', 'done', 'working', 'idle', 'unknown'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const AGENT_STATUS_LABEL: Record<AgentStatus, string> = {
	blocked: '等待輸入',
	done: '已完成',
	working: '工作中',
	idle: '閒置',
	unknown: '不明'
};

/**
 * Whether an agent is reached through hcom: `linked` when hcom's list has its session ID or its
 * Herdr pane, `paused` when it has a pause record and a list that could be read does not have it on
 * its link, `none` when a list that could be read has neither, `unknown` when no list read since
 * the agent appeared tells (none read since the board started, or it appeared while the list could
 * not be read) or a paused one's list cannot be read now.
 */
export type AgentHcom = 'linked' | 'paused' | 'none' | 'unknown';

export const AGENT_HCOM_LABEL: Record<AgentHcom, string> = {
	linked: '有接 HCOM',
	paused: '暫停通訊',
	none: '沒接 HCOM',
	unknown: 'HCOM 連線無法確認'
};

/** One agent Herdr lists, in any of its workspaces. */
export interface Agent {
	/** Work the board is still doing on this conversation. */
	restartActivity?: RestartActivity;
	/** The client's session ID, as Herdr reports it: the agent's key everywhere on the board. Null
	 *  while Herdr does not know it yet: such an agent is listed but cannot be opened. */
	id: string | null;
	/** Its HCOM name when linked or paused, otherwise its Herdr tab's title. */
	name: string;
	/** The HCOM name, as last read, or the one it was paused under; null unless linked or paused. */
	hcomName: string | null;
	hcom: AgentHcom;
	/** Its process was not started through hcom, so it has no hcom hooks: only a restart links it
	 *  (`relink.ts`). Told by the process, not by hcom's list; false while that cannot be told. */
	noHooks: boolean;
	/** The client, as Herdr names it: `claude`, `codex` and the like. */
	client: string;
	/** The folder it works in. */
	folder: string;
	/** `tabPlace` is its tab's label and place among the workspace's tabs; null when Herdr's tab list
	 *  does not have it or it is listed from its open switch. */
	herdr: {
		workspace: string;
		workspaceLabel: string | null;
		workspaceNumber: number | null;
		tab: string;
		tabPlace: { label: string; position: number } | null;
		pane: string;
	};
	/** hcom's status when linked, Herdr's otherwise. */
	status: AgentStatus;
	statusSource: 'hcom' | 'herdr';
	/** agy's terminal confirmation, observed independently of HCOM and board asks. */
	agyTerminal?: AgyTerminal;
	/** A LAT controller: its session ID is in the binding registry, or on the controller roster as
	 *  an ended one with a report not yet archived. */
	controller: boolean;
	/** Whether Herdr's list has it. One it does not is listed only while a model switch of it is
	 *  open, from what the switch kept; nothing but continuing or giving up that switch is done to it. */
	inHerdr: boolean;
	/** A pause record stands in for an agent Herdr no longer lists. */
	pausedUnconfirmed?: true;
	/** Its open model switch, including during a restart; null when it has none. */
	switch: AgentSwitch | null;
	/** A board ask of its waits for the user: its status shows 等你回答, whatever hcom or Herdr says. */
	asking: boolean;
}

/** An agent's open model switch, as its list entry carries it. */
export type AgentSwitch = Pick<SwitchView, 'id' | 'time' | 'state' | 'error' | 'from' | 'to' | 'carriedEffort'>;

/** An agent whose session Herdr knows: one that can be opened. */
export type KnownAgent = Agent & { id: string };
