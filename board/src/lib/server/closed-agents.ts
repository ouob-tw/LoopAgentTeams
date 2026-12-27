// The Herdr tab's 已關閉 section. Every read of Herdr's list records each agent the board sees there
// (its tab's name, workspace, folder, client, HCOM name and session ID) in the board's state
// directory; an agent no longer listed is closed by hcom's last `stopped` event of its session.
// Only stops by the user, Herdr or the client itself count: `cli` (the board's 關閉 or `hcom kill`),
// `pty` (its Herdr pane closed), `session` (the client ended) and `system` (its process ended),
// and the agent's own name (it closed itself). Another agent's name (a controller winding up its
// agents) and `subagent` do not. A controller the board never saw in Herdr is listed from its
// reports, with the folder and client they carry and no Herdr workspace of its own. It must also
// have a saved conversation to bring back (a client never used exits at once when resumed, ADR
// 0004), no open model switch (its own stop; the switch is continued or given up instead), and
// have stopped less than 7×24 hours ago; older records are dropped. Each row says who launched it
// (`launcherOf`), from hcom's launch records read with the stops, for the section's two tabs.
//
// 接回 of a plain agent resumes the same conversation with `hcom r` in a new tab of its old Herdr
// workspace, or of the one its folder picks when that is gone, and moves the tab to the front once
// Herdr runs it. Its hcom run waits its turn in the queue of new agents, and is recorded
// and checked against an earlier one as a wake is (`resumePlain`). A controller's is a controller
// wake, with the wake's options. Either takes an optional first message. One closed for its event task is listed
// without a 接回: only the task brings it back (`event-wait.ts`).
import { writeJson } from './state-file.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentAction } from '../board/agent-actions.ts';
import { TIME_ZONE } from '../board/automation.ts';
import { CLOSED_KEEP_MS, type ClosedAgent, type ClosedList, type ClosedResume, type ClosedResumeResponse } from '../board/closed-agents.ts';
import { chose, offered, NOT_OFFERED_REASON } from '../board/models.ts';
import { modelOptionsNow } from './model-config.ts';
import { EVENT_WAIT_REASON } from '../board/event-tasks.ts';
import type { Agent } from '../board/types.ts';
import { MESSAGE_TEXT, type SentWake, type WakeRequest } from '../board/wake.ts';
import { blockingAgyResume } from './agy-resume.ts';
import { retireEndedAgyPause } from './agent-control.ts';
import { waitToAppear } from './appear.ts';
import { agyExits } from './agy-plan.ts';
import type { Board } from './board.ts';
import type { BoardConfig } from './config.ts';
import { eventWaitRead } from './event-wait.ts';
import { listAgents, listStops, type HcomLaunch, type HcomStop, type StopList } from './hcom.ts';
import { pausedClientEnded, readPause, supportsPauseExit, type PauseRecord } from './paused.ts';
import { LAUNCH_AFTER_MS, launcherOf } from './launched-by.ts';
import { readTranscript } from './helper.ts';
import { chooseWorkspace, listHerdrAgents, restoreTabLabel } from './herdr.ts';
import { frontTab, frontWhileLaunching, inLaunchQueue, tabsBefore } from './launch.ts';
import { keepPermission } from './permission.ts';
import { appendSent, readLines } from './sent-log.ts';
import { resumePlain, wakeController } from './wake.ts';
import { messageOutcome } from './wake-message.ts';

/** How often, and how long apart, Herdr is asked for the session of an agent that took its message. */
const HERDR_LOOKS = 10;
const HERDR_LOOK_MS = 500;

/** Who may have stopped an agent for it to be listed. */
const LISTED_BY = new Set(['cli', 'pty', 'session', 'system']);
/** A stop that closes an agent for the list: by the host, or by the agent itself. */
const closesAgent = (stop: HcomStop) => LISTED_BY.has(stop.by) || stop.by === stop.name ||
	(stop.by === 'board' && (stop.reason === 'agy-exit' || stop.reason === 'pause-exit'));
const withAgyExits = (config: BoardConfig, stops: HcomStop[], now: number) => {
	const exits = agyExits(config, now - CLOSED_KEEP_MS, stops);
	const sessions = new Set(exits.map((stop) => stop.sessionId));
	return [...stops.filter((stop) => !sessions.has(stop.sessionId)), ...exits];
};

