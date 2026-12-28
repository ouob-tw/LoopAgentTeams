// The running board: re-reads the sources when they change, keeps the latest snapshot and pushes
// it to every connected page.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ArchivePage } from '../board/archive.ts';
import { everyController, type Agent, type BoardSnapshot, type DemoShareRequest, type HelperController, type InboxQuestion, type RestartActivity } from '../board/types.ts';
import { loadConfig, READ_SLACK_MS, type BoardConfig, viewedStateDir } from './config.ts';
import { outsideRequest } from './acting.ts';
import { DEVICES_FILE, findDevice, findDeviceById } from './devices.ts';
import { listControllers, pruneReports, readAnswered, readLedgers, readQuestions, readUnattended, type AnsweredFile, type LedgerEntry, type UnattendedEntry } from './helper.ts';
import { createFileCache } from './read-cache.ts';
import { loadInboxState, saveInboxState, type InboxState } from './inbox-state.ts';
import { loadDelegatedSeen, markDelegatedSeen, type DelegatedSeen } from './delegated-state.ts';
import { delegatedOf, reviewCardsOf, seenKey, withSeen } from '../board/delegated.ts';
import { answeredOf, answeredSources, archiveDue, buildSnapshot, dropSessions, expiredSessions, ledgerSources, mark, processedPage, recentReports, type MarkResult, type RecentReport, type Sources, unattendedSources, withRecorded } from './model.ts';
import type { UnattendedView } from '../board/unattended.ts';
import { createReportReader, type ReportFile } from './reports.ts';
import { inactiveAgy, listAgents, type AgentList, type HcomAgent, statusesSince, turnEnded } from './hcom.ts';
import { openLog, peerRecords, readLines, type Line, type SentLog } from './sent-log.ts';
import { exceptionFields, log } from './log.ts';
import { openSwitches } from './switch-record.ts';
import { launchLinesOf, readLaunches, settleLaunches, withLaunch } from './launch-record.ts';
import { openResumes, resumeRuns } from './resume-record.ts';
import { settleWakes } from './wake-record.ts';
import { launchCards, type PendingLaunch, type SentLaunch } from '../board/launch.ts';
import type { SwitchView } from '../board/models.ts';
import { listHerdrAgents, paneExists, tabToFront } from './herdr.ts';
import { settleAnswers } from './answer.ts';
import { followsRelaunch, settleRelaunches } from './relaunch.ts';
import { resumeActions } from './wake.ts';
import { createAgentRoster, createDepartures, LAG_CONFIRM_MS, type HerdrAgentList } from './agents.ts';
import { awaitsRecord } from './launched-by.ts';
import { createReadPace } from './read-pace.ts';
import { createSentWait, SENT_WAIT_MS } from './sent-wait.ts';
import { peerBusyReason, peerSends, peerSwitches } from './peer-records.ts';
import { createClosedRoster } from './closed-agents.ts';
import { ordinaryPauses, pausedAgyRecovery, pausedClientEnded, pausedSessions, settlePauses, supportsPauseExit, type PauseLists, type PauseRecord } from './paused.ts';
import { createHookWatch, relinking } from './process-hooks.ts';
import { EMPTY_CLOSED } from '../board/closed-agents.ts';
import { createBindingsCheck, helperDirectories } from './sources.ts';
import { addFile, addMatching, createSourceWatcher, type WatchTargets } from './watch.ts';
import { expireLineRequests } from './line-requests.ts';
import { HEARTBEAT_MS as ASK_HEARTBEAT_MS, isAskFile, notifyExecuted, readAsks, settleAsks, touchHeartbeat } from './board-asks.ts';
import type { BoardAsk } from '../board/board-asks.ts';
import { isRequestFile, openRequests } from './demo-share-requests.ts';
import type { AccountChange, AccountChangeResult, QuotaSnapshot, RedeemResult, ReserveResult } from '../board/quota.ts';
import { createCodexLogin, type CodexLogin } from './codex-login.ts';
import { createQuotaPoller, readClaudeQuota, createCodexQuotaReader } from './quota.ts';
import { createAgyQuotaReader } from './agy-quota.ts';
import { writeQuotaFile } from './quota-file.ts';
import { fileReserveStore, readonlyReserveStore } from './codex-reserve.ts';
import type { PdSnapshot } from '../board/pd.ts';
import { createPdPoller, readPdPending } from './pd.ts';
import { loadUsageStyle, saveUsageStyle } from './usage-style.ts';
import type { UsageStyle } from '../board/usage.ts';
import { loadTranslateMode, saveTranslateMode } from './translate-mode.ts';
import { createAutomation, eventNoticeText, isDirectory, type Automation, type AutomationEvent } from './automation.ts';
import { agyWorkingFolder, findAgy, prepareAgyResume } from './agy-resume.ts';
import { AGENT_GONE_REASON, closeAgent, closeOutlook } from './agent-control.ts';
import type { EventAway } from '../board/event-tasks.ts';
import { reviewModels } from './model-config.ts';
import { createTaskProposals, type AcceptorReply, type TaskProposals } from './task-proposals.ts';
import { proposalPush, type ProposalsSnapshot, type Proposer } from '../board/task-proposals.ts';
import { boardAgentHost } from './automation-host.ts';
import { createAlerts, type Alerts } from './alerts.ts';
import { createResidentConversations, type ResidentConversations } from './resident-conversations.ts';
import { createResidentPermissions, type ResidentPermissionStore } from './resident-permissions.ts';
import { createResidents, type Residents } from './residents.ts';
import { createPush, type Push } from './push.ts';
import { pushOf, type AutomationAlert } from '../board/alerts.ts';
import type { TranslateMode } from '../board/translate-mode.ts';
import { createVoiceCalls, type VoiceCalls } from './voice-call.ts';

/** The style with its revision: it grows with every save, so a page can tell which of two reports of the style is newer. */
interface UsageStyleState {
	style: UsageStyle;
	revision: number;
}

/** The translation mode with its revision, as the usage style has. */
interface TranslateModeState {
	mode: TranslateMode;
	revision: number;
}

const HEARTBEAT_MS = 15_000;
/** How many of each controller's newest reports `GET /api/reports` gives. */
const RECENT_REPORTS = 10;
/** The longest a check for an agent closing itself may take: under the acceptor's 30 s for the answer. */
const SELF_CLOSE_ANSWER_MS = 25_000;

interface Stream {
	/** Token of the logged-in device that opened the stream. */
	token: string;
	send(event: string, data: string): void;
	close(): void;
}

export interface Board {
	readonly config: BoardConfig;
	/** The latest snapshot, reading the sources first if nothing has been read yet. */
	current(): Promise<BoardSnapshot>;
	agyHcomBehind(sessionId: string, pane: string, name: string): boolean;
	/** Re-read every source now; resolves with a snapshot read after the call. */
	refresh(): Promise<BoardSnapshot>;
	/** Publish running restart work separately from its durable recovery record. */
	withRestartActivity<T>(id: string, kind: RestartActivity, run: () => Promise<T>): Promise<T>;
	/** The board's own record of an agent it saw in Herdr (`seen-agents.json`, kept 7×24 hours after
	 *  its stop); null for one it never saw or no longer keeps. */
	seenAgent(sessionId: string): { client: string; tab: string | null } | null;
	/** Why the last read could not bring the sent log up to date, or null. */
	sentLogError(): string | null;
	/** The sources as last read, reading them first if nothing has been read yet. */
	sources(): Promise<Sources>;
	/** Read hcom for a send and retain a readable result for subsequent sends. */
	listHcomForSend(): Promise<AgentList>;
	lastReadableHcomAgents(): HcomAgent[];
	/** Mark one inbox report read or unread for every logged-in device. */
	mark(key: string, read: boolean): Promise<MarkResult>;
	/** Mark one controller's delegated decision card opened, for every logged-in device. `unknown`
	 *  when the snapshot has no such card; throws when the mark cannot be kept. */
	markDelegatedSeen(controllerId: string, cardId: string): Promise<'marked' | 'unknown'>;
	/** One page of the processed items, newest first: the newest page, or the one after the
	 *  `before` cursor. Throws on a cursor that is not one. */
	archive(before: string | null): Promise<ArchivePage>;
	/** One controller's answered questions, as the processed items have them. */
	answered(controllerId: string): Promise<InboxQuestion[]>;
	/** Each controller's newest tagged reports of every kind (only this controller's when given),
	 *  newest first, for the Morari pass (#882). */
	reports(controllerId: string | null): Promise<RecentReport[]>;
	subscribe(stream: Stream): () => void;
	/** Read the agents' statuses once more soon (within `statusAfterActionMs`): an agent takes a moment
	 *  to start or end a turn after the board sent to it or interrupted it. */
	pollSoon(): void;
	/** A message reached this controller's client, or its closed client is being resumed with one by the
	 *  wake `wakeId`: it shows 進行中 from now, until it is seen at work, its turn is known to be
	 *  over or it takes too long (#1017). `since`: just before the message was typed in. */
	sentTo(controllerId: string, since: number, wakeId?: string): void;
	/** Why the other board's actions on this session, or on the agent it is launching under this HCOM
	 *  name, forbid waking, switching or restarting it now; null when they do not. Its log is read
	 *  again at each call, so asked right before the action. */
	peerBusy(sessionId: string, hcomName: string | null, agy?: boolean): string | null;
	/** The other board's log as of now, and its file to watch (null without another board); see `peer-records.ts`. */
	peerLog: { file: string | null; lines(): readonly Line[] };
	/** What became of that wake's message: the conversation has it (`arrived`), or it never will, and the
	 *  controller no longer counts as at work for it. */
	resumeTold(controllerId: string, wakeId: string, arrived: boolean): void;
	/** Tell every open page that a Herdr tab moved: nothing in the snapshot shows tab order. */
	tabMoved(): void;
	/** Tell every open page that an agent's operation record grew: the snapshot does not hold it,
	 *  and an action often changes nothing that it does. */
	agentActed(agentId: string): void;
	/** The 額度 tab's last reading; null until the first one is done. */
	quota(): QuotaSnapshot | null;
	/** Redeem the reset credit `creditKey` of the Codex account `resetKey`, as the 額度 tab named
	 *  them, if it is still the soonest to expire; that account is read again at once
	 *  (ouob-tw/LoopAgentTeams-work#822). */
	redeemCodexReset(resetKey: string, creditKey: string): Promise<RedeemResult>;
	/** Change the Codex account `resetKey` in CPA, its weight or whether CPA uses it, and read it
	 *  back; the tab is read again at once (ouob-tw/LoopAgentTeams-work#926). */
	changeCodexAccount(resetKey: string, change: AccountChange): Promise<AccountChangeResult>;
	/** Set the Codex account `resetKey`'s weekly reserve, 0–100 or null for none, kept in the board's
	 *  state directory; the tab is read again at once (ouob-tw/LoopAgentTeams-work#931). */
	setCodexReserve(resetKey: string, percent: number | null): Promise<ReserveResult>;
	/** Logging a Codex account in to CPA, one at a time; the account and its quota are read again at
	 *  once after it (ouob-tw/LoopAgentTeams-work#1109). */
	readonly codexLogin: CodexLogin;
	/** pd's waiting requests as last read; null until the first reading is done. */
	pd(): PdSnapshot | null;
	/** The 自動化 tab's tasks and runs; every change goes to the open pages as an `automation` event. */
	readonly automation: Automation;
	/** 任務提案: agents' proposals for new automation tasks, brought in by the acceptor on the local socket. */
	readonly taskProposals: TaskProposals;
	/** The 任務提案 waiting and the board's address; every change goes to the open pages as a `proposals` event. */
	proposals(): ProposalsSnapshot;
	/** The automation red cards; every change goes to the open pages as an `alerts` event. */
	readonly alerts: Alerts;
	/** The resident agents; every check goes to the open pages as a `residents` event. */
	readonly residents: Residents;
	/** Their conversations, asked for by the page open on one, and what the user says to them. */
	readonly residentConversations: ResidentConversations;
	/** What each person or group may use of a resident agent (#1068). */
	readonly residentPermissions: ResidentPermissionStore;
	/** The devices' Web Push subscriptions and the board's VAPID key. */
	readonly push: Push;
	/** The one spoken call with the voice assistant; every change goes to the open pages as a `voice` event. */
	readonly voiceCalls: VoiceCalls;
	/** Read pd's waiting requests now, as after a denial; resolves once every open page was told. */
	refreshPd(): Promise<void>;
	/** How the usage line reads on every device. */
	usageStyle(): UsageStyleState;
	/** Save the style and tell every open page. Throws, leaving the style as it was, when it cannot be saved. */
	setUsageStyle(style: UsageStyle): UsageStyleState;
	/** A controller launch was sent, or hcom named it, and is not logged yet: every open page gets
	 *  (or updates) its starting card on the roster now (#689). */
	launchBegun(launch: PendingLaunch): void;
	/** A controller launch was logged: its card stands on the log from now on, before the next read. */
	launched(entry: SentLaunch): void;
	/** A controller launch is over: its card goes unless the launch was logged (`launched`). */
	launchSettled(id: string): void;
	/** An unattended setting or grant was written: every open page reads the settings again, and the
	 *  controllers' modes are read again now rather than when the file watch notices. */
	unattendedChanged(): void;
	/** A grant of this controller was just written: read its mode alone and push it to every page now,
	 *  before the full read catches up. The revision of the last snapshot sent to the pages once it is
	 *  in; when it cannot be read alone, once the full read under way or queued is in; null when
	 *  there is none or the board closed. */
	unattendedWritten(controller: { workspace: string; sessionId: string }): Promise<number | null>;
	/** Whether conversations open translated, on every device. */
	translateMode(): TranslateModeState;
	/** Save the mode and tell every open page. Throws, leaving the mode as it was, when it cannot be saved. */
	setTranslateMode(mode: TranslateMode): TranslateModeState;
	close(): void;
}

