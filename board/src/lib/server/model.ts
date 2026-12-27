// Turns the three LAT sources (binding registry and question files through the helper, report
// records) into the board's data model. A controller's status comes from LAT; the agent lists only
// tell that an idle or delivered one, or an agent it launched, is really at work, and which bound
// controllers' clients are gone. The Herdr 分頁's list is made apart (`agents.ts`) and passed through, its agents on the controller roster marked so.
import { isConsentClass } from '../board/answers.ts';
import { basename } from 'node:path';
import type {
	Agent,
	AskingMessage,
	BoardSnapshot,
	Controller,
	ControllerStatus,
	Duty,
	EventWaiting,
	HelperController,
	HelperQuestion,
	HerdrWorkspace,
	InboxQuestion,
	InboxReport,
	Report
} from '../board/types.ts';
import { archivePage, DAY_MS, RETAIN_MS, sortArchive, type ArchivePage } from '../board/archive.ts';
import { askingReport } from '../board/question-message.ts';
import { reportedAt } from '../board/roster.ts';
import type { ClosedAgent, ClosedList } from '../board/closed-agents.ts';
import type { LedgerView } from '../board/ledger.ts';
import type { UnattendedView } from '../board/unattended.ts';
import type { HcomAgent, HcomLaunch, HcomStop } from './hcom.ts';
import { controllersAtWork, sessionsAtWork } from './launched-by.ts';
import { relinking } from './process-hooks.ts';
import type { AnsweredFile, AnsweredSources } from './helper.ts';
import type { InboxState } from './inbox-state.ts';
import type { RecordedDuty, ReportFile } from './reports.ts';

export interface Sources {
	/** Controllers in the binding registry, with their questions. */
	active: HelperController[];
	/** Set when `active` is the last list that could be read rather than a fresh one. */
	helperError: string | null;
	reportFiles: ReportFile[];
	userClosedControllers?: ReadonlySet<string>;
	/** The duty each controller recorded, by session ID. */
	duties: Map<string, RecordedDuty>;
	reportsError: string | null;
	/** Session IDs in hcom's last list that could be read; null until one could. */
	running: Set<string> | null;
	/** Session IDs with an ordinary pause record whose session hcom's list does not have on its link: a
	 *  controller among them is still running, though hcom does not reach it. */
	paused: Set<string>;
	endedPauses?: ReadonlySet<string>;
	endedClientPauses?: ReadonlySet<string>;
	/** Set when `running` is not from this read: why hcom's list could not be read. */
	hcomError: string | null;
	/** Every agent Herdr lists, for the Herdr 分頁: the last list that could be read. */
	agents: Agent[];
	/** Set when `agents` is not from this read: why Herdr's list could not be read, and what shows instead. */
	herdrError: string | null;
	/** Every Herdr workspace in the last list that could be read. */
	workspaces: HerdrWorkspace[];
	/** The Herdr tab's 已關閉 section, all but which of them are controllers. */
	closed: Omit<ClosedList, 'agents'> & { agents: Omit<ClosedAgent, 'controller'>[] };
	/** Why the report files past retention could not be deleted at this read; null when they were. */
	pruneError: string | null;
	/** The answered questions of every question file of a bound controller or of a session with a
	 *  report file. */
	answered: AnsweredFile[];
	/** Set when `answered` is the last one that could be read rather than a fresh one. */
	answeredError: string | null;
	/** The work ledger of each controller in `active` or with a report file, by session ID. */
	ledgers: Map<string, LedgerView>;
	/** Why the ledgers could not be read at this read; `ledgers` is empty then. */
	ledgersError: string | null;
	/** The unattended mode of each bound controller and each unbound one on the roster, by session ID. */
	unattended: Map<string, UnattendedView>;
	/** Why it could not be read at this read; `unattended` is empty then. */
	unattendedError: string | null;
	/** Controllers with a 事件等待 record of their 接回原主控 event task (#764), by session: the task
	 *  each waits for. One of them may not be closed yet, or run again: `eventWaitOf` tells. */
	aways?: Map<string, EventWaiting>;
	/** When hcom last recorded each session's stop (milliseconds), by this read; empty when its
	 *  stops could not be read or a status poll since could not read hcom's list, and without one
	 *  seen running again since. */
	stoppedAt?: Map<string, number>;
	/** hcom's last list that could be read, and its launch and stop records of the last 7 days: which
	 *  agents each controller launched, and who works that Herdr does not list. */
	hcomAgents?: HcomAgent[];
	launches?: HcomLaunch[];
	stops?: HcomStop[];
	/** Controllers the board just sent to or is resuming with a message, not seen at work since. */
	sentTo?: ReadonlySet<string>;
}