const SEEN_FILE = 'seen-agents.json';
/** How stale the time an agent was last seen may get before the record is written again. */
const SEEN_REFRESH_MS = 60 * 60 * 1000;
/** How long a saved conversation that could not be told is not asked about again. */
const UNTOLD_RETRY_MS = 60 * 1000;
/** How many pages of a conversation are read back looking for a user message. */
const SAVED_PAGES = 20;

/** An agent the board saw in Herdr's list, as it last saw it. */
export interface SeenAgent {
	sessionId: string;
	hcomName: string | null;
	client: string;
	folder: string;
	tab: string | null;
	workspace: string;
	workspaceLabel: string | null;
	/** Board clock milliseconds, refreshed at most once an hour. */
	seenAt: number;
	/** First verified native exit for the current Claude or Codex pause, on this board. */
	pausedExit?: { pausedAt: string; observedAt: number };
}

/** What is known, now, of the agents a closed one must not be: Herdr's list and hcom's running
 *  ones, and the sessions with an open model switch. */
export interface Present {
	inHerdr: Set<string>;
	running: Set<string>;
	switching: Set<string>;
}

/** The last stop of each session among these. */
function lastStops(stops: HcomStop[]): Map<string, HcomStop> {
	const last = new Map<string, HcomStop>();
	for (const stop of stops) {
		if (!stop.sessionId) continue;
		const before = last.get(stop.sessionId);
		if (!before || stop.id > before.id) last.set(stop.sessionId, stop);
	}
	return last;
}

/** The seen agents that are closed, with the stop that closed them, by every rule but the saved
 *  conversation's. */
export function closedCandidates(seen: SeenAgent[], stops: HcomStop[], present: Present, now: number): { agent: SeenAgent; stop: HcomStop }[] {
	const last = lastStops(stops);
	return seen.flatMap((agent) => {
		const stop = last.get(agent.sessionId);
		if (!stop || !closesAgent(stop) || now - stop.time >= CLOSED_KEEP_MS) return [];
		const id = agent.sessionId;
		if (present.inHerdr.has(id) || present.running.has(id) || present.switching.has(id)) return [];
		return [{ agent, stop }];
	});
}

/** A closed agent's row: where the board last saw it, and its stop. */
export function closedRow(agent: SeenAgent, stop: HcomStop, controller: boolean, resume: ClosedResume | null, launchedBy: string | null): ClosedAgent {
	return {
		id: agent.sessionId,
		hcomName: stop.name,
		tab: agent.tab,
		client: agent.client,
		folder: stop.by === 'board' ? stop.folder ?? agent.folder : agent.folder,
		workspace: agent.workspace,
		workspaceLabel: agent.workspaceLabel,
		stoppedAt: new Date(stop.time).toISOString(),
		controller,
		resume,
		launchedBy
	};
}

/** Whether a record is still kept: listed in Herdr, or stopped (or, with no stop known, last seen)
 *  less than 7×24 hours ago. Without a stop list nothing is dropped. */
export function kept(agent: SeenAgent, stop: HcomStop | undefined, present: Present, stopsKnown: boolean, now: number): boolean {
	if (present.inHerdr.has(agent.sessionId) || !stopsKnown) return true;
	return now - (stop?.time ?? agent.seenAt) < CLOSED_KEEP_MS;
}

/** Whether the session has a saved conversation: the client's record holds a user message. False
 *  when there is no record; null when it cannot be told. */
async function hasConversation(config: BoardConfig, client: string, sessionId: string): Promise<boolean | null> {
	let before: number | null = null;
	for (let page = 0; page < SAVED_PAGES; page++) {
		const read = await readTranscript(config, client, sessionId, before);
		if (!read.ok) return read.missing ? false : null;
		if (read.page.items.some((item) => item.kind === 'user')) return true;
		if (read.page.before === null) return false;
		before = read.page.before;
	}
	return null;
}

/** 接回 under way or failed, by session ID. */
const resumes = new Map<string, ClosedResume>();

