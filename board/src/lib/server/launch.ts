// Starting a new controller from the board: check the folder (creating it under the home folder
// when it is not there yet, and running `git init` when the user asked for it or the folder is
// new), pick the Herdr workspace the form chose (by default its project's), and have hcom open
// the client there
// with the LAT start command and the user's first message. Every attempt that got past the form's
// own rules is logged, and followed until a binding with its HCOM name appears.
//
// A plain agent from the Herdr tab goes the same way, without the LAT start command or a Git
// project. Either form may choose its project's workspace, one Herdr lists, or a new one. Either one is then followed until Herdr lists it under
// its HCOM name: a plain agent's tab is renamed when a name was asked for, and either one's tab is
// moved to the front of its workspace, as soon as hcom lists its pane.
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { ensureFolderTrust, folderIsTrusted } from './trust-gate.ts';
import type { TrustOrigin } from '../board/trust-confirm.ts';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { defaultEffort, modelArgs } from '../board/models.ts';
import { normalizePath } from '../board/folder-search.ts';
import {
	AGY_UNGUARDED_NOTE,
	latCommand,
	NOT_GIT_REASON,
	type LaunchList,
	type LaunchRequest,
	type LaunchResponse,
	type LaunchView,
	type Project,
	type SentLaunch,
	type WorkspacePick, FOLDER_MISSING_REASON, FOLDER_UNTRUSTED_REASON } from '../board/launch.ts';
import type { HelperController } from '../board/types.ts';
import type { Board } from './board.ts';
import type { BoardConfig } from './config.ts';
import { agyGuarded } from './agy-guard.ts';
import { cannotCreate, createFolder } from './browse.ts';
import { gitInit, gitRoot } from './git.ts';
import { listControllers } from './helper.ts';
import { runningIn, sessionOf, waitToAppear, type Wanted } from './appear.ts';
import { launchAgent, listAgents } from './hcom.ts';
import {
	chooseWorkspace,
	createWorkspace,
	moveTab,
	paneTab,
	renameTab,
	workspaceLabel,
	workspaceTabs,
	type HerdrAgent,
	type WorkspaceChoice
} from './herdr.ts';
import { queued, typedText } from './send.ts';
import { clearFailedLaunch, launchWithRetry, startFailure } from './launch-retry.ts';
import { launchDefaults } from './client-settings.ts';
import { agyFamilyNames } from './agy-models.ts';
import { modelOptionsNow } from './model-config.ts';
import { typing, typingOver } from './relayed.ts';
import { appendTo, readLines } from './sent-log.ts';
import { appendFollow, appendLaunch, appendMode, LAUNCH, readLaunches, type LaunchFollowed } from './launch-record.ts';
import { actingTestDevice } from './acting.ts';
import { addOwned } from './devices.ts';

/** How many launches the new-controller page lists, and the new-agent form too. */
const LISTED_LAUNCHES = 20;

const isFolder = (path: string): boolean => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

/** The folders controllers have run in, each once, the most recently reported first. */
async function listProjects(board: Board): Promise<Project[]> {
	const latest = new Map<string, string>();
	for (const file of (await board.sources()).reportFiles) {
		for (const report of file.reports) {
			const seen = latest.get(report.workspace);
			if (!seen || Date.parse(report.time) > Date.parse(seen)) latest.set(report.workspace, report.time);
		}
	}
	return [...latest]
		.sort(([, a], [, b]) => Date.parse(b) - Date.parse(a))
		.map(([path, lastUsedAt]) => {
			// One moved or deleted since says so when started there.
			const exists = isFolder(path);
			return { path, lastUsedAt, exists, git: exists && gitRoot(path) !== null };
		});
}

/** Each Herdr workspace's folder its latest plain agent was started in, from `launches` newest
 *  first; a failed launch does not count, and a folder no longer there is left out. */
export function workspaceFolders(launches: readonly LaunchView[], folderThere: (path: string) => boolean = isFolder): Record<string, string> {
	const latest: Record<string, string> = {};
	for (const launch of launches) {
		const workspace = launch.herdrWorkspace;
		if (launch.role !== 'agent' || launch.state === 'failed' || workspace === null || workspace in latest) continue;
		latest[workspace] = launch.folder;
	}
	for (const [workspace, folder] of Object.entries(latest)) if (!folderThere(folder)) delete latest[workspace];
	return latest;
}

