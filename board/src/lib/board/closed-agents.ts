// The 已關閉 section at the foot of the Herdr tab: agents the board saw in Herdr that the user, Herdr
// or the client itself closed within the last 7 days, with a saved conversation to bring back. The
// shapes the server and the page share, and how the page groups them by Taiwan's calendar days.

import { TIME_ZONE } from './automation.ts';
import type { Agent, EventWaiting } from './types.ts';
import { RESUME_PENDING_TEXT } from './wake.ts';

/** How long a closed agent stays listed, from when it stopped: 7×24 hours. */
export const CLOSED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** Where a 接回 of a closed agent stands: under way, or failed and why. Gone once it is back. */
/** `uncertain`: hcom could not tell that the client is ready (still starting, waiting for the user, or out of time). */
export type ClosedResume = { state: 'resuming'; time: string; uncertain?: true } | { state: 'failed'; reason: string; time: string };

/** One closed agent, as the board last saw it in Herdr and hcom recorded its stop. */
export interface ClosedAgent {
	/** Its session ID: the conversation 接回 brings back. */
	id: string;
	hcomName: string;
	/** Its Herdr tab's name when the board last saw it; null when it had none. */
	tab: string | null;
	client: string;
	folder: string;
	/** The Herdr workspace it was in. */
	workspace: string;
	workspaceLabel: string | null;
	stoppedAt: string;
	/** On the controller roster: 接回 wakes it like a controller. */
	controller: boolean;
	/** Its native process is gone, but its pause is retired only on explicit recovery. */
	endedWhilePaused?: true;
	/** The event task it is closed for: only that brings it back. */
	eventWait?: EventWaiting | null;
	resume: ClosedResume | null;
	/** Who launched this run of it, by hcom's `batch_launched` record: `user`, or the agent that did;
	 *  null when no record is found. */
	launchedBy: string | null;
}

/** An agent a page saw in Herdr, as it last saw it, once Herdr no longer lists it and the 已關閉
 *  section does not (yet, or ever: one its controller closed is never listed): its page keeps its
 *  conversation, read from the board's own record of the agents it saw (#869). It has no stop time
 *  and no 接回 until the 已關閉 section lists it. */
export interface LeftAgent extends Pick<ClosedAgent, 'id' | 'tab' | 'client' | 'folder' | 'workspace' | 'workspaceLabel' | 'controller'> {
	/** Null when it was not linked to hcom. */
	hcomName: string | null;
	/** Its HCOM name, or its Herdr tab's title without one (`Agent.name`). */
	name: string;
	left: true;
}

/** What a page keeps of an agent Herdr lists, for when it leaves; null for one not in Herdr's list
 *  or without a session ID. */
export function leftAgentOf(agent: Agent): LeftAgent | null {
	if (!agent.inHerdr || !agent.id) return null;
	const { id, hcomName, name, client, folder, controller, herdr } = agent;
	return { id, hcomName, name, client, folder, controller, tab: herdr.tabPlace?.label ?? null, workspace: herdr.workspace, workspaceLabel: herdr.workspaceLabel, left: true };
}

export interface ClosedList {
	/** Newest stop first. */
	agents: ClosedAgent[];
	/** Why the list may be out of date or short; null when it is not. */
	error: string | null;
	/** The zone times are shown in, always Asia/Taipei: its calendar days make 今天 and 昨天. */
	timeZone: string;
}

/** Why nothing is sent to a closed agent the section does not list (yet, or ever): no 接回 either. */
export const CLOSED_SEND_TEXT = '已關閉，目前無法接回。';
/** How a 接回 stands, on its row, its page and in the command line, which sends nothing more while it
 *  is under way; an uncertain one reads as a controller's wake does. */