interface ClosedRoster {
	readStops(timeoutMs?: number): Promise<StopList>;
	/** Record the agents Herdr lists now, between full reads: one that leaves before the next one is
	 *  still known (#869). */
	see(agents: Agent[], now: number): void;
	/** The board's record of a session it saw in Herdr, for 7×24 hours after its stop (or, with no
	 *  stop known, after it was last seen); null for one it never saw or saw longer ago. */
	seen(sessionId: string, keepPaused?: boolean): SeenAgent | null;
	/** Preserve the first verified native exit, even before the closed list can be read. */
	notePausedExit(pause: PauseRecord, now: number): void;
	/** When hcom last recorded each session's stop (milliseconds), as the last list read and kept has it. */
	stoppedAt(): Map<string, number>;
	/** Keep the records of a `readStops` made between two updates. */
	learn(read: StopList): void;
	/** hcom's launch and stop records of the last 7 days, as last read and kept. */
	records(): { launches: HcomLaunch[]; stops: HcomStop[] };
	/** Record the agents Herdr lists now and work out the closed ones. `agents` is null while no
	 *  Herdr list has been read, `running` while no hcom list has: then none is listed. */
	update(input: {
		agents: Agent[] | null;
		/** Controllers with reports, as the roster knows them: closed ones the board never saw in Herdr are listed too. */
		controllers?: SeenAgent[];
		running: Set<string> | null;
		stops: StopList;
		switching: Set<string>;
		endedPauses?: Map<string, PauseRecord>;
		clientPauses?: ReadonlySet<string>;
		now: number;
	}): Promise<Omit<ClosedList, 'agents'> & { agents: Omit<ClosedAgent, 'controller'>[] }>;
}