export async function listLaunches(board: Board): Promise<LaunchList> {
	const { stateDir, launchWaitMs } = board.config;
	let projects: Project[] = [];
	let projectsError: string | null = null;
	const { options: modelOptions, notice: modelNotice } = await modelOptionsNow(board.config);
	try {
		projects = await listProjects(board);
	} catch (error) {
		projectsError = (error as Error).message;
	}
	try {
		// Each form lists its own kind: as many plain agents as controllers.
		const now = board.config.now();
		const all = readLaunches(readLines(stateDir, now), now, launchWaitMs);
		const launches = [...all.filter((launch) => launch.role !== 'agent').slice(0, LISTED_LAUNCHES), ...all.filter((launch) => launch.role === 'agent').slice(0, LISTED_LAUNCHES)];
		const deadlines = launches.filter((launch) => launch.state === 'starting').map((launch) => Date.parse(launch.time) + launchWaitMs);
		const refreshAfterMs = deadlines.length ? Math.max(0, Math.min(...deadlines) - board.config.now()) : null;
		return { refreshAfterMs, projects, projectsError, launches, workspaceFolders: workspaceFolders(all), logError: null, modelOptions, modelNotice, home: homedir() };
	} catch (error) {
		return { refreshAfterMs: null, projects, projectsError, launches: [], workspaceFolders: {}, logError: (error as Error).message, modelOptions, modelNotice, home: homedir() };
	}
}

// Launches, and resumes of closed agents (`closed.ts`), run one after another until hcom has run,
// so two of them never both create a workspace for one project. Each answers then, and is followed
// through in the background: the next one does not wait for that.
let lastLaunch: Promise<unknown> = Promise.resolve();

/** Run `run` once those before it have run; answers with its value, and leaves its `follow` to go on. */
export function inLaunchQueue<T>(run: () => Promise<{ value: T; follow?: Promise<unknown> }>): Promise<T> {
	const result = lastLaunch.then(async () => {
		const made = await run();
		void made.follow?.catch(() => undefined);
		return made.value;
	});
	lastLaunch = result.catch(() => undefined);
	return result;
}

/** Move this tab to the front of its workspace (`moveTab`) once the moves to the front before it
 *  are over: the tabs launches and resumes bring there never race for it. */
export function moveToFront(config: BoardConfig, tabId: string): Promise<string | null> {
	return queued('launch:front', () => moveTab(config, tabId, 0));
}

/** The IDs of a workspace's tabs before a launch or resume opens one in it; null when Herdr's tab
 *  list cannot be read. */
export async function tabsBefore(config: BoardConfig, workspaceId: string): Promise<Set<string> | null> {
	const listed = await workspaceTabs(config, workspaceId);
	return 'reason' in listed ? null : new Set(listed.tabs.map((tab) => tab.id));
}

/**
 * Bring the tab a launch or resume opened in `workspace` to the front: as soon as hcom lists the
 * client's pane (`onPane`, for `waitToAppear`), before the client has started, else once it runs
 * (`atAppear`). Only a tab of that workspace that is not among `before` moves, so a pane hcom
 * still has from an earlier client, or a reused name, never moves another tab; without `before`
 * it waits for the client.
 */
export function frontTab(config: BoardConfig, workspace: string, before: Set<string> | null) {
	let moved: string | null = null;
	/** Whether the client runs in a tab the launch may have opened: one of its workspace that was
	 *  not there before. */
	const opened = (found: HerdrAgent) => found.workspace === workspace && !before?.has(found.tab);
	return {
		/** The tab it moved before the client ran, or null. */
		get moved() {
			return moved;
		},
		async onPane(pane: string): Promise<boolean> {
			if (!before || moved) return true;
			const place = await paneTab(config, pane);
			// Herdr does not list the pane yet, or its list cannot be read: the next read tries again.
			if (place === null || 'reason' in place) return false;
			if (place.workspace === workspace && !before.has(place.tab) && (await moveToFront(config, place.tab)) === null) moved = place.tab;
			return true;
		},
		opened,
		/** Move the tab the client runs in, unless it moved already; why it did not move, or null. */
		atAppear(found: HerdrAgent): Promise<string | null> {
			if (found.tab === moved) return Promise.resolve(null);
			if (!opened(found)) return Promise.resolve('它所在的分頁不是這次新開的分頁（啟動前就有了，或在別的工作區），沒有移動');
			return moveToFront(config, found.tab);
		}
	};
}

