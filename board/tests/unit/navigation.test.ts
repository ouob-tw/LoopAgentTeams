// Which screen is open, through the address and the browser's history. No server and no browser:
// a small history stack plays the browser, whose back goes one entry back, leaving the board from
// its first one, and whose reload keeps every entry with its depth.
import { expect, test } from 'bun:test';
import {
	advance,
	agentPageOf,
	AgentPages,
	arrive,
	depthIn,
	listScrollIn,
	placeIn,
	samePlace,
	searchOf,
	tabIn,
	viewOf,
	withDepth,
	withListScroll,
	type Place,
	type Trail
} from '../../src/lib/board/navigation.ts';
import type { Agent, Controller, InboxItem, KnownAgent } from '../../src/lib/board/types.ts';
import type { ClosedAgent } from '../../src/lib/board/closed-agents.ts';
import type { RecordedSession } from '../../src/lib/board/run-sessions.ts';

class BrowserHistory implements Trail {
	entries: { search: string; depth?: number }[];
	index = 0;
	left = false;
	constructor(search = '') {
		this.entries = [{ search }];
	}
	get place(): Place {
		return placeIn(new URLSearchParams(this.entries[this.index].search));
	}
	get depth(): number | undefined {
		return this.entries[this.index].depth;
	}
	push(place: Place, depth: number) {
		this.entries.splice(this.index + 1, Infinity, { search: searchOf(place), depth });
		this.index++;
	}
	replace(place: Place, depth: number) {
		this.entries[this.index] = { search: searchOf(place), depth };
	}
	rewind(depth: number) {
		this.index -= depth;
	}
	/** The phone's back, or the board's "←" when there is an entry of the board's behind. */
	back() {
		if (this.index === 0) this.left = true;
		else this.index--;
	}
}

/** The board on a page: what it shows, from the history's current entry. */
function boardOn(history: BrowserHistory) {
	arrive(history.place, history.depth, history);
	return {
		open: (next: Place, fromList = false) => advance(next, { place: history.place, depth: history.depth ?? 0 }, history, fromList),
		/** The board's "←", which the page shows on every screen but the list. */
		back: () => {
			expect(history.place).not.toBeNull();
			history.back();
		}
	};
}

const QUESTION: Place = { kind: 'item', key: 'question:sess-1:Q-1' };
const REPORT: Place = { kind: 'item', key: 'report:sess-1:42' };
const CONTROLLER: Place = { kind: 'controller', id: 'sess-1' };

test('every place survives the address, keys with any characters included', () => {
	const places: Place[] = [
		null,
		{ kind: 'launch' },
		{ kind: 'controller', id: 'a b/c?d&e=f#g' },
		{ kind: 'item', key: 'report:專案 一:7&x=1' }
	];
	for (const place of places) {
		const search = searchOf(place);
		expect(placeIn(new URLSearchParams(search))).toEqual(place);
		expect(samePlace(placeIn(new URLSearchParams(search)), place)).toBe(true);
	}
	expect(searchOf(null)).toBe('');
	expect(samePlace(QUESTION, REPORT)).toBe(false);
	expect(samePlace(CONTROLLER, null)).toBe(false);
});

