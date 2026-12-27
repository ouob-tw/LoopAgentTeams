// Which content screen is open, kept in the address and the browser's history. The entries follow
// the screens' levels, not the order they were seen in: the list, then an agent's or a controller's
// page, then an item. So the board's "←" and the phone's own back go one level up, and a reload opens
// the same screen again.
import type { Agent, Controller, HerdrWorkspace, InboxItem, KnownAgent } from './types.ts';
import type { BoardAsk } from './board-asks.ts';
import { leftAgentOf, type ClosedAgent, type LeftAgent } from './closed-agents.ts';
import type { RecordedSession } from './run-sessions.ts';
import { DEMO_NAME } from './demo-share-link.ts';

/** What the address names: an inbox item, a controller, the new-controller form, an agent of the
 *  Herdr 分頁 or its 已關閉 section, or one an automation run recorded, by session ID, with the item its page has opened in place if
 *  any, the new-agent form of a Herdr workspace, a 自動化 task or its form, an automation red card
 *  (待辦), or the list. */
export type Place =
	| { kind: 'item'; key: string }
	| { kind: 'controller'; id: string }
	| { kind: 'launch' }
	| { kind: 'agent'; id: string; item?: string }
	| { kind: 'new-agent'; workspace: string }
	| { kind: 'automation'; id: string }
	| { kind: 'automation-edit'; id: string | null }
	| { kind: 'alert'; id: string }
	| { kind: 'demo'; name: string }
	| { kind: 'resident'; id: string }
	| null;

/** The screen shown for a place. An item is the copy it had when opened, so it stays up after it
 *  leaves the inbox; `missing` is a place that names nothing the board has any more. */
export type View =
	| { kind: 'item'; item: InboxItem }
	| { kind: 'controller'; id: string }
	| { kind: 'launch' }
	| { kind: 'agent'; id: string; item?: string }
	| { kind: 'new-agent'; workspace: string }
	| { kind: 'automation'; id: string }
	| { kind: 'automation-edit'; id: string | null }
	| { kind: 'alert'; id: string }
	| { kind: 'demo'; name: string }
	| { kind: 'resident'; id: string }
	| { kind: 'missing'; what: 'item' | 'controller' | 'agent' | 'workspace' }
	| null;

/** The edit form's address for a task not saved yet; task IDs are hex, so never this. */
const NEW_TASK = 'new';

export function placeIn(search: Pick<URLSearchParams, 'get' | 'has'>): Place {
	const key = search.get('item');
	const agent = search.get('agent');
	if (agent && key) return { kind: 'agent', id: agent, item: key };
	if (key) return { kind: 'item', key };
	const id = search.get('controller');
	if (id) return { kind: 'controller', id };
	if (search.has('launch')) return { kind: 'launch' };
	if (agent) return { kind: 'agent', id: agent };
	const workspace = search.get('new-agent');
	if (workspace) return { kind: 'new-agent', workspace };
	const edit = search.get('automation-edit');
	if (edit) return { kind: 'automation-edit', id: edit === NEW_TASK ? null : edit };
	const task = search.get('automation');
	if (task) return { kind: 'automation', id: task };
	const resident = search.get('resident');
	if (resident) return { kind: 'resident', id: resident };
	const alert = search.get('alert');
	if (alert) return { kind: 'alert', id: alert };
	// A demo page's 分享 button (`demo-share`, demo-share-link.ts) opens the same screen as `demo`;
	// a name that is no demo name is ignored, as the screen shows the name back.
	const demo = search.get('demo') ?? search.get('demo-share');
	if (demo && DEMO_NAME.test(demo)) return { kind: 'demo', name: demo };
	return null;
}

/** The middle column's list: the inbox, every agent Herdr lists, the 週期任務 (`automation`), the
 *  事件任務 (`events`, #765), the accounts' quotas or the host's resources. */
export type MiddleTab = 'inbox' | 'agents' | 'automation' | 'events' | 'residents' | 'quota' | 'resource' | 'demos';

/** The middle tab the address names; null when it names none. An agent, or a workspace's
 *  new-agent form, is on the Herdr tab and a red card on the inbox unless the address says otherwise. */