/** How often hcom's list is read for the client's pane while hcom's command still runs. */
const EARLY_POLL_MS = 400;

/** While hcom's command that opens a client still runs (it waits until the client is ready), hand
 *  the pane hcom lists for `wanted` (null until it is known) to `front` (`frontTab`), until a tab
 *  moved or the command is over. */
export async function frontWhileLaunching(
	config: BoardConfig,
	wanted: () => Wanted | null,
	front: ReturnType<typeof frontTab>,
	running: Promise<unknown>
): Promise<void> {
	let over = false;
	const ended = running.then(
		() => (over = true),
		() => (over = true)
	);
	let done: string | null = null;
	while (!over && !front.moved) {
		const which = wanted();
		const list = which ? await listAgents(config) : null;
		const pane = which && list?.ok ? runningIn(which, list.agents, []).hcom?.pane : null;
		if (!over && pane && pane !== done && (await front.onPane(pane))) done = pane;
		await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, EARLY_POLL_MS))]);
	}
}

/** Why a launch that may create and trust nothing (`existingOnly`) cannot start here, or null: the
 *  folder must be there already, and the client's settings must say it trusts it (`folderIsTrusted`:
 *  not known is a no). Asked when the request comes in and again by `attempt`, once the launch has
 *  waited its turn in the queue; `launchAgent` looks a last time right before the client starts. */
function existingOnlyStop(config: BoardConfig, request: LaunchRequest): string | null {
	if (!isFolderThere(request.folder)) return FOLDER_MISSING_REASON;
	const resolved = resolveFolder(request.folder);
	if ('reason' in resolved) return FOLDER_MISSING_REASON;
	return folderIsTrusted(config, request.client, resolved.folder) ? null : FOLDER_UNTRUSTED_REASON;
}

/** Start a launch. A test device's request makes it the owner of the agent once it runs.
 *  `retryWaitsMs`: the waits before each retry of one hcom failed for a moment, else the board's.
 *  `existingOnly` (the LINE agent pass, ADR 0018): refused, with nothing started or logged, unless
 *  the folder is there and already trusted, so the launch creates no folder and trusts none. */
export async function startLaunch(board: Board, request: LaunchRequest, from: { taskId?: string; retryWaitsMs?: readonly number[]; existingOnly?: boolean } = {}): Promise<{ status: number; body: LaunchResponse }> {
	const stop = from.existingOnly ? existingOnlyStop(board.config, request) : null;
	if (stop) return { status: 409, body: { ok: false, reason: stop, entry: null, logError: null } };
	const owner = actingTestDevice()?.id ?? null;
	const id = randomUUID();
	// A controller's card is on the roster from the moment it is sent (#689), also while launches
	// before it in the queue run, the folder is checked and hcom runs; it goes again if the launch
	// is not logged.
	const controller = !request.agent;
	if (controller) board.launchBegun({ id, time: new Date(board.config.now()).toISOString(), client: request.client, folder: request.folder, scope: null, hcomName: null, earlierSessions: [] });
	try {
		// A folder holding extra settings waits for the user's answer here, before the queue: the
		// launches behind it (and the automation runs) go on meanwhile (#775). Once trusted, the gate
		// in launchAgent finds the folder trusted and does not ask again.
		// The question is shown on the page that started the launch (#941).
		const origin: TrustOrigin = from.taskId
			? { kind: 'task', taskId: from.taskId }
			: controller
				? { kind: 'controller', launchId: id }
				: { kind: 'agent', launchId: id, workspace: request.agent?.from ?? (request.workspace?.kind === 'existing' ? request.workspace.id : null) };
		// One that may trust nothing asks nothing either.
		const trustStop = from.existingOnly ? null : await askTrustFirst(board, request, origin);
		return await inLaunchQueue(async () => {
			const made = await attempt(board, request, owner, id, from.retryWaitsMs ?? board.config.launchRetryWaitsMs, trustStop, from.existingOnly === true);
			return { value: { status: made.status, body: made.body }, follow: made.follow };
		});
	} finally {
		typingOver(id);
		if (controller) board.launchSettled(id);
	}
}