/** The controllers with every question that the answered list of the same read already has
 *  recorded taken as recorded: `board answered` runs after `board list`, so an answer recorded in
 *  between is still pending or submitted in the list. Recorded is final, so the answered copy wins. */
export function withRecorded(controllers: HelperController[], answered: AnsweredFile[]): HelperController[] {
	return controllers.map((binding) => {
		const recorded = answered
			.filter((file) => file.questions_path === binding.questions_path)
			.flatMap((file) => file.questions.filter((question) => question.status === 'recorded'));
		const final = (question: HelperQuestion) =>
			(question.status !== 'recorded' && recorded.find((entry) => entry.id === question.id && entry.revision === question.revision)) || question;
		return recorded.length ? { ...binding, questions: binding.questions.map(final) } : binding;
	});
}

/** Whether Herdr runs this session in a process with no hcom hooks: hcom's list cannot tell that it is running. */
export const runsWithoutHooks = (sources: Pick<Sources, 'agents'>, sessionId: string): boolean => sources.agents.some((agent) => agent.id === sessionId && agent.noHooks);

/** Whether this session's client is gone: not in hcom's list, and nothing says it runs all the
 *  same. Without any list read yet none is. */
const isGone = (sources: Pick<Sources, 'running' | 'paused' | 'agents' | 'endedClientPauses'>, sessionId: string): boolean =>
	!relinking.has(sessionId) && (sources.endedClientPauses?.has(sessionId) === true ||
		(sources.running !== null && !sources.running.has(sessionId) && !sources.paused.has(sessionId) && !runsWithoutHooks(sources, sessionId)));

/**
 * The event task this controller is closed for (#783); null when it is not: no 事件等待 record, or
 * its client is not gone (not closed yet, or back). The one place that says so: pages get it as
 * the controller's `eventWait`, and an action decides on it with fresh data (`event-wait.ts`).
 */
export const eventWaitOf = (sources: Pick<Sources, 'running' | 'paused' | 'agents' | 'aways'>, sessionId: string): EventWaiting | null =>
	(isGone(sources, sessionId) && sources.aways?.get(sessionId)) || null;

/** Whether this controller was bound at the last read and its client is gone for good, not for an
 *  event task. A controller bound since the last read is not closed. */
export function isClosed(sources: Sources, sessionId: string): boolean {
	return isGone(sources, sessionId) && !eventWaitOf(sources, sessionId) && sources.active.some((binding) => binding.session_id === sessionId);
}

/** Whether this controller's HCOM link is paused. */
export const isPaused = (sources: Pick<Sources, 'paused'>, sessionId: string): boolean => sources.paused.has(sessionId);

/** The roster's order of status groups. */
const STATUS_ORDER: ControllerStatus[] = ['waiting', 'working', 'delivered', 'idle', 'closed'];

/** A report is archived this long after it was issued, read or not. */
const ARCHIVE_MS = 7 * DAY_MS;

/** Every DONE and HELP report, archived or not, in file order. A report issued 30 days or more
 *  before `now` is not one at all: nothing lists it or gives it a read or archive state again, so
 *  the state a report file's deletion clears stays clear. */
function reportItems(sources: Sources, state: InboxState, now: number): InboxReport[] {
	const bound = new Map(sources.active.map((binding) => [binding.session_id, binding]));
	const items: InboxReport[] = [];
	for (const file of sources.reportFiles) {
		const binding = bound.get(file.sessionId);
		file.reports.forEach((report, index) => {
			if (report.tag !== 'DONE' && report.tag !== 'HELP') return;
			if (now - Date.parse(report.time) >= RETAIN_MS) return;
			// Report files only grow, so a report's position in its file identifies it for good.
			const key = `${file.sessionId}#${index}`;
			const workspace = binding?.workspace ?? report.workspace;
			items.push({
				kind: 'report',
				key,
				controllerId: file.sessionId,
				hcomName: binding?.hcom_name ?? report.hcom_name,
				project: basename(workspace),
				workspace,
				tag: report.tag,
				time: report.time,
				title: report.summary,
				message: report.message,
				readAt: state.read[key] ?? null,
				archived: key in state.archived
			});
		});
	}
	return items;
}