/** The sent log as one read of the sources works from: read once, and kept up with until the read
 *  and the relaunches it settles are over (`settled`). */
interface Reading {
	log: SentLog | Error | null;
	settled: Promise<unknown>;
	/** The read is over: it failed before the log was opened, say. A log opened now is closed at once. */
	over: boolean;
}

/** Read the sent log for one read of the sources; the error when it cannot be read. A log that
 *  cannot be read stays the error for the whole read; the next read tries again. */
function readLog(config: BoardConfig, reading: Reading): SentLog | Error {
	try {
		reading.log = openLog(config.stateDir, config.now());
		if (reading.over) reading.log.close();
	} catch (error) {
		reading.log = error as Error;
	}
	return reading.log;
}

function createBoard(): Board {
	// A board built inside `bun test` without its own folder would read and write the real board's,
	// and its automation would start the real tasks due today (#615).
	// `bun test` sets NODE_ENV=test only when the shell has not set NODE_ENV already.
	if (process.env.NODE_ENV === 'test' && !process.env.LAT_BOARD_STATE_DIR) {
		throw new Error('LAT_BOARD_STATE_DIR must be set in tests: a board built from the default folder would use the real board\'s state');
	}
	const config = loadConfig();
	const readReports = createReportReader(config.reportsDir);
	/** The helper's registry and notification directories; null until Herdr has said where they are,
	 *  which the board does not wait for: they are only watched, never read. */
	let helperDirs: { config: string; state: string } | null = null;
	const streams = new Set<Stream>();
	const agentRoster = createAgentRoster();
	const hookWatch = createHookWatch();
	const closedRoster = createClosedRoster(config);
	function pausedView(agents: Agent[], records: Map<string, PauseRecord>, hcom: AgentList, herdrRead: boolean, observed: PauseLists | null) {
		const ended = new Map<string, PauseRecord>();
		const endedClients = new Set<string>();
		const clientPauses = new Set<string>();
		const fallback: Agent[] = [];
		const current = new Set(agents.map(({ id }) => id));
		for (const [id, pause] of records) {
			const clientPause = supportsPauseExit(pause.client);
			if (clientPause) clientPauses.add(id);
			if ((!clientPause && pause.client !== 'agy') || current.has(id)) continue;
			const seen = closedRoster.seen(id, clientPause);
			if (clientPause) {
				if (pausedClientEnded(config, pause, observed)) {
					closedRoster.notePausedExit(pause, config.now());
					ended.set(id, pause);
					endedClients.add(id);
				}
			} else if (herdrRead && pausedAgyRecovery(config, pause, hcom) === 'closed') ended.set(id, pause);
			if (!seen || !pause.pane) continue;
			fallback.push({
				id, name: pause.hcom_name, hcomName: pause.hcom_name, hcom: 'paused', noHooks: false,
				client: pause.client, folder: seen.folder, status: 'unknown', statusSource: 'herdr', controller: false,
				herdr: { workspace: seen.workspace, workspaceLabel: seen.workspaceLabel, workspaceNumber: null, tab: '', tabPlace: null, pane: pause.pane },
				inHerdr: false, pausedUnconfirmed: true, switch: null, asking: false
			});
		}
		// Herdr can lose just the session ID. Until it identifies another conversation, do not show
		// a second, apparently unlinked agent for the pane of an unconfirmed pause.
		const unidentified = new Set(fallback.filter((agent) => supportsPauseExit(agent.client) && !endedClients.has(agent.id!))
			.map((agent) => `${agent.client}:${agent.herdr.pane}`));
		return { ended, endedClients, clientPauses,
			agents: [...agents.filter((agent) => agent.id || !unidentified.has(`${agent.client}:${agent.herdr.pane}`)), ...fallback] };
	}
	/** Whether a Herdr list has been read yet: until then no agent is known to be closed. */
	let herdrRead = false;
	let snapshot: BoardSnapshot | null = null;
	const restartActivity = new Map<string, { kind: RestartActivity; agent?: Agent }>();
	/** The last snapshot's revision; see `BoardSnapshot.revision`. */
	let revision = Date.now();
	let lastActive: HelperController[] = [];
	let lastAnswered: AnsweredFile[] = [];
	// What the helper printed for controllers that are not bound, kept while their files stay the same.
	const answeredCache = createFileCache<AnsweredFile>();
	const ledgerCache = createFileCache<LedgerEntry>();
	const unattendedCache = createFileCache<UnattendedEntry>();
	/** Session IDs in hcom's last list that could be read; null until one could. */
	let lastRunning: Set<string> | null = null;
	/** What the last read found; read state changes rebuild the snapshot from it. */
	let sources: Sources | null = null;
	/** The read and archive state as last read from, or written to, its file. */
	let lastState: InboxState | null = null;
	/** The delegated cards' seen marks as last read; kept when the file cannot be read. */
	let lastSeen: DelegatedSeen = {};
	let running: Promise<BoardSnapshot> | null = null;
	let queued: Promise<BoardSnapshot> | null = null;
	let debounce: ReturnType<typeof setTimeout> | undefined;
	let fallback: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	let sentLogError: string | null = null;
	let herdrPlaces: Extract<Awaited<ReturnType<typeof listHerdrAgents>>, { ok: true }> | null = null;
	let herdrPlaceError: string | null = null;
	/** The usage line's style; read from its file the first time it is asked for. The revision
	 *  starts at the time, so one after a restart is newer than any before it. */
	let usageStyle: UsageStyleState | null = null;
	/** The same for the translation mode. */
	let translateMode: TranslateModeState | null = null;
	/** The open model switches as last read from the sent log. */
	let lastSwitches: SwitchView[] = [];
	let pendingSwitchResumes = new Set<string>();
	const peer = peerRecords(config);
	/** The other board's sends waited on here, by their line's ID; true once its resume's message is told. */
	const peerWaited = new Map<string, boolean>();
	/** The board asks as last read from the shared folder. */
	let lastAsks: BoardAsk[] = [];
	/** The agents' demo share requests as last read. */
	let lastShareRequests: DemoShareRequest[] = [];
	/** The sent log's launch lines as last read, with the launches logged since: the roster's
	 *  launch cards are worked out from them at every publish. Kept when the log cannot be read. */
	let launchLines: Line[] = [];
	/** Controller launches sent and not logged yet, newest first: a starting card each, chosen
	 *  like the logged ones (`launchCards`). */
	let pendingLaunches: PendingLaunch[] = [];
	/** The ledger files the last read of the ledgers named, watched so a write to one is read in. */
	let ledgerPaths: string[] = [];
	/** The same for the files the controllers' unattended mode is read from. */
	let unattendedPaths: string[] = [];
	/** Each controller's mode read alone just after a grant write, with when that read began: a full
	 *  read that began before it must not put the older mode back (as `keepNewest` for the lists). */
	const unattendedNewest = new Map<string, { at: number; view: UnattendedView }>();
	/** When the read began whose mode of each controller the sources hold, full or alone: a read alone
	 *  that comes back after a newer one was applied must not put its older mode back either. */
	const unattendedApplied = new Map<string, number>();
	/** The revision of the last snapshot sent to the pages; an unchanged one is not sent. */
	let sentRevision = 0;

	const comparable = (value: BoardSnapshot) => JSON.stringify({ ...value, generatedAt: '', revision: 0 });

	const loggedIn = (id: string) => {
		try {
			return findDeviceById(config.stateDir, id, config.now()) !== null;
		} catch {
			return null;
		}
	};
	const voiceCalls = createVoiceCalls(config.voiceCall, loggedIn, (view) => {
		for (const stream of streams) stream.send('voice', JSON.stringify(view));
	});

	function dropRevoked(): void {
		voiceCalls.checkDevice();
		for (const stream of streams) {
			let paired = true;
			try {
				paired = findDevice(config.stateDir, stream.token, config.now()) !== null;
			} catch {
				// An unreadable device list must not disconnect everyone; requests still check it.
			}
			if (!paired) {
				stream.send('unpaired', '{}');
				stream.close();
				streams.delete(stream);
			}
		}
	}

	const pace = createReadPace(config.ledgerGapMs, () => {
		if (!closed) void refresh();
	});
	const departures = createDepartures();
	/** Whether a write to the binding registry changed what the board reads; null until its place is known. */
	let bindings: { path: string; changed: () => boolean } | null = null;
	const sourceWatcher = createSourceWatcher((path) => {
		if (path !== null && path === bindings?.path && !bindings.changed()) return;
		// Busy controllers write their ledgers all the time; nobody waits for one as for a question or a report.
		if (path !== null && ledgerPaths.includes(path)) return pace.gather();
		debounce ??= setTimeout(() => {
			debounce = undefined;
			pace.prompt();
		}, config.debounceMs);
	});
	/** What the last read says to watch: the reports, the board asks, the helper's files once their directories
	 *  are known, each active controller's question file, and the controllers' ledgers. */
	function watchTargets(): WatchTargets {
		const targets: WatchTargets = new Map([[config.reportsDir, null]]);
		// Not the heartbeat the board itself touches.
		targets.set(config.asksDir, isAskFile);
		targets.set(config.demoRequestsDir, isRequestFile);
		if (peer.file) addFile(targets, peer.file);
		if (helperDirs) {
			addFile(targets, join(helperDirs.config, 'bindings.json'));
			addFile(targets, join(helperDirs.state, 'pending-notifications.json'));
		}
		for (const controller of lastActive) addFile(targets, controller.questions_path);
		for (const path of ledgerPaths) addFile(targets, path);
		for (const path of unattendedPaths) addFile(targets, path);
		// Last, as no file can be added to a directory watched by a rule. The helper names the decisions
		// directory too: a record written later is in no list yet, so its name alone must count (#976).
		for (const path of new Set(unattendedPaths)) if (isDirectory(path)) addMatching(targets, path, (name) => name.endsWith('.md'));
		return targets;
	}
	void helperDirectories(config).then((dirs) => {
		helperDirs = dirs;
		const path = join(dirs.config, 'bindings.json');
		bindings = { path, changed: createBindingsCheck(path) };
		bindings.changed();
		if (!closed) sourceWatcher.sync(watchTargets());
	});
	// Created up front so the device list can be watched before the first device logs in.
	mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
	const deviceWatcher = createSourceWatcher(dropRevoked);
	const deviceTargets: WatchTargets = new Map([[config.stateDir, new Set([DEVICES_FILE])]]);
	deviceWatcher.sync(deviceTargets);

	// The preview board (#1041) runs no background job only one board may run, and no read of its
	// writes what both boards share; see each `preview` below.
	const { preview } = config;
	/** The live board's state folder, whose automation, proposals' tasks and reserves preview shows. */
	const liveDir = viewedStateDir(config);

	// A stale quota cooldown cleared, a reset credit redeemed or an account changed: the tab shows the new state at once.
	const codexQuota = createCodexQuotaReader(config.cpa, {
		now: config.now,
		onReset: () => quotaPoller.refresh(),
		onRedeem: () => quotaPoller.refresh(),
		onChange: () => quotaPoller.refresh(),
		reserves: preview ? readonlyReserveStore(liveDir) : fileReserveStore(config.stateDir),
		readOnly: preview
	});
	const codexLogin = createCodexLogin(config.cpa, {
		now: config.now,
		onLogin: (authIndex) => {
			if (authIndex !== null) codexQuota.reread(authIndex);
			quotaPoller.refresh();
		}
	});
	// Read on its own timer, not with the board's sources: a slow or failing read leaves the rest alone.
	const quotaPoller = createQuotaPoller(
		{
			claude: () => readClaudeQuota(config.cswapCommand, config.cswapTimeoutMs),
			codex: codexQuota,
			...(config.agyCommand ? { agy: createAgyQuotaReader(config.agyCommand, { now: config.now }) } : {})
		},
		{
			intervalMs: config.quotaIntervalMs,
			now: config.now,
			// For `lat-quota`; a state folder that cannot be written leaves the tab as it is.
			onRead: (quota) => {
				try {
					writeQuotaFile(config.stateDir, quota);
				} catch {
					// The file's own age tells its reader.
				}
			},
			onChange: (quota) => {
				for (const stream of streams) stream.send('quota', JSON.stringify(quota));
			}
		}
	);

	const alerts = createAlerts({
		// Beside the automation folder, not in it: every .json there is read as a task.
		file: join(config.stateDir, 'automation-alerts.json'),
		now: config.now,
		publish: (snapshot) => {
			for (const stream of streams) stream.send('alerts', JSON.stringify(snapshot));
		}
	});
	const residentConversations = createResidentConversations({
		stateDir: liveDir,
		freshMs: Math.min(config.residentsIntervalMs, 4_000),
		now: config.now
	});
	const residentPermissions = createResidentPermissions({ stateDir: liveDir, now: config.now });
	const residents = createResidents({
		stateDir: liveDir,
		systemctl: config.systemctlCommand,
		intervalMs: config.residentsIntervalMs,
		now: config.now,
		watched: () => streams.size > 0,
		publish: (snapshot) => {
			for (const stream of streams) stream.send('residents', JSON.stringify(snapshot));
		}
	});
	const sender = createPush({
		dir: join(config.stateDir, 'push'),
		now: config.now,
		subject: config.passkeySite?.origin ?? null,
		// Logged in now, by the same rule as a request: a login past its time gets no pushes either.
		deviceKnown: (deviceId) => findDeviceById(config.stateDir, deviceId, config.now()) !== null,
		testOrigin: config.pushTestOrigin
	});
	// The preview board pushes to no one: the live board tells the user.
	const push: Push = preview ? { ...sender, send: async () => 0 } : sender;
	/** A red card made or added to: every subscribed device hears of it; a push that fails leaves the card as it is. */
	async function pushAlert(alert: AutomationAlert) {
		try {
			alerts.pushed(alert.id, await push.send(pushOf(alert)));
		} catch (error) {
			log('ERROR', 'board.push', 'push_send_failed', { alert_id: alert.id, ...exceptionFields(error) });
		}
	}

	/** An event task's push: the task's name and one sentence, never the event's details. */
	async function pushEventNotice(event: Extract<AutomationEvent, { type: 'event-notice' }>) {
		const body = eventNoticeText(event.notice, event.controller);
		try {
			const devices = await push.send({ title: event.task.name, body, alert: `event-task-${event.task.id}` });
			log('INFO', 'board.push', 'event_task_pushed', { task_id: event.task.id, notice: event.notice, devices, ...(event.controller ? { controller: event.controller } : {}) });
		} catch (error) {
			log('ERROR', 'board.push', 'push_send_failed', { task_id: event.task.id, notice: event.notice, ...exceptionFields(error) });
		}
	}

	/** The 事件等待 records the last read took in. */
	let awaysRead = '';

	const automation = createAutomation({
		dir: join(liveDir, 'automation'),
		stateDir: config.stateDir,
		readOnly: preview,
		latDir: config.latDir,
		trustFiles: config.trustFiles,
		// Event tasks look their process up where the 資源 tab reads processes.
		procDir: config.procRoot,
		// 事件等待 records go where the board's own pauses and LAT's stall watcher are (#764).
		pausedDir: config.pausedDir,
		now: config.now,
		tickMs: config.automationTickMs,
		publish: (snapshot) => {
			for (const stream of streams) stream.send('automation', JSON.stringify(snapshot));
			// One written or gone: the roster shows the controller as hcom's list says now, so that is read too.
			if (sources && !closed && JSON.stringify([...automation.aways()]) !== awaysRead) void refresh();
		},
		// A run that ended badly, or periods found missed, make a red card and a push.
		notify: (event) => {
			// An event task's notice is a push of its own, with no red card (#763).
			if (event.type === 'event-notice') return void pushEventNotice(event);
			if (event.type === 'missed')
				log('WARNING', 'automation', 'automation periods missed', { task_id: event.task.id, periods: event.periods.map((entry) => entry.period), count: event.periods.length });
			const alert = alerts.record(event);
			if (alert) void pushAlert(alert);
		},
		// Read once a run needs it, by then the board below exists.
		agents: boardAgentHost(config, () => board, config.automationLaunchRetryWaitsMs ? { waitsMs: config.automationLaunchRetryWaitsMs } : {})
	});

	// Also on its own timer: pd missing or its daemon down leaves the rest of the board alone.
	const pdPoller = createPdPoller(() => readPdPending(config.pdCommand, config.pdTimeoutMs), {
		intervalMs: config.pdIntervalMs,
		onChange: (pd) => {
			for (const stream of streams) stream.send('pd', JSON.stringify(pd));
		}
	});

	// Agents' proposals come in on the local socket; the acceptor that listens there is started now.
	const taskProposals = createTaskProposals({
		dir: config.proposalsDir,
		socket: config.proposalSocket,
		now: config.now,
		acceptorCommand: config.proposalAcceptorCommand,
		hcomCommand: config.hcomCommand,
		hcomListTimeoutMs: config.hcomListTimeoutMs,
		latDir: config.latDir,
		stateDir: config.stateDir,
		passkeySite: config.passkeySite,
		// Event tasks look their process up where the 資源 tab reads processes.
		procDir: config.procRoot,
		// An approved proposal becomes a task through the automation's own checks and files.
		createTask: (approval) => automation.createApproved(approval),
		reviewModels: () => reviewModels(config),
		// 為事件任務暫停並關閉自己 (#764): the record now, the client closed once the answer is back.
		away: async (proposer, taskId) => {
			if (proposer.client === 'agy') {
				const sessionId = proposer.sessionId;
				if (proposer.role !== 'controller' || !sessionId)
					return { ok: false, error: 'not-yours', reason: '只有註冊事件任務的主控能暫停並關閉自己。' };
				if (selfCloses.has(sessionId))
					return { ok: false, error: 'busy', reason: '你已要求關閉這段對話，請等關閉完成。' };
				const own = await findOwnAgy(proposer);
				if ('refuse' in own) return { ok: false, error: 'cannot-close', reason: own.refuse };
				const plan = await prepareAgyResume(board, sessionId, own);
				if ('refuse' in plan) return { ok: false, error: 'cannot-close', reason: plan.refuse };
				if (selfCloses.has(sessionId))
					return { ok: false, error: 'busy', reason: '你已要求關閉這段對話，請等關閉完成。' };
				const busy = board.peerBusy(sessionId, proposer.name, true);
				if (busy) return { ok: false, error: 'busy', reason: busy };
				const went = automation.away(proposer, taskId, { pane: own.pane, workspace: own.workspace, closeAfterMs: config.eventAwayCloseMs, close: closeAway });
				return went.ok ? { ok: true, id: went.task.id, status: 'away', existed: went.existed }
					: { ok: false, error: went.error, reason: went.message };
			}
			const agent = sources?.agents.find((entry) => entry.id !== null && entry.id === proposer.sessionId);
			const went = automation.away(proposer, taskId, { pane: agent?.herdr.pane ?? null, workspace: agent?.herdr.workspace ?? null, closeAfterMs: config.eventAwayCloseMs, close: closeAway });
			if (!went.ok) return { ok: false, error: went.error, reason: went.message };
			return { ok: true, id: went.task.id, status: 'away', existed: went.existed };
		},
		closeSelf,
		taskExists: (taskId) => automation.snapshot().tasks.some((entry) => entry.task.id === taskId),
		damaged: (id) => {
			push
				.send({ title: '任務提案核准失敗', body: '核准紀錄損壞，沒有建立任務；請 Agent 重新提案', alert: `task-proposal-${id}` })
				.catch((error) => log('ERROR', 'board.push', 'push_send_failed', { proposal_id: id, ...exceptionFields(error) }));
		},
		changed: () => announceProposals(),
		readOnly: preview
	});

	/** The waiting proposals as the pages were last told, and their IDs: one not among them is new. */
	let proposalsSent = '';
	let proposalsKnown: Set<string> | null = null;
	const proposalsNow = (): ProposalsSnapshot => ({ proposals: taskProposals.pending(), origin: config.passkeySite?.origin ?? null });
	/** Tell the open pages when the waiting list changed, and push each new proposal to every
	 *  subscribed device with a set sentence and its proposer only. The first reading only learns
	 *  what waits. */
	function announceProposals() {
		const now = proposalsNow();
		const fresh = proposalsKnown ? now.proposals.filter((proposal) => !proposalsKnown!.has(proposal.id)) : [];
		proposalsKnown = new Set(now.proposals.map((proposal) => proposal.id));
		for (const proposal of fresh)
			push.send(proposalPush(proposal)).catch((error) => log('ERROR', 'board.push', 'push_send_failed', { proposal_id: proposal.id, ...exceptionFields(error) }));
		const text = JSON.stringify(now);
		if (text === proposalsSent) return;
		proposalsSent = text;
		// A login that ran out since the last heartbeat must not hear of a proposal: its page goes first.
		dropRevoked();
		for (const stream of streams) stream.send('proposals', text);
	}
	announceProposals();

	/** Close a controller that went away for its event task, as the board's 關閉 Agent does; its
	 *  事件等待 record stays. One that cannot be closed is pushed to the user, the record kept: the
	 *  event still reaches it, by an HCOM message while it runs. */
	async function findOwnAgy(proposer: Proposer) {
		if (!proposer.sessionId) return { refuse: '無法確認 agy 的對話編號。' };
		const found = await findAgy(board, proposer.sessionId);
		if (!('pane' in found) || found.pid !== proposer.pid || found.ticks !== proposer.startTime ||
			found.name !== proposer.name || agyWorkingFolder(found) !== proposer.folder)
			return { refuse: '無法確認 agy 的程序、工作資料夾與 Herdr 窗格，請到 Herdr 查看。' };
		return found;
	}

	async function closeAway(away: EventAway, beforeDispatch?: () => boolean) {
		let reason: string | null = null;
		try {
			let cancelled = false;
			const closed = await closeAgent(board, away.sessionId, away.agyProcess ? {
				agy: { process: away.agyProcess, name: away.hcomName, beforeDispatch: () => {
					cancelled = beforeDispatch?.() !== true;
					return !cancelled;
				} }
			} : {});
			if (cancelled) return;
			reason = closed.body.ok ? null : (closed.body.reason ?? '原因不明');
		} catch (error) {
			reason = (error as Error).message;
		}
		if (reason === null) return void log('INFO', 'automation', 'event_task_away_closed', { task_id: away.taskId, controller: away.hcomName });
		log('ERROR', 'automation', 'event_task_away_unclosed', { task_id: away.taskId, controller: away.hcomName, reason });
		push
			.send({ title: '事件任務', body: `主控 ${away.hcomName} 要為事件任務關閉自己，但看板沒能關掉它：${reason}`, alert: `event-task-${away.taskId}` })
			.catch((error) => log('ERROR', 'board.push', 'push_send_failed', { task_id: away.taskId, ...exceptionFields(error) }));
	}

	/** Agents whose own close is on its way, by session: one that asks again is closed once. */
	const selfCloses = new Set<string>();

	/** An agent asked to close itself (#1021), verified as the sender: refused with nothing closed when
	 *  the board can tell now that it could not, else closed as with the user's 關閉 Agent a moment
	 *  after the answer, so that its turn can end. */
	async function closeSelf(proposer: Proposer): Promise<AcceptorReply> {
		const { name, sessionId } = proposer;
		const asked = performance.now();
		const refuse = (reason: string): AcceptorReply => {
			log('WARNING', 'board', 'self_close_refused', { agent: name, reason });
			return { ok: false, error: 'cannot-close', reason };
		};
		if (!sessionId) return refuse('看板不知道你的對話編號，沒有關閉。');
		const own = proposer.client === 'agy' ? await findOwnAgy(proposer) : null;
		if (own && 'refuse' in own) return refuse(own.refuse);
		const outlook = await closeOutlook(board, sessionId);
		if ('refuse' in outlook) return refuse(outlook.refuse);
		// Past the acceptor's 30 seconds the sender is told that no answer came: do not close it then.
		if (performance.now() - asked > SELF_CLOSE_ANSWER_MS) return refuse('看板查了太久，沒有關閉；請再試一次。');
		if (own && automation.aways().has(sessionId)) return refuse('這段對話已在等待事件任務。要重試關閉，請重新執行暫停指令。');
		if (!selfCloses.has(sessionId)) {
			selfCloses.add(sessionId);
			setTimeout(() => {
				void (closed ? Promise.resolve() : closeAsked(name, sessionId, outlook, own ?? undefined)).finally(() => selfCloses.delete(sessionId));
			}, config.selfCloseMs).unref?.();
			log('INFO', 'board', 'self_close_accepted', { agent: name, session_id: sessionId });
		}
		return { ok: true, id: sessionId, status: 'closing' };
	}

	/** The close itself. The agent was told it is being closed, so one that fails is pushed to the user. */
	async function closeAsked(name: string, sessionId: string, { pane, controller }: { pane: string | null; controller: boolean }, agy?: { pid: number; ticks: number }) {
		let reason: string | null = null;
		try {
			const { body } = await closeAgent(board, sessionId, { userClose: true, ownClose: true, ...(agy && { agy: { process: agy, name } }) });
			if (!body.ok) {
				reason = body.reason ?? '原因不明';
				// Closed by someone else meanwhile: its pane is gone, as it asked.
				if (reason === AGENT_GONE_REASON && pane !== null) {
					const exists = await paneExists(config, pane);
					if ('exists' in exists && !exists.exists) reason = null;
				}
			} else if (controller && !body.entry.controllerClosed && !automation.aways().has(sessionId)) reason = '它的窗格已經關掉，但讀不到 LAT 主控的資料，看板卡片可能還在；請在看板再關閉一次。';
		} catch (error) {
			reason = (error as Error).message;
		}
		if (reason === null) return void log('INFO', 'board', 'self_close_done', { agent: name, session_id: sessionId });
		log('ERROR', 'board', 'self_close_undone', { agent: name, session_id: sessionId, reason });
		await push
			.send({ title: '關閉 Agent', body: `${name} 做完後要關閉自己，但看板沒有完成：${reason}`, alert: `self-close-${sessionId}` })
			.catch((error) => log('ERROR', 'board.push', 'push_send_failed', { agent: name, ...exceptionFields(error) }));
	}

	// Tells the board-ask hook a board runs: without it the hook leaves the client's own menu.
	// Left to the live board: the hook asks through a board only while that one runs.
	if (!preview) touchHeartbeat(config.asksDir);
	const askHeartbeat = preview ? undefined : setInterval(() => touchHeartbeat(config.asksDir), ASK_HEARTBEAT_MS);

	// The LINE agent pass's requests lose their text after 30 days whether or not the pass is used
	// (ADR 0018): looked at now and at every check. One that fails is logged once, until it works.
	let lineExpiryFailed = false;
	const expireLine = () => {
		const reason = expireLineRequests(config.stateDir, config.now());
		if (reason && !lineExpiryFailed) log('ERROR', 'board.line', 'line_request_expiry_failed', { reason });
		lineExpiryFailed = reason !== null;
	};
	if (!preview) expireLine();
	const lineExpiry = preview ? undefined : setInterval(expireLine, config.lineExpiryCheckMs);
	lineExpiry?.unref?.();

	const heartbeat = setInterval(() => {
		dropRevoked();
		deviceWatcher.sync(deviceTargets);
		for (const stream of streams) stream.send('ping', '{}');
	}, HEARTBEAT_MS);

	/** Delete the report files past retention. Their sessions' read and archive state is cleared and
	 *  saved first, so a file written again for one starts its keys over; the reports themselves are
	 *  past retention and listed nowhere, so nothing gives them state back meanwhile. When that
	 *  state cannot be read or saved nothing is deleted. Returns why something was not deleted, or
	 *  null; a state file that cannot be read is reported by every read already. */
	async function prune(files: ReportFile[]): Promise<string | null> {
		const now = config.now();
		const due = expiredSessions(files, now);
		if (!due.length) return null;
		let state: InboxState;
		try {
			state = loadInboxState(config.stateDir);
		} catch {
			// Every read already says the state file cannot be read; nothing is deleted meanwhile.
			return null;
		}
		try {
			if (dropSessions(state, due)) saveInboxState(config.stateDir, state);
		} catch (error) {
			return `已讀與封存紀錄沒辦法先清掉：${(error as Error).message}`;
		}
		return (await pruneReports(config, now, due)).reason;
	}

	/** Whether a prune is under way; one runs at a time. */
	let pruning = false;
	/** The report files of a read made while a prune was under way: pruned next. */
	let pruneNext: ReportFile[] | null = null;
	/** Why the last prune did not delete everything due; shown until one does. */
	let pruneError: string | null = null;

	/** Prune after a read rather than within it: the reports due are listed nowhere already, so no
	 *  snapshot waits for the helper, and the file watch reads the deletions in. A changed reason is
	 *  read in at once. */
	function pruneAfter(files: ReportFile[]): void {
		if (closed) return;
		if (pruning) {
			pruneNext = files;
			return;
		}
		pruning = true;
		void prune(files)
			.catch((error: Error) => error.message)
			.then((reason) => {
				pruning = false;
				if (reason !== pruneError) {
					pruneError = reason;
					if (!closed) void refresh();
				}
				const next = pruneNext;
				pruneNext = null;
				if (next) pruneAfter(next);
			});
	}

	async function read(): Promise<BoardSnapshot> {
		const reading: Reading = { log: null, settled: Promise.resolve(), over: false };
		try {
			return await readWith(reading);
		} finally {
			reading.over = true;
			const { log } = reading;
			if (log && !(log instanceof Error)) void reading.settled.finally(() => log.close());
		}
	}

	async function readWith(reading: Reading): Promise<BoardSnapshot> {
		// Real clock: pause records carry the real time they were written.
		const listedAt = Date.now();
		// The board's clock, which the sent log's times are in.
		const listedNow = config.now();
		const awaysBefore = automation.aways();
		const [[helper, reports, answered, settled, log, ledgers, unattended], listedAgents, listedHerdr, stops] = await Promise.all([
			Promise.all([listControllers(config), readReports()]).then(async ([helper, reports]) => {
				// Read after the list: the files are those of the controllers bound now, and of the
				// sessions that reported. The sent answers settle and the ledgers are read against the
				// same list alongside, so a read runs the helper at most twice in a row. hcom's and
				// Herdr's lists are not waited for.
				const log = readLog(config, reading);
				const bound = helper.ok ? helper.controllers : lastActive;
				const [answered, settled, ledgers, unattended] = await Promise.all([
					readAnswered(config, answeredSources(bound, reports.files), answeredCache),
					helper.ok && !(log instanceof Error)
						? settleAnswers(log, helper.controllers, config.now(), (path) => readQuestions(config, path)).catch((error: Error) => error)
						: null,
					readLedgers(config, ledgerSources(bound, reports.files), { store: ledgerCache, bound: new Set(bound.map((binding) => binding.session_id)) }),
					readUnattended(config, unattendedSources(bound, reports.files, config.now()), unattendedCache)
				]);
				return [helper, reports, answered, settled, log, ledgers, unattended] as const;
			}),
			listAgents(config),
			listHerdrAgents(config, undefined, true),
			closedRoster.readStops()
		]);
		// The lists were asked for at the start but only arrive once the helper is done; a status poll
		// that began after that holds newer ones, which an older read must not overwrite.
		keepNewest(listedAt, listedAgents, listedHerdr);
		const agents = newer(listedAgents, listedAt, newest.agents);
		const herdrAgents = newer(listedHerdr, listedAt, newest.herdr);
		if (herdrAgents.ok) herdrPlaces = herdrAgents;
		herdrPlaceError = herdrAgents.ok ? null : herdrAgents.reason;
		if (answered.ok) lastAnswered = answered.files;
		if (ledgers.ok) ledgerPaths = [...ledgers.ledgers.values()].flatMap((read) => read.path ?? []);
		// The settings and grant files each controller's mode comes from, so a change to one is read in.
		if (unattended.ok) unattendedPaths = [...unattended.views.values()].flatMap((read) => read.files);
		if (helper.ok) {
			lastActive = answered.ok ? withRecorded(helper.controllers, answered.files) : helper.controllers;
			try {
				if (log instanceof Error) throw log;
				if (settled instanceof Error) throw settled;
				const answersError = settled;
				const onPane = (pane: string) => void tabToFront(config, pane).then((reason) => reason === null && tabMoved());
				const launchesError = settleLaunches(log, helper.controllers, reports.files, config.now());
				anyNew(agents, herdrAgents);
				const clientFor = (sessionId: string) => helper.controllers.find((binding) => binding.session_id === sessionId)?.client ??
					reports.files.find((file) => file.sessionId === sessionId)?.reports.at(-1)?.client;
				const wakeAgents = agents.ok ? { ...agents, agents: agents.agents.filter((agent) => !inactiveAgy(agent)) } : agents;
				sentLogError = answersError ?? launchesError ?? (await settleWakes(config, log, wakeAgents, herdrAgents, listedNow, onPane, { ...resumeActions, clientFor }));
			} catch (error) {
				// A sent log that cannot be read or written must not stop the board; its own view says so.
				sentLogError = (error as Error).message;
			}
		}
		const peerLines = peer.lines();
		// Nothing here continues or settles a switch the other board started.
		const switchingThere = peerSwitches(peerLines, config.now(), config.launchWaitMs);
		waitForPeerSends(peerLines);
		try {
			if (log instanceof Error) throw log;
			lastSwitches = openSwitches(log.lines, config.now(), config.launchWaitMs);
			pendingSwitchResumes = new Set(openResumes(log.lines, config.now(), config.launchWaitMs)
				.flatMap((wake) => wake.switchId && !wake.overdue ? [wake.switchId] : []));
			// With the bindings this read settled: the log keeps the lines appended to it.
			launchLines = launchLinesOf(log.lines);
			// Cards go newest first, whichever board started them.
			if (peerLines.length) launchLines = [...launchLines, ...launchLinesOf(peerLines)].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
			reading.settled = settleRelaunches(board, log, lastSwitches);
		} catch {
			// The last ones read stand in; the sent log's own views say why it cannot be read.
		}
		const hookless = await hookWatch.update(config, herdrAgents, agents);
		const pausesNow = await settlePauses(config, agents, herdrAgents, listedAt, true, hookless);
		const rosterNow = () => {
			const hcom = newer(agents, listedAt, newest.agents);
			const herdr = newer(herdrAgents, listedAt, newest.herdr);
			const pauses = ordinaryPauses(pausesNow(preview ? newerPauseLists(listedAt) : undefined));
			// An unreadable hcom list leaves the last known running sessions standing.
			if (hcom.ok) lastRunning = new Set(hcom.agents.flatMap((agent) => (agent.sessionId && !inactiveAgy(agent) ? [agent.sessionId] : [])));
			const roster = agentRoster.update(herdr, hcom, new Set(lastActive.map((binding) => binding.session_id)), lastSwitches, pauses, hookless);
			const pauseView = pausedView(roster.agents, pauses, hcom, herdr.ok, pairedPauseLists(listedAt, listedAgents, listedHerdr));
			return { ...roster, paused: pausedSessions(pauses, hcom), pauseView, hcom, herdr };
		};
		const allAgents = rosterNow();
		// Those gone by now are in this read's 已關閉 section: no poll reads again for them. One that goes
		// while the section is worked out below is left to the poll that sees it.
		if (allAgents.herdr.ok) departures(allAgents.agents, allAgents.herdr.agents);
		if (!preview) settleAsks(config, allAgents.agents);
		lastAsks = readAsks(config.asksDir, { executionWaitMs: config.askExecutionWaitMs });
		lastShareRequests = openRequests({ ...config, stateDir: liveDir });
		// Telling Codex an allowed tool ran goes through the relay, which reads the lists again.
		if (!preview && lastAsks.some((ask) => ask.state === 'executed')) void notifyExecuted(board);
		herdrRead ||= allAgents.herdr.ok;
		const closedAgents = await closedRoster.update({
			agents: herdrRead ? allAgents.agents : null,
			controllers: reports.files.flatMap((file) => {
				const latest = file.reports.at(-1);
				if (!latest) return [];
				const at = Date.parse(latest.time);
				return [{ sessionId: file.sessionId, hcomName: latest.hcom_name, client: latest.client, folder: latest.workspace, tab: null, workspace: '', workspaceLabel: '未記錄', seenAt: Number.isNaN(at) ? 0 : at }];
			}),
			running: lastRunning,
			stops,
			endedPauses: allAgents.pauseView.ended,
			clientPauses: allAgents.pauseView.clientPauses,
			// One being restarted is off Herdr's list for a moment, and not closed.
			switching: new Set([...[...lastSwitches, ...switchingThere].map((view) => view.controllerId), ...relinking, ...restartActivity.keys()]),
			now: config.now()
		});
		// A pause can complete during settlement or the closed roster read. Use the current
		// records and lists together, with no await before publishing them.
		const finalAgents = rosterNow();
		// Those there when the lists were asked for too: one gone since is a controller the lists may not have back yet.
		const aways = new Map([...awaysBefore, ...automation.aways()]);
		awaysRead = JSON.stringify([...aways]);
		sources = {
			active: lastActive,
			helperError: helper.ok ? null : helper.reason,
			reportFiles: reports.files,
			userClosedControllers: log instanceof Error ? sources?.userClosedControllers : new Set(
				[...log.lines, ...peerLines].flatMap((entry) => entry.kind === 'agent-action' && entry.action === 'close' && entry.ok && entry.controllerClosed ? [entry.agentId] : [])
			),
			duties: reports.duties,
			reportsError: reports.error,
			running: lastRunning,
			paused: finalAgents.paused,
			endedPauses: new Set(finalAgents.pauseView.ended.keys()),
			endedClientPauses: finalAgents.pauseView.endedClients,
			hcomError: finalAgents.hcom.ok ? null : finalAgents.hcom.reason,
			agents: finalAgents.pauseView.agents,
			herdrError: finalAgents.herdrError,
			workspaces: finalAgents.workspaces,
			closed: closedAgents,
			pruneError,
			answered: lastAnswered,
			answeredError: answered.ok ? null : answered.reason,
			ledgers: ledgers.ok ? new Map([...ledgers.ledgers].map(([id, read]) => [id, read.view])) : new Map(),
			ledgersError: ledgers.ok ? null : ledgers.reason,
			unattended: unattended.ok ? keptUnattended(listedAt, new Map([...unattended.views].map(([id, read]) => [id, read.view]))) : new Map(),
			unattendedError: unattended.ok ? null : unattended.reason,
			aways,
			// None from earlier reads: since then it may have been back, told of an answer and stopped again.
			stoppedAt: stops.ok ? closedRoster.stoppedAt() : new Map(),
			hcomAgents: newest.agents?.list.agents,
			...closedRoster.records()
		};
		sourcesListedAt = listedSince();

		if (!closed) sourceWatcher.sync(watchTargets());

		publish(sources);
		void endSentTurns();
		confirmLater();
		if (!preview) pruneAfter(reports.files);
		return snapshot!;
	}

	const sentWait = createSentWait(config.launchWaitMs);
	/** Wait for those the other board sent to as for this board's own (`sentTo`), each once. */
	function waitForPeerSends(lines: readonly Line[]): void {
		const now = config.now();
		for (const send of peerSends(lines, now, config.launchWaitMs)) {
			const told = peerWaited.get(send.id);
			if (told === undefined && send.arrived === null && now - send.time < (send.wakeId ? config.launchWaitMs : SENT_WAIT_MS)) {
				sentWait.add(send.controllerId, send.time, send.wakeId);
				peerWaited.set(send.id, false);
			} else if (told === false && send.wakeId && send.arrived !== null) {
				sentWait.told(send.controllerId, send.wakeId, send.arrived);
				peerWaited.set(send.id, true);
			}
		}
	}
	/** When the older of the hcom and Herdr lists in `sources` was asked for. */
	let sourcesListedAt = 0;
	const listedSince = () => Math.min(newest.agents?.at ?? 0, newest.herdr?.at ?? 0);

	let learning = false;
	/** hcom lists an agent whose launch record is not read yet: read the records now, not at the next
	 *  full read, so the controller that launched it is known to be at work (#1017). Beside the status
	 *  poll, which does not wait for it, one read at a time, and only while such an agent is new. */
	async function learnLaunches(): Promise<void> {
		if (learning || !sources?.hcomAgents || !awaitsRecord(sources.hcomAgents, closedRoster.records().launches, Date.now())) return;
		learning = true;
		try {
			const read = await closedRoster.readStops(config.statusPollTimeoutMs);
			if (closed || !read.ok) return;
			closedRoster.learn(read);
			sources = { ...sources, ...closedRoster.records() };
			publish(sources);
		} finally {
			learning = false;
		}
	}

	/** A turn too short for any list to show, or one no page was open for: hcom's status records of a
	 *  controller still waited for tell that it is over, also while Herdr's list cannot be read. Beside
	 *  the read, like `learnLaunches`. */
	async function endSentTurns(): Promise<void> {
		if (closed || !sources) return;
		const { active, reportFiles } = sources;
		const over = await Promise.all(
			sentWait.toLookUp(sources, newest.agents?.at ?? 0).map(async ({ id, name, since }) => {
				const client = active.find((binding) => binding.session_id === id)?.client ?? reportFiles.find((file) => file.sessionId === id)?.reports.at(-1)?.client ?? '';
				const statuses = await statusesSince({ ...config, hcomListTimeoutMs: config.statusPollTimeoutMs }, name, since);
				return statuses !== null && turnEnded(client, id, statuses) && sentWait.ended(id, since);
			})
		);
		if (over.includes(true) && !closed && sources) publish(sources);
	}

	/** Bring the archive up to date, optionally mark one report read or unread, and push the result. */
	function publish(from: Sources, change?: { key: string; read: boolean }): MarkResult | null {
		const now = config.now();
		// A state file that cannot be used must not hide the roster, and must not make up which
		// reports are unread or archived either: the board carries on with the state it last read,
		// or without listing reports when it never read one, says so, and leaves the file alone.
		// Marking read or unread fails outright instead.
		let state: InboxState | null;
		let problem: string | null = null;
		try {
			state = loadInboxState(config.stateDir);
		} catch (error) {
			if (change) throw error;
			state = structuredClone(lastState);
			problem = `已讀與封存紀錄讀不出來，${state ? '回報沿用上次讀到的狀態' : '回報暫時不列出'}：${(error as Error).message}`;
		}
		// Archive first: a report that is already due can no longer be marked read or unread.
		const archived = state !== null && archiveDue(from, state, now);
		const marked = state === null || !change ? null : mark(from, state, change.key, change.read, now);
		if (state && !problem && (archived || marked === 'marked')) {
			try {
				saveInboxState(config.stateDir, state);
			} catch (error) {
				if (marked === 'marked') throw error;
				// Nothing is lost: the same reports are due again at the next read.
				problem = `已讀與封存紀錄寫不進去：${(error as Error).message}`;
			}
		}

		if (!problem) lastState = state;

		const built = buildSnapshot({ ...from, sentTo: sentWait.settle(from, sourcesListedAt) }, state, now);
		try {
			lastSeen = loadDelegatedSeen(config.stateDir);
		} catch (error) {
			problem = [problem, `代決看過的紀錄讀不出來，沿用上次讀到的：${(error as Error).message}`].filter(Boolean).join('；');
		}
		const asking = new Set(lastAsks.filter((ask) => ask.state === 'waiting').map((ask) => ask.sessionId));
		// A relink has no switch record to retain its row when the old process leaves Herdr.
		const pendingRows = [...restartActivity].flatMap(([id, { agent }]) =>
			agent && !built.agents.some((row) => row.id === id) ? [{ ...agent, inHerdr: false }] : []);
		const followingSwitches = new Set(lastSwitches
			.filter((view) => followsRelaunch(view) || (view.client !== 'agy' && pendingSwitchResumes.has(view.id)))
			.map((view) => view.controllerId));
		const activityFor = (id: string | null) => {
			const activity = id === null ? undefined : restartActivity.get(id)?.kind ?? (followingSwitches.has(id) ? 'switch' : undefined);
			return activity ? { restartActivity: activity } : {};
		};
		const next: BoardSnapshot = {
			...built,
			controllers: built.controllers.map((controller) => ({ ...withSeen(controller, lastSeen), ...activityFor(controller.id) })),
			offRoster: built.offRoster.map((controller) => ({ ...withSeen(controller, lastSeen), ...activityFor(controller.id) })),
			agents: [...built.agents, ...pendingRows].map((agent) => ({
				...agent, ...activityFor(agent.id), asking: agent.id !== null && asking.has(agent.id),
				...(agent.client === 'agy' && agent.inHerdr && { agyTerminal: agyTerminalOf(agent) })
			})),
			// At every publish, not only at a read: a starting launch turns overdue on the clock.
			launching: launchCards(
				[...pendingLaunches.map((launch) => ({ ...launch, state: 'starting' as const, error: null })), ...readLaunches(launchLines, now, config.launchWaitMs)],
				everyController(built),
				now
			),
			asks: lastAsks,
			demoShareRequests: lastShareRequests,
			revision: ++revision
		};
		for (const controller of [...next.controllers, ...next.offRoster]) {
			const target = controller.herdr;
			if (!target) {
				controller.herdrPlace = null;
				continue;
			}
			const workspace = herdrPlaces?.workspaces.find((entry) => entry.id === target.workspace);
			controller.herdrPlace = herdrPlaceError ?? herdrPlaces?.places[target.tab] ?? {
				workspace: workspace ? { label: workspace.label, number: workspace.number } : null, tab: null
			};
		}
		if (problem) next.errors.push(problem);
		const changed = !snapshot || comparable(snapshot) !== comparable(next);
		snapshot = next;
		voiceCalls.published(next.inbox);
		if (changed) {
			sentRevision = next.revision;
			for (const stream of streams) stream.send('board', JSON.stringify(next));
		}
		return marked;
	}

	/** A full read's modes, read from `at`, with each one read alone since then in its place. One read
	 *  alone before `at` is older than this read and is dropped. */
	function keptUnattended(at: number, read: Map<string, UnattendedView>): Map<string, UnattendedView> {
		for (const [id, kept] of unattendedNewest) {
			if (kept.at >= at) read.set(id, kept.view);
			else unattendedNewest.delete(id);
		}
		for (const id of read.keys()) if (!unattendedNewest.has(id)) unattendedApplied.set(id, at);
		return read;
	}

	async function unattendedWritten(controller: { workspace: string; sessionId: string }): Promise<number | null> {
		const began = Date.now();
		const read = await readUnattended(config, [controller]);
		const view = read.ok ? read.views.get(controller.sessionId)?.view : undefined;
		if (closed) return null;
		if (!sources || !view) {
			// Not read alone: the full read already asked for shows it, so the pages wait for that one.
			const pending = queued ?? running;
			if (!pending) return null;
			await pending.catch(() => undefined);
			return closed ? null : sentRevision;
		}
		// A read that began later, full or alone, already put a newer mode in; the pages have it.
		if ((unattendedApplied.get(controller.sessionId) ?? -Infinity) > began) return sentRevision;
		unattendedNewest.set(controller.sessionId, { at: began, view });
		unattendedApplied.set(controller.sessionId, began);
		const unattended = new Map(sources.unattended);
		unattended.set(controller.sessionId, view);
		sources = { ...sources, unattended };
		publish(sources);
		return sentRevision;
	}

	/** The sources as last read, reading them first if nothing has been read yet. */
	async function readSources(): Promise<Sources> {
		if (!sources) await (running ?? refresh());
		if (!sources) throw new Error('the sources could not be read');
		return sources;
	}

	function tabMoved(): void {
		for (const stream of streams) stream.send('tab-moved', '{}');
		if (!closed) void refresh();
	}

	let polling = false;
	/** The newest list of each source that could be read, with when its read began: a full read and a
	 *  status poll overlap, and whichever applies last must not put an older list back. */
	const newest: { agents: { at: number; list: Extract<AgentList, { ok: true }> } | null; herdr: { at: number; list: Extract<Awaited<ReturnType<typeof listHerdrAgents>>, { ok: true }> } | null } = { agents: null, herdr: null };
	let pauseListsFailedAt = 0;
	let latestTerminal: { at: number; list: Awaited<ReturnType<typeof listHerdrAgents>> } | undefined;
	function agyTerminalOf(agent: { id: string | null; herdr: { pane: string } }) {
		const list = latestTerminal?.list;
		const rows = list?.ok ? list.agents.filter((row) => row.client === 'agy' && row.pane === agent.herdr.pane && row.sessionId === agent.id) : [];
		return (rows.length === 1 ? rows[0].agyTerminal : undefined) ?? 'unknown';
	}
	function keepNewest(at: number, agents: AgentList, herdr: Awaited<ReturnType<typeof listHerdrAgents>>): void {
		if (!latestTerminal || at >= latestTerminal.at) latestTerminal = { at, list: herdr };
		if (!agents.ok || !herdr.ok) pauseListsFailedAt = Math.max(at, pauseListsFailedAt);
		if (agents.ok && (!newest.agents || at >= newest.agents.at)) newest.agents = { at, list: agents };
		if (herdr.ok && (!newest.herdr || at >= newest.herdr.at)) newest.herdr = { at, list: herdr };
	}
	// A send reads HCOM alone, so it cannot replace one half of a pause observation.
	let newestSendList: typeof newest.agents = null;
	/** `own`, read from `at`, unless a list that began after `at` has been read since. */
	const newer = <T>(own: T, at: number, kept: { at: number; list: T } | null): T => (kept && kept.at > at ? kept.list : own);
	/** Use a newer pause observation only when both lists came from the same read. */
	function newerPauseLists(at: number) {
		const { agents, herdr } = newest;
		if (Math.max(agents?.at ?? 0, herdr?.at ?? 0) <= at) return undefined;
		return agents && herdr && agents.at === herdr.at
			? { hcom: agents.list, herdr: herdr.list, listedAt: agents.at }
			: null;
	}
	function pairedPauseLists(at: number, hcom: AgentList, herdr: HerdrAgentList): PauseLists | null {
		if (!hcom.ok || !herdr.ok) return null;
		const newer = newerPauseLists(at);
		const pair = newer === undefined ? { hcom, herdr, listedAt: at } : newer;
		return pair && pair.listedAt > pauseListsFailedAt ? pair : null;
	}

	/** A poll asked for while one was under way: its lists may predate the ask, so one more follows. */
	let pollAgain = false;
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let soonTimer: ReturnType<typeof setTimeout> | undefined;
	let confirmTimer: ReturnType<typeof setTimeout> | undefined;
	let pollDueAt = 0;

	/** hcom says an agent works and Herdr says it is idle: read once more, a moment apart, to tell whether hcom is behind. */
	function confirmLater(): void {
		tickSooner();
		if (closed || streams.size === 0 || !agentRoster.confirming()) return;
		confirmTimer ??= setTimeout(() => {
			confirmTimer = undefined;
			void pollStatus();
		}, LAG_CONFIRM_MS);
	}

	/** Read hcom's and Herdr's lists alone and push the agents if a status changed, also while a full
	 *  read waits on the helper. Never overlaps itself; a list that cannot be read in time leaves the last one standing. */
	async function pollStatus(): Promise<void> {
		if (closed || !sources || streams.size === 0) return;
		if (polling) {
			pollAgain = true;
			return;
		}
		polling = true;
		const began = Date.now();
		const limited = { ...config, hcomListTimeoutMs: config.statusPollTimeoutMs, herdrTimeoutMs: config.statusPollTimeoutMs };
		try {
			const [agents, herdrAgents] = await Promise.all([listAgents(limited), listHerdrAgents(limited, undefined, true)]);
			if (closed || !sources) return;
			// Whether a controller is back cannot be told now, so no stop says it has been gone since: until
			// the next full read. The roster keeps its last result.
			if (!newer(agents, began, newest.agents).ok && sources.stoppedAt?.size) {
				sources = { ...sources, stoppedAt: new Map() };
				publish(sources);
			}
			keepNewest(began, agents, herdrAgents);
			if (!agents.ok && !herdrAgents.ok) {
				const endedClients = sources.endedClientPauses;
				if (endedClients?.size) {
					const endedPauses = new Set([...sources.endedPauses ?? []].filter((id) => !endedClients.has(id)));
					sources = { ...sources, endedPauses, endedClientPauses: new Set() };
					}
				if (endedClients?.size || sources.agents.some((agent) => agent.client === 'agy')) publish(sources);
				return;
			}
			// Without Herdr's pane check, which is outside this read's time limit: the full read ends a pause that only that check can.
			const hookless = await hookWatch.update(limited, herdrAgents, agents);
			const pausesNow = await settlePauses(config, agents, herdrAgents, began, false, hookless);
			// The newest lists as of now: a full read may have read newer ones meanwhile.
			const useAgents = newer(agents, began, newest.agents);
			const useHerdr = newer(herdrAgents, began, newest.herdr);
			if (useHerdr.ok) herdrPlaces = useHerdr;
			herdrPlaceError = useHerdr.ok ? null : useHerdr.reason;
			if (useAgents.ok) lastRunning = new Set(useAgents.agents.flatMap((agent) => (agent.sessionId && !inactiveAgy(agent) ? [agent.sessionId] : [])));
			const records = ordinaryPauses(pausesNow(preview ? newerPauseLists(began) : undefined));
			const rostered = agentRoster.update(useHerdr, useAgents, new Set(lastActive.map((binding) => binding.session_id)), lastSwitches, records, hookless);
			// A pause from the other board can first arrive on a light poll. Keep its controller
			// running even when the new hcom list no longer includes it.
			const pausedControllers = pausedSessions(records, useAgents);
			const pauseView = pausedView(rostered.agents, records, useAgents, useHerdr.ok, pairedPauseLists(began, agents, herdrAgents));
			const endedPauses = new Set(pauseView.ended.keys());
			const newlyEnded = [...endedPauses].some((id) => !sources?.endedPauses?.has(id));
			// Recorded now, not at the next full read: an agent closed before then keeps its conversation (#869).
			if (useHerdr.ok) closedRoster.see(rostered.agents, config.now());
			// One gone from Herdr's list may be closed: the 已關閉 section is read now, not at the next full
			// read. One that keeps coming and going is not read for each time.
			const left = useHerdr.ok ? departures(rostered.agents, useHerdr.agents) : 'none';
			// With a 事件等待 record written since the last full read; one gone is that read's to take out, with lists that have its controller back.
			const aways = new Map([...(sources.aways ?? []), ...automation.aways()]);
			// A stop from before it was seen back says nothing once it is gone again: the next full read has the new one.
			const back = lastRunning ?? new Set<string>();
			const stoppedAt = new Map([...(sources.stoppedAt ?? [])].filter(([id]) => !back.has(id)));
			sources = { ...sources, agents: pauseView.agents, workspaces: rostered.workspaces, running: lastRunning,
				paused: pausedControllers, endedPauses, endedClientPauses: pauseView.endedClients, aways, stoppedAt, hcomAgents: newest.agents?.list.agents };
			sourcesListedAt = listedSince();
			publish(sources);
			void learnLaunches();
			void endSentTurns();
			confirmLater();
			const resumed = cameBack(useAgents, useHerdr);
			if (left === 'left' || resumed || newlyEnded) pace.prompt();
			else if (left === 'again') pace.gather();
		} catch {
			// The last statuses stand; the next tick reads again.
		} finally {
			polling = false;
			if (pollAgain) {
				pollAgain = false;
				void pollStatus();
			}
		}
	}

	/** The sessions hcom listed and the clients Herdr ran, each with its pane, by the lists the resumes were last looked at with. */
	const known = { hcom: new Set<string>(), herdr: new Set<string>() };
	/** Whether these lists have one that was not known; they are known from here on. */
	function anyNew(agents: AgentList, herdr: HerdrAgentList): boolean {
		const before = { ...known };
		if (agents.ok) known.hcom = new Set(agents.agents.map((agent) => `${agent.sessionId} ${agent.pane}`));
		if (herdr.ok) known.herdr = new Set(herdr.agents.map((agent) => `${agent.pane} ${agent.sessionId}`));
		return [...known.hcom].some((key) => !before.hcom.has(key)) || [...known.herdr].some((key) => !before.herdr.has(key));
	}

	/** Whether a client that just came is one an open resume waits for. Only a full read closes that
	 *  resume, and nothing else may ask for one until the fallback does. */
	function cameBack(agents: AgentList, herdr: HerdrAgentList): boolean {
		if (!anyNew(agents, herdr) || !agents.ok) return false;
		try {
			const now = config.now();
			const clientFor = (id: string) => lastActive.find((binding) => binding.session_id === id)?.client ?? closedRoster.seen(id)?.client;
			return resumeRuns(readLines(config.stateDir, now), agents.agents.filter((agent) => !inactiveAgy(agent)), herdr.ok ? herdr.agents : null, now, config.launchWaitMs, { ...resumeActions, clientFor });
		} catch {
			// The full read says why the sent log cannot be read.
			return false;
		}
	}

	/** Poll while a page is connected, and only then. */
	function syncPoll(): void {
		if (closed || streams.size === 0) {
			clearTimeout(pollTimer);
			pollTimer = undefined;
			clearTimeout(soonTimer);
			soonTimer = undefined;
			clearTimeout(confirmTimer);
			confirmTimer = undefined;
		} else scheduleTick();
	}

	/** The next poll: sooner while an agent works through hcom, so that the end of its turn, which hcom
	 *  may never report after an Esc, is seen and confirmed inside the 5 seconds. */
	function scheduleTick(): void {
		if (closed || streams.size === 0 || pollTimer) return;
		const delay = tickDelay();
		pollDueAt = Date.now() + delay;
		pollTimer = setTimeout(async () => {
			pollTimer = undefined;
			if (!polling) await pollStatus();
			scheduleTick();
		}, delay);
	}
	const tickDelay = () =>
		sources?.agents.some((agent) => agent.statusSource === 'hcom' && agent.status === 'working')
			? Math.min(config.statusWorkingPollMs, config.statusPollMs)
			: config.statusPollMs;
	/** A tick waiting out the slow rhythm is brought forward when an agent turns out to be working. */
	function tickSooner(): void {
		if (pollTimer && pollDueAt - Date.now() > tickDelay()) {
			clearTimeout(pollTimer);
			pollTimer = undefined;
			scheduleTick();
		}
	}

	function refresh(): Promise<BoardSnapshot> {
		// A read already under way may have started before the change the caller knows about.
		if (running) return (queued ??= running.then(start, start));
		return start();
	}

	// A change can land just after a read began and be missed by it, and the read that picks it up
	// may take as long as the helper twice in a row (the list, then the answered questions and the
	// sent answers), or hcom's or Herdr's list read alongside, is allowed to. All fit inside the
	// fallback deadline when reads start this far apart; a list timeout too long for the deadline
	// still leaves a short gap rather than none.
	const readMs = Math.max(2 * config.helperTimeoutMs, config.hcomListTimeoutMs, config.herdrTimeoutMs);
	const fallbackGapMs = Math.max(config.fallbackMs - readMs - READ_SLACK_MS, READ_SLACK_MS);

	function start(): Promise<BoardSnapshot> {
		queued = null;
		clearTimeout(fallback);
		if (!closed) fallback = setTimeout(() => pace.prompt(), fallbackGapMs);
		pace.began();
		// A request may set it going: what the read writes is the board's own, not that request's.
		running = outsideRequest(read)
			.catch((error: Error) => {
				// Unexpected source data must not take the server down or leave pages without an answer.
				snapshot = {
					generatedAt: new Date().toISOString(),
					revision: ++revision,
					controllers: [],
					offRoster: [],
					launching: [],
					inbox: [],
					recordedKeys: [],
					recordedAnswers: {},
					readOnReturnKeys: [],
					processedCount: 0,
					agents: [],
					workspaces: [],
					closed: EMPTY_CLOSED,
					asks: [],
					demoShareRequests: [],
					errors: [`讀取資料失敗：${error.message}`]
				};
				for (const stream of streams) stream.send('board', JSON.stringify(snapshot));
				return snapshot;
			})
			.finally(() => {
				running = null;
				pace.ended();
			});
		return running;
	}

	const board: Board = {
		config,
		current: async () => snapshot ?? (await (running ?? refresh())),
		agyHcomBehind: agentRoster.agyHcomBehind,
		refresh,
		async withRestartActivity(id, kind, run) {
			const agent = sources?.agents.find((row) => row.id === id && row.inHerdr);
			restartActivity.set(id, { kind, agent });
			if (sources && !closed) publish(sources);
			try {
				return await run();
			} finally {
				try {
					// Read the final record before publishing the end, so an already successful
					// switch cannot appear unfinished from a stale roster.
					if (!closed) await refresh();
				} finally {
					restartActivity.delete(id);
					if (sources && !closed) publish(sources);
				}
			}
		},
		seenAgent: (sessionId) => closedRoster.seen(sessionId),
		sentLogError: () => sentLogError,
		sources: readSources,
		async listHcomForSend() {
			const at = Date.now();
			const list = await listAgents(config);
			if (list.ok && (!newestSendList || at >= newestSendList.at)) newestSendList = { at, list };
			return list;
		},
		lastReadableHcomAgents: () => {
			const lists = newestSendList && newestSendList.at >= (newest.agents?.at ?? 0) ? newestSendList : newest.agents;
			return lists?.list.agents ?? [];
		},
		mark: async (key, read) => publish(await readSources(), { key, read })!,
		async markDelegatedSeen(controllerId, cardId) {
			const listed = (from: BoardSnapshot) => everyController(from).some((controller) => controller.id === controllerId && [...delegatedOf(controller), ...reviewCardsOf(controller)].some((card) => card.id === cardId));
			// A card written a moment ago may not be in the last read yet: read once more before refusing.
			if (!listed(await board.current()) && !listed(await board.refresh())) return 'unknown';
			lastSeen = markDelegatedSeen(config.stateDir, seenKey(controllerId, cardId), config.now());
			publish(await readSources());
			return 'marked';
		},
		archive: async (before) => processedPage(await readSources(), loadInboxState(config.stateDir), config.now(), before),
		answered: async (controllerId) => answeredOf(await readSources(), controllerId, config.now()),
		reports: async (controllerId) => recentReports(await readSources(), config.now(), controllerId, RECENT_REPORTS),
		subscribe(stream) {
			if (closed) stream.close();
			else streams.add(stream);
			syncPoll();
			return () => {
				streams.delete(stream);
				syncPoll();
			};
		},
		pollSoon() {
			if (closed || streams.size === 0) return;
			// The earliest pending read stands: a later action must not push it back.
			soonTimer ??= setTimeout(() => {
				soonTimer = undefined;
				void pollStatus();
			}, config.statusAfterActionMs);
		},
		peerLog: peer,
		peerBusy: (sessionId, hcomName, agy = false) => {
			const there = peer.lines();
			const now = config.now();
			const lines = agy && there.length ? [...there, ...readLines(config.stateDir, now).filter((line) => line.kind === 'resume-closed')] : there;
			return peerBusyReason(lines, sessionId, hcomName, now, config.launchWaitMs);
		},
		sentTo(controllerId, since, wakeId) {
			sentWait.add(controllerId, since, wakeId);
			if (!closed && sources) publish(sources);
		},
		resumeTold(controllerId, wakeId, arrived) {
			if (sentWait.told(controllerId, wakeId, arrived) && !closed && sources) publish(sources);
		},
		tabMoved,
		launchBegun(launch) {
			const { id, time, client, folder, scope, hcomName, earlierSessions } = launch;
			pendingLaunches = [{ id, time, client, folder, scope, hcomName, earlierSessions }, ...pendingLaunches.filter((card) => card.id !== id)];
			if (!closed && sources) publish(sources);
		},
		launchSettled(id) {
			if (!pendingLaunches.some((card) => card.id === id)) return;
			pendingLaunches = pendingLaunches.filter((card) => card.id !== id);
			if (!closed && sources) publish(sources);
		},
		launched(entry) {
			pendingLaunches = pendingLaunches.filter((card) => card.id !== entry.id);
			// A read under way has it already, from the log it keeps up.
			launchLines = withLaunch(launchLines, entry);
			// Nothing else changed: the last sources. Before the first read there is nothing to
			// publish; that read brings the card.
			if (!closed && sources) publish(sources);
		},
		agentActed(agentId) {
			for (const stream of streams) stream.send('agent-action', JSON.stringify({ agentId }));
		},
		quota: () => quotaPoller.current(),
		redeemCodexReset: (resetKey, creditKey) => codexQuota.redeem(resetKey, creditKey),
		changeCodexAccount: (resetKey, change) => codexQuota.change(resetKey, change),
		setCodexReserve: (resetKey, percent) => codexQuota.setReserve(resetKey, percent),
		codexLogin,
		pd: () => pdPoller.current(),
		automation,
		taskProposals,
		proposals: proposalsNow,
		alerts,
		residents,
		residentConversations,
		residentPermissions,
		push,
		voiceCalls,
		refreshPd: () => pdPoller.refresh(),
		usageStyle: () => (usageStyle ??= { style: loadUsageStyle(config.stateDir), revision: Date.now() }),
		setUsageStyle(style) {
			const revision = board.usageStyle().revision + 1;
			saveUsageStyle(config.stateDir, style);
			usageStyle = { style, revision };
			for (const stream of streams) stream.send('usage-style', JSON.stringify(usageStyle));
			return usageStyle;
		},
		unattendedWritten,
		unattendedChanged() {
			for (const stream of streams) stream.send('unattended-settings', '{}');
			if (!closed) void refresh();
		},
		translateMode: () => (translateMode ??= { mode: loadTranslateMode(config.stateDir), revision: Date.now() }),
		setTranslateMode(mode) {
			const revision = board.translateMode().revision + 1;
			saveTranslateMode(config.stateDir, mode);
			translateMode = { mode, revision };
			for (const stream of streams) stream.send('translate-mode', JSON.stringify(translateMode));
			return translateMode;
		},
		close() {
			closed = true;
			voiceCalls.close();
			quotaPoller.close();
			pdPoller.close();
			automation.close();
			residents.close();
			taskProposals.close();
			clearTimeout(debounce);
			clearTimeout(fallback);
			pace.close();
			clearTimeout(pollTimer);
			clearTimeout(soonTimer);
			clearTimeout(confirmTimer);
			clearInterval(heartbeat);
			clearInterval(askHeartbeat);
			clearInterval(lineExpiry);
			sourceWatcher.close();
			deviceWatcher.close();
			for (const stream of streams) stream.close();
			streams.clear();
		}
	};
	return board;
}

const KEY = Symbol.for('lat-board');
type Global = typeof globalThis & { [KEY]?: Board };

/** The one board of this server process. */
export function getBoard(): Board {
	return ((globalThis as Global)[KEY] ??= createBoard());
}