/** The user's answer about the folder's extra settings (#775), asked outside the launch queue.
 *  The reason the launch must stop (cancelled, no answer), or null to go on. */
async function askTrustFirst(board: Board, request: LaunchRequest, origin: TrustOrigin): Promise<string | null> {
	if (!isAbsolute(request.folder) || !isFolderThere(request.folder)) return null;
	const resolved = resolveFolder(request.folder);
	if ('reason' in resolved) return null;
	// A controller outside Git without `git init` is refused later: trust nothing and ask nothing for it.
	if (!request.agent && !request.gitInit && !gitRoot(resolved.folder)) return null;
	const trusted = await ensureFolderTrust(board.config, request.client, resolved.folder, undefined, origin);
	return trusted.ok ? null : trusted.reason;
}

async function attempt(
	board: Board,
	request: LaunchRequest,
	owner: string | null,
	id: string,
	retryWaitsMs: readonly number[],
	trustStop: string | null = null,
	/** Create no folder and trust none (`startLaunch`). */
	existingOnly = false
): Promise<{ status: number; body: LaunchResponse; follow?: Promise<void> }> {
	const config = board.config;
	const agent = request.agent ?? null;
	const pick = request.workspace ?? { kind: 'auto' };
	const text = typedText(request.text);
	// What the client's settings give for what the form left to them, as they are now.
	const defaults = launchDefaults(request.folder, undefined, agyFamilyNames(config))[request.client];
	const entry: SentLaunch = {
		id,
		kind: LAUNCH,
		...(agent ? { role: 'agent' as const, tabName: agent.tabName } : {}),
		time: new Date(config.now()).toISOString(),
		client: request.client,
		folder: request.folder,
		scope: null,
		text: agent && !text.trim() ? '' : text,
		model: request.model,
		effort: request.effort,
		defaults: { model: defaults.model, effort: defaultEffort(defaults, request.model) },
		gitInit: false,
		folderCreated: false,
		herdrWorkspace: null,
		herdrWorkspaceLabel: null,
		workspaceCreated: false,
		hcomName: null,
		earlierSessions: [],
		outcome: 'failed',
		error: null
	};

	// A folder that is not there is created only once the launch is about to go ahead.
	const create = !isFolderThere(request.folder);
	const refused = create ? cannotCreate(normalizePath(request.folder)) : null;
	const stopped = existingOnly ? existingOnlyStop(config, request) : null;
	const prepared: Stop | Prepared = stopped
		? { reason: stopped, refused: true }
		: trustStop
		? { reason: trustStop }
		: refused
			? { reason: `資料夾不存在，${refused}；沒有建立資料夾，也沒有${agent ? '開新 Agent' : '啟動主控'}。`, refused: true }
		: agent
			? await prepareAgent(board, request.folder, pick, entry, create)
			: await prepare(board, request, pick, entry, create);
	if ('refused' in prepared) {
		// The form does not allow this; nothing was started or changed, so nothing is logged.
		return { status: 409, body: { ok: false, reason: prepared.reason, entry: null, logError: null } };
	}
	let front: ReturnType<typeof frontTab> | null = null;
	let early: Promise<void> = Promise.resolve();
	if ('reason' in prepared) entry.error = prepared.reason;
	else {
		// Its project is known now.
		if (!agent) board.launchBegun(entry);
		const first = agent ? null : typing(id, { text: latCommand(entry.client, entry.text), at: Date.parse(entry.time) });
		const workspace = entry.herdrWorkspace!;
		const before = await tabsBefore(config, workspace);
		let named: string | null = null;
		// The form's mode goes in the log as soon as hcom names the controller, before it can activate.
		let modeLoggedFor: string | null = null;
		const logMode = (hcomName: string) => {
			if (!request.mode || modeLoggedFor === hcomName) return;
			appendMode(appendTo(config.stateDir), { id: randomUUID(), launchId: entry.id, hcomName, mode: request.mode, time: new Date(config.now()).toISOString() });
			modeLoggedFor = hcomName;
		};
		const skipApprovals = entry.client === 'claude' || (entry.client === 'agy' && agyGuarded(config.agyHooksFile));
		if (entry.client === 'agy' && !skipApprovals) entry.note = AGY_UNGUARDED_NOTE;
		const open = async () => {
			named = null;
			const tab = (front = frontTab(config, workspace, before));
			const launching = launchAgent(config, {
				client: entry.client,
				folder: prepared.startIn,
				herdrWorkspace: workspace,
				prompt: agent ? entry.text : latCommand(entry.client, entry.text),
				...(agent?.tag ? { tag: agent.tag } : {}),
				noTrust: existingOnly,
				// A new Claude starts in bypass-permissions mode, and agy with its approvals off when host-guard watches it. Not in modelArgs: hcom repeats it on resumes (see permission.ts).
				extraArgs: [...(skipApprovals ? ['--dangerously-skip-permissions'] : []), ...modelArgs(entry.client, request)],
				onName: (name) => {
					named = name;
					if (first) first.hcomName = name;
					// Named before hcom is done; a session bound under the name before is not this one.
					const earlierSessions = prepared.bound.filter((controller) => controller.hcom_name === name).map((controller) => controller.session_id);
					if (!agent) board.launchBegun({ ...entry, hcomName: name, earlierSessions });
					try {
						logMode(name);
					} catch {
						// Tried again once the launch command is done.
					}
				}
			});
			early = frontWhileLaunching(config, () => (named ? { name: named } : null), tab, launching);
			const launched = await launching;
			entry.outcome = launched.outcome;
			entry.hcomName = launched.hcomName;
			entry.error = launched.reason;
			// hcom answers before the client runs: what it says of the agent after that counts.
			const gaveUp = launched.outcome === 'started' && launched.hcomName ? await startFailure(config, launched.hcomName) : null;
			if (gaveUp) {
				entry.outcome = 'failed';
				entry.error = `hcom 啟動失敗：${gaveUp}`;
			}
			return entry.outcome === 'failed' ? { ok: false as const, reason: entry.error ?? '原因不明' } : { ok: true as const };
		};
		const opened = await launchWithRetry<object>({
			attempt: open,
			cleanup: () => clearFailedLaunch(config, { name: entry.hcomName, workspace, before, folder: prepared.startIn }),
			waitsMs: retryWaitsMs
		});
		if (!opened.ok) entry.error = opened.reason;
		if (entry.hcomName) {
			try {
				logMode(entry.hcomName);
			} catch (error) {
				entry.error ??= `模式紀錄寫入失敗：${(error as Error).message}`;
			}
		}
		entry.earlierSessions = prepared.bound
			.filter((controller) => controller.hcom_name === entry.hcomName)
			.map((controller) => controller.session_id);
	}

	let logError: string | null = null;
	try {
		appendLaunch(appendTo(config.stateDir), entry);
	} catch (error) {
		// What happened to the launch is what the page must show either way.
		logError = (error as Error).message;
	}
	// Its card stands on the logged launch from now on, not from the next read.
	if (!agent && !logError) board.launched(entry);
	const ok = entry.outcome !== 'failed';
	const state = !ok ? 'failed' : entry.hcomName ? 'starting' : 'uncertain';
	return {
		status: ok ? 200 : 502,
		body: { ok, reason: ok ? null : entry.error, entry: { ...entry, state, controllerId: null, follow: null }, logError },
		// Without a name nothing in Herdr's list can be told to be this agent.
		follow: ok && entry.hcomName ? early.then(() => followAgent(board, entry, entry.hcomName!, agent?.tabName ?? '', front!, owner)) : undefined
	};
}

