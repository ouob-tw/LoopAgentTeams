// A controller the board closed for its event task (#783), on the built board with the fake hcom,
// Herdr and helper: it is closed on the roster, its questions stay open, and nothing but its event
// task reaches it or brings it back. Before its close and once it is back it is any other running
// controller; once the task is gone, any other closed one.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { away, closedForTask, promptOf, ctrlClosed, ctrlListed, ctrlRunning, hcomCalls, pauseFile, resumes, resumeTask, seenInHerdr, sends } from '../event-away-fixture.ts';
import { call, cleanupEventBoard, eventually, handoffRuns, inState, injected, MINUTE, setup, T0, type Board } from '../event-task-fixture.ts';
import { jsonLines, legacyModelProcesses, question, sleep } from '../harness.ts';
import { listed } from '../task-proposal-fixture.ts';

afterEach(cleanupEventBoard);
let stopVersions: (() => Promise<void>) | undefined;
afterEach(async () => {
	await stopVersions?.();
	stopVersions = undefined;
});

const QUICK = { LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.1' };
const KEYS = { session: 'session-ctrl', keys: [{ text: '你好' }, { key: 'enter' }], recovery: 'r' };
/** The refusal says what it waits for and how to have it back sooner. */
const WAITS = expect.stringMatching(/等事件任務.*立即觸發/);

const snap = async (s: Board) => (await call(s.board, 'POST', '/api/refresh', { cookie: s.cookie })).json();
const ctrlOf = (board: { controllers: { id: string }[] }) => board.controllers.find((entry) => entry.id === 'session-ctrl') as Record<string, unknown> | undefined;
const post = async (s: Board, path: string, body: object) => {
	const answer = await call(s.board, 'POST', path, { cookie: s.cookie, body });
	return { status: answer.status, body: await answer.json() };
};
/** What went into any window: hcom's input command, and Herdr's commands that type. */
const typed = (s: Board) => [
	...injected(),
	...(existsSync(join(s.board.dir, 'herdr-calls.jsonl')) ? (jsonLines(join(s.board.dir, 'herdr-calls.jsonl')) as string[][]) : []).filter((args) =>
		['agent prompt', 'agent send-keys', 'pane send-text', 'pane send-keys'].includes(args.slice(0, 2).join(' '))
	)
];

/** ctrl as the helper binds it, with one question open. */
function bind(s: Board) {
	const bound = s.board.bound('ctrl', 'grp-ctrl', { session_id: 'session-ctrl', workspace: s.ctrl.folder, herdr_pane: 'wW:p-ctrl', questions: [question({ id: 'RF-24' })] });
	s.board.list([bound]);
	return bound;
}
/** The 事件等待 record and the away file, as they are on the disk. */
const kept = (s: Board, task: string) =>
	[pauseFile(s.board), join(s.board.dir, 'board-state/automation/away', `${task}.json`)].map((file) => (existsSync(file) ? readFileSync(file, 'utf8') : null));

test('closed for its event task: closed on the roster with its task and its questions, with no report; an unreadable hcom list changes nothing; an answer is written and read once it is back', async () => {
	const s = await setup(QUICK);
	const task = await closedForTask(s);
	const bound = bind(s);
	const before = kept(s, task);
	const board = await snap(s);
	expect(ctrlOf(board)).toMatchObject({ status: 'closed', running: false, paused: false, herdr: null, pendingCount: 1, lastReportAt: null, eventWait: { taskId: task, taskName: '收 Log 後整理' } });
	expect(board.offRoster).toEqual([]);
	expect(board.inbox.filter((item: { controllerId: string }) => item.controllerId === 'session-ctrl')).toMatchObject([{ kind: 'question', unsent: true }]);

	// The last list read stands.
	ctrlClosed(s, { listFail: { exit: 1, stderr: 'hcom: database is locked' } });
	expect(ctrlOf(await snap(s))).toMatchObject({ status: 'closed', eventWait: { taskId: task } });
	ctrlClosed(s);

	// hcom has no such name to notify.
	s.board.setHelper({ output: { controllers: [bound] }, notifyFails: 'hcom 上找不到 grp-ctrl' });
	const asked = bound.questions[0];
	const answer = await post(s, '/api/answers', { controllerId: 'session-ctrl', questionId: 'RF-24', revision: asked.revision, sectionSha256: asked.section_sha256, select: asked.kind === 'text' ? [] : [1], text: asked.kind === 'text' ? '好' : '', note: '' });
	expect(answer).toMatchObject({ status: 200, body: { status: 'submitted', notified: false, pendingListed: false, readOnReturn: true } });
	const answered = await snap(s);
	expect(answered.inbox.find((item: { controllerId: string }) => item.controllerId === 'session-ctrl')).toMatchObject({ unsent: false, notifyFailed: false, readOnReturn: true });
	expect(ctrlOf(answered)).toMatchObject({ status: 'closed', pendingCount: 0, eventWait: { taskId: task } });
	expect(await post(s, '/api/answers/notify', { controllerId: 'session-ctrl' })).toMatchObject({ status: 409, body: { reason: WAITS } });
	expect(s.board.helperArgs('notify')).toEqual([]);
	expect(kept(s, task)).toEqual(before);
});

test('closed for its event task: a message is refused and nothing is typed anywhere, also into a pane Herdr still lists', async () => {
	const s = await setup(QUICK);
	const task = await closedForTask(s);
	bind(s);
	const before = kept(s, task);
	const typedBefore = typed(s).length;
	expect(await post(s, '/api/messages', { controllerId: 'session-ctrl', text: '你好' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	// Herdr goes on listing it in its old pane for a while.
	ctrlRunning(s);
	ctrlClosed(s);
	expect(await post(s, '/api/messages', { controllerId: 'session-ctrl', text: '你好' })).toMatchObject({ status: 409, body: { reason: WAITS } });
	expect(await post(s, '/api/agents/send', { session: 'session-ctrl', text: '你好' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(await post(s, '/api/agents/interrupt', { session: 'session-ctrl' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(await post(s, '/api/agents/keys', KEYS)).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(await post(s, '/api/agents/steer', { session: 'session-ctrl' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(await post(s, '/api/agents/pause', { session: 'session-ctrl' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(await post(s, '/api/agents/unpause', { session: 'session-ctrl' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(await post(s, '/api/agents/model', { session: 'session-ctrl', model: null, effort: 'high' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(typed(s)).toHaveLength(typedBefore);
	expect(kept(s, task)).toEqual(before);
});

test('closed for its event task: a wake, 接回 from 已關閉 and a model switch are refused, its records unchanged; with the task deleted it is woken like any closed controller', async () => {
	const s = await setup(QUICK);
	// Saved before it stops: only a conversation to bring back is listed as closed.
	mkdirSync(join(s.board.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(s.board.dir, 'transcripts/session-ctrl.jsonl'), JSON.stringify({ kind: 'user', time: null, text: 'hi' }) + '\n');
	const task = await closedForTask(s);
	bind(s);
	const before = kept(s, task);

	const inClosed = (board: { closed: { agents: { id: string }[] } }) => board.closed.agents.find((agent) => agent.id === 'session-ctrl');
	expect(await eventually(async () => inClosed(await snap(s)), 'ctrl in 已關閉')).toMatchObject({ controller: true, eventWait: { taskId: task } });
	const wake = () => post(s, '/api/wake', { controllerId: 'session-ctrl', text: '回來', model: null, effort: null });
	expect(await wake()).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(await post(s, '/api/agents/closed/resume', { session: 'session-ctrl' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(await post(s, '/api/model', { controllerId: 'session-ctrl', model: null, effort: 'high' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(resumes(s.board)).toEqual([]);
	expect(kept(s, task)).toEqual(before);

	expect((await call(s.board, 'DELETE', `/api/automation/${task}`, { cookie: s.cookie })).status).toBe(204);
	expect(kept(s, task)).toEqual([null, null]);
	const after = await snap(s);
	expect(inClosed(after)).not.toHaveProperty('eventWait');
	expect(after.inbox.filter((item: { controllerId: string }) => item.controllerId === 'session-ctrl')).toEqual([]);
	expect(await post(s, '/api/messages', { controllerId: 'session-ctrl', text: '你好' })).toMatchObject({ status: 409, body: { reason: '這個主控已關閉，無法傳話。' } });
	expect(await wake()).toMatchObject({ status: 200, body: { ok: true, entry: { route: 'resume' } } });
	expect(resumes(s.board)).toHaveLength(1);
});

test('立即觸發 brings it back while a wake and a message at the same moment start no second one; back, the roster shows it running with no refresh asked for', async () => {
	const s = await setup(QUICK);
	const task = await closedForTask(s);
	bind(s);
	await snap(s);
	// The resume takes a while before anything of it shows.
	ctrlClosed(s, { resumeDelayMs: 800 });
	expect((await call(s.board, 'POST', `/api/automation/${task}/trigger`, { cookie: s.cookie })).status).toBe(202);
	const [wake, sent] = await Promise.all([
		post(s, '/api/wake', { controllerId: 'session-ctrl', text: '回來', model: null, effort: null }),
		post(s, '/api/messages', { controllerId: 'session-ctrl', text: '你好' })
	]);
	await inState(s, task, 'done');
	expect(resumes(s.board)).toHaveLength(1);
	// Each waited its turn: it was back by then, and the words were typed in.
	expect(wake).toMatchObject({ status: 200, body: { ok: true, entry: { route: 'inject' } } });
	expect(sent).toMatchObject({ status: 200, body: { ok: true } });
	expect(kept(s, task)).toEqual([null, null]);
	const back = await eventually(async () => {
		const ctrl = ctrlOf(await (await call(s.board, 'GET', '/api/board', { cookie: s.cookie })).json());
		return ctrl?.running ? ctrl : null;
	}, 'ctrl running on the roster');
	expect(back).toMatchObject({ status: 'waiting', running: true, paused: false, pendingCount: 1 });
	expect(back.eventWait ?? null).toBeNull();
	expect(sends(s.board)).toHaveLength(0);
});

test('not closed yet, or running again with its record still there, it is a running controller: shown and messaged as one, never resumed; only a pause, which would replace the record, is refused', async () => {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '60' });
	ctrlRunning(s);
	await seenInHerdr(s);
	bind(s);
	const task = await resumeTask(s, { type: 'file', path: join(s.work, 'out.txt') });
	expect(await away(s, task)).toMatchObject({ ok: true });
	const before = kept(s, task);
	const runsAsUsual = async () => {
		const ctrl = ctrlOf(await snap(s))!;
		expect(ctrl).toMatchObject({ status: 'waiting', running: true, paused: false });
		expect(ctrl.eventWait ?? null).toBeNull();
		const typedBefore = typed(s).length;
		expect(await post(s, '/api/messages', { controllerId: 'session-ctrl', text: '你好' })).toMatchObject({ status: 200, body: { ok: true } });
		expect(await post(s, '/api/wake', { controllerId: 'session-ctrl', text: '你好', model: null, effort: null })).toMatchObject({ status: 200, body: { entry: { route: 'inject' } } });
		expect(typed(s)).toHaveLength(typedBefore + 2);
	};
	await runsAsUsual();
	const paused = await post(s, '/api/agents/pause', { session: 'session-ctrl' });
	expect(paused).toMatchObject({ status: 409, body: { ok: false, reason: expect.stringContaining('等待紀錄') } });
	expect(hcomCalls(s.board).filter((entry) => entry.args[0] === 'stop')).toEqual([]);

	// Gone from hcom's list, which the last read shows; then back by hand, which no read has seen yet.
	const herdr = readFileSync(join(s.board.dir, 'herdr.json'), 'utf8');
	s.board.setHcom({ agents: [listed(s.luna)] });
	expect(ctrlOf(await snap(s))).toMatchObject({ status: 'closed', eventWait: { taskId: task } });
	writeFileSync(join(s.board.dir, 'herdr.json'), herdr);
	s.board.setHcom({ agents: [ctrlListed(s), listed(s.luna)] });
	expect(await post(s, '/api/messages', { controllerId: 'session-ctrl', text: '回來了' })).toMatchObject({ status: 200, body: { ok: true } });
	await runsAsUsual();
	// Back under another name between a send's first list and its check: sent to the new name. Gone
	// after its check: refused.
	const renamed = ctrlListed(s, { name: 'grp-back', base_name: 'back' });
	s.board.setHcom({ agents: [renamed, listed(s.luna)], listSeries: [[listed(s.luna)]] });
	expect(await post(s, '/api/messages', { controllerId: 'session-ctrl', text: '換了名稱' })).toMatchObject({ status: 200, body: { ok: true } });
	expect(injected().at(-1)).toEqual(['grp-back', '換了名稱', '--enter']);
	// The last list cannot be read: the name the check just read stands.
	const unread = { fail: { exit: 1, stderr: 'hcom: database is locked' } };
	s.board.setHcom({ agents: [renamed, listed(s.luna)], listSeries: [[listed(s.luna)], [renamed, listed(s.luna)], unread] });
	expect(await post(s, '/api/messages', { controllerId: 'session-ctrl', text: '最後讀不到' })).toMatchObject({ status: 200, body: { ok: true } });
	expect(injected().at(-1)).toEqual(['grp-back', '最後讀不到', '--enter']);
	const sentSoFar = injected().length;
	// The intervening read sees the same session ID only under another client. This leaves no
	// confirmed name for the unreadable final list.
	const placed = readFileSync(join(s.board.dir, 'herdr.json'), 'utf8');
	writeFileSync(join(s.board.dir, 'herdr.json'), JSON.stringify({ ...JSON.parse(placed), agents: [] }));
	const otherClient = { ...renamed, tool: s.ctrl.client === 'claude' ? 'codex' : 'claude' };
	s.board.setHcom({ agents: [renamed, listed(s.luna)], listSeries: [[listed(s.luna)], [otherClient, listed(s.luna)], unread] });
	expect(await post(s, '/api/messages', { controllerId: 'session-ctrl', text: '沒有名稱' })).toMatchObject({ status: 409, body: { ok: false, reason: expect.stringContaining('無法確認主控現在的 HCOM 名稱') } });
	expect(injected()).toHaveLength(sentSoFar);
	writeFileSync(join(s.board.dir, 'herdr.json'), placed);
	s.board.setHcom({ agents: [listed(s.luna)], listSeries: [[renamed, listed(s.luna)], [renamed, listed(s.luna)]] });
	expect(await post(s, '/api/messages', { controllerId: 'session-ctrl', text: '剛好關掉' })).toMatchObject({ status: 409, body: { ok: false, reason: WAITS } });
	expect(injected()).toHaveLength(sentSoFar);
	// Listed while it starts: not on its link yet, and not a paused one.
	s.board.setHcom({ agents: [ctrlListed(s, { status: 'launching' }), listed(s.luna)] });
	const starting = ctrlOf(await snap(s))!;
	expect(starting).toMatchObject({ status: 'waiting', paused: false });
	expect(starting.eventWait ?? null).toBeNull();
	expect(resumes(s.board)).toEqual([]);
	expect(kept(s, task)).toEqual(before);
});

test('a model switch of one still running with its record goes on from its own stop to its resume, and leaves the record', async () => {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '60' });
	mkdirSync(join(s.board.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(s.board.dir, 'transcripts/session-ctrl.jsonl'), JSON.stringify({ kind: 'user', time: null, text: 'hi' }) + '\n');
	writeFileSync(join(s.board.dir, 'legacy-model-switch'), JSON.stringify('claude'));
	stopVersions = legacyModelProcesses(s.board.dir);
	ctrlRunning(s, { agents: [ctrlListed(s, { status: 'listening', process_bound: true }), listed(s.luna)] });
	await seenInHerdr(s);
	bind(s);
	const task = await resumeTask(s, { type: 'file', path: join(s.work, 'out.txt') });
	expect(await away(s, task)).toMatchObject({ ok: true });
	const before = kept(s, task);
	expect(await post(s, '/api/model', { controllerId: 'session-ctrl', model: null, effort: 'high' })).toMatchObject({ status: 200, body: { ok: true } });
	expect(resumes(s.board)).toHaveLength(1);
	expect(kept(s, task)).toEqual(before);
});

test('繼續切換 of a switch whose resume failed is refused once the controller is closed for its event task: the switch stays open, nothing is resumed, the records stay', async () => {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '60' });
	mkdirSync(join(s.board.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(s.board.dir, 'transcripts/session-ctrl.jsonl'), JSON.stringify({ kind: 'user', time: null, text: 'hi' }) + '\n');
	writeFileSync(join(s.board.dir, 'legacy-model-switch'), JSON.stringify('claude'));
	stopVersions = legacyModelProcesses(s.board.dir);
	// The resume fails and, with no `resumed`, lists nothing: the switch's stop leaves the client gone.
	ctrlRunning(s, { agents: [ctrlListed(s, { status: 'listening', process_bound: true }), listed(s.luna)], resumed: null, exit: 1, stderr: 'hcom: cannot resume' });
	await seenInHerdr(s);
	bind(s);
	const task = await resumeTask(s, { type: 'file', path: join(s.work, 'out.txt') });
	expect(await away(s, task)).toMatchObject({ ok: true });
	const before = kept(s, task);
	const change = (effort: string | null) => post(s, '/api/model', { controllerId: 'session-ctrl', model: null, effort });
	expect(await change('high')).toMatchObject({ status: 502, body: { entry: { state: 'resume-failed', open: true } } });
	expect(ctrlOf(await snap(s))).toMatchObject({ status: 'closed', eventWait: { taskId: task } });
	const calls = hcomCalls(s.board).length;
	expect(await change(null)).toMatchObject({ status: 409, body: { ok: false, reason: WAITS, entry: { state: 'resume-failed', open: true } } });
	expect(hcomCalls(s.board)).toHaveLength(calls);
	expect(kept(s, task)).toEqual(before);
});

test('at its deadline with no event, the closed controller is resumed once and told so, its records go and the roster shows it running', async () => {
	const s = await setup(QUICK);
	const task = await closedForTask(s, { deadlineMinutes: 30 });
	bind(s);
	expect(ctrlOf(await snap(s))).toMatchObject({ status: 'closed', eventWait: { taskId: task } });
	s.board.setClock(T0 + 31 * MINUTE);
	const done = await inState(s, task, 'done');
	expect(handoffRuns(done)[0]).toMatchObject({ status: 'success', handoff: { status: 'handed', event: { cause: 'deadline' } } });
	expect(resumes(s.board)).toHaveLength(1);
	expect(promptOf(resumes(s.board)[0])).toContain('事件沒有發生');
	expect(kept(s, task)).toEqual([null, null]);
	const back = ctrlOf(await snap(s))!;
	expect(back).toMatchObject({ status: 'waiting', running: true, paused: false });
	expect(back.eventWait ?? null).toBeNull();
});

test('an answer the helper records at once is read on return too, also once its question left the file; one recorded before the wait is not; back, none is', async () => {
	const s = await setup(QUICK);
	const task = await closedForTask(s);
	const choice = { kind: 'single' as const, options: [{ letter: 'A', label: '甲', impact: '', recommended: true }] };
	const read = question({ id: 'OLD', ...choice, status: 'recorded', answer: 'A. 甲', asked_at: new Date(T0 - 2 * MINUTE).toISOString(), recorded_at: new Date(T0 - MINUTE).toISOString() });
	const bound = s.board.bound('ctrl', 'grp-ctrl', { session_id: 'session-ctrl', workspace: s.ctrl.folder, questions: [read, question({ id: 'RF-24', ...choice, asked_at: new Date(T0).toISOString() })] });
	s.board.setHelper({ output: { controllers: [bound] }, recordOnAnswer: true, notifyFails: 'hcom 上找不到 grp-ctrl' });
	expect((await snap(s)).readOnReturnKeys).toEqual([]);
	const asked = bound.questions[1];
	const answer = await post(s, '/api/answers', { controllerId: 'session-ctrl', questionId: 'RF-24', revision: asked.revision, sectionSha256: asked.section_sha256, select: [1], text: '', note: '' });
	expect(answer).toMatchObject({ status: 200, body: { status: 'submitted', notified: false, readOnReturn: true } });
	const answered = await snap(s);
	expect(answered.recordedKeys).toContain('q:session-ctrl:RF-24');
	expect(answered.readOnReturnKeys).toEqual(['q:session-ctrl:RF-24']);

	// Minutes later the helper has moved it to the file's archive.
	const [old, recorded] = s.board.listed()[0].questions;
	expect(recorded.status).toBe('recorded');
	const left = { ...bound, questions: [old], notification_pending: true };
	s.board.setHelper({ output: { controllers: [left] }, archives: { [bound.questions_path]: [recorded] } });
	expect((await snap(s)).readOnReturnKeys).toEqual(['q:session-ctrl:RF-24']);
	// Still after the board restarts: none of it is kept from the answer's own request.
	await s.board.stop();
	await s.board.start();
	expect((await snap(s)).readOnReturnKeys).toEqual(['q:session-ctrl:RF-24']);

	expect((await call(s.board, 'POST', `/api/automation/${task}/trigger`, { cookie: s.cookie })).status).toBe(202);
	await inState(s, task, 'done');
	expect((await snap(s)).readOnReturnKeys).toEqual([]);
});

test('a recorded answer is not said to be read on return by a stop or an hcom list that cannot be read now: one it was told of while back by hand never is', async () => {
	const s = await setup(QUICK);
	const task = await closedForTask(s);
	const choice = { kind: 'single' as const, options: [{ letter: 'A', label: '甲', impact: '', recommended: true }] };
	const at = () => new Date().toISOString();
	const answer = (id: string) => question({ id, ...choice, status: 'recorded', answer: 'A. 甲', asked_at: new Date(T0).toISOString(), recorded_at: at() });
	const list = (questions: ReturnType<typeof answer>[]) =>
		s.board.list([s.board.bound('ctrl', 'grp-ctrl', { session_id: 'session-ctrl', workspace: s.ctrl.folder, questions, notification_pending: true })]);
	const stop = () => {
		const file = join(s.board.dir, 'hcom-events.jsonl');
		const id = readFileSync(file, 'utf8').trim().split('\n').length + 1;
		appendFileSync(file, JSON.stringify({ id, instance: 'grp-ctrl', ts: at(), type: 'life', data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot: { name: 'grp-ctrl', session_id: 'session-ctrl', tool: 'claude', directory: s.ctrl.folder } } }) + '\n');
	};
	const keys = async () => (await snap(s)).readOnReturnKeys;
	const first = answer('FIRST');
	list([first]);
	expect(await keys()).toEqual(['q:session-ctrl:FIRST']);

	// Not known now: the stops, then hcom's list. The roster itself keeps its last result.
	ctrlClosed(s, { eventsFail: { exit: 1, stderr: 'hcom: database is locked' } });
	expect(await keys()).toEqual([]);
	ctrlClosed(s, { listFail: { exit: 1, stderr: 'hcom: database is locked' } });
	const unread = await snap(s);
	expect(ctrlOf(unread)).toMatchObject({ status: 'closed', eventWait: { taskId: task } });
	expect(unread.readOnReturnKeys).toEqual([]);
	ctrlClosed(s);
	expect(await keys()).toEqual(['q:session-ctrl:FIRST']);

	// Back by hand, told of TOLD, stopped again; LATER keeps the file's notification undelivered.
	s.board.setHcom({ agents: [ctrlListed(s), listed(s.luna)] });
	expect(await keys()).toEqual([]);
	const told = answer('TOLD');
	list([first, told]);
	await sleep(20);
	stop();
	await sleep(20);
	const later = answer('LATER');
	list([first, told, later]);
	ctrlClosed(s, { eventsFail: { exit: 1, stderr: 'hcom: database is locked' } });
	expect(await keys()).toEqual([]);
	ctrlClosed(s);
	expect(await keys()).toEqual(['q:session-ctrl:LATER']);
});

test('a status poll that cannot read hcom, with Herdr or with neither, or that sees the controller back, takes back that a recorded answer is read on return; the roster keeps its last result', async () => {
	// Polls come often; no full read but those the test asks for.
	const s = await setup({ ...QUICK, LAT_BOARD_STATUS_POLL_SECONDS: '0.1', LAT_BOARD_FALLBACK_SECONDS: '60' });
	const task = await closedForTask(s);
	const answered = question({ id: 'FIRST', kind: 'single', options: [{ letter: 'A', label: '甲', impact: '', recommended: true }], status: 'recorded', answer: 'A. 甲', asked_at: new Date(T0).toISOString(), recorded_at: new Date().toISOString() });
	s.board.list([s.board.bound('ctrl', 'grp-ctrl', { session_id: 'session-ctrl', workspace: s.ctrl.folder, questions: [answered], notification_pending: true })]);
	const KEY = 'q:session-ctrl:FIRST';
	const herdrFile = join(s.board.dir, 'herdr.json');
	const herdr = readFileSync(herdrFile, 'utf8');
	const locked = { exit: 1, stderr: 'hcom: database is locked' };
	expect((await snap(s)).readOnReturnKeys).toEqual([KEY]);
	const page = s.board.watch(s.cookie);
	try {
		const shown = (keys: string[], what: string) => eventually(async () => JSON.stringify(page.latest()?.readOnReturnKeys) === JSON.stringify(keys), what);
		await shown([KEY], 'the first snapshot');
		for (const neither of [false, true]) {
			ctrlClosed(s, { listFail: locked });
			if (neither) writeFileSync(herdrFile, JSON.stringify({ ...JSON.parse(herdr), fail: { 'agent list': { exit: 1, stderr: 'no herdr' } } }));
			await shown([], neither ? 'neither list read' : 'no hcom list');
			expect(page.latest()!.controllers.find((controller) => controller.id === 'session-ctrl')).toMatchObject({ status: 'closed', eventWait: { taskId: task } });
			expect(page.latest()!.errors).toEqual([]);
			writeFileSync(herdrFile, herdr);
			ctrlClosed(s);
			// A poll that reads them again does not bring it back; a full read does.
			await sleep(400);
			expect(page.latest()!.readOnReturnKeys).toEqual([]);
			expect((await snap(s)).readOnReturnKeys).toEqual([KEY]);
			await shown([KEY], 'the full read');
		}
		// Seen back by a poll, then gone again before any full read: the old stop says nothing.
		s.board.setHcom({ agents: [ctrlListed(s), listed(s.luna)] });
		await eventually(async () => page.latest()!.controllers.some((controller) => controller.id === 'session-ctrl' && controller.running), 'ctrl seen back');
		ctrlClosed(s);
		await eventually(async () => page.latest()!.controllers.some((controller) => controller.id === 'session-ctrl' && controller.eventWait), 'ctrl gone again');
		expect(page.latest()!.readOnReturnKeys).toEqual([]);
	} finally {
		page.close();
	}
});
