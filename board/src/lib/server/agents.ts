// The Herdr 分頁's list: every agent Herdr lists, paired with hcom's list to tell which are
// reached through hcom. Either list that cannot be read is stood in for by the last one that could.
// An agent with an open model switch is listed too when Herdr does not list it, from what the
// switch kept, until the switch is over or given up. The fresh launch a Codex permission switch
// resumes the session in is that same agent: while hcom and Herdr do not know its session yet, the
// switch's row stands for it, and its own row is left out.
import type { SwitchAgent, SwitchView } from '../board/models.ts';
import { AGENT_STATUSES, type Agent, type AgentStatus, type AgentSwitch, type HerdrWorkspace } from '../board/types.ts';
import type { AgentList, HcomAgent } from './hcom.ts';
import type { HerdrAgent } from './herdr.ts';
import { isConnected, type PauseRecord } from './paused.ts';

export type HerdrAgentList = { ok: true; agents: HerdrAgent[]; workspaces: HerdrWorkspace[] } | { ok: false; reason: string };

/** hcom's own status words, as the tab's. */
const HCOM_STATUS: Record<string, AgentStatus> = { active: 'working', listening: 'idle', blocked: 'blocked' };

const asStatus = (value: string | null): AgentStatus =>
	(AGENT_STATUSES as readonly string[]).includes(value ?? '') ? (value as AgentStatus) : 'unknown';

/** The hcom agent a Herdr agent is: the one with its session ID, else the one in its pane, unless
 *  hcom has that one under another session: the pane then runs another agent than hcom has there. */
function pair(agent: HerdrAgent, hcom: HcomAgent[]): HcomAgent | null | undefined {
	if (agent.client === 'agy' && agent.sessionId) {
		const claims = hcom.filter((candidate) => candidate.client === 'agy' && candidate.sessionId === agent.sessionId && candidate.status !== 'inactive');
		if (!claims.length) return null;
		const [claim] = claims;
		if (claims.length !== 1 || (!isConnected(claim) && claim.pane !== agent.pane) ||
			(claim.pane !== null && claim.pane !== agent.pane && claim.pane !== agent.agyMovedFrom)) return undefined;
		return claim;
	}
	const samePane = (candidate: HcomAgent) =>
		candidate.pane === agent.pane && (agent.client !== 'agy' || candidate.client === 'agy') &&
		!(agent.sessionId && candidate.sessionId && candidate.sessionId !== agent.sessionId);
	return (agent.sessionId && hcom.find((candidate) => candidate.sessionId === agent.sessionId)) || hcom.find(samePane) || null;
}

/** Where Herdr lists an agent, as a model switch keeps it. */
export function switchPlace(agent: Agent): SwitchAgent {
	const { workspace, workspaceLabel, workspaceNumber } = agent.herdr;
	return { name: agent.name, folder: agent.folder, workspace, workspaceLabel, workspaceNumber };
}

function switchOf(view: SwitchView | undefined): AgentSwitch | null {
	if (!view) return null;
	const { id, time, state, error, from, to, carriedEffort } = view;
	return { id, time, state, error, from, to, carriedEffort };
}

/** Which agent a pairing belongs to: its session, or its pane while Herdr knows no session. */
const pairingKey = (agent: HerdrAgent) => agent.sessionId ? (agent.client === 'agy' ? `agy:${agent.sessionId}` : agent.sessionId) : `pane:${agent.pane}`;

interface AgentRoster {
	/** Fold in this read's lists, pause records and open model switches; returns the agents and
	 *  Herdr's workspaces to show and, when Herdr's list is not this read's, why. */
	/** Whether some agent awaits another read, a second after its first, to tell whether hcom is behind: one is due soon. */
	confirming(): boolean;
	agyHcomBehind(sessionId: string, pane: string, name: string): boolean;
	update(
		herdr: HerdrAgentList,
		hcom: AgentList,
		controllers: Set<string>,
		switches: SwitchView[],
		paused?: Map<string, PauseRecord>,
		/** The panes whose process has no hcom hooks (`process-hooks.ts`). */
		hookless?: Set<string>
	): { agents: Agent[]; workspaces: HerdrWorkspace[]; herdrError: string | null };
}

/** How long Herdr must keep saying an agent is idle or done, on separate reads, while hcom still says it works, before hcom is taken to be behind. */
const LAG_MS = 1_000;
/** When to read once more after the first read that found hcom behind, so the second one is `LAG_MS` apart. */
export const LAG_CONFIRM_MS = LAG_MS + 100;

