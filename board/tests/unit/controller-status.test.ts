// How a controller's status follows from whether its LAT round is still bound and whether its
// conversation is still in hcom's list: 閒置 when only the round is over, 已關閉 whenever the
// conversation is gone.
import { expect, test } from 'bun:test';
import { EMPTY_CLOSED } from '../../src/lib/board/closed-agents.ts';
import { needsWake, takesAnswers, type Agent, type ControllerStatus, type HelperController, type Report } from '../../src/lib/board/types.ts';
import { question } from '../harness.ts';
import { buildSnapshot, eventWaitOf, isClosed, type Sources } from '../../src/lib/server/model.ts';
import type { ReportFile } from '../../src/lib/server/reports.ts';

const NOW = Date.parse('2026-10-20T12:00:00Z');

function file(id: string, tag: Report['tag'], time = '2026-10-20T11:00:00Z'): ReportFile {
	return {
		sessionId: id,
		invalidLines: 0,
		error: null,
		reports: [
			{
				time,
				session_id: id,
				hcom_name: id,
				client: 'claude',
				workspace: `/w/${id}`,
				round: 1,
				tag,
				summary: `${id} 回報`,
				message: 'm',
				final: false
			}
		]
	};
}

const bound = (id: string): HelperController => ({
	hcom_name: id,
	client: 'claude',
	session_id: id,
	workspace: `/w/${id}`,
	questions_path: '',
	herdr_workspace: 'w',
	herdr_tab: 't',
	herdr_pane: 'p',
	notification_pending: false,
	error: null,
	questions: []
});

test('a delivered inactive session stays delivered while its binding remains', () => {
	const binding = { ...bound('delivered-inactive'), session_status: 'inactive' };
	const snapshot = buildSnapshot({ ...sources(new Set()), active: [binding], reportFiles: [file('delivered-inactive', 'DONE')] }, { read: {}, archived: {} }, NOW);
	expect(snapshot.controllers.map((controller) => [controller.id, controller.status])).toEqual([['delivered-inactive', 'delivered']]);
});

test('an inactive bound session stays delivered before its report is read', () => {
	const binding = { ...bound('delivered-without-report'), session_status: 'inactive' };
	const snapshot = buildSnapshot({ ...sources(new Set()), active: [binding], reportFiles: [] }, { read: {}, archived: {} }, NOW);
	expect(snapshot.controllers.map((controller) => [controller.id, controller.status])).toEqual([['delivered-without-report', 'delivered']]);
});

/** `bound-*` still have their LAT round bound, `done-*` deactivated it; `*-on` are in hcom's list. */
function sources(running: Set<string> | null, agents: Agent[] = [], extraBound: HelperController[] = []): Sources {
	return {
		active: [bound('bound-on'), bound('bound-off'), ...extraBound],
		helperError: null,
		reportFiles: ['bound-on', 'bound-off', 'done-on', 'done-off', ...extraBound.map((binding) => binding.session_id)].map((id) => file(id, 'DONE')),
		duties: new Map(),
		reportsError: null,
		running,
		paused: new Set(),
		hcomError: null,
		agents,
		herdrError: null,
		workspaces: [],
		pruneError: null,
		answered: [],
		answeredError: null,
		ledgers: new Map(),
		ledgersError: null,
		unattended: new Map(),
		unattendedError: null,
		closed: EMPTY_CLOSED
	};
}

const statuses = (running: Set<string> | null) =>
	Object.fromEntries(
		buildSnapshot(sources(running), { read: {}, archived: {} }, NOW).controllers.map((controller) => [controller.id, controller.status])
	);

test('the four combinations of LAT round and conversation', () => {
	expect(statuses(new Set(['bound-on', 'done-on']))).toEqual({
		'bound-on': 'delivered',
		'bound-off': 'closed',
		'done-on': 'idle',
		'done-off': 'closed'
	});
});