test('the Herdr tab rides along in every address but an agent\'s, which names it already, and an agent\'s says the inbox', () => {
	const places: Place[] = [null, { kind: 'launch' }, CONTROLLER, REPORT];
	for (const place of places) {
		const search = searchOf(place, 'agents');
		const params = new URLSearchParams(search);
		expect(tabIn(params)).toBe('agents');
		expect(placeIn(params)).toEqual(place);
		// The tab is no part of which screen it is.
		expect(samePlace(placeIn(params), place)).toBe(true);
	}
	expect(searchOf(null, 'agents')).toBe('?tab=agents');
	expect(searchOf({ kind: 'launch' }, 'agents')).toBe('?launch&tab=agents');
	expect(searchOf({ kind: 'agent', id: 's-1' }, 'agents')).toBe('?agent=s-1');
	expect(tabIn(new URLSearchParams('?agent=s-1'))).toBe('agents');
	// An agent's page with the inbox beside it says so, or a reload would switch the list.
	expect(searchOf({ kind: 'agent', id: 's-1' }, 'inbox')).toBe('?agent=s-1&tab=inbox');
	expect(tabIn(new URLSearchParams('?agent=s-1&tab=inbox'))).toBe('inbox');
	// The inbox is the default: not written, and an address without a tab names none.
	expect(searchOf(CONTROLLER, 'inbox')).toBe(searchOf(CONTROLLER));
	expect(tabIn(new URLSearchParams(searchOf(CONTROLLER)))).toBeNull();
	expect(tabIn(new URLSearchParams('?tab=inbox'))).toBe('inbox');
	expect(tabIn(new URLSearchParams('?tab=other'))).toBeNull();
});

test('the 額度 and 資源 tabs ride along in every address, an agent\'s too', () => {
	const places: Place[] = [null, { kind: 'launch' }, CONTROLLER, REPORT, { kind: 'agent', id: 's-1' }, { kind: 'new-agent', workspace: 'wA' }];
	for (const tab of ['quota', 'resource'] as const) {
		for (const place of places) {
			const params = new URLSearchParams(searchOf(place, tab));
			expect(tabIn(params)).toBe(tab);
			expect(samePlace(placeIn(params), place)).toBe(true);
		}
	}
	expect(searchOf(null, 'quota')).toBe('?tab=quota');
	expect(searchOf({ kind: 'agent', id: 's-1' }, 'quota')).toBe('?agent=s-1&tab=quota');
});

test('from an item, a controller goes back to the list, then back leaves the board', () => {
	const history = new BrowserHistory();
	const screen = boardOn(history);
	screen.open(QUESTION);
	screen.open(CONTROLLER);

	screen.back();
	expect(history.place).toBeNull();
	expect(history.left).toBe(false);
	history.back();
	expect(history.left).toBe(true);
});

test("a controller's report goes back to the controller, the same by the phone's back", () => {
	const history = new BrowserHistory();
	const screen = boardOn(history);
	screen.open(CONTROLLER);
	screen.open(REPORT);
	history.back();
	expect(history.place).toEqual(CONTROLLER);
	history.back();
	expect(history.place).toBeNull();
	expect(history.left).toBe(false);
});

test('opening the open screen again adds nothing to go back to', () => {
	const history = new BrowserHistory();
	const screen = boardOn(history);
	screen.open(REPORT);
	screen.open(REPORT);
	screen.back();
	expect(history.place).toBeNull();
});

test('the new-agent and new-controller forms sit on the list, and what they open goes back to the list', () => {
	for (const form of [{ kind: 'launch' }, { kind: 'new-agent', workspace: 'wA' }] as Place[]) {
		const history = new BrowserHistory();
		const screen = boardOn(history);
		screen.open(CONTROLLER);
		screen.open(form);
		expect(history.depth).toBe(1);
		screen.open(CONTROLLER);
		screen.back();
		expect(history.place).toBeNull();
	}
});

test('a reload keeps the screen and the way back', () => {
	const history = new BrowserHistory();
	const screen = boardOn(history);
	screen.open(CONTROLLER);
	screen.open(QUESTION);

	// The browser keeps the entries; the page starts again on the last one.
	const reloaded = boardOn(history);
	expect(history.place).toEqual(QUESTION);
	expect(history.entries).toHaveLength(3);
	reloaded.back();
	expect(history.place).toEqual(CONTROLLER);
	history.back();
	expect(history.place).toBeNull();
	expect(history.left).toBe(false);
});