export function closedResumeText(resume: ClosedResume): string {
	if (resume.state === 'resuming') return resume.uncertain ? RESUME_PENDING_TEXT : '接回中，等它出現在 Herdr…';
	return resume.reason.includes('接回失敗') ? resume.reason : `接回失敗：${resume.reason}`;
}
/** The command line's button on a closed agent's page. */
export const CLOSED_SEND_LABEL = '接回並送出';

/** The closed agent the command line writes to while its page is open: `listed` in the section, so a
 *  message brings it back, or only seen leaving Herdr by the page. */
export type LineClosed = Pick<ClosedAgent, 'id' | 'hcomName' | 'client' | 'folder' | 'controller'> &
	({ listed: true } & Pick<ClosedAgent, 'eventWait' | 'resume'> | { listed: false; eventWait?: undefined; resume?: undefined });

export const EMPTY_CLOSED: ClosedList = { agents: [], error: null, timeZone: TIME_ZONE };

/** The section's two tabs: agents the user launched (or with no launch record found, so none of
 *  the user's own is hidden), and those an agent launched, such as a controller and the agents it
 *  sent out. */
export const CLOSED_TABS = [
	{ key: 'mine', label: '我開的' },
	{ key: 'agents', label: '主控開的' }
] as const;
export type ClosedTab = (typeof CLOSED_TABS)[number]['key'];

/** Which tab a closed agent is listed under. */
export function closedTab(agent: Pick<ClosedAgent, 'launchedBy'>): ClosedTab {
	return agent.launchedBy !== null && agent.launchedBy !== 'user' ? 'agents' : 'mine';
}

export const CLOSED_GROUPS = ['今天', '昨天', '近 7 天'] as const;
export type ClosedGroup = (typeof CLOSED_GROUPS)[number];

/** The calendar day of a moment in a time zone, as a count of days. */
export function dayNumber(time: number, timeZone: string): number {
	const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(time);
	const part = (type: string) => Number(parts.find((candidate) => candidate.type === type)!.value);
	return Date.UTC(part('year'), part('month') - 1, part('day')) / 86_400_000;
}

/** The closed agents by when they stopped, by the zone's calendar days: today, yesterday, and the
 *  rest still kept. Newest first within each; empty groups are left out. */
export function closedGroups(agents: ClosedAgent[], now: number, timeZone: string): { label: ClosedGroup; agents: ClosedAgent[] }[] {
	const today = dayNumber(now, timeZone);
	const groups = new Map<ClosedGroup, ClosedAgent[]>(CLOSED_GROUPS.map((label) => [label, []]));
	const sorted = [...agents].sort((a, b) => Date.parse(b.stoppedAt) - Date.parse(a.stoppedAt));
	for (const agent of sorted) {
		const age = today - dayNumber(Date.parse(agent.stoppedAt), timeZone);
		groups.get(age <= 0 ? '今天' : age === 1 ? '昨天' : '近 7 天')!.push(agent);
	}
	return CLOSED_GROUPS.filter((label) => groups.get(label)!.length).map((label) => ({ label, agents: groups.get(label)! }));
}

/** When it stopped, as a row shows it: the time of day, with the date unless it was today. */
export function stoppedText(stoppedAt: string, now: number, timeZone: string): string {
	const time = Date.parse(stoppedAt);
	const clock = new Intl.DateTimeFormat('zh-TW', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(time);
	if (dayNumber(time, timeZone) === dayNumber(now, timeZone)) return clock;
	const date = new Intl.DateTimeFormat('zh-TW', { timeZone, month: 'numeric', day: 'numeric' }).format(time);
	return `${date} ${clock}`;
}

/** What `POST /api/agents/closed/resume` answers: whether 接回 started, or why not. */
export interface ClosedResumeResponse {
	ok: boolean;
	/** Why not; or, when it started, what hcom said about a resume not known to be ready. */
	reason: string | null;
	/** Set when the attempt could not be written to the sent log. */
	logError: string | null;
	/** A controller's open resume attempt the user may give up, when it is what stopped this one. */
	abandon: string | null;
}