export function tabIn(search: Pick<URLSearchParams, 'get' | 'has'>): MiddleTab | null {
	const tab = search.get('tab');
	if (tab === 'agents' || tab === 'inbox' || tab === 'quota' || tab === 'automation' || tab === 'events' || tab === 'residents' || tab === 'resource' || tab === 'demos') return tab;
	if (search.has('agent') || search.has('new-agent')) return 'agents';
	// A red card opened from a push shows beside the 待辦 list it sits in.
	if (search.has('alert')) return 'inbox';
	if (search.has('resident')) return 'residents';
	if (search.has('automation') || search.has('automation-edit')) return 'automation';
	return placeIn(search)?.kind === 'demo' ? 'demos' : null;
}

/** The tab a place belongs to: an agent's to Herdr, a task's to 自動化, the rest to the inbox. */
const homeTab = (place: Place): MiddleTab =>
	place?.kind === 'agent' || place?.kind === 'new-agent' ? 'agents' : place?.kind === 'automation' || place?.kind === 'automation-edit' ? 'automation' : place?.kind === 'demo' ? 'demos' : place?.kind === 'resident' ? 'residents' : 'inbox';

/** The query that names a place, with the Herdr or 額度 tab when that one is shown (an agent's
 *  place says the Herdr tab already, and so says the inbox when that one is), so a reload draws the
 *  right list at once; empty for the list on the inbox. */
export function searchOf(place: Place, tab?: MiddleTab): string {
	const params = new URLSearchParams(
		place === null || place.kind === 'launch'
			? {}
			: place.kind === 'agent'
				? { agent: place.id, ...(place.item ? { item: place.item } : {}) }
				: place.kind === 'new-agent'
					? { 'new-agent': place.workspace }
					: place.kind === 'automation'
						? { automation: place.id }
						: place.kind === 'alert'
							? { alert: place.id }
							: place.kind === 'resident'
								? { resident: place.id }
								: place.kind === 'demo'
								? { demo: place.name }
								: place.kind === 'automation-edit'
									? { 'automation-edit': place.id ?? NEW_TASK }
									: place.kind === 'item'
										? { item: place.key }
										: { controller: place.id }
	);
	if (tab && tab !== homeTab(place)) params.set('tab', tab);
	const query = `${params}`;
	if (place?.kind === 'launch') return query ? `?launch&${query}` : '?launch';
	return query ? `?${query}` : '';
}

export function samePlace(a: Place, b: Place): boolean {
	return searchOf(a) === searchOf(b);
}

/** Where an agent's page gets what it shows, the first found in this order: Herdr lists it (as the
 *  controller it is, or as a plain agent), the 已關閉 section lists it, an automation run recorded
 *  it (#857, read-only), this page saw it in Herdr before it was closed (#869), or only its board
 *  asks are kept. */
export type AgentPage<Closed = ClosedAgent, Recorded = RecordedSession, Left = LeftAgent> =
	| { source: 'controller'; agent: KnownAgent; controller: Controller }
	| { source: 'live'; agent: KnownAgent }
	| { source: 'closed'; agent: Closed }
	| { source: 'recorded'; session: Recorded }
	| { source: 'left'; agent: Left }
	| { source: 'asks-only' };

/** What an agent's page can be found in. */
export interface AgentSources<Closed extends Pick<Agent, 'id'> = ClosedAgent, Recorded = RecordedSession, Left = LeftAgent> {
	agents?: readonly Agent[];
	/** The controllers an agent Herdr lists can be: such an agent's page is the controller's. */
	agentControllers?: readonly Controller[];
	/** The 已關閉 section's agents: their pages are the agent's too. */
	closed?: readonly Closed[];
	/** The board asks: an agent no longer listed still has a page while one of its asks is kept. */
	asks?: readonly Pick<BoardAsk, 'sessionId'>[];
	/** The conversation an automation run recorded for this session, if any (#857). */
	recorded?: (sessionId: string) => Recorded | null | undefined | false;
	/** The agent as this page last saw it in Herdr, if it did: one closed since keeps its page (#869). */
	left?: (sessionId: string) => Left | null | undefined | false;
	/** Whether the agent restarts to link to hcom: meanwhile the page it was last seen with is not shown. */
	relinking?: (sessionId: string) => boolean;
}