test('an address opened from elsewhere gets the list behind it', () => {
	const history = new BrowserHistory(searchOf(REPORT));
	const screen = boardOn(history);
	expect(history.place).toEqual(REPORT);
	screen.back();
	expect(history.place).toBeNull();
	expect(history.left).toBe(false);
	history.back();
	expect(history.left).toBe(true);
});

test('a plain address is the list, and a reload of the list adds nothing', () => {
	const history = new BrowserHistory();
	boardOn(history);
	boardOn(history);
	expect(history.entries).toEqual([{ search: '', depth: 0 }]);
});

test('a screen comes back from the copy opened on this page, then the inbox, else it is missing', () => {
	const question = { key: 'question:sess-1:Q-1', kind: 'question', title: 'kept' } as InboxItem;
	const listed = { ...question, title: 'listed' } as InboxItem;
	const controllers = [{ id: 'sess-1' } as Controller];

	// Answered and gone from the inbox: going back shows it as it was when opened.
	expect(viewOf(QUESTION, { kept: new Map([[question.key, question]]), items: [], controllers })).toEqual({
		kind: 'item',
		item: question
	});
	// After a reload nothing is kept.
	expect(viewOf(QUESTION, { kept: new Map(), items: [listed], controllers })).toEqual({ kind: 'item', item: listed });
	expect(viewOf(QUESTION, { kept: new Map(), items: [], controllers })).toEqual({ kind: 'missing', what: 'item' });
	expect(viewOf(CONTROLLER, { kept: new Map(), items: [], controllers })).toEqual(CONTROLLER);
	expect(viewOf(CONTROLLER, { kept: new Map(), items: [], controllers: [] })).toEqual({
		kind: 'missing',
		what: 'controller'
	});
	// A controller that left the roster falls back to the same session's agent page: live, 已關閉, recorded (#868).
	const gone = { kept: new Map(), items: [], controllers: [] };
	const agentPage = { kind: 'agent', id: 'sess-1' } as const;
	expect(viewOf(CONTROLLER, { ...gone, agents: [{ id: 'sess-1' } as Agent] })).toEqual(agentPage);
	expect(viewOf(CONTROLLER, { ...gone, agents: [], closed: [{ id: 'sess-1' }] })).toEqual(agentPage);
	expect(viewOf(CONTROLLER, { ...gone, recorded: (id) => id === 'sess-1' })).toEqual(agentPage);
	// All three at once: still the one agent view; which page it renders is the agent page's own order (live, closed, recorded).
	expect(viewOf(CONTROLLER, { ...gone, agents: [{ id: 'sess-1' } as Agent], closed: [{ id: 'sess-1' }], recorded: () => true })).toEqual(agentPage);
	expect(viewOf(CONTROLLER, { ...gone, agents: [{ id: 'other' } as Agent], closed: [], recorded: () => false })).toEqual({ kind: 'missing', what: 'controller' });
	// Then one this page saw in Herdr before it was closed (#869): a controller page, and an agent page.
	expect(viewOf(CONTROLLER, { ...gone, recorded: () => false, left: (id) => id === 'sess-1' })).toEqual(agentPage);
	expect(viewOf(agentPage, { ...gone, agents: [], closed: [], left: (id) => id === 'sess-1' })).toEqual(agentPage);
	expect(viewOf(agentPage, { ...gone, agents: [], closed: [], left: () => false })).toEqual({ kind: 'missing', what: 'agent' });
	expect(viewOf({ kind: 'launch' }, { kept: new Map(), items: [], controllers: [] })).toEqual({ kind: 'launch' });
	expect(viewOf(null, { kept: new Map(), items: [], controllers: [] })).toBeNull();
});

test('an agent of the 所有 Agent tab is named by its session ID, and missing once Herdr no longer lists it', () => {
	const place = placeIn(new URLSearchParams('?agent=s%2F1'));
	expect(place).toEqual({ kind: 'agent', id: 's/1' });
	expect(searchOf(place)).toBe('?agent=s%2F1');
	expect(samePlace(place, { kind: 'agent', id: 's/1' })).toBe(true);
	expect(samePlace(place, { kind: 'controller', id: 's/1' })).toBe(false);
	const agents = [{ id: 's/1' } as Agent];
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], agents })).toEqual({ kind: 'agent', id: 's/1' });
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], agents: [] })).toEqual({ kind: 'missing', what: 'agent' });
});