export function createAgentRoster(now: () => number = Date.now): AgentRoster {
	/** Herdr's last list that could be read; null until one could. */
	let lastHerdr: HerdrAgent[] | null = null;
	let lastWorkspaces: HerdrWorkspace[] = [];
	/** What hcom's last list that could be read made of each Herdr agent then listed: the hcom
	 *  agent it is, or null when it is not linked. One not in here has not been told since. */
	let pairings = new Map<string, HcomAgent | null | undefined>();
	/** Agents hcom says work while Herdr says idle or done: since when and on how many reads in a row.
	 *  hcom marks a turn over from the client's stop hook, which an Esc interrupt does not run, so hcom
	 *  can say `active` long after the turn ended; one read of Herdr saying so could be Herdr lagging
	 *  at a turn's start instead, so it takes two reads apart. */
	let lagging = new Map<string, { since: number; reads: number; list: unknown; confirmed: boolean; pane: string; name: string }>();

	return {
		confirming: () => [...lagging.values()].some((entry) => !entry.confirmed),
		agyHcomBehind(sessionId, pane, name) {
			const entry = lagging.get(`agy:${sessionId}`);
			return !!entry?.confirmed && entry.pane === pane && entry.name === name;
		},
		update(herdr, hcom, controllers, switches, paused = new Map(), hookless = new Set()) {
			if (herdr.ok) {
				lastHerdr = herdr.agents;
				lastWorkspaces = herdr.workspaces;
			}
			const listed = lastHerdr ?? [];
			if (hcom.ok) pairings = new Map(listed.map((agent) => [pairingKey(agent), pair(agent, hcom.agents)]));
			const nextLagging = new Map<string, { since: number; reads: number; list: unknown; confirmed: boolean; pane: string; name: string }>();
			/** hcom says the turn goes on and Herdr says it is over, on two reads at least `LAG_MS` apart. Lists
			 *  that could not both be read this time count as neither: the last verdict stands. */
			const hcomBehind = (agent: HerdrAgent, linked: HcomAgent): boolean => {
				if (linked.status !== 'active') return false;
				const key = pairingKey(agent);
				let entry = lagging.get(key);
				if (agent.client === 'agy' && entry && (entry.pane !== agent.pane || entry.name !== linked.name)) entry = undefined;
				if (herdr.ok && hcom.ok) {
					if (agent.status !== 'idle' && agent.status !== 'done') return false;
					// One list read counts once, however often the roster is rebuilt from it.
					if (entry?.list !== herdr) {
						const since = entry?.since ?? now();
						const reads = (entry?.reads ?? 0) + 1;
						entry = { since, reads, list: herdr, pane: agent.pane, name: linked.name, confirmed: reads >= 2 && now() - since >= LAG_MS };
					}
				}
				if (!entry) return false;
				nextLagging.set(key, entry);
				return entry.confirmed;
			};
			/** The names of the fresh launches open switches resume their sessions in. */
			const resuming = new Set(switches.flatMap((view) => (view.relaunch?.session && view.relaunchedName ? [view.relaunchedName] : [])));
			/** The sessions of open switches that keep where Herdr listed the agent, so can list it themselves. */
			const switchRows = new Set(switches.flatMap((view) => (view.agent ? [view.controllerId] : [])));
			// One with no session yet that hcom has in its pane under such a session is that agent: its switch's row stands for it.
			const shown = listed.filter((agent) => {
				if (agent.sessionId !== null) return true;
				const paired = pairings.get(pairingKey(agent));
				return !resuming.has(paired?.name ?? '') && !(paired?.sessionId && switchRows.has(paired.sessionId));
			});
			const agents = shown.map((agent): Agent => {
				// A list that cannot be read does not mean an agent is not linked: the last pairing stands,
				// and one that appeared since no list was read is not known either way.
				// A process with no hooks is not reached through hcom, whatever hcom lists for it: an
				// `hcom start` only registers it, and hcom's input and kill do not reach it.
				const noHooks = hookless.has(agent.pane);
				const pairing = pairings.get(pairingKey(agent));
				const paired = noHooks && pairing ? null : pairing;
				// Paused unless hcom has it on its link again: listed but not bound (a Codex `!hcom
				// start` registers, then fails) is still paused. Whether it is cannot be told without a
				// list read now: the last one may be from before the stop.
				const record = agent.sessionId ? paused.get(agent.sessionId) : undefined;
				// A confirmed stop still on disk has survived the list's freshness check.
				const pausedNow = record !== undefined && (agent.client !== 'agy' || record.client === agent.client) && (typeof record.stop_check === 'string' || !hcom.ok || !(paired && isConnected(paired)));
				const linked = pausedNow ? undefined : (paired ?? undefined);
				const hcomState = pausedNow ? (hcom.ok ? 'paused' : 'unknown')
					: agent.client === 'agy' && !hcom.ok ? 'unknown' : linked ? 'linked' : paired === null ? 'none' : 'unknown';
				const hcomName = pausedNow ? record.hcom_name : (linked?.name ?? null);
				// agy's stale launch-time `blocked` (`launchBlocked`) says nothing: Herdr sees its screen.
				const hcomStatus = !!linked && !(agent.client === 'agy' && linked.launchBlocked);
				return {
					id: agent.sessionId,
					name: hcomName ?? agent.title ?? agent.pane,
					hcomName,
					hcom: hcomState,
					noHooks,
					client: agent.client,
					folder: agent.cwd,
					herdr: {
						workspace: agent.workspace,
						workspaceLabel: agent.workspaceLabel,
						workspaceNumber: agent.workspaceNumber,
						tab: agent.tab,
						tabPlace: agent.tabPlace,
						pane: agent.pane
					},
					status: hcomStatus ? (hcomBehind(agent, linked!) ? 'idle' : (HCOM_STATUS[linked!.status ?? ''] ?? 'unknown')) : asStatus(agent.status),
					statusSource: hcomStatus ? 'hcom' : 'herdr',
					controller: agent.sessionId !== null && controllers.has(agent.sessionId),
					inHerdr: true,
					switch: switchOf(switches.find((view) => view.controllerId === agent.sessionId &&
						(view.client !== 'agy' || agent.client === 'agy'))),
					asking: false
				};
			});
			lagging = nextLagging;
			// Stopped by its switch and not back yet: listed from the switch, only to continue or give it up.
			const listedIds = new Set(listed.map((agent) => agent.sessionId));
			const listedAgyIds = new Set(listed.filter((agent) => agent.client === 'agy').map((agent) => agent.sessionId));
			for (const view of switches) {
				if (!view.agent || (view.client === 'agy' ? listedAgyIds : listedIds).has(view.controllerId)) continue;
				const running = hcom.ok ? hcom.agents.find((candidate) => candidate.sessionId === view.controllerId && (view.client !== 'agy' || candidate.client === 'agy')) : undefined;
				agents.push({
					id: view.controllerId,
					name: view.agent.name,
					hcomName: view.hcomName || null,
					hcom: 'linked',
					noHooks: false,
					client: view.client,
					folder: view.agent.folder,
					herdr: {
						workspace: view.agent.workspace,
						workspaceLabel: view.agent.workspaceLabel,
						workspaceNumber: view.agent.workspaceNumber,
						tab: '',
						tabPlace: null,
						pane: view.pane ?? ''
					},
					status: running ? (HCOM_STATUS[running.status ?? ''] ?? 'unknown') : 'unknown',
					statusSource: 'hcom',
					controller: controllers.has(view.controllerId),
					inHerdr: false,
					switch: switchOf(view),
					asking: false
				});
			}
			// In Herdr's own order, so a new status never moves a row: by workspace as Herdr numbers
			// them, one it does not list last; within one by tab, then as Herdr lists the panes. One
			// listed only from its open switch comes last in its workspace.
			const last = Number.MAX_SAFE_INTEGER;
			const place = (agent: Agent) => agent.herdr.workspaceNumber ?? last;
			const order = new Map(agents.map((agent, index) => [agent, index]));
			agents.sort(
				(a, b) =>
					place(a) - place(b) ||
					a.herdr.workspace.localeCompare(b.herdr.workspace) ||
					Number(!a.inHerdr) - Number(!b.inHerdr) ||
					(a.herdr.tabPlace?.position ?? last) - (b.herdr.tabPlace?.position ?? last) ||
					order.get(a)! - order.get(b)! ||
					(a.id ?? '').localeCompare(b.id ?? '')
			);
			const herdrError = herdr.ok ? null : `${herdr.reason}，「Herdr」分頁${lastHerdr ? '沿用上次讀到的清單' : '暫時沒有清單'}`;
			return { agents, workspaces: lastWorkspaces, herdrError };
		}
	};
}