export function createClosedRoster(config: BoardConfig): ClosedRoster {
	const file = join(config.stateDir, SEEN_FILE);
	let seen = new Map<string, SeenAgent>();
	let fileError: string | null = null;
	try {
		if (existsSync(file)) seen = new Map((JSON.parse(readFileSync(file, 'utf8')).agents as SeenAgent[]).map((agent) => [agent.sessionId, agent]));
	} catch (error) {
		fileError = `看板記下的 Agent 讀不出來：${(error as Error).message}`;
	}
	let lastStopList: HcomStop[] | null = null;
	/** The launch records read with the stops, kept as long as a stop they may be the launch of. */
	let lastLaunchList: HcomLaunch[] = [];
	/** The newest event of the last list read: the next read starts a second before it. */
	let latestEventTime: number | null = null;
	/** Whether `seen` holds changes not written yet: kept until a write goes through. */
	let unsaved = false;
	/** Whether a session has a saved conversation, by session and stop; `untold` until a time. */
	const saved = new Map<string, boolean | { untold: number }>();
	const inferredStops = new Map<string, { pausedAt: string; observedAt: number }>();

	function save(): void {
		try {
			writeJson(file, { agents: [...seen.values()] });
			fileError = null;
			unsaved = false;
		} catch (error) {
			fileError = `看板記下的 Agent 寫不進去：${(error as Error).message}`;
		}
	}

	function remember(agents: Agent[], now: number): boolean {
		let changed = false;
		for (const agent of agents) {
			if (!agent.inHerdr || !agent.id) continue;
			const before = seen.get(agent.id);
			const next: SeenAgent = {
				sessionId: agent.id,
				// One hcom cannot tell about now keeps the name it had.
				hcomName: agent.hcomName ?? (agent.hcom === 'unknown' ? (before?.hcomName ?? null) : null),
				client: agent.client,
				folder: agent.folder,
				// Herdr answers the agent and tab lists apart: a tab closed between the two leaves one read
				// with the agent but not its tab, which keeps the name it had.
				tab: agent.herdr.tabPlace?.label ?? before?.tab ?? null,
				workspace: agent.herdr.workspace,
				workspaceLabel: agent.herdr.workspaceLabel,
				seenAt: before && now - before.seenAt < SEEN_REFRESH_MS ? before.seenAt : now,
				pausedExit: before?.pausedExit
			};
			if (before && JSON.stringify(before) === JSON.stringify(next)) continue;
			seen.set(agent.id, next);
			changed = true;
		}
		return changed;
	}

	function learn(read: StopList): void {
		if (!read.ok) return;
		for (const event of [...read.stops, ...read.launches]) latestEventTime = Math.max(latestEventTime ?? event.time, event.time);
		lastStopList = [...new Map([...(lastStopList ?? []), ...read.stops].map((stop) => [stop.id, stop])).values()];
		lastLaunchList = [...new Map([...lastLaunchList, ...read.launches].map((launch) => [launch.id, launch])).values()];
	}

	/** Why the list may be out of date or short, after this read's stop list. */
	function errorText(stops: StopList): string | null {
		const errors = [fileError];
		if (!stops.ok) errors.push(`${stops.reason}，「已關閉」${lastStopList ? '沿用上次讀到的紀錄' : '暫時不列'}`);
		return errors.filter(Boolean).join('；') || null;
	}

	async function savedFor(agent: SeenAgent, stop: HcomStop, now: number): Promise<boolean> {
		const key = `${agent.sessionId}:${stop.id}`;
		const known = saved.get(key);
		if (typeof known === 'boolean') return known;
		if (known && now < known.untold) return false;
		const told = await hasConversation(config, stop.client ?? agent.client, agent.sessionId).catch(() => null);
		saved.set(key, told ?? { untold: now + UNTOLD_RETRY_MS });
		return told === true;
	}

	return {
		learn,
		records: () => ({ launches: lastLaunchList, stops: lastStopList ?? [] }),
		stoppedAt: () => new Map([...lastStops(lastStopList ?? [])].map(([id, stop]) => [id, stop.time])),
		see(agents, now) {
			if (remember(agents, now) || unsaved) save();
		},
		seen(sessionId, keepPaused) {
			// Its own check of the 7×24 hours: a record is kept longer while no stop list can be read.
			const agent = seen.get(sessionId);
			const stop = agent && lastStops(lastStopList ?? []).get(sessionId);
			return agent && (keepPaused || config.now() - (stop?.time ?? agent.seenAt) < CLOSED_KEEP_MS) ? agent : null;
		},
		notePausedExit(pause, now) {
			const id = pause.session_id;
			const agent = seen.get(id);
			if (!agent || agent.pausedExit?.pausedAt === pause.paused_at) return;
			seen.set(id, { ...agent, pausedExit: { pausedAt: pause.paused_at, observedAt: now } });
			save();
		},
		readStops: (timeoutMs = config.hcomListTimeoutMs) => listStops({ ...config, hcomListTimeoutMs: timeoutMs }, latestEventTime === null ? config.now() - CLOSED_KEEP_MS : latestEventTime - 1000),
		async update({ agents, controllers = [], running, stops, switching, endedPauses = new Map(), clientPauses, now }) {
			if (agents && remember(agents, now)) unsaved = true;
			learn(stops);
			if (!agents || !running || !lastStopList) {
				if (unsaved) save();
				return { agents: [], error: errorText(stops), timeZone: TIME_ZONE };
			}

			const present: Present = { inHerdr: new Set(agents.flatMap((agent) => (agent.inHerdr && agent.id ? [agent.id] : []))), running, switching };
			let observedStops = withAgyExits(config, lastStopList, now);
			const actualStops = lastStops(observedStops);
			for (const id of inferredStops.keys()) if (!endedPauses.has(id)) inferredStops.delete(id);
			for (const [id, pause] of endedPauses) {
				const actual = actualStops.get(id);
				if (pause.client === 'agy' && actual && closesAgent(actual) && actual.time >= Date.parse(pause.paused_at)) continue;
				const agent = seen.get(id);
				if (!agent) continue;
				const agy = pause.client === 'agy';
				let inferred = agy ? inferredStops.get(id) : agent.pausedExit;
				if (agy && (!inferred || inferred.pausedAt !== pause.paused_at)) {
					inferred = { pausedAt: pause.paused_at, observedAt: now };
					inferredStops.set(id, inferred);
				}
				if (!inferred || inferred.pausedAt !== pause.paused_at) continue;
				const time = inferred.observedAt;
				observedStops = [...observedStops.filter((stop) => stop.sessionId !== id), {
					id: -time, time, sessionId: id, name: pause.hcom_name, folder: agent.folder, by: 'board',
					reason: agy ? 'agy-exit' : 'pause-exit', client: pause.client, createdAt: null
				}];
			}
			const last = lastStops(observedStops);
			lastStopList = lastStopList.filter((stop) => now - stop.time < CLOSED_KEEP_MS);
			lastLaunchList = lastLaunchList.filter((launch) => now - launch.time < CLOSED_KEEP_MS + LAUNCH_AFTER_MS);
			for (const agent of [...seen.values()]) {
				if (!clientPauses?.has(agent.sessionId) && !kept(agent, last.get(agent.sessionId), present, stops.ok, now)) {
					seen.delete(agent.sessionId);
					unsaved = true;
				}
			}
			if (unsaved) save();
			// Only what a kept record may still need is remembered.
			for (const id of resumes.keys()) if (present.inHerdr.has(id) || !seen.has(id)) resumes.delete(id);
			for (const key of saved.keys()) {
				const [id, stopId] = key.split(':');
				if (last.get(id)?.id !== Number(stopId)) saved.delete(key);
			}

			// One being brought back stays on its row, with how it goes, until Herdr runs it: hcom
			// lists a resumed client before then, also one that never comes up.
			const held: Present = { ...present, running: new Set([...running].filter((id) => !resumes.has(id))) };
			const unseen = controllers.filter((controller) => !seen.has(controller.sessionId));
			const candidates = closedCandidates([...seen.values(), ...unseen], observedStops, held, now);
			const told = await Promise.all(candidates.map(({ agent, stop }) => savedFor(agent, stop, now)));
			const rows = candidates
				.filter((_, index) => told[index])
				.map(({ agent, stop }) => {
					const { controller: _, ...row } = closedRow(agent, stop, false, resumes.get(agent.sessionId) ?? null, launcherOf(stop, lastLaunchList, lastStopList!));
					return endedPauses.has(agent.sessionId) ? { ...row, endedWhilePaused: true as const } : row;
				})
				.sort((a, b) => Date.parse(b.stoppedAt) - Date.parse(a.stoppedAt));
			return { agents: rows, error: errorText(stops), timeZone: TIME_ZONE };
		}
	};
}