test('a closed agent of the 已關閉 section has the same place, until it is listed nowhere', () => {
	const place = placeIn(new URLSearchParams('?agent=s-closed'));
	expect(tabIn(new URLSearchParams(searchOf(place)))).toBe('agents');
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], agents: [], closed: [{ id: 's-closed' }] })).toEqual({ kind: 'agent', id: 's-closed' });
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], agents: [], closed: [{ id: 's-other' }] })).toEqual({ kind: 'missing', what: 'agent' });
});

test('an agent listed nowhere keeps its page while the board keeps one of its asks', () => {
	const place = placeIn(new URLSearchParams('?agent=s-gone'));
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], agents: [], asks: [{ sessionId: 's-gone' }] })).toEqual({ kind: 'agent', id: 's-gone' });
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], agents: [], asks: [{ sessionId: 's-other' }] })).toEqual({ kind: 'missing', what: 'agent' });
});

test('an agent listed nowhere has its page while an automation run recorded its conversation (#857)', () => {
	const place = placeIn(new URLSearchParams('?agent=s-run'));
	const recorded = (id: string) => id === 's-run';
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], agents: [], closed: [], recorded })).toEqual({ kind: 'agent', id: 's-run' });
	expect(viewOf(placeIn(new URLSearchParams('?agent=s-other')), { kept: new Map(), items: [], controllers: [], agents: [], closed: [], recorded })).toEqual({ kind: 'missing', what: 'agent' });
});

test('a workspace\'s new-agent form is named by the workspace, on the Herdr tab, and missing once Herdr no longer lists it', () => {
	const place = placeIn(new URLSearchParams('?new-agent=wA%3A1'));
	expect(place).toEqual({ kind: 'new-agent', workspace: 'wA:1' });
	expect(searchOf(place)).toBe('?new-agent=wA%3A1');
	expect(searchOf(place, 'agents')).toBe('?new-agent=wA%3A1');
	expect(tabIn(new URLSearchParams(searchOf(place)))).toBe('agents');
	expect(searchOf(place, 'inbox')).toBe('?new-agent=wA%3A1&tab=inbox');
	expect(samePlace(place, { kind: 'new-agent', workspace: 'wB' })).toBe(false);
	const workspaces = [{ id: 'wA:1', label: 'Alpha', number: 1 }];
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], workspaces })).toEqual({ kind: 'new-agent', workspace: 'wA:1' });
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], workspaces: [] })).toEqual({ kind: 'missing', what: 'workspace' });
});

test("the list's scroll goes into its history entry beside the fields already there", () => {
	const kit = { 'sveltekit:history': { historyIndex: 3 } };
	const state = withListScroll(kit, 1427.6);
	expect(state).toMatchObject(kit);
	expect(listScrollIn(state)).toBe(1428);
	expect(listScrollIn(withListScroll(null, 0))).toBe(0);
	// An entry the board never scrolled from, and one of another page.
	expect(listScrollIn(kit)).toBeUndefined();
	expect(listScrollIn(null)).toBeUndefined();
	expect(listScrollIn({ boardListScroll: 'far' })).toBeUndefined();
});

test("an entry's depth goes into its history state beside the fields already there", () => {
	const kit = { 'sveltekit:history': { historyIndex: 3 } };
	const state = withDepth(kit, 2);
	expect(state).toMatchObject(kit);
	expect(depthIn(state)).toBe(2);
	expect(depthIn(withListScroll(state, 40))).toBe(2);
	expect(depthIn(kit)).toBeUndefined();
	expect(depthIn(null)).toBeUndefined();
});

