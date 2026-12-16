// 接回原主控 and 事件等待 on the built board (#764): a LAT controller (ctrl) proposes an event task
// that hands back to itself, the user approves it, and the controller runs `task-proposal.py away`
// (為事件任務暫停並關閉自己). The board writes the 事件等待 record in the test's pause folder and
// closes the controller through the fake hcom; on the event it resumes the session (`hcom r`) with
// the event message, or sends one HCOM message (the fake's `send --json` receipt) when the controller
// runs. Every hcom call goes to the fake, every folder is the test's own.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { logged, sleep } from '../harness.ts';
import { asAgent, listed, parsed } from '../task-proposal-fixture.ts';
import { away, closedOnce, ctrlClosed, ctrlListed, ctrlRunning, hcomCalls, pauseFile, pauseRecord, promptOf, resumes, resumeTask, seenInHerdr, sends } from '../event-away-fixture.ts';
import { approved, call, cleanupEventBoard, eventually, handoffRuns, inState, MINUTE, pushes, setup, T0, touchAt, viewOf, type Board } from '../event-task-fixture.ts';

afterEach(cleanupEventBoard);

test.each(['legacy', 'v2'] as const)('LAT %s 暫停並關閉自己 closes the controller and leaves its LAT session, a 事件等待 record that refreshes keep and the roster text; on the event its session is resumed with the event message and the record goes; a later event while it runs is one HCOM message', async (version) => {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.2' }, version);
	const { board, work } = s;
	ctrlRunning(s);
	// Its LAT state: the session record, a work ledger and a question file, read back unchanged.
	mkdirSync(join(s.ctrl.folder, '.lat/ledgers'), { recursive: true });
	writeFileSync(join(s.ctrl.folder, '.lat/ledgers/ctrl.json'), JSON.stringify({ items: [{ id: 1, status: 'open' }] }));
	writeFileSync(join(s.ctrl.folder, '.lat/questions-ctrl.md'), '## Q1\n待答\n');
	const latState = () => ({
		session: version === 'v2' ? readFileSync(join(board.serverEnv().HOME, '.local/state/lat2/sessions/claude-session-ctrl.json'), 'utf8') : undefined,
		files: Object.fromEntries((readdirSync(join(s.ctrl.folder, '.lat'), { recursive: true }) as string[]).sort().map((name) => [name, statSync(join(s.ctrl.folder, '.lat', name)).isFile() ? readFileSync(join(s.ctrl.folder, '.lat', name), 'utf8') : '']))
	});
	const before = latState();
	const task = await resumeTask(s, { type: 'file', path: join(work, 'out.txt') }, { repeat: true });
	expect((await viewOf(s, task)).task).not.toHaveProperty('agent');

	// Only for its own 接回原主控 task: a plain agent is refused, a task ID that is not there too.
	expect(await asAgent(board, s.luna, ['--json', 'away', task]).then(parsed)).toMatchObject({ ok: false, error: 'not-yours' });
	expect(await away(s, 'proposal-000000000000')).toMatchObject({ ok: false, error: 'not-found' });
	expect(pauseRecord(board)).toBeNull();

	await seenInHerdr(s);
	expect(await away(s, task)).toMatchObject({ ok: true, id: task, status: 'away' });
	expect(pauseRecord(board)).toMatchObject({ session_id: 'session-ctrl', hcom_name: 'grp-ctrl', client: 'claude', pane: 'wW:p-ctrl', reason: 'event-task', task_id: task });
	await closedOnce(s);
	expect(hcomCalls(board).some((entry) => entry.args[0] === 'kill' && entry.args[1] === 'grp-ctrl')).toBe(true);
	// Closed, its pane gone: refreshes keep the record, the LAT session record is as it was.
	for (let read = 0; read < 3; read++) await call(board, 'POST', '/api/refresh', { cookie: s.cookie });
	await sleep(300);
	expect(pauseRecord(board)).toMatchObject({ reason: 'event-task', task_id: task });
	expect(latState()).toEqual(before);

	// The roster: the controller as the helper still binds it, waiting for its task.
	board.list([board.bound('ctrl', 'grp-ctrl', { session_id: 'session-ctrl', workspace: s.ctrl.folder })]);
	await call(board, 'POST', '/api/refresh', { cookie: s.cookie });
	const roster = await eventually(async () => (await (await call(board, 'GET', '/api/board', { cookie: s.cookie })).json()).controllers?.find((entry: { id: string }) => entry.id === 'session-ctrl'), 'ctrl on the roster');
	expect(roster).toMatchObject({ status: 'closed', running: false, paused: false, eventWait: { taskId: task, taskName: '收 Log 後整理' } });

	// The event: the closed session resumed in its workspace with the event message.
	ctrlClosed(s);
	writeFileSync(join(work, 'out.txt'), 'x');
	touchAt(join(work, 'out.txt'), T0 + MINUTE);
	board.setClock(T0 + 2 * MINUTE);
	const back = await eventually(async () => {
		const view = await viewOf(s, task);
		return handoffRuns(view)[0]?.handoff.status === 'handed' && view.event?.state === 'waiting' && view;
	}, 'the resume to be 已接手 and the task to wait again');
	expect(resumes(board)).toHaveLength(1);
	expect(resumes(board)[0].args.slice(0, 2)).toEqual(['r', 'session-ctrl']);
	const message = promptOf(resumes(board)[0]);
	expect(message).toContain('你等的事件發生了');
	expect(message).toContain(`（${task}）`);
	expect(message).toContain(join(work, 'out.txt'));
	expect(message).toContain('照平常的恢復程序繼續');
	expect(handoffRuns(back)[0]).toMatchObject({ status: 'success', handoff: { status: 'handed', evidence: { sessionId: 'session-ctrl' } } });
	expect(handoffRuns(back)[0].handoff.evidence).toHaveProperty('resumed');
	expect(pauseRecord(board)).toBeNull();
	expect(sends(board)).toHaveLength(0);

	// It runs now (as `hcom r` listed it): the next event is one HCOM message, not a second copy.
	board.setHcom({ agents: [ctrlListed(s), listed(s.luna)] });
	touchAt(join(work, 'out.txt'), T0 + 3 * MINUTE);
	board.setClock(T0 + 4 * MINUTE);
	const sent = await eventually(async () => {
		const view = await viewOf(s, task);
		return handoffRuns(view).length === 2 && handoffRuns(view)[0].handoff.status === 'handed' && view;
	}, 'the message to be 已接手');
	expect(sends(board)).toHaveLength(1);
	expect(sends(board)[0].args).toEqual(['send', '@grp-ctrl', '--json', '--intent', 'inform', '--from', 'lat-board']);
	expect(sends(board)[0].text).toContain('你等的事件發生了');
	// The fake's receipt ID: 9000 plus its sends so far, the 任務提案 result message among them.
	expect(handoffRuns(sent)[0].handoff.evidence).toEqual({ messageId: expect.stringMatching(/^90\d\d$/), to: 'grp-ctrl' });
	expect(resumes(board)).toHaveLength(1);
	// Delivered is done: busy or not, a third event is sent again.
	touchAt(join(work, 'out.txt'), T0 + 5 * MINUTE);
	board.setClock(T0 + 6 * MINUTE);
	await eventually(async () => sends(board).length === 2, 'the third event to be sent');
});