/** Move every report that is due into the archive. Returns whether the state changed. */
export function archiveDue(sources: Sources, state: InboxState, now: number): boolean {
	let changed = false;
	for (const item of reportItems(sources, state, now)) {
		if (item.key in state.archived) continue;
		if (now - Date.parse(item.time) >= ARCHIVE_MS) {
			state.archived[item.key] = new Date(now).toISOString();
			changed = true;
		}
	}
	return changed;
}

export type MarkResult = 'marked' | 'already-read' | 'already-unread' | 'archived' | 'unknown';

/** Mark an inbox report read or unread. Marking read again keeps the time it was first read. */
export function mark(sources: Sources, state: InboxState, key: string, read: boolean, now: number): MarkResult {
	if (!reportItems(sources, state, now).some((item) => item.key === key)) return 'unknown';
	if (key in state.archived) return 'archived';
	if (read === key in state.read) return read ? 'already-read' : 'already-unread';
	if (read) state.read[key] = new Date(now).toISOString();
	else delete state.read[key];
	return 'marked';
}

/** The read or archived reports and the answered questions, in no particular order. */
function processedItems(sources: Sources, state: InboxState, now: number): (InboxReport | InboxQuestion)[] {
	const reports = reportItems(sources, state, now).filter((item) => item.archived || item.readAt !== null);
	return [...reports, ...answeredItems(sources, now)];
}

/** One page of the processed view (已處理), newest first, starting just after the `before` cursor.
 *  Throws on a cursor that is not one. */
export function processedPage(sources: Sources, state: InboxState, now: number, before: string | null): ArchivePage {
	return archivePage(sortArchive(processedItems(sources, state, now)), before);
}

/** Where to read answered questions from: each bound controller's question file, and the file of
 *  each other session with a report file, by the workspace and name it last reported with. */
export function answeredSources(active: HelperController[], files: ReportFile[]): AnsweredSources {
	const bound = new Set(active.map((binding) => binding.session_id));
	const controllers = new Map<string, { workspace: string; hcomName: string }>();
	for (const file of files) {
		const latest = file.reports.at(-1);
		if (!latest || bound.has(file.sessionId)) continue;
		controllers.set(`${latest.workspace}\n${latest.hcom_name}`, { workspace: latest.workspace, hcomName: latest.hcom_name });
	}
	return { paths: active.map((binding) => binding.questions_path), controllers: [...controllers.values()] };
}

/** The controllers whose ledgers to read: every bound one and every one with a report file. */
export function ledgerSources(active: HelperController[], files: ReportFile[]): { workspace: string; sessionId: string }[] {
	const found = new Map(active.map((binding) => [binding.session_id, binding.workspace]));
	for (const file of files) {
		const latest = file.reports.at(-1);
		if (latest && !found.has(file.sessionId)) found.set(file.sessionId, latest.workspace);
	}
	return [...found].map(([sessionId, workspace]) => ({ workspace, sessionId }));
}

/** The controllers whose unattended mode and review to read: every bound one, and every unbound one
 *  on the roster, that is with a DONE or HELP report not yet due for the archive, so the review of an
 *  ended round stays open from its controller (#638). Reports are archived only by age (`archiveDue`),
 *  so this is the roster's own rule for unbound controllers. */
export function unattendedSources(active: HelperController[], files: ReportFile[], now: number): { workspace: string; sessionId: string }[] {
	const found = new Map(active.map((binding) => [binding.session_id, binding.workspace]));
	for (const file of files) {
		const report = file.reports.findLast((report) => report.tag === 'DONE' || report.tag === 'HELP');
		if (report && !found.has(file.sessionId) && now - Date.parse(report.time) < ARCHIVE_MS) found.set(file.sessionId, report.workspace);
	}
	return [...found].map(([sessionId, workspace]) => ({ workspace, sessionId }));
}

/**
 * Every answered question asked less than 30 days before `now` (recorded then, when the time it was
 * asked is not known), as an item of the session that asked it: the one whose report asked it, else
 * the session that reported first since it was recorded, which had it when it was answered (its
 * item in the inbox was that session's, so its key stays the same), else the controller
 * bound to its file, else the session that reported last of those using the file.
 */