const A: Place = { kind: 'agent', id: 's-a' };
const B: Place = { kind: 'agent', id: 's-b' };

test('from a page, an agent or a controller goes back to the list, however many were seen on the way', () => {
	const history = new BrowserHistory();
	const screen = boardOn(history);
	screen.open(A);
	screen.open(CONTROLLER);
	screen.open(B);
	expect(history.entries.map((entry) => [entry.search, entry.depth])).toEqual([
		['', 0],
		[searchOf(B), 1]
	]);
	screen.back();
	expect(history.place).toBeNull();

	// A reload keeps it, and an address typed in sits on the list the same way.
	const typed = new BrowserHistory(searchOf(A));
	const board = boardOn(typed);
	board.open(B);
	const reloaded = boardOn(typed);
	expect(typed.entries.map((entry) => [entry.search, entry.depth])).toEqual([
		['', 0],
		[searchOf(B), 1]
	]);
	reloaded.back();
	expect(typed.place).toBeNull();
});

test("an item of a page goes back to the page, then the list; another page from the item goes straight to the list", () => {
	for (const page of [A, CONTROLLER]) {
		const history = new BrowserHistory();
		const screen = boardOn(history);
		screen.open(page);
		screen.open(REPORT);
		screen.back();
		expect(history.place).toEqual(page);
		screen.back();
		expect(history.place).toBeNull();

		// Back on the item; its own page and any other go to the list alike.
		for (const next of [page, B]) {
			screen.open(page);
			screen.open(REPORT);
			screen.open(next);
			expect(history.depth).toBe(1);
			screen.back();
			expect(history.place).toBeNull();
		}
	}
});

test('an item opened from another item takes its entry, so back reaches what the first came from', () => {
	for (const from of [null, CONTROLLER]) {
		const history = new BrowserHistory();
		const screen = boardOn(history);
		if (from) screen.open(from);
		screen.open(QUESTION);
		screen.open(REPORT);
		screen.back();
		expect(history.place).toEqual(from);
	}
});

test('an item picked in the list sits on the list, whichever screen is open beside it', () => {
	for (const from of [A, CONTROLLER, QUESTION]) {
		const history = new BrowserHistory();
		const screen = boardOn(history);
		screen.open(from);
		screen.open(REPORT, true);
		expect(history.depth).toBe(1);
		screen.back();
		expect(history.place).toBeNull();
	}
	// On top of a page's item too, the very item open included.
	for (const picked of [REPORT, QUESTION]) {
		const history = new BrowserHistory();
		const screen = boardOn(history);
		screen.open(CONTROLLER);
		screen.open(QUESTION);
		screen.open(picked, true);
		expect(history.place).toEqual(picked);
		screen.back();
		expect(history.place).toBeNull();
	}
});

test("an item in place on an agent's page goes back to the page, then the list, and survives the address", () => {
	const inPlace: Place = { kind: 'agent', id: 's-a', item: 'report:s:1' };
	const search = searchOf(inPlace);
	expect(placeIn(new URLSearchParams(search))).toEqual(inPlace);
	expect(tabIn(new URLSearchParams(search))).toBe('agents');
	expect(samePlace(inPlace, A)).toBe(false);

	const history = new BrowserHistory();
	const screen = boardOn(history);
	screen.open(A);
	screen.open(inPlace);
	expect(history.depth).toBe(2);
	// Another one takes its entry; another page goes to the list.
	screen.open({ kind: 'agent', id: 's-a', item: 'report:s:2' });
	expect(history.depth).toBe(2);
	const reloaded = boardOn(history);
	reloaded.back();
	expect(history.place).toEqual(A);
	reloaded.back();
	expect(history.place).toBeNull();

	screen.open(A);
	screen.open(inPlace);
	screen.open(B);
	expect(history.depth).toBe(1);
	screen.back();
	expect(history.place).toBeNull();
});