/** The agent page of a session: where it is found, with what it shows; null when it is found nowhere. */
export function agentPageOf<Closed extends Pick<Agent, 'id'>, Recorded, Left>(
	id: string,
	from: AgentSources<Closed, Recorded, Left>
): AgentPage<Closed, Recorded, Left> | null {
	const agent = from.agents?.find((candidate): candidate is KnownAgent => candidate.id === id);
	if (agent) {
		const controller = agent.controller && (agent.inHerdr || agent.pausedUnconfirmed)
			? from.agentControllers?.find((candidate) => candidate.id === id)
			: undefined;
		return controller ? { source: 'controller', agent, controller } : { source: 'live', agent };
	}
	const closed = from.closed?.find((candidate) => candidate.id === id);
	if (closed) return { source: 'closed', agent: closed };
	const session = from.recorded?.(id);
	if (session) return { source: 'recorded', session };
	const left = from.relinking?.(id) ? undefined : from.left?.(id);
	if (left) return { source: 'left', agent: left };
	return from.asks?.some((ask) => ask.sessionId === id) ? { source: 'asks-only' } : null;
}

/** The agent pages of one board page: what each shows, and the agents this page saw in Herdr, as it
 *  last saw them, so one closed while its page is open keeps its page and conversation, also before
 *  or without the 已關閉 section listing it (#869). The memory is this page's own: a reload starts
 *  empty. */
export class AgentPages {
	#seen = new Map<string, LeftAgent>();

	/** Note the agents Herdr lists now. */
	see(agents: readonly Agent[]): void {
		for (const candidate of agents) {
			const seen = leftAgentOf(candidate);
			if (!seen) continue;
			// One closing can still be in Herdr's list after hcom let go of it or its tab left Herdr's
			// tab list: the name and tab this page saw are kept.
			const before = this.#seen.get(seen.id);
			this.#seen.set(seen.id, before ? { ...seen, hcomName: seen.hcomName ?? before.hcomName, tab: seen.tab ?? before.tab } : seen);
		}
	}

	/** The agent as this page last saw it in Herdr; undefined when it never did. */
	left = (sessionId: string): LeftAgent | undefined => this.#seen.get(sessionId);

	/** The page of a session, with what this page saw of it. */
	pageOf(id: string, from: Omit<AgentSources, 'left'>): AgentPage | null {
		return agentPageOf(id, { ...from, left: this.left });
	}
}

/** The screen for a place: an item from the copies opened before on this page, then from the inbox
 *  and the loaded archive. */
export function viewOf(
	place: Place,
	from: {
		kept: ReadonlyMap<string, InboxItem>;
		items: readonly InboxItem[];
		controllers: readonly Controller[];
		workspaces?: readonly HerdrWorkspace[];
	} & Omit<AgentSources<Pick<Agent, 'id'>, boolean | RecordedSession, boolean | LeftAgent>, 'agentControllers' | 'relinking'>
): View {
	if (place === null || place.kind === 'launch' || place.kind === 'automation' || place.kind === 'automation-edit' || place.kind === 'alert' || place.kind === 'demo' || place.kind === 'resident') return place;
	if (place.kind === 'new-agent') {
		return from.workspaces?.some((workspace) => workspace.id === place.workspace) ? place : { kind: 'missing', what: 'workspace' };
	}
	if (place.kind === 'agent') {
		if (!agentPageOf(place.id, from)) return { kind: 'missing', what: 'agent' };
		// An item the board has not loaded: the agent's page alone.
		return place.item === undefined || from.kept.has(place.item) || from.items.some((candidate) => candidate.key === place.item) ? place : { kind: 'agent', id: place.id };
	}
	if (place.kind === 'controller') {
		if (from.controllers.some((controller) => controller.id === place.id)) return place;
		// A controller that left the roster (LAT deactivated) while its agent still exists: the same
		// session's agent page (#868, #869), but not one that only its asks keep.
		const page = agentPageOf(place.id, from);
		return page && page.source !== 'asks-only' ? { kind: 'agent', id: place.id } : { kind: 'missing', what: 'controller' };
	}
	const item = from.kept.get(place.key) ?? from.items.find((candidate) => candidate.key === place.key);
	return item ? { kind: 'item', item } : { kind: 'missing', what: 'item' };
}

