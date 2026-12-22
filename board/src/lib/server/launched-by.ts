// Which agent launched which, by hcom's launch records: whose tab a closed agent is listed under
// (`closed-agents.ts`), and which controller an agent at work works for (#1017).
import { lastSegment } from '../board/agents.ts';
import type { Agent } from '../board/types.ts';
import type { HcomAgent, HcomLaunch, HcomStop } from './hcom.ts';

/** How far hcom's launch record may be from when the run it launched began, as hcom records them:
 *  the record comes a moment after the start, and a resumed client may start a little before it. */
const LAUNCH_BEFORE_MS = 30 * 1000;
export const LAUNCH_AFTER_MS = 120 * 1000;

/** Who launched the run a stop ended, by hcom's launch records of its name (they hold names
 *  without a tag): the one nearest the run's start. hcom may record a run as started again later
 *  without a launch (when it registers the running agents anew): then the newest record before the
 *  start, unless another session ran under that name since. Null when the stop does not say when
 *  the run began, or no record fits (one older than the stops read, or a client started outside hcom). */
export function launcherOf(stop: Pick<HcomStop, 'name' | 'createdAt' | 'sessionId'>, launches: HcomLaunch[], stops: HcomStop[] = []): string | null {
	if (stop.createdAt === null) return null;
	const start = stop.createdAt;
	const name = lastSegment(stop.name);
	const ofName = launches.filter((launch) => launch.time <= start + LAUNCH_AFTER_MS && launch.names.some((launched) => lastSegment(launched) === name));
	let nearest: HcomLaunch | null = null;
	for (const launch of ofName) {
		if (launch.time < start - LAUNCH_BEFORE_MS) continue;
		if (!nearest || Math.abs(launch.time - start) < Math.abs(nearest.time - start)) nearest = launch;
	}
	if (nearest) return nearest.by;
	const before = ofName.reduce<HcomLaunch | null>((newest, launch) => (!newest || launch.time > newest.time ? launch : newest), null);
	if (!before) return null;
	const reused = stops.some((other) => lastSegment(other.name) === name && other.sessionId !== null && other.sessionId !== stop.sessionId && other.time >= before.time && other.time <= start);
	return reused ? null : before.by;
}

/** Whether hcom lists an agent that started so lately that its launch record may still come, and none
 *  read so far fits its start. Not one started outside hcom, nor one with no session (a Claude
 *  subagent): they never have one. */
export function awaitsRecord(agents: HcomAgent[], launches: HcomLaunch[], now: number): boolean {
	return agents.some(({ name, sessionId, processBound, createdAt }) => {
		if (!sessionId || processBound === false || createdAt === undefined || now - createdAt > LAUNCH_AFTER_MS) return false;
		return !launches.some((launch) => launch.time >= createdAt - LAUNCH_BEFORE_MS && launch.names.some((launched) => lastSegment(launched) === lastSegment(name)));
	});
}

/** What tells who is at work and who launched them: Herdr's agents, and hcom's list and records. */
export interface WorkRecords {
	agents: Agent[];
	/** hcom's last list that could be read. */
	hcomAgents?: HcomAgent[];
	/** hcom's launch and stop records of the last 7 days. */
	launches?: HcomLaunch[];
	stops?: HcomStop[];
}

/** The sessions whose own client works. One Herdr lists works as its agent list says, which knows
 *  when hcom is behind; hcom tells of the others, such as an agy whose tab was moved. */
export function sessionsAtWork({ agents, hcomAgents = [] }: WorkRecords): string[] {
	const listed = new Set(agents.map((agent) => agent.id));
	return [
		...agents.flatMap((agent) => (agent.inHerdr && agent.status === 'working' && agent.id ? [agent.id] : [])),
		...hcomAgents.flatMap((agent) => (agent.status === 'active' && agent.sessionId && !listed.has(agent.sessionId) ? [agent.sessionId] : []))
	];
}

/**
 * The controllers (`controllers`: session IDs) at work: those whose own client works, and those an
 * agent they launched works for, itself or through agents it launched in turn. An agent's work
 * counts for the nearest controller only, so not for one that handed over to another controller.
 */
export function controllersAtWork(records: WorkRecords, controllers: ReadonlySet<string>): Set<string> {
	const { hcomAgents = [], launches = [], stops = [] } = records;

	/** The session that ran under this name at this time: the records hold names, which a session
	 *  may have changed since, and another may have taken. */
	const sessionNamed = (name: string, time: number): string | null => {
		const ran = stops.find((stop) => stop.sessionId && lastSegment(stop.name) === name && (stop.createdAt ?? 0) <= time && stop.time >= time);
		return ran?.sessionId ?? hcomAgents.find((agent) => lastSegment(agent.name) === name && (agent.createdAt ?? 0) <= time)?.sessionId ?? null;
	};
	const launcherSession = (session: string): string | null => {
		const live = hcomAgents.find((agent) => agent.sessionId === session);
		const run = live ?? stops.findLast((stop) => stop.sessionId === session);
		if (!run?.createdAt) return null;
		const by = launcherOf({ name: run.name, createdAt: run.createdAt, sessionId: session }, launches, stops);
		return by === null || by === 'user' ? null : sessionNamed(lastSegment(by), run.createdAt);
	};

	const found = new Set<string>();
	for (const start of sessionsAtWork(records)) {
		const passed = new Set<string>();
		let session: string | null = start;
		while (session && !controllers.has(session) && !passed.has(session)) {
			passed.add(session);
			session = launcherSession(session);
		}
		if (session && controllers.has(session)) found.add(session);
	}
	return found;
}