test('before hcom\'s list was ever read, nothing is closed: a deactivated round is 閒置', () => {
	expect(statuses(null)).toEqual({
		'bound-on': 'delivered',
		'bound-off': 'delivered',
		'done-on': 'idle',
		'done-off': 'idle'
	});
});

test('the roster groups 閒置 before 已關閉, after the running ones', () => {
	const order = buildSnapshot(sources(new Set(['bound-on', 'done-on'])), { read: {}, archived: {} }, NOW).controllers.map(
		(controller) => controller.status
	);
	expect(order).toEqual(['delivered', 'idle', 'closed', 'closed']);
});

// The live agent with the controller's session ID decides between 閒置/交付 and 工作中.
const live = (id: string | null, status: Agent['status'], overrides: Partial<Agent> = {}): Agent => ({
	id,
	name: id ?? 'x',
	hcomName: id,
	hcom: 'linked',
	noHooks: false,
	client: 'claude',
	folder: '/w',
	herdr: { workspace: 'w', workspaceLabel: null, workspaceNumber: null, tab: 't', tabPlace: null, pane: 'p' },
	status,
	statusSource: 'hcom',
	controller: true,
	inHerdr: true,
	switch: null,
	asking: false,
	...overrides
});
const RUNNING_ALL = new Set(['bound-on', 'done-on', 'asking']);
const asking = { ...bound('asking'), questions: [question()] };
const statusesWith = (agents: Agent[]) =>
	Object.fromEntries(
		buildSnapshot(sources(RUNNING_ALL, agents, [asking]), { read: {}, archived: {} }, NOW).controllers.map((controller) => [controller.id, controller.status])
	);

test('a NO REPLY naming an open question preserves the waiting count and original asking message', () => {
	const id = 'asking';
	const askedAt = '2026-10-20T10:00:00Z';
	const binding = { ...bound(id), questions: [question({ id: 'D1', asked_at: askedAt })] };
	const initial = file(id, 'DECIDE', askedAt);
	initial.reports[0]!.message = '要用哪個做法？\nDECIDE: D1 r1';
	const later = file(id, 'NO REPLY').reports[0]!;
	later.round = 2;
	later.message = 'NO REPLY: 等待 D1';
	const view = (reports: Report[]) => {
		const from = { ...sources(new Set([id]), [], [binding]), reportFiles: [{ ...initial, reports }] };
		const { controllers, inbox } = buildSnapshot(from, { read: {}, archived: {} }, NOW);
		return [controllers.find((controller) => controller.id === id), inbox.find((item) => item.kind === 'question')];
	};
	const [before, card] = view(initial.reports);
	const [after, sameCard] = view([...initial.reports, later]);
	expect(before).toMatchObject({ status: 'waiting', pendingCount: 1 });
	expect(after).toMatchObject({ status: 'waiting', pendingCount: 1 });
	expect(card).toMatchObject({ time: askedAt, askedIn: { message: initial.reports[0]!.message } });
	expect(sameCard).toEqual(card);
});

test('an idle or delivered controller whose live agent works is 工作中; a waiting one stays waiting', () => {
	expect(statusesWith([live('done-on', 'working'), live('bound-on', 'working'), live('asking', 'working')])).toEqual({
		'bound-on': 'working',
		'bound-off': 'closed',
		'done-on': 'working',
		'done-off': 'closed',
		asking: 'waiting'
	});
});

test('without live work the LAT status stands: idle, done, blocked, unknown, not in Herdr, another session, no session', () => {
	const base: Record<string, ControllerStatus> = { 'bound-on': 'delivered', 'bound-off': 'closed', 'done-on': 'idle', 'done-off': 'closed', asking: 'waiting' };
	expect(statusesWith([])).toEqual(base);
	for (const status of ['idle', 'done', 'blocked', 'unknown'] as const) {
		expect(statusesWith([live('done-on', status), live('bound-on', status)])).toEqual(base);
	}
	expect(statusesWith([live('done-on', 'working', { inHerdr: false }), live('bound-on', 'working', { inHerdr: false })])).toEqual(base);
	expect(statusesWith([live('other', 'working'), live(null, 'working')])).toEqual(base);
	// Stopped again: the same data without the work gives the LAT status back.
	expect(statusesWith([live('done-on', 'idle')])).toEqual(base);
});