test('接手失敗 and 接手結果不明 keep the 事件等待 record; the record goes with the task on deletion and on 已到期（暫停中）, each with the push', async () => {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.1' });
	const { board, work } = s;
	ctrlRunning(s);
	await seenInHerdr(s);
	const task = await resumeTask(s, { type: 'file', path: join(work, 'a.txt') });
	expect(await away(s, task)).toMatchObject({ ok: true });
	await closedOnce(s);

	// hcom cannot resume it: 接手失敗 with a push, the record kept.
	ctrlClosed(s, { exit: 1, stderr: 'no such session', resumed: null });
	writeFileSync(join(work, 'a.txt'), 'x');
	touchAt(join(work, 'a.txt'), T0 + MINUTE);
	board.setClock(T0 + 2 * MINUTE);
	const failed = await inState(s, task, 'failed');
	expect(handoffRuns(failed)[0].handoff.reason).toContain('接回失敗');
	expect(pushes(board)).toContain('handoff-failed');
	expect(pauseRecord(board)).toMatchObject({ reason: 'event-task', task_id: task });

	// A retry whose resume hcom reports still starting: 接手結果不明, the record kept.
	ctrlClosed(s, { exit: 2, resumed: null });
	expect((await call(board, 'POST', `/api/automation/${task}/retry`, { cookie: s.cookie })).status).toBe(202);
	await inState(s, task, 'unknown');
	expect(pushes(board)).toContain('handoff-unknown');
	expect(pauseRecord(board)).toMatchObject({ reason: 'event-task', task_id: task });

	// Deleted: the record goes, and the user hears the controller still waits.
	expect((await call(board, 'DELETE', `/api/automation/${task}`, { cookie: s.cookie })).status).toBe(204);
	expect(pauseRecord(board)).toBeNull();
	expect(logged(board.serverOutput(), 'event_task_pushed').find((line) => line.task_id === task && line.notice === 'controller-waiting')).toMatchObject({ controller: 'grp-ctrl' });

	// Paused at its deadline: 已到期（暫停中）, the record goes, one push naming the controller.
	ctrlRunning(s);
	await seenInHerdr(s);
	const second = await resumeTask(s, { type: 'file', path: join(work, 'b.txt') }, { deadlineMinutes: 30 });
	expect(await away(s, second)).toMatchObject({ ok: true });
	await closedOnce(s, 2);
	expect((await call(board, 'POST', `/api/automation/${second}/pause`, { cookie: s.cookie, body: { paused: true } })).status).toBe(200);
	board.setClock(T0 + 3 * MINUTE + 31 * MINUTE);
	await inState(s, second, 'expired-paused');
	await eventually(async () => pauseRecord(board) === null, 'the record to go');
	const expiredPush = logged(board.serverOutput(), 'event_task_pushed').find((line) => line.task_id === second);
	expect(expiredPush).toMatchObject({ notice: 'expired-paused', controller: 'grp-ctrl' });
});

