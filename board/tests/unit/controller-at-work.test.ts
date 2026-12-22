// A delivered controller (LAT deactivated, still on the roster) shows 進行中 while it works, while an
// agent it sent out works, or right after the board sent to it, and 已交付 again after (#1017).
import { expect, test } from 'bun:test';
import { EMPTY_CLOSED } from '../../src/lib/board/closed-agents.ts';
import { needsWake, takesAnswers, type Agent, type AgentStatus, type HelperController } from '../../src/lib/board/types.ts';
import type { HcomAgent, HcomLaunch, HcomStop } from '../../src/lib/server/hcom.ts';
import { awaitsRecord } from '../../src/lib/server/launched-by.ts';
import { buildSnapshot, type Sources } from '../../src/lib/server/model.ts';
import { question } from '../harness.ts';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const at = (minutes: number) => NOW + minutes * 60_000;

const bound = (id: string, name: string, session_status = 'inactive'): HelperController => ({
	hcom_name: name, client: 'claude', session_id: id, workspace: `/w/${id}`, questions_path: '', session_status,
	herdr_workspace: 'w', herdr_tab: 't', herdr_pane: 'p', notification_pending: false, error: null, questions: []
});
/** An agent as Herdr's list has it. */
const listed = (id: string | null, status: AgentStatus, overrides: Partial<Agent> = {}): Agent => ({
	id, name: id ?? 'x', hcomName: id, hcom: 'linked', noHooks: false, client: 'claude', folder: '/w',
	herdr: { workspace: 'w', workspaceLabel: null, workspaceNumber: null, tab: 't', tabPlace: null, pane: 'p' },
	status, statusSource: 'hcom', controller: false, inHerdr: true, switch: null, asking: false, ...overrides
});
/** One as hcom's list has it, started this many minutes from now. */
const linked = (sessionId: string, name: string, status = 'listening', started = -60): HcomAgent => ({ name, sessionId, pane: null, status, createdAt: at(started) });
const launch = (by: string, name: string, minutes: number): HcomLaunch => ({ id: minutes + 10_000, by, names: [name], time: at(minutes) });
const stop = (sessionId: string, name: string, from: number, to: number): HcomStop => ({
	id: to + 20_000, name, by: 'cli', reason: '', time: at(to), sessionId, client: 'claude', folder: null, createdAt: at(from)
});

const LEAD = linked('s-lead', 'lead', 'listening', -120);
const WORKER = linked('s-worker', 'lead-r1-worker', 'active', -30);
const LAUNCHED = launch('lead', 'worker', -30);

function status(changes: Partial<Sources>, id = 's-lead') {
	const sources: Sources = {
		active: [bound('s-lead', 'lead')], helperError: null, reportFiles: [], duties: new Map(), reportsError: null,
		running: new Set(['s-lead', 's-worker']), paused: new Set(), hcomError: null, agents: [listed('s-lead', 'idle')], herdrError: null,
		workspaces: [], pruneError: null, answered: [], answeredError: null, ledgers: new Map(), ledgersError: null,
		unattended: new Map(), unattendedError: null, closed: EMPTY_CLOSED, hcomAgents: [LEAD], launches: [], stops: [], ...changes
	};
	return buildSnapshot(sources, { read: {}, archived: {} }, NOW).controllers.find((controller) => controller.id === id);
}

test('a delivered controller at work is 進行中, and 已交付 again once it stops; it can still be sent to, and its questions stay unanswerable', () => {
	const working = status({ agents: [listed('s-lead', 'working')] })!;
	expect(working).toMatchObject({ status: 'working', session_status: 'inactive' });
	expect(needsWake(working)).toBe(false);
	expect(takesAnswers(working)).toBe(false);
	for (const idle of ['idle', 'done', 'blocked', 'unknown'] as const) expect(status({ agents: [listed('s-lead', idle)] })?.status).toBe('delivered');
});

test('between its turns it stays 進行中 while an agent it launched works; one alive but idle does not count', () => {
	const from = (state: AgentStatus) => status({ agents: [listed('s-lead', 'idle'), listed('s-worker', state)], hcomAgents: [LEAD, WORKER], launches: [LAUNCHED] })?.status;
	expect(from('working')).toBe('working');
	for (const idle of ['idle', 'done', 'blocked', 'unknown'] as const) expect(from(idle)).toBe('delivered');
});

test('an agent the user or another controller launched does not count, nor one with no launch record', () => {
	const from = (launches: HcomLaunch[]) => status({ agents: [listed('s-lead', 'idle'), listed('s-worker', 'working')], hcomAgents: [LEAD, WORKER], launches })?.status;
	expect(from([launch('user', 'worker', -30)])).toBe('delivered');
	expect(from([launch('other', 'worker', -30)])).toBe('delivered');
	expect(from([])).toBe('delivered');
});

test('an agent launched by its agent counts, also after that one was closed', () => {
	const helper = linked('s-helper', 'helper', 'active', -10);
	const launches = [LAUNCHED, launch('worker', 'helper', -10)];
	const agents = [listed('s-lead', 'idle'), listed('s-helper', 'working')];
	expect(status({ agents, hcomAgents: [LEAD, { ...WORKER, status: 'listening' }, helper], launches })?.status).toBe('working');
	expect(status({ agents, hcomAgents: [LEAD, helper], launches, stops: [stop('s-worker', 'lead-r1-worker', -30, -5)] })?.status).toBe('working');
});