type Result = { status: number; body: ClosedResumeResponse };

/** Log one 接回 attempt as the agent's action and tell open pages. Returns why it could not be
 *  written, or null. */
function logResume(
	board: Board,
	row: Pick<ClosedAgent, 'id' | 'hcomName'>,
	route: AgentAction['route'],
	text: string | null,
	error: string | null
): { logError: string | null } {
	const entry: AgentAction = {
		id: randomUUID(),
		kind: 'agent-action',
		action: 'resume',
		time: new Date().toISOString(),
		agentId: row.id,
		name: row.hcomName,
		route,
		pane: null,
		text,
		ok: error === null,
		error
	};
	let logError: string | null = null;
	try {
		appendSent(board.config.stateDir, entry);
	} catch (error) {
		logError = (error as Error).message;
	}
	board.agentActed(row.id);
	return { logError };
}

export const CLOSED_GONE_REASON = '它已不在「已關閉」清單上（可能已經接回，或不再符合條件），沒有接回。';
const CLOSED_BUSY_REASON = '它正在接回，請稍候。';
export const CLOSED_LISTED_REASON = 'hcom 的清單上還有它（可能仍在啟動，或卡住了），請到 Herdr 分頁查看，沒有再接回。';

/** What a 接回 goes with: a first message (may be empty) and, for a controller or an agy agent, a model and
 *  effort (null keeps the current one). */
type ClosedWake = Pick<WakeRequest, 'text' | 'model' | 'effort' | 'id'>;

/** Bring a closed agent back (see the top of this file). A plain agent's answers once hcom has run;
 *  the rest is followed in the background. A controller is woken (`wakeController`). Either's
 *  outcome is on the row and in the agent's operation record. */
export function resumeClosed(board: Board, sessionId: string, wake: ClosedWake): Promise<Result> {
	return inLaunchQueue(() => attempt(board, sessionId, wake));
}