test('stopped after the event and before the resume came back, the restarted board writes the 事件等待 record again before anything else and never resumes twice; one stopped after a confirmed resume removes it', async () => {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.1' });
	const { board, work } = s;
	ctrlRunning(s);
	await seenInHerdr(s);
	const task = await resumeTask(s, { type: 'file', path: join(work, 'a.txt') });
	expect(await away(s, task)).toMatchObject({ ok: true });
	await closedOnce(s);

	// The resume hangs; the board stops while it is on its way.
	ctrlClosed(s, { sleepMs: 3500 });
	writeFileSync(join(work, 'a.txt'), 'x');
	touchAt(join(work, 'a.txt'), T0 + MINUTE);
	board.setClock(T0 + 2 * MINUTE);
	await inState(s, task, 'handing');
	await eventually(async () => resumes(board).length === 1, 'the resume to start');
	await board.stop();
	// Lost meanwhile (as by hand): the start writes it again from the task's own records.
	rmSync(pauseFile(board), { force: true });
	ctrlClosed(s);
	await board.start();
	const unknown = await inState(s, task, 'unknown');
	expect(handoffRuns(unknown)[0].handoff.reason).toBe('看板在接手途中停止，查不到這一次已送到的證據');
	expect(pauseRecord(board)).toMatchObject({ session_id: 'session-ctrl', reason: 'event-task', task_id: task });
	const rebuilt = logged(board.serverOutput(), 'event_task_away_rebuilt');
	expect(rebuilt.length).toBeGreaterThan(0);
	await sleep(400);
	expect(resumes(board)).toHaveLength(1);

	// Stopped after the confirmed resume was written and before the record went: removed at the start.
	expect((await call(board, 'POST', `/api/automation/${task}/retry`, { cookie: s.cookie })).status).toBe(202);
	await inState(s, task, 'done');
	expect(pauseRecord(board)).toBeNull();
	await board.stop();
	writeFileSync(join(board.dir, 'board-state/automation/away', `${task}.json`), JSON.stringify({ version: 1, taskId: task, sessionId: 'session-ctrl', hcomName: 'grp-ctrl', client: 'claude', pane: null, workspace: 'wW', pausedAt: new Date(T0).toISOString() }));
	await board.start();
	await eventually(async () => (await viewOf(s, task))?.event?.state === 'done', 'the board back');
	expect(pauseRecord(board)).toBeNull();
	expect(existsSync(join(board.dir, 'board-state/automation/away', `${task}.json`))).toBe(false);
});