function answeredItems(sources: Sources, now: number): InboxQuestion[] {
	/** The file of a session that is not bound is the one the helper found from its workspace and name. */
	const pathOf = (file: ReportFile) => {
		const binding = sources.active.find((candidate) => candidate.session_id === file.sessionId);
		if (binding) return binding.questions_path;
		const latest = file.reports.at(-1);
		return sources.answered.find((entry) => latest && entry.workspace === latest.workspace && entry.hcom_name === latest.hcom_name)?.questions_path;
	};
	const byPath = new Map<string, ReportFile[]>();
	for (const file of sources.reportFiles) {
		const path = pathOf(file);
		if (path) byPath.set(path, [...(byPath.get(path) ?? []), file]);
	}
	const items: InboxQuestion[] = [];
	// A file asked for twice, by path and by a controller's name, is listed once.
	const read = new Set<string>();
	for (const { questions_path: path, questions } of sources.answered) {
		if (path === null || read.has(path)) continue;
		read.add(path);
		const files = byPath.get(path) ?? [];
		const binding = sources.active.find((candidate) => candidate.questions_path === path);
		const lastReporting = files.toSorted((a, b) => reportedAtOf(b) - reportedAtOf(a))[0];
		for (const question of questions) {
			const time = question.asked_at ?? question.recorded_at;
			if (!time || !(now - Date.parse(time) < RETAIN_MS)) continue;
			let asked: { file: ReportFile; report: Report } | null = null;
			for (const file of files) {
				const report = askingReport(file.sessionId, question, file.reports);
				if (report && (!asked || Date.parse(report.time) > Date.parse(asked.report.time))) asked = { file, report };
			}
			const sessionId = asked?.file.sessionId ?? firstToReportSince(files, question.recorded_at) ?? binding?.session_id ?? lastReporting?.sessionId;
			if (!sessionId) continue;
			const latest = files.find((file) => file.sessionId === sessionId)?.reports.at(-1);
			const owner =
				binding?.session_id === sessionId
					? { hcomName: binding.hcom_name, workspace: binding.workspace }
					: latest && { hcomName: latest.hcom_name, workspace: latest.workspace };
			if (!owner) continue;
			items.push({
				kind: 'question',
				key: questionKey({ session_id: sessionId }, question),
				controllerId: sessionId,
				hcomName: owner.hcomName,
				project: basename(owner.workspace),
				workspace: owner.workspace,
				time: question.asked_at ?? null,
				title: question.title,
				unsent: false,
				notifyFailed: false,
				question,
				askedIn: toAskingMessage(asked?.report ?? null)
			});
		}
	}
	return items;
}

/** The session that reported first at or after `time`; none when the time is not known. */
function firstToReportSince(files: ReportFile[], time: string | null): string | undefined {
	if (!time) return undefined;
	const since = files.flatMap(({ sessionId, reports }) =>
		reports.map((report) => ({ sessionId, at: Date.parse(report.time) })).filter(({ at }) => at >= Date.parse(time))
	);
	return since.toSorted((a, b) => a.at - b.at)[0]?.sessionId;
}

const reportedAtOf = (file: ReportFile) => Math.max(...file.reports.map((report) => Date.parse(report.time)));

/** The answered questions of one controller, as the processed view lists them. */
export function answeredOf(sources: Sources, controllerId: string, now: number): InboxQuestion[] {
	return answeredItems(sources, now).filter((item) => item.controllerId === controllerId);
}

/** One tagged report as the Morari pass reads a controller's recent reports (#882): every tag, the
 *  DECIDE and NO REPLY ones the inbox does not list among them. */
export interface RecentReport {
	controllerId: string;
	hcomName: string;
	project: string;
	tag: Exclude<Report['tag'], ''>;
	time: string;
	summary: string;
}

/** Each controller's newest `perController` tagged reports issued less than 30 days before `now`,
 *  newest first; only `controllerId`'s when given. */