async function attempt(board: Board, sessionId: string, wake: ClosedWake): Promise<{ value: Result; follow?: Promise<unknown> }> {
	const { config } = board;
	const row = (await board.refresh()).closed.agents.find((agent) => agent.id === sessionId);
	const refuse = (reason: string, abandon: string | null = null) => {
		const { logError } = logResume(board, { id: sessionId, hcomName: row?.hcomName ?? '' }, null, null, reason);
		return { value: { status: 409, body: { ok: false, reason, logError, abandon } } };
	};
	if (row?.client === 'agy') {
		const blocked = await blockingAgyResume(board, sessionId);
		if (blocked) return refuse(blocked.refuse, blocked.abandon);
	}
	// Before the row is looked for: what the other board is switching is not listed.
	const busy = board.peerBusy(sessionId, row?.hcomName ?? null, row?.client === 'agy');
	if (busy) return refuse(busy);
	// Before the list too: one this board never saw is not on it, and is still refused for what it waits.
	if (await eventWaitRead(board, sessionId)) return refuse(EVENT_WAIT_REASON);
	if (!row) return refuse(CLOSED_GONE_REASON);
	const choice = { model: wake.model, effort: wake.effort };
	if (row.client === 'agy' && chose(choice) && !offered((await modelOptionsNow(config)).options.agy, choice, 'agy'))
		return refuse(NOT_OFFERED_REASON);
	// A row kept from earlier lists does not show it is not running again, or was not stopped
	// since by someone else.
	const { hcomError, herdrError } = await board.sources();
	const stops = await listStops(config, config.now() - CLOSED_KEEP_MS);
	const unread = hcomError ?? herdrError ?? (stops.ok ? null : stops.reason);
	if (unread) return refuse(`無法確認它仍可接回，沒有接回：${unread}`);
	const last = lastStops(withAgyExits(config, stops.ok ? stops.stops : [], config.now())).get(sessionId);
	if (!row.endedWhilePaused && (`${last && new Date(last.time).toISOString()}` !== row.stoppedAt || !closesAgent(last!))) return refuse(CLOSED_GONE_REASON);
	if (row.resume?.state === 'resuming') return refuse(CLOSED_BUSY_REASON);
	// The same request again: its attempt was made.
	if (wake.id && readLines(config.stateDir, config.now()).some((line) => line.kind === 'wake' && line.id === wake.id)) return refuse(CLOSED_BUSY_REASON);
	// Kept on its row after a 接回 that hcom still lists: running, or stuck starting.
	if ((await board.sources()).running?.has(sessionId)) return refuse(CLOSED_LISTED_REASON);
	if (row.endedWhilePaused) {
		if (supportsPauseExit(row.client)) {
			const listedAt = Date.now();
			const [hcom, herdr] = await Promise.all([listAgents(config), listHerdrAgents(config)]);
			const pause = readPause(config.pausedDir, sessionId);
			if (pause?.client !== row.client || !pausedClientEnded(config, pause, { hcom, herdr, listedAt })) return refuse(CLOSED_GONE_REASON);
			// Normal pause settlement removes the record only once the conversation reconnects.
		} else {
			const reason = await retireEndedAgyPause(board, sessionId, row.folder);
			if (reason) return refuse(reason);
		}
	}

	const started = config.now();
	resumes.set(sessionId, { state: 'resuming', time: new Date(started).toISOString() });
	void board.refresh();
	const fail = (reason: string, route: AgentAction['route'] = null, abandon: string | null = null) => {
		resumes.set(sessionId, { state: 'failed', reason, time: new Date(config.now()).toISOString() });
		void board.refresh();
		const { logError } = logResume(board, row, route, null, reason);
		return { status: 502, body: { ok: false, reason, logError, abandon } };
	};

	/** hcom could not tell that it is ready: its row says so until it shows up or the wait is over. */
	const uncertain = () => {
		resumes.set(sessionId, { state: 'resuming', time: new Date(started).toISOString(), uncertain: true });
		void board.refresh();
	};

	/** Wait until Herdr runs it, then log it back; or log why not. With `front` (`frontTab`), its tab
	 *  goes first as soon as hcom lists its pane. */
	const followBack = async (where: string, front: ReturnType<typeof frontTab> | null, sent: Pick<SentWake, 'id' | 'controllerId' | 'messageClient'> | null, tabLabel: string | null = null) => {
		let appeared: Awaited<ReturnType<typeof waitToAppear>>;
		try {
			appeared = await waitToAppear(config, { sessionId, client: row.client }, started + config.launchWaitMs, `@${row.hcomName}`, front ?? undefined);
		} catch (error) {
			appeared = { found: null, reason: `確認不了它有沒有在執行：${(error as Error).message}` };
		}
		const awaited = async () => (sent ? messageOutcome(board, sent) : null);
		if (!appeared.found) {
			// hcom's list can lack a client that runs: with a message out, whether it arrived tells.
			if (sent?.messageClient) uncertain();
			const told = await awaited();
			if (told?.message !== 'delivered') return void fail(`接回後${told?.messageReason ?? appeared.reason}`, 'hcom');
			resumes.delete(sessionId);
			logResume(board, row, 'hcom', where, null);
			return void (await board.refresh());
		}
		const moveError = front ? await front.atAppear(appeared.found) : null;
		// The agent is running; a tab that keeps its default name is noted, not a failure.
		const renameError = await restoreTabLabel(config, appeared.found.tab, tabLabel);
		if (front) board.tabMoved();
		// It runs; its message may still not get there.
		// Until then its row stays as it is while Herdr does not know its session yet (a Codex takes a while).
		const told = await awaited();
		if (told?.message === 'lost') return void fail(`接回後${told.messageReason}`, 'hcom');
		if (told?.message === 'unknown') where += `（${MESSAGE_TEXT.unknown}）`;
		const notes = [moveError, renameError && `沒有改回原本的分頁名稱「${tabLabel}」（${renameError}）`].filter(Boolean);
		logResume(board, row, 'hcom', notes.length ? `${where}；${notes.join('；')}` : where, null);
		// A read that finds it in Herdr ends its row; before that its page would be gone for a moment. One Herdr
		// never lists is not waited for long.
		await board.refresh();
		for (let look = 0; told && resumes.has(sessionId) && look < HERDR_LOOKS; look++) {
			await new Promise((resolve) => setTimeout(resolve, HERDR_LOOK_MS));
			await board.refresh();
		}
		if (resumes.delete(sessionId)) await board.refresh();
	};

	if (row.controller) {
		const woken = await wakeController(board, { controllerId: sessionId, ...wake });
		const { entry } = woken.body;
		if (!woken.body.ok) return { value: fail(woken.body.reason ?? '喚醒失敗', entry?.route === 'resume' ? 'hcom' : null, woken.body.abandon) };
		if (entry?.outcome === 'pending') uncertain();
		const body = { ok: true, reason: entry?.outcome === 'pending' ? entry.error : null, logError: woken.body.logError, abandon: null };
		// The wake's resume moves its tab to the front itself.
		const where = `以主控喚醒接回${entry?.herdrWorkspaceLabel ? `，開在工作區「${entry.herdrWorkspaceLabel}」` : ''}`;
		return { value: { status: 200, body }, follow: followBack(where, null, entry) };
	}

	const workspace = await chooseWorkspace(config, row.folder, row.workspace);
	if (!workspace.ok) return { value: fail(`沒有接回：${workspace.reason}`) };
	const extraArgs = await keepPermission(config, row.client, sessionId);
	const front = frontTab(config, workspace.id, await tabsBefore(config, workspace.id));
	const folder = row.endedWhilePaused || (row.client === 'agy' && chose(choice)) ? row.folder : last?.by === 'board' ? last.folder ?? undefined : undefined;
	const resuming = resumePlain(board, { sessionId, hcomName: row.hcomName, client: row.client }, wake, workspace, extraArgs, folder);
	// hcom's command waits until the client is ready; its tab goes first before that.
	const early = frontWhileLaunching(config, () => ({ sessionId, client: row.client }), front, resuming);
	const { entry, abandon, logError, settled } = await resuming;
	if (entry.outcome === 'failed' || entry.outcome === 'refused') {
		settled();
		return { value: fail(entry.error ?? '接回失敗', entry.route === 'resume' ? 'hcom' : null, abandon) };
	}
	if (entry.outcome === 'pending') uncertain();
	const body = { ok: true, reason: entry.outcome === 'pending' ? entry.error : null, logError, abandon: null };
	const where = `開在工作區「${workspace.label}」${entry.text ? `；第一則訊息：${entry.text}` : ''}`;
	return { value: { status: 200, body }, follow: early.then(() => followBack(where, front, entry, row.tab)).finally(settled) };
}