test('a crash before the send with the controller already in HCOM is 接手結果不明, never 已接手; with the message ID on record it is 已接手', async () => {
	const s = await setup();
	const { board, work } = s;
	const unsent = await resumeTask(s, { type: 'file', path: join(work, 'a.txt') });
	const sentTask = await resumeTask(s, { type: 'file', path: join(work, 'b.txt') });
	await board.stop();
	// Both written as 接手中 before anything was sent; the second has this attempt's message ID.
	const at = T0 + MINUTE;
	const line = (taskId: string, id: string, extra: object = {}) =>
		JSON.stringify({ id, taskId, trigger: 'event', period: '2026-11-28', startedAt: at, status: 'running', handoff: { occurrence: id, attempt: 1, event: { cause: 'event', at, details: [] }, status: 'handing', ...extra } }) + '\n';
	writeFileSync(join(board.dir, 'board-state/automation/runs', `${unsent}.jsonl`), line(unsent, `${at.toString(36)}-aaaaaaaaaa`));
	writeFileSync(join(board.dir, 'board-state/automation/runs', `${sentTask}.jsonl`), line(sentTask, `${at.toString(36)}-bbbbbbbbbb`, { evidence: { messageId: '77', to: 'grp-ctrl' } }));
	// The controller runs on its link the whole time.
	board.setHcom({ agents: [ctrlListed(s), listed(s.luna)] });
	await board.start();
	const unknown = await inState(s, unsent, 'unknown');
	expect(handoffRuns(unknown)[0].handoff.status).toBe('unknown');
	const handed = await inState(s, sentTask, 'done');
	expect(handoffRuns(handed)[0]).toMatchObject({ status: 'success', handoff: { status: 'handed', evidence: { messageId: '77' } } });
	await sleep(300);
	expect(sends(board)).toHaveLength(0);
	expect(resumes(board)).toHaveLength(0);
});

test('a 開新 Agent task writes no 事件等待 record: 暫停並關閉自己 is refused', async () => {
	const s = await setup();
	const task = await approved(s, { type: 'file', path: join(s.work, 'a.txt') });
	expect(await away(s, task)).toMatchObject({ ok: false, error: 'not-resume' });
	expect(pauseRecord(s.board)).toBeNull();
	expect(hcomCalls(s.board).some((entry) => entry.args[0] === 'kill')).toBe(false);
});

test('暫停並關閉自己 is refused while the board cannot place the controller in Herdr, for a second task, and with its link paused; an event inside the close delay is messaged and the controller left open; a link-paused controller is never resumed a second time', async () => {
	const s = await setup({ LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '1.5' });
	const { board, work } = s;
	const first = await resumeTask(s, { type: 'file', path: join(work, 'a.txt') });
	const second = await resumeTask(s, { type: 'file', path: join(work, 'b.txt') });
	// Not in Herdr's list: nowhere to resume it later, so it must stay open.
	expect(await away(s, first)).toMatchObject({ ok: false, error: 'no-place' });
	expect(pauseRecord(board)).toBeNull();

	ctrlRunning(s);
	await seenInHerdr(s);
	expect(await away(s, first)).toMatchObject({ ok: true });
	expect(await away(s, second)).toMatchObject({ ok: false, error: 'other-wait' });
	// The event inside the close delay: one HCOM message to it, no close, no resume.
	writeFileSync(join(work, 'a.txt'), 'x');
	touchAt(join(work, 'a.txt'), T0 + MINUTE);
	board.setClock(T0 + 2 * MINUTE);
	await inState(s, first, 'done');
	await eventually(async () => logged(board.serverOutput(), 'event_task_away_left_open').length > 0, 'the close to be dropped');
	expect(sends(board)).toHaveLength(1);
	expect(hcomCalls(board).some((entry) => entry.args[0] === 'kill' || entry.args[0] === 'r')).toBe(false);
	expect(pauseRecord(board)).toBeNull();

	// Its link paused from the board (an ordinary record) and hcom no longer listing it: still running, so no `hcom r`.
	// Newer than any read's lists, so no read (one follows the away record's end) takes it for a pause that is over.
	writeFileSync(pauseFile(board), JSON.stringify({ session_id: 'session-ctrl', hcom_name: 'grp-ctrl', client: 'claude', pane: 'wW:p-ctrl', paused_at: new Date(Date.now() + 60_000).toISOString() }));
	expect(await away(s, second)).toMatchObject({ ok: false, error: 'other-wait' });
	board.setHcom({ agents: [listed(s.luna)] });
	writeFileSync(join(work, 'b.txt'), 'x');
	touchAt(join(work, 'b.txt'), T0 + 3 * MINUTE);
	board.setClock(T0 + 4 * MINUTE);
	const failed = await inState(s, second, 'failed');
	expect(handoffRuns(failed)[0].handoff.reason).toContain('HCOM 通訊被暫停');
	expect(resumes(board)).toHaveLength(0);
});