/** How long after an agent left Herdr's list it may leave again without that being news. */
const FLAP_MS = 60_000;
/** How long Herdr may list an agent's pane without a session, a few polls, before the agent counts as
 *  gone: its client was quit and another one started there. */
const LOST_MS = 6_000;

/** Tells whether agents left Herdr's list since the last update. One whose pane Herdr still lists, only
 *  without a session for a moment, has not left. */
export function createDepartures(now: () => number = Date.now): (agents: readonly Agent[], herdr: readonly HerdrAgent[]) => 'none' | 'left' | 'again' {
	const seen = new Map<string, string>();
	const leftAt = new Map<string, number>();
	/** Since when an agent's pane is listed without a session. */
	const lostAt = new Map<string, number>();
	return (agents, herdr) => {
		const here = new Map(agents.flatMap((agent) => (agent.inHerdr && agent.id ? [[agent.id, agent.herdr.pane] as const] : [])));
		const unknown = new Set(herdr.flatMap((agent) => (agent.sessionId === null ? [agent.pane] : [])));
		for (const [id, pane] of here) (seen.set(id, pane), lostAt.delete(id));
		for (const [id, at] of leftAt) if (now() - at >= FLAP_MS) leftAt.delete(id);
		let found: 'none' | 'left' | 'again' = 'none';
		for (const [id, pane] of seen) {
			if (here.has(id)) continue;
			if (unknown.has(pane)) {
				if (!lostAt.has(id)) lostAt.set(id, now());
				if (now() - lostAt.get(id)! < LOST_MS) continue;
			}
			seen.delete(id);
			lostAt.delete(id);
			if (!leftAt.has(id)) found = 'left';
			else if (found === 'none') found = 'again';
			leftAt.set(id, now());
		}
		return found;
	};
}