test("an address of an item in place on an agent's page opened from elsewhere goes back to the page, then the list", () => {
	const inPlace: Place = { kind: 'agent', id: 's-a', item: 'report:s:1' };
	const history = new BrowserHistory(searchOf(inPlace));
	const screen = boardOn(history);
	expect(history.place).toEqual(inPlace);
	screen.back();
	expect(history.place).toEqual(A);
	screen.back();
	expect(history.place).toBeNull();
	expect(history.left).toBe(false);
});

test('an item in place the board no longer has shows the agent page alone', () => {
	const place: Place = { kind: 'agent', id: 's-a', item: 'report:s:1' };
	const agents = [{ id: 's-a' } as Agent];
	const item = { key: 'report:s:1' } as InboxItem;
	expect(viewOf(place, { kept: new Map(), items: [item], controllers: [], agents })).toEqual(place);
	expect(viewOf(place, { kept: new Map([[item.key, item]]), items: [], controllers: [], agents })).toEqual(place);
	expect(viewOf(place, { kept: new Map(), items: [], controllers: [], agents })).toEqual(A);
});

test('an entry left ahead cannot put an old screen back on top', () => {
	const history = new BrowserHistory();
	const screen = boardOn(history);
	screen.open(A);
	screen.open(REPORT);
	screen.back();
	expect(history.place).toEqual(A);
	// The report of A is still ahead here; another page drops it.
	screen.open(B);
	expect(history.entries.map((entry) => entry.search)).toEqual(['', searchOf(B)]);
});

test('a task of the 自動化 tab and its edit form survive the address, on that tab; a new task\'s form too', () => {
	const places: Place[] = [{ kind: 'automation', id: 'a1b2c3' }, { kind: 'automation-edit', id: 'a1b2c3' }, { kind: 'automation-edit', id: null }];
	for (const place of places) {
		const search = new URLSearchParams(searchOf(place, 'automation'));
		expect(placeIn(search)).toEqual(place);
		expect(tabIn(search)).toBe('automation');
		expect(search.has('tab')).toBe(false);
	}
	expect(searchOf(null, 'automation')).toBe('?tab=automation');
	expect(tabIn(new URLSearchParams('?tab=automation'))).toBe('automation');
});

test("a task's edit form goes back to the task's page, then the list; a saved task's page sits on the list", () => {
	const TASK: Place = { kind: 'automation', id: 'a1b2c3' };
	const history = new BrowserHistory();
	const screen = boardOn(history);
	screen.open(TASK, true);
	screen.open({ kind: 'automation-edit', id: 'a1b2c3' });
	expect(history.depth).toBe(2);
	screen.back();
	expect(history.place).toEqual(TASK);
	screen.back();
	expect(history.place).toBeNull();

	// Saving opens the task's page in place of the form, right on the list.
	screen.open({ kind: 'automation-edit', id: null }, true);
	screen.open(TASK);
	expect(history.depth).toBe(1);
	screen.back();
	expect(history.place).toBeNull();
});

test('the 事件任務 tab (#765) rides along beside a task, so a reload keeps the event list', () => {
	expect(searchOf({ kind: 'automation', id: 't1' }, 'events')).toBe('?automation=t1&tab=events');
	expect(tabIn(new URLSearchParams('?automation=t1&tab=events'))).toBe('events');
	expect(searchOf(null, 'events')).toBe('?tab=events');
	// 週期任務 is a task's own tab: not written.
	expect(searchOf({ kind: 'automation', id: 't1' }, 'automation')).toBe('?automation=t1');
});

// Which agent page is shown (#914): one order for every source, and the memory of agents this page saw.
const herdrAgent = (id: string, fields: Partial<Agent> = {}) =>
	({ id, name: `tab ${id}`, hcomName: null, client: 'claude', folder: '/p', controller: false, inHerdr: true, herdr: { workspace: 'w1', workspaceLabel: 'ws', tabPlace: { label: 'tab' } }, ...fields }) as unknown as KnownAgent;