test('a controller whose client is gone stays closed whatever an agent entry says', () => {
	expect(statusesWith([live('done-off', 'working'), live('bound-off', 'working')])).toMatchObject({ 'bound-off': 'closed', 'done-off': 'closed' });
});

test('the roster sorts a controller that works as working, between waiting and the delivered ones', () => {
	const order = buildSnapshot(sources(RUNNING_ALL, [live('done-on', 'working')], [asking]), { read: {}, archived: {} }, NOW).controllers.map(
		(controller) => [controller.id, controller.status]
	);
	expect(order).toEqual([['asking', 'waiting'], ['done-on', 'working'], ['bound-on', 'delivered'], ['bound-off', 'closed'], ['done-off', 'closed']]);
});

test('a controller is woken, not typed into, when its LAT round is over or its client is gone, even if it works', () => {
	const herdr = { workspace: 'w', tab: 't', pane: 'p' };
	expect(needsWake({ status: 'working', herdr })).toBe(false);
	for (const status of ['delivered', 'waiting'] as const) expect(needsWake({ status, herdr })).toBe(false);
	for (const status of ['idle', 'closed'] as const) expect(needsWake({ status, herdr })).toBe(true);
	// Without a pane of LAT's own (ended, or closed), whatever the status shows.
	for (const status of ['working', 'delivered', 'waiting', 'idle', 'closed'] as const) expect(needsWake({ status, herdr: null })).toBe(true);
});

test('a delivered controller sorts among the delivered ones, then ahead of them while it works, and back after', () => {
	// `newer` is delivered too, with a later report: ahead of `bound-on` unless that one works.
	const newer = bound('newer');
	const order = (agents: Agent[]) => {
		const from = sources(new Set([...RUNNING_ALL, 'newer']), agents, [asking, newer]);
		from.reportFiles.push(file('newer', 'DONE', '2026-10-20T11:30:00Z'));
		return buildSnapshot(from, { read: {}, archived: {} }, NOW).controllers.map((controller) => [controller.id, controller.status]);
	};
	const rest = [['done-on', 'idle'], ['bound-off', 'closed'], ['done-off', 'closed']];
	expect(order([])).toEqual([['asking', 'waiting'], ['newer', 'delivered'], ['bound-on', 'delivered'], ...rest]);
	expect(order([live('bound-on', 'working')])).toEqual([['asking', 'waiting'], ['bound-on', 'working'], ['newer', 'delivered'], ...rest]);
	expect(order([live('bound-on', 'idle')])).toEqual([['asking', 'waiting'], ['newer', 'delivered'], ['bound-on', 'delivered'], ...rest]);
});