/** Where the list was scrolled, kept in the list's own history entry beside SvelteKit's fields, so
 *  going back to the list finds the place after a reload too. Raw history state, because SvelteKit's
 *  page.state reaches the page only after the board's popstate has run. */
const LIST_SCROLL = 'boardListScroll';
export function withListScroll(state: unknown, scrollY: number): object {
	return { ...(state as object | null), [LIST_SCROLL]: Math.round(scrollY) };
}
export function listScrollIn(state: unknown): number | undefined {
	const saved = (state as Record<string, unknown> | null)?.[LIST_SCROLL];
	return typeof saved === 'number' ? saved : undefined;
}

/** An entry's depth, beside SvelteKit's fields for the same reason. It always matches the address;
 *  going back by an outdated depth could leave the board. */
const DEPTH = 'boardDepth';
export function withDepth(state: unknown, depth: number): object {
	return { ...(state as object | null), [DEPTH]: depth };
}
export function depthIn(state: unknown): number | undefined {
	const depth = (state as Record<string, unknown> | null)?.[DEPTH];
	return typeof depth === 'number' ? depth : undefined;
}

/** An entry shown only in place of the last screen, which could not be read (#797): kept in the
 *  entry, so loading it again does not take it for a screen the user chose. */
const STANDS_IN = 'boardStandsIn';
export function withStandsIn(state: unknown, standsIn: boolean): object {
	return { ...(state as object | null), [STANDS_IN]: standsIn };
}
export function standsInIn(state: unknown): boolean {
	return (state as Record<string, unknown> | null)?.[STANDS_IN] === true;
}

/** The browser's history as the board writes it. `depth` is how many of the board's own entries
 *  lie behind this one: 0 for the list, which is always the first. */
export interface Trail {
	push(place: Place, depth: number): void;
	replace(place: Place, depth: number): void;
	/** Go `depth` entries back, to the list. */
	rewind(depth: number): void;
}

/**
 * On loading the page. A reload keeps the entry's depth and the entries behind it. An address that
 * names a screen but has no depth was typed or opened from elsewhere: the list goes in behind it,
 * so going back reaches the list before leaving the board; an item in place on an agent's page gets
 * that page behind it too.
 */
export function arrive(place: Place, depth: number | undefined, trail: Trail): void {
	if (depth !== undefined) return;
	trail.replace(null, 0);
	if (place?.kind === 'agent' && place.item !== undefined) {
		trail.push({ kind: 'agent', id: place.id }, 1);
		trail.push(place, 2);
	} else if (place !== null) trail.push(place, 1);
}

/** An item's level: on its own screen, or in place on an agent's page. */
const isItem = (place: Place) => place?.kind === 'item' || (place?.kind === 'agent' && place.item !== undefined);

/** Open a screen from the one at `here`; `fromList` when it was picked in the list, whichever screen
 *  is open beside it. Opening the open screen again adds nothing to go back to, unless the list now
 *  picks the item a page opened: it then sits on the list like any other it picks. An item opened from
 *  a page goes on top of that page, and one opened from another item takes its entry, so back
 *  reaches that page or the list. Anything else sits right on the list: going back to the list first
 *  also drops the entries ahead, so going forward cannot bring an item of another page back on top. */
export function advance(next: Place, here: { place: Place; depth: number }, trail: Trail, fromList = false): void {
	if (samePlace(next, here.place) && !(fromList && here.depth > 1)) return;
	// A task's edit form opened from its page goes on top of it: going back returns to the page.
	if (next?.kind === 'automation-edit' && here.place?.kind === 'automation' && next.id === here.place.id) {
		trail.push(next, here.depth + 1);
		return;
	}
	if (isItem(next) && !fromList && here.place !== null) {
		if (isItem(here.place)) trail.replace(next, here.depth);
		else trail.push(next, here.depth + 1);
		return;
	}
	if (here.depth > 0) trail.rewind(here.depth);
	trail.push(next, 1);
}