export function recentReports(sources: Sources, now: number, controllerId: string | null, perController: number): RecentReport[] {
	const bound = new Map(sources.active.map((binding) => [binding.session_id, binding]));
	const items: RecentReport[] = [];
	for (const file of sources.reportFiles) {
		if (controllerId !== null && file.sessionId !== controllerId) continue;
		const binding = bound.get(file.sessionId);
		const tagged = file.reports.filter(
			(report): report is Report & { tag: RecentReport['tag'] } => report.tag !== '' && now - Date.parse(report.time) < RETAIN_MS
		);
		for (const report of tagged.toSorted((a, b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, perController)) {
			items.push({
				controllerId: file.sessionId,
				hcomName: binding?.hcom_name ?? report.hcom_name,
				project: basename(binding?.workspace ?? report.workspace),
				tag: report.tag,
				time: report.time,
				summary: report.summary
			});
		}
	}
	return items.toSorted((a, b) => Date.parse(b.time) - Date.parse(a.time));
}

/** The sessions whose report file is due for deletion at `now`: its newest report was issued
 *  30 days or more before. */
export function expiredSessions(files: ReportFile[], now: number): string[] {
	return files
		.filter((file) => file.reports.length && now - Math.max(...file.reports.map((report) => Date.parse(report.time))) >= RETAIN_MS)
		.map((file) => file.sessionId);
}

/** Forget the read and archive state of every report of these sessions, before their report files
 *  are deleted: a file written again for one of them starts its keys over. Returns whether it
 *  changed. */
export function dropSessions(state: InboxState, sessionIds: string[]): boolean {
	const prefixes = sessionIds.map((sessionId) => `${sessionId}#`);
	let changed = false;
	for (const times of [state.read, state.archived]) {
		for (const key of Object.keys(times)) {
			if (prefixes.some((prefix) => key.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length)))) {
				delete times[key];
				changed = true;
			}
		}
	}
	return changed;
}

const toAskingMessage = (report: Report | null): AskingMessage | null => report && { time: report.time, message: report.message };

const questionKey = (binding: Pick<HelperController, 'session_id'>, question: HelperQuestion) => `q:${binding.session_id}:${question.id}`;

function questionItems(binding: HelperController, file: ReportFile | undefined, eventWait: EventWaiting | null): InboxQuestion[] {
	const workspace = binding.workspace;
	return binding.questions
		.filter((question) => question.status !== 'recorded')
		.map((question) => ({
			kind: 'question',
			key: questionKey(binding, question),
			controllerId: binding.session_id,
			hcomName: binding.hcom_name,
			project: basename(workspace),
			workspace,
			time: question.asked_at ?? null,
			title: question.title,
			unsent: question.status === 'pending',
			// The pending notification belongs to the question file, so to every answer sent from it.
			notifyFailed: question.status === 'submitted' && binding.notification_pending === true && !eventWait,
			...(question.status === 'submitted' && eventWait && { readOnReturn: true }),
			// A helper that does not class its questions leaves each one unclassified (ADR 0018).
			question: { ...question, consent_class: isConsentClass(question.consent_class) ? question.consent_class : 'unclassified' },
			askedIn: toAskingMessage(askingReport(binding.session_id, question, file?.reports ?? []))
		}));
}

function reportError(file: ReportFile | undefined): string | null {
	if (file?.error) return `回報紀錄讀不出來：${file.error}`;
	if (file?.invalidLines) return `回報紀錄有 ${file.invalidLines} 行格式不完整，已略過`;
	return null;
}

const joinErrors = (...errors: (string | null)[]) => errors.filter(Boolean).join('；') || null;

function ledgerOf(sources: Pick<Sources, 'ledgers' | 'ledgersError'>, sessionId: string): LedgerView {
	const read = sources.ledgers.get(sessionId);
	if (read) return read;
	return sources.ledgersError ? { state: 'error', reason: `輔助工具失敗：${sources.ledgersError}` } : { state: 'none' };
}

/** The recorded duty with what was delivered since: a DONE from before it is another task's. */
function dutyOf(recorded: RecordedDuty | undefined, file: ReportFile | undefined): Duty | null {
	if (!recorded) return null;
	const since = Date.parse(recorded.time);
	const done = file?.reports.findLast((report) => report.tag === 'DONE' && Date.parse(report.time) >= since);
	return { text: recorded.text, expected: recorded.expected, delivered: done?.summary || null };
}

function unattendedOf(sources: Pick<Sources, 'unattended' | 'unattendedError'>, sessionId: string): UnattendedView {
	const read = sources.unattended.get(sessionId);
	if (read) return read;
	return sources.unattendedError ? { state: 'error', reason: `輔助工具失敗：${sources.unattendedError}` } : { state: 'unknown' };
}