/**
 * Wait until Herdr runs the agent hcom started under this name (`waitToAppear`), moving its tab to
 * the front of its workspace as soon as hcom lists its pane (`front`, which may have moved it
 * already while hcom's command ran). Once it runs, name its tab when a name was asked for, and move the tab
 * to the front if it is not there yet. Either step failing leaves the agent started; the log says
 * which one failed.
 */
async function followAgent(board: Board, entry: SentLaunch, hcomName: string, tabName: string, front: ReturnType<typeof frontTab>, owner: string | null): Promise<void> {
	const config = board.config;
	let found: HerdrAgent | null = null;
	let notFound = '';
	let renameError: string | null = null;
	let moveError: string | null = null;
	try {
		// An agent in a tab this launch did not open is an earlier one under the same name.
		const watch = { onPane: front.onPane, accepts: front.opened };
		const appeared = await waitToAppear(config, { name: hcomName }, Date.parse(entry.time) + config.launchWaitMs, `@${hcomName}`, watch);
		found = appeared.found;
		if (!appeared.found) notFound = appeared.reason;
		else {
			if (owner) await own(config, owner, appeared.found, Date.parse(entry.time) + config.launchWaitMs);
			if (tabName) {
				const renamed = await renameTab(config, appeared.found.tab, tabName);
				if (!renamed.ok) renameError = `改分頁名稱失敗：${renamed.reason}`;
			}
			moveError = await front.atAppear(appeared.found);
		}
	} catch (error) {
		// Never expected; the record still says the follow-through is over, and why.
		notFound = (error as Error).message;
		if (found) moveError ??= `移動分頁失敗：${notFound}`;
	}
	const line: Omit<LaunchFollowed, 'kind'> = {
		launchId: entry.id,
		appearedAt: found ? new Date(config.now()).toISOString() : null,
		error: found
			? null
			: front.moved
				? `${notFound}，${tabName ? '沒有改分頁名稱，' : ''}分頁已先移到最前面；請到 Herdr 分頁查看`
				: `${notFound}，${tabName ? '沒有改分頁名稱，也' : '分頁'}沒有移到最前面；請到 Herdr 分頁查看`,
		renameError,
		moveError,
		time: new Date(config.now()).toISOString()
	};
	try {
		appendFollow(appendTo(config.stateDir), line);
	} catch (error) {
		// The launch stays `starting` until its wait runs out; nothing else can tell the page.
		console.error(`開新 Agent 的追蹤結果寫不進送出紀錄：${(error as Error).message}`);
	}
	// Herdr's order changed, and the record with it: every page reads both again.
	void board.refresh();
}