const closedOne = (id: string) => ({ id, hcomName: 'closed-name', eventWait: null }) as unknown as ClosedAgent;
const run = (sessionId: string) => ({ sessionId }) as unknown as RecordedSession;

test('an agent page comes from Herdr, then 已關閉, then a recorded run, then this page, then asks only', () => {
	const id = 's-1';
	const live = herdrAgent(id);
	const controllerAgent = herdrAgent(id, { controller: true });
	const controller = { id } as Controller;
	const every = { agents: [live], closed: [closedOne(id)], recorded: () => run(id), left: () => ({ id, name: 'seen' }), asks: [{ sessionId: id }] };
	expect(agentPageOf(id, every)).toEqual({ source: 'live', agent: live });
	expect(agentPageOf(id, { ...every, agents: [controllerAgent], agentControllers: [controller] })).toEqual({ source: 'controller', agent: controllerAgent, controller });
	// A controller Herdr no longer runs, or one off every controller list, is a plain agent's page.
	expect(agentPageOf(id, { ...every, agents: [herdrAgent(id, { controller: true, inHerdr: false })], agentControllers: [controller] })?.source).toBe('live');
	expect(agentPageOf(id, { ...every, agents: [controllerAgent], agentControllers: [] })?.source).toBe('live');
	expect(agentPageOf(id, { ...every, agents: [] })).toEqual({ source: 'closed', agent: closedOne(id) });
	expect(agentPageOf(id, { ...every, agents: [], closed: [] })).toEqual({ source: 'recorded', session: run(id) });
	expect(agentPageOf(id, { ...every, agents: [], closed: [], recorded: () => null })).toEqual({ source: 'left', agent: { id, name: 'seen' } });
	expect(agentPageOf(id, { agents: [], closed: [], asks: [{ sessionId: id }] })).toEqual({ source: 'asks-only' });
	expect(agentPageOf(id, { agents: [herdrAgent('other')], closed: [closedOne('other')], asks: [{ sessionId: 'other' }] })).toBeNull();
});

test('while an agent restarts to link to hcom, the page it was last seen with is not shown', () => {
	const pages = new AgentPages();
	pages.see([herdrAgent('s-r')]);
	const gone = { agents: [], closed: [] };
	expect(pages.pageOf('s-r', gone)?.source).toBe('left');
	expect(pages.pageOf('s-r', { ...gone, relinking: (id) => id === 's-r' })).toBeNull();
	expect(pages.pageOf('s-r', { ...gone, relinking: () => true, asks: [{ sessionId: 's-r' }] })).toEqual({ source: 'asks-only' });
	// Back in Herdr after the restart: the agent's page again.
	const back = herdrAgent('s-r');
	expect(pages.pageOf('s-r', { agents: [back], relinking: () => true })).toEqual({ source: 'live', agent: back });
	// The address still names a page meanwhile: viewOf counts what this page saw (#869).
	expect(viewOf({ kind: 'agent', id: 's-r' }, { kept: new Map(), items: [], controllers: [], agents: [], left: pages.left })).toEqual({ kind: 'agent', id: 's-r' });
});

test('an agent this page saw in Herdr keeps its page once closed, as last seen, and only on this page (#869)', () => {
	const pages = new AgentPages();
	expect(pages.pageOf('s-1', { agents: [] })).toBeNull();
	pages.see([herdrAgent('s-1', { name: 'first', hcomName: 'luna' }), herdrAgent('s-off', { inHerdr: false }), herdrAgent('')]);
	pages.see([herdrAgent('s-1', { name: 'later', hcomName: 'luna' })]);
	// Gone from Herdr, before the 已關閉 section lists it: the page keeps what it last saw.
	expect(pages.pageOf('s-1', { agents: [], closed: [] })).toEqual({
		source: 'left',
		agent: { id: 's-1', name: 'later', hcomName: 'luna', client: 'claude', folder: '/p', controller: false, tab: 'tab', workspace: 'w1', workspaceLabel: 'ws', left: true }
	});
	// Once the section lists it, the section's entry is shown.
	expect(pages.pageOf('s-1', { agents: [], closed: [closedOne('s-1')] })?.source).toBe('closed');
	// One Herdr listed but not running, or without a session ID, is not remembered.
	expect(pages.pageOf('s-off', { agents: [] })).toBeNull();
	expect(pages.left('s-off')).toBeUndefined();
	expect(pages.left('')).toBeUndefined();
	// Another page (a reload) starts with nothing seen.
	expect(new AgentPages().pageOf('s-1', { agents: [], closed: [] })).toBeNull();
});