function activeController(binding: HelperController, file: ReportFile | undefined, duty: RecordedDuty | undefined, ledger: LedgerView, unattended: UnattendedView): Controller {
	const latest = file?.reports.at(-1);
	const inactive = binding.session_status === 'inactive';
	const pendingCount = inactive ? 0 : binding.questions.filter((question) => question.status === 'pending').length;

	// Only an unsent question waits on the user: a DECIDE or HELP whose questions are all answered
	// leaves the controller working on them.
	let status: ControllerStatus = 'working';
	if (pendingCount > 0) status = 'waiting';
	else if (inactive || latest?.tag === 'DONE') status = 'delivered';

	return {
		id: binding.session_id,
		session_status: binding.session_status,
		hcomName: binding.hcom_name,
		project: basename(binding.workspace),
		workspace: binding.workspace,
		client: binding.client,
		status,
		running: true,
		paused: false,
		phase: latest ? latest.summary : null,
		pendingCount,
		herdr: { workspace: binding.herdr_workspace, tab: binding.herdr_tab, pane: binding.herdr_pane },
		lastReportAt: latest?.time ?? null,
		duty: dutyOf(duty, file),
		ledger,
		unattended,
		error: joinErrors(binding.error && `問題檔讀不出來：${binding.error}`, reportError(file))
	};
}

/** The unattended view of an ended round or a gone client: only its review, which stays open; no
 *  grant can start or change from the board for it. */
function endedUnattended(sources: Pick<Sources, 'unattended'>, sessionId: string): UnattendedView {
	const read = sources.unattended.get(sessionId);
	return read && 'review' in read && read.review ? { state: 'unknown', review: read.review } : { state: 'unknown' };
}

/** A bound controller whose client is gone: shown like an unbound one, from its binding. */
function closedController(binding: HelperController, file: ReportFile | undefined, duty: RecordedDuty | undefined, ledger: LedgerView, unattended: UnattendedView): Controller {
	const delivered = binding.session_status === 'inactive';
	return { ...activeController(binding, file, duty, ledger, unattended), status: delivered ? 'delivered' : 'closed', running: false, pendingCount: 0, herdr: null, error: reportError(file) };
}

/** A bound controller closed for its event task: closed, its questions still waiting for answers. */
function eventWaitController(binding: HelperController, file: ReportFile | undefined, duty: RecordedDuty | undefined, ledger: LedgerView, unattended: UnattendedView, eventWait: EventWaiting): Controller {
	const controller = activeController(binding, file, duty, ledger, unattended);
	return { ...controller, status: 'closed', running: false, herdr: null, eventWait };
}

/** A controller whose LAT round is no longer bound: 閒置 while its conversation is in hcom's list
 *  or paused, or before any list was read; 已關閉 once it is gone from it. */
function endedController(file: ReportFile, sources: Pick<Sources, 'running' | 'paused' | 'agents' | 'endedClientPauses' | 'aways' | 'ledgers' | 'ledgersError' | 'unattended'>, duty: RecordedDuty | undefined): Controller {
	const latest = file.reports.at(-1)!;
	const running = sources.running;
	const closed = isGone(sources, file.sessionId);
	const paused = !closed && isPaused(sources, file.sessionId);
	const noHooks = runsWithoutHooks(sources, file.sessionId) || relinking.has(file.sessionId);
	return {
		id: file.sessionId,
		hcomName: latest.hcom_name,
		project: basename(latest.workspace),
		workspace: latest.workspace,
		client: latest.client,
		status: closed ? 'closed' : 'idle',
		running: !closed && ((running?.has(file.sessionId) ?? false) || paused || noHooks),
		paused,
		eventWait: eventWaitOf(sources, file.sessionId),
		phase: latest.summary,
		pendingCount: 0,
		herdr: null,
		lastReportAt: latest.time,
		duty: dutyOf(duty, file),
		ledger: ledgerOf(sources, file.sessionId),
		unattended: endedUnattended(sources, file.sessionId),
		error: reportError(file)
	};
}

/**
 * The keys of the answered questions that a controller closed for its event task cannot have read:
 * sent and not recorded, or recorded by the panel helper, which does so at once. A recorded one
 * counts only when the data shows it: recorded after hcom recorded this wait's stop of the
 * controller, with a notification of its question file still not delivered (the helper keeps one
 * mark for the whole file), all of it read now, hcom's list too: the last ones read could be from
 * before it was back. The 事件等待 record's own time is not enough: the controller runs on
 * for seconds after it. Answered lists count too: the helper moves a recorded question out of its
 * file after a few minutes.
 */