/**
 * Make the test device `owner` the owner of the agent its launch started: by the session ID Herdr
 * has for it, waited for until `deadline` while Herdr does not know it yet. The pane is the one
 * the launch just opened, so whatever session shows up in it is this agent's. Without a session
 * the device cannot act on the agent: nothing else may name it.
 */
async function own(config: BoardConfig, owner: string, found: HerdrAgent, deadline: number): Promise<void> {
	const sessionId = await sessionOf(config, found, deadline);
	if (!sessionId) return;
	try {
		addOwned(config.stateDir, owner, sessionId);
	} catch (error) {
		console.error(`測試裝置建立的 Agent 記不進裝置清單：${(error as Error).message}`);
	}
}

/** Whether anything is at this path, following links; a dangling link is not. */
function isFolderThere(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
}

/** Create the missing folder for a launch, recording that it did; resolves with why it could not. */
function create(asked: string, entry: SentLaunch, what: string): Stop | null {
	const failure = createFolder(normalizePath(asked));
	if (failure) return { reason: `${failure}，沒有${what}` };
	entry.folderCreated = true;
	return null;
}

/** The folder with its symbolic links resolved, or why there is none to start in. */
function resolveFolder(asked: string): { folder: string } | Stop {
	try {
		const folder = realpathSync(asked);
		if (!statSync(folder).isDirectory()) return { reason: `這不是資料夾：${asked}` };
		return { folder };
	} catch {
		return { reason: `資料夾不存在：${asked}` };
	}
}

/** The workspace a launch opens in, as the form chose it: the existing one `lookFirst` found
 *  `listed`, the project's (`chooseWorkspace`), or a new one with its first tab in the folder.
 *  Never another. */
async function placeIn(config: BoardConfig, pick: WorkspacePick, listed: WorkspaceChoice | null, scope: string, folder: string): Promise<WorkspaceChoice> {
	if (listed) return listed;
	if (pick.kind === 'new') return createWorkspace(config, folder, pick.label);
	return chooseWorkspace(config, scope);
}