test('a controller it launched, as in a handover, is on its own: neither its work nor that of its agents counts', () => {
	const next = linked('s-next', 'next', 'active', -30);
	const helper = linked('s-helper', 'helper', 'active', -10);
	const changes = {
		active: [bound('s-lead', 'lead'), bound('s-next', 'next', 'active')], running: new Set(['s-lead', 's-next', 's-helper']),
		agents: [listed('s-lead', 'idle'), listed('s-next', 'working'), listed('s-helper', 'working')],
		hcomAgents: [LEAD, next, helper], launches: [launch('lead', 'next', -30), launch('next', 'helper', -10)]
	};
	expect(status(changes)?.status).toBe('delivered');
	expect(status(changes, 's-next')?.status).toBe('working');
});

test('launch records hold names: a controller renamed since still has its agents, and one now using its old name does not', () => {
	const renamed = linked('s-lead', 'lead2', 'listening', -20);
	const usurper = linked('s-other', 'lead', 'listening', -15);
	const changes = {
		active: [bound('s-lead', 'lead2'), bound('s-other', 'lead')], running: new Set(['s-lead', 's-other', 's-worker']),
		agents: [listed('s-lead', 'idle'), listed('s-other', 'idle'), listed('s-worker', 'working')],
		hcomAgents: [renamed, usurper, WORKER], launches: [LAUNCHED], stops: [stop('s-lead', 'lead', -120, -21)]
	};
	expect(status(changes)?.status).toBe('working');
	expect(status(changes, 's-other')?.status).toBe('delivered');
});

test('one Herdr does not list is told by hcom; one it lists is told by Herdr\'s list, whatever hcom says', () => {
	expect(status({ agents: [], hcomAgents: [{ ...LEAD, status: 'active' }] })?.status).toBe('working');
	expect(status({ agents: [], hcomAgents: [LEAD, WORKER], launches: [LAUNCHED] })?.status).toBe('working');
	expect(status({ agents: [], hcomAgents: [LEAD] })?.status).toBe('delivered');
	// hcom still says active after an Esc; the agent list has already found it behind.
	expect(status({ agents: [listed('s-lead', 'idle')], hcomAgents: [{ ...LEAD, status: 'active' }] })?.status).toBe('delivered');
	// Without any list read there is nothing to go by.
	expect(status({ agents: [], hcomAgents: undefined, launches: undefined, stops: undefined })?.status).toBe('delivered');
});

test('one the board just sent to is 進行中 before it is seen at work, also while its closed client is being resumed; then it is still woken, not typed into', () => {
	expect(status({ sentTo: new Set(['s-lead']) })?.status).toBe('working');
	const resuming = status({ running: new Set(), agents: [], hcomAgents: [], sentTo: new Set(['s-lead']) })!;
	expect(resuming).toMatchObject({ status: 'working', running: false, herdr: null });
	expect(needsWake(resuming)).toBe(true);
	expect(status({ sentTo: new Set(['s-other']) })?.status).toBe('delivered');
});

test('a closed client stays as it was while an agent it launched works, and one closed for its event task stays closed', () => {
	const gone = { running: new Set(['s-worker']), agents: [listed('s-worker', 'working')], hcomAgents: [WORKER], launches: [LAUNCHED], stops: [stop('s-lead', 'lead', -120, -1)] };
	expect(status(gone)).toMatchObject({ status: 'delivered', running: false });
	// Closed as far as hcom tells, but Herdr has it at work: typed into through Herdr (#1006).
	expect(status({ ...gone, agents: [listed('s-lead', 'working')] })?.status).toBe('working');
	const aways = new Map([['s-lead', { taskId: 't', taskName: '等 Log', since: '2026-12-22T11:00:00Z' }]]);
	expect(status({ ...gone, aways, sentTo: new Set(['s-lead']) })?.status).toBe('closed');
});

test('an idle controller, off its LAT binding, is 進行中 by its own work only', () => {
	const report = { time: '2026-12-22T11:00:00Z', session_id: 's-lead', hcom_name: 'lead', client: 'claude', workspace: '/w', round: 1, tag: 'DONE' as const, summary: '', message: '', final: false };
	const idle = { active: [], reportFiles: [{ sessionId: 's-lead', invalidLines: 0, error: null, reports: [report] }] };
	expect(status({ ...idle, agents: [listed('s-lead', 'working')] })?.status).toBe('working');
	expect(status({ ...idle, agents: [listed('s-lead', 'idle'), listed('s-worker', 'working')], hcomAgents: [LEAD, WORKER], launches: [LAUNCHED] })?.status).toBe('idle');
	expect(status({ ...idle, sentTo: new Set(['s-lead']) })?.status).toBe('idle');
});

test('a delivered controller at work lists none of its old questions as waiting on the user', () => {
	const controller = status({ active: [{ ...bound('s-lead', 'lead'), questions: [question()] }], agents: [listed('s-lead', 'working')] });
	expect(controller).toMatchObject({ status: 'working', pendingCount: 0 });
});

test('the launch records are read again only for an agent started in the last 2 minutes with none that fits its start', () => {
	const fresh = linked('s-worker', 'lead-r1-worker', 'active', -1);
	expect(awaitsRecord([LEAD, fresh], [], NOW)).toBe(true);
	expect(awaitsRecord([LEAD, fresh], [launch('lead', 'worker', -1)], NOW)).toBe(false);
	// Its name's record is of an earlier run: it was resumed, and by whom is not known yet.
	expect(awaitsRecord([fresh], [launch('lead', 'worker', -30)], NOW)).toBe(true);
	expect(awaitsRecord([linked('s-worker', 'worker', 'active', -3), LEAD], [], NOW)).toBe(false);
	// Started outside hcom, or a Claude subagent, which has no session: no record comes.
	expect(awaitsRecord([{ ...fresh, processBound: false }], [], NOW)).toBe(false);
	expect(awaitsRecord([{ ...fresh, sessionId: null }], [], NOW)).toBe(false);
});