function readOnReturnKeys(sources: Sources, now: number): string[] {
	const keys = new Set<string>();
	const waiting = sources.active.filter((binding) => eventWaitOf(sources, binding.session_id));
	const answered = waiting.length ? answeredItems(sources, now) : [];
	for (const binding of waiting) {
		const id = binding.session_id;
		const stoppedAt = sources.stoppedAt?.get(id) ?? NaN;
		const stopIsThisWaits = sources.hcomError === null && stoppedAt >= Date.parse(eventWaitOf(sources, id)!.since);
		const unread = (question: HelperQuestion) =>
			question.status === 'submitted' ||
			(question.status === 'recorded' && binding.notification_pending === true && stopIsThisWaits && Date.parse(question.recorded_at ?? '') >= stoppedAt);
		for (const question of binding.questions) if (unread(question)) keys.add(questionKey(binding, question));
		for (const item of answered) if (item.controllerId === id && unread(item.question)) keys.add(item.key);
	}
	return [...keys];
}

/** `state` must already have had `archiveDue` applied for `now`. When it is null nothing is known
 *  about which reports are read or archived, so no report is listed at all. */
export function buildSnapshot(sources: Sources, state: InboxState | null, now: number): Omit<BoardSnapshot, 'revision' | 'asks' | 'launching' | 'demoShareRequests'> {
	const reports = state ? reportItems(sources, state, now) : [];
	const inboxReports = reports.filter((item) => !(item.key in state!.archived));
	const withInboxReport = new Set(inboxReports.map((item) => item.controllerId));
	const files = new Map(sources.reportFiles.map((file) => [file.sessionId, file]));
	const errors = [sources.reportsError].filter((error): error is string => error !== null);

	const live = sources.active.filter((binding) => binding.session_status !== 'inactive' && !isClosed(sources, binding.session_id));
	const controllers: Controller[] = [];
	const offRoster: Controller[] = [];
	for (const binding of sources.active) {
		const file = files.get(binding.session_id);
		files.delete(binding.session_id);
		// A closed controller stays on the roster only while one of its reports is not yet archived
		// (read ones count), like an unbound one; still bound, it is a controller on the Herdr tab.
		const closed = isClosed(sources, binding.session_id);
		// One closed for its event task stays on it until the task is over.
		const eventWait = eventWaitOf(sources, binding.session_id);
		const duty = sources.duties.get(binding.session_id);
		const ledger = ledgerOf(sources, binding.session_id);
		const controller = eventWait
			? eventWaitController(binding, file, duty, ledger, endedUnattended(sources, binding.session_id), eventWait)
			: closed
				? closedController(binding, file, duty, ledger, endedUnattended(sources, binding.session_id))
				: { ...activeController(binding, file, duty, ledger, unattendedOf(sources, binding.session_id)), paused: isPaused(sources, binding.session_id) };
		if (sources.helperError) {
			controller.error = joinErrors(`資料可能過期，輔助工具失敗：${sources.helperError}`, controller.error);
		}
		const retained = binding.session_status === 'inactive';
		(closed && !retained && !withInboxReport.has(binding.session_id) ? offRoster : controllers).push(controller);
	}
	if (sources.helperError) errors.push(`輔助工具失敗：${sources.helperError}`);
	if (sources.hcomError) {
		errors.push(`${sources.hcomError}，${sources.running ? '閒置與已關閉的主控沿用上次讀到的清單判斷' : '主控暫時都顯示為啟用中'}`);
	}
	if (sources.herdrError) errors.push(sources.herdrError);
	if (sources.pruneError) errors.push(`超過 30 天的回報紀錄沒有刪除，下次重讀再試：${sources.pruneError}`);
	// A file asked for by path and by a controller's name says so once.
	const unreadable = [
		...new Set(
			sources.answered.filter((file) => file.error).map((file) => `${file.questions_path ?? `${file.workspace} @${file.hcom_name}`}：${file.error}`)
		)
	];
	if (sources.answeredError) unreadable.unshift(`輔助工具失敗：${sources.answeredError}，沿用上次讀到的`);
	if (unreadable.length) errors.push(`答過的題目讀不出來：${unreadable.join('；')}`);

	// Whatever is left belongs to controllers that are no longer bound: they are idle or closed, and stay
	// on the roster only while one of their reports is not yet archived (read ones count) or they
	// are closed for their event task.
	for (const file of files.values()) {
		if (sources.userClosedControllers?.has(file.sessionId) && !eventWaitOf(sources, file.sessionId)) continue;
		if (withInboxReport.has(file.sessionId) || (file.reports.length && eventWaitOf(sources, file.sessionId))) {
			const controller = endedController(file, sources, sources.duties.get(file.sessionId));
			if (sources.helperError) {
				// Without the registry there is no telling whether it has really ended.
				controller.error = joinErrors(
					`無法確認這個主控是否仍啟用，輔助工具失敗：${sources.helperError}`,
					controller.error
				);
			}
			controllers.push(controller);
		} else if (!file.reports.length && (file.error || file.invalidLines)) {
			errors.push(`回報紀錄 ${file.sessionId} 讀不出任何一筆回報`);
		}
	}

	// An idle or delivered controller whose own client is at work is working, until it stops. Waiting
	// stays waiting: its questions still wait on the user. A delivered one is working too while an
	// agent it launched is, unless its own client is closed, and right after the board sent to it (#1017).
	const itself = new Set(sessionsAtWork(sources));
	const withAgents = controllersAtWork(sources, new Set([...controllers, ...offRoster].map((controller) => controller.id)));
	for (const controller of controllers) {
		const delivered = controller.status === 'delivered';
		if (!delivered && controller.status !== 'idle') continue;
		const working = itself.has(controller.id) || (delivered && ((controller.running && withAgents.has(controller.id)) || sources.sentTo?.has(controller.id)));
		if (working) controller.status = 'working';
	}

	// Who needs the user first, then by latest report, newest first; no report goes last.
	const group = (controller: Controller) => STATUS_ORDER.indexOf(controller.status);
	controllers.sort(
		(a, b) =>
			group(a) - group(b) ||
			reportedAt(b) - reportedAt(a) ||
			a.project.localeCompare(b.project) ||
			a.hcomName.localeCompare(b.hcomName) ||
			a.id.localeCompare(b.id)
	);
	const isController = (id: string) => [...controllers, ...offRoster].some((controller) => controller.id === id);
	return {
		generatedAt: new Date(now).toISOString(),
		controllers,
		offRoster,
		// An idle or closed controller's questions cannot be answered any more, so only those of bound
		// ones that run, or will again once their event task hands back, are listed.
		inbox: [
			...live.flatMap((binding) => questionItems(binding, sources.reportFiles.find((file) => file.sessionId === binding.session_id), eventWaitOf(sources, binding.session_id))),
			...inboxReports
		],
		recordedKeys: live.flatMap((binding) =>
			binding.questions.filter((question) => question.status === 'recorded').map((question) => questionKey(binding, question))
		),
		recordedAnswers: Object.fromEntries(
			live.flatMap((binding) =>
				binding.questions
					.filter((question) => question.status === 'recorded')
					.map((question) => [questionKey(binding, question), { answer: question.answer, note: question.note }])
			)
		),
		readOnReturnKeys: readOnReturnKeys(sources, now),
		processedCount: (state ? processedItems(sources, state, now) : answeredItems(sources, now)).length,
		// A controller on the roster or off it is one on the Herdr tab too: bound, as the agent list
		// already tells, or ended with a report not yet archived.
		agents: sources.agents.filter((agent) => !agent.pausedUnconfirmed || !agent.id ||
			(agent.client === 'agy'
				? !isController(agent.id) && !(sources.endedPauses?.has(agent.id) &&
					sources.closed.agents.some((closed) => closed.id === agent.id && closed.endedWhilePaused))
				: !sources.endedClientPauses?.has(agent.id))).map((agent) =>
			agent.controller || !agent.id || !isController(agent.id) ? agent : { ...agent, controller: true }
		),
		workspaces: sources.workspaces,
		// A stop event may have disconnected a paused agent while Herdr omitted its pane's agent.
		closed: { ...sources.closed, agents: sources.closed.agents.filter((agent) => !sources.paused.has(agent.id) ||
			(agent.endedWhilePaused && sources.endedPauses?.has(agent.id) &&
				(sources.endedClientPauses?.has(agent.id) || !isController(agent.id)))).map((agent) => {
				const eventWait = eventWaitOf(sources, agent.id);
				return { ...agent, controller: isController(agent.id), ...(eventWait && { eventWait }) };
			}) },
		errors
	};
}