test('a 事件等待 record makes a controller closed for its event task only while its client is gone, bound or not', () => {
	const task = { taskId: 'task-1', taskName: '等 Log', since: '2026-10-20T10:00:00Z' };
	const all = ['bound-on', 'bound-off', 'done-on', 'done-off'];
	const base = sources(new Set(['bound-on', 'done-on']));
	const from: Sources = { ...base, active: base.active.map((binding) => ({ ...binding, questions: [question({ id: 'Q-1' })] })), aways: new Map(all.map((id) => [id, task])) };
	expect(all.filter((id) => eventWaitOf(from, id))).toEqual(['bound-off', 'done-off']);
	expect(isClosed(from, 'bound-off')).toBe(false);
	// Long after its last report was archived, or with none, it is still listed.
	const snapshot = buildSnapshot({ ...from, reportFiles: from.reportFiles.map((entry) => ({ ...entry, reports: entry.reports.map((report) => ({ ...report, time: '2026-10-01T00:00:00Z' })) })) }, { read: {}, archived: { 'bound-off#0': 'x', 'done-off#0': 'x', 'done-on#0': 'x', 'bound-on#0': 'x' } }, NOW);
	const closed = snapshot.controllers.filter((controller) => controller.status === 'closed');
	expect(closed.map((controller) => controller.id).sort()).toEqual(['bound-off', 'done-off']);
	for (const controller of closed) {
		expect(controller).toMatchObject({ running: false, paused: false, herdr: null, eventWait: task });
		expect(needsWake(controller)).toBe(false);
		expect(takesAnswers(controller)).toBe(true);
	}
	expect(closed.find((controller) => controller.id === 'bound-off')?.pendingCount).toBe(1);
	expect(snapshot.inbox.filter((item) => item.kind === 'question').map((item) => item.controllerId)).toEqual(['bound-on', 'bound-off']);
	expect(snapshot.controllers.find((controller) => controller.id === 'bound-on')).toMatchObject({ status: 'waiting' });
	// Nothing is closed before any list was read, and an ordinary pause stays one.
	expect(all.filter((id) => eventWaitOf({ ...from, running: null }, id))).toEqual([]);
	expect(eventWaitOf({ ...from, paused: new Set(['bound-off']) }, 'bound-off')).toBeNull();
});

test('a recorded answer is read on return only when recorded after this wait\'s stop with the notification undelivered; whatever the data does not show is left out', () => {
	const since = '2026-10-20T10:00:00.000Z';
	const STOP = Date.parse('2026-10-20T10:00:05.000Z');
	const at = (offset: number) => new Date(STOP + offset).toISOString();
	const recorded = (id: string, recorded_at: string | null) => question({ id, status: 'recorded', answer: 'A', asked_at: '2026-10-20T09:00:00Z', recorded_at });
	const questions = [recorded('before-wait', '2026-10-20T09:30:00Z'), recorded('before-stop', at(-1_000)), recorded('after-stop', at(1_000)), recorded('no-time', null), question({ id: 'sent', status: 'submitted' }), question({ id: 'open' })];
	const base = sources(new Set());
	const from: Sources = {
		...base,
		active: base.active.map((binding) => ({ ...binding, questions: binding.session_id === 'bound-off' ? questions : [recorded('other', at(1_000))], notification_pending: true })),
		aways: new Map([['bound-off', { taskId: 't', taskName: '任務', since }]]),
		stoppedAt: new Map([['bound-off', STOP], ['bound-on', STOP]])
	};
	const keys = (changes: Partial<Sources> = {}) => buildSnapshot({ ...from, ...changes }, { read: {}, archived: {} }, NOW).readOnReturnKeys.map((key) => key.replace('q:bound-off:', ''));
	expect(keys()).toEqual(['after-stop', 'sent']);
	// Delivered: the helper has nothing pending for the file.
	expect(keys({ active: from.active.map((binding) => ({ ...binding, notification_pending: false })) })).toEqual(['sent']);
	// The stop is not known, or is one from before this wait.
	expect(keys({ stoppedAt: new Map() })).toEqual(['sent']);
	expect(keys({ stoppedAt: new Map([['bound-off', Date.parse(since) - 1]]) })).toEqual(['sent']);
	expect(keys({ hcomError: 'hcom: database is locked' })).toEqual(['sent']);
	// Running, paused by the user, with no list read yet, or waiting for nothing.
	expect(keys({ running: new Set(['bound-off']) })).toEqual([]);
	expect(keys({ paused: new Set(['bound-off']) })).toEqual([]);
	expect(keys({ running: null })).toEqual([]);
	expect(keys({ aways: new Map() })).toEqual([]);
	// Moved from the file to its archive.
	const archived: Sources = { ...from, active: from.active.map((binding) => ({ ...binding, questions_path: `/q/${binding.session_id}`, questions: [] })), answered: [{ questions_path: '/q/bound-off', error: null, questions: [recorded('before-stop', at(-1_000)), recorded('after-stop', at(1_000))] } as Sources['answered'][number]] };
	expect(keys(archived)).toEqual(['after-stop']);
});