test('an agent hcom lets go of, or whose tab Herdr stops listing, just before it leaves Herdr keeps the name and tab this page saw', () => {
	const pages = new AgentPages();
	pages.see([herdrAgent('s-1', { hcomName: 'luna' })]);
	// Closing: hcom no longer lists it and its tab is gone from Herdr's tab list, while Herdr still lists the agent.
	pages.see([herdrAgent('s-1', { hcomName: null, herdr: { workspace: 'w1', workspaceLabel: 'ws', tabPlace: null } } as unknown as Partial<Agent>)]);
	expect(pages.left('s-1')).toMatchObject({ hcomName: 'luna', tab: 'tab', left: true });
	// A name or tab it has now is the one kept.
	pages.see([herdrAgent('s-1', { hcomName: 'nova', herdr: { workspace: 'w1', workspaceLabel: 'ws', tabPlace: { label: 'new tab' } } } as unknown as Partial<Agent>)]);
	expect(pages.left('s-1')).toMatchObject({ hcomName: 'nova', tab: 'new tab' });
});

test('a controller page off the roster turns into the page its agent is found on, not one only asks keep (#868)', () => {
	const pages = new AgentPages();
	const controller = { kind: 'controller', id: 's-c' } as const;
	const gone = { kept: new Map(), items: [], controllers: [] };
	expect(viewOf(controller, { ...gone, asks: [{ sessionId: 's-c' }] })).toEqual({ kind: 'missing', what: 'controller' });
	pages.see([herdrAgent('s-c', { controller: true })]);
	expect(viewOf(controller, { ...gone, agents: [], asks: [{ sessionId: 's-c' }], left: pages.left })).toEqual({ kind: 'agent', id: 's-c' });
	expect(pages.pageOf('s-c', { agents: [], asks: [{ sessionId: 's-c' }] })?.source).toBe('left');
});

test('the 示意頁 tab and a demo are in the address; the 分享 button\'s link opens the same screen', () => {
	const demo: Place = { kind: 'demo', name: 'my-demo.v2' };
	expect(searchOf(demo)).toBe('?demo=my-demo.v2');
	expect(searchOf(null, 'demos')).toBe('?tab=demos');
	for (const query of ['?demo=my-demo.v2', '?demo-share=my-demo.v2']) {
		const params = new URLSearchParams(query);
		expect(samePlace(placeIn(params), demo)).toBe(true);
		expect(tabIn(params)).toBe('demos');
	}
	expect(tabIn(new URLSearchParams('?tab=demos'))).toBe('demos');
	// A demo opened beside another tab says that tab.
	expect(searchOf(demo, 'inbox')).toBe('?demo=my-demo.v2&tab=inbox');
	// A name no demo has is no place and no tab: it is never shown back.
	for (const bad of ['?demo=<b>x</b>', '?demo-share=../etc', '?demo=A_B', `?demo-share=${'a'.repeat(65)}`]) {
		const params = new URLSearchParams(bad);
		expect(placeIn(params)).toBeNull();
		expect(tabIn(params)).toBeNull();
	}
	expect(viewOf(demo, { kept: new Map(), items: [], controllers: [] })).toEqual(demo);
});