/** A chosen existing workspace is looked for first: one Herdr no longer lists stops the launch
 *  before a folder is created or `git init` runs. Null for the other choices. */
async function lookFirst(config: BoardConfig, pick: WorkspacePick): Promise<WorkspaceChoice | null> {
	if (pick.kind !== 'existing') return null;
	const place = await workspaceLabel(config, pick.id);
	if ('reason' in place) return { ok: false, reason: place.reason };
	if (place.label === null) return { ok: false, reason: 'Herdr 裡已經沒有所選的工作區' };
	return { ok: true, id: pick.id, label: place.label, created: false };
}

/** Why there is no workspace, and so no `what`. */
const unplaced = (reason: string, what: string): Stop => ({ reason: `${reason}，沒有${what}` });

/** Record the workspace on the entry; resolves with why there is none, and nothing was started. */
function placed(workspace: WorkspaceChoice, entry: SentLaunch, what: string): Stop | null {
	if (!workspace.ok) return unplaced(workspace.reason, what);
	entry.herdrWorkspace = workspace.id;
	entry.herdrWorkspaceLabel = workspace.label;
	entry.workspaceCreated = workspace.created;
	return null;
}

/** Everything before hcom runs for a plain agent: the folder must exist, in a Git project or not. */
async function prepareAgent(board: Board, asked: string, pick: WorkspacePick, entry: SentLaunch, missing: boolean): Promise<Stop | Prepared> {
	const listed = await lookFirst(board.config, pick);
	if (listed && !listed.ok) return unplaced(listed.reason, '開新 Agent');
	const failed = missing ? create(asked, entry, '開新 Agent') : null;
	if (failed) return failed;
	const resolved = resolveFolder(asked);
	if ('reason' in resolved) return resolved;
	entry.scope = gitRoot(resolved.folder) ?? resolved.folder;
	const stop = placed(await placeIn(board.config, pick, listed, entry.scope, resolved.folder), entry, '開新 Agent');
	if (stop) return stop;
	return { startIn: resolved.folder, bound: [] };
}

/** Why a launch cannot go on: `refused` when the request breaks the form's own rules, so nothing
 *  was tried; otherwise it is a failure to log. */
type Stop = { reason: string; refused?: true };
/** The folder to start in, its symbolic links resolved, and the bindings before the launch. */
type Prepared = { startIn: string; bound: HelperController[] };

/** Everything before hcom runs. Fills in the entry as it goes; resolves with why it cannot go on,
 *  or the folder to start in. A `missing` folder is created first, and made a project of its own
 *  with `git init`. */
async function prepare(board: Board, request: LaunchRequest, pick: WorkspacePick, entry: SentLaunch, missing: boolean): Promise<Stop | Prepared> {
	// The bindings as they are before anything runs: one already under the name hcom will print is
	// not the new controller. Without them a launch could not be told from an earlier agent's.
	const before = await listControllers(board.config);
	if (!before.ok) return { reason: `讀不到面板綁定登記，沒有${missing ? '建立資料夾，也沒有' : ''}啟動主控：${before.reason}` };
	const listed = await lookFirst(board.config, pick);
	if (listed && !listed.ok) return unplaced(listed.reason, '啟動主控');
	const failed = missing ? create(request.folder, entry, '啟動主控') : null;
	if (failed) return failed;
	const resolved = resolveFolder(request.folder);
	if ('reason' in resolved) return resolved;
	const folder = resolved.folder;
	// A folder the board just created is a project of its own, even inside another one.
	let scope = entry.folderCreated ? null : gitRoot(folder);
	if (!scope) {
		if (!request.gitInit && !entry.folderCreated) return { reason: NOT_GIT_REASON, refused: true };
		const initFailure = await gitInit(folder);
		if (initFailure) {
			return { reason: entry.folderCreated ? `資料夾已建立，但 git init 失敗：${initFailure}` : `git init 失敗，沒有啟動主控：${initFailure}` };
		}
		entry.gitInit = true;
		scope = folder;
	}
	entry.scope = scope;
	const stop = placed(await placeIn(board.config, pick, listed, scope, folder), entry, '啟動主控');
	if (stop) return stop;
	return { startIn: folder, bound: before.controllers };
}
