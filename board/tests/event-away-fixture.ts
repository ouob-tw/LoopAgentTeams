// A controller that goes away for its 接回原主控 event task (#764, #783), on the event tasks' test
// board: ctrl running in the fake Herdr and hcom, `task-proposal.py away`, the board closing it, and
// what the board wrote (the 事件等待 record) and ran (the fake hcom's calls).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'bun:test';
import { approved, call, eventually, type Board } from './event-task-fixture.ts';
import { jsonLines, logged, type Fixture } from './harness.ts';
import { asAgent, listed, parsed } from './task-proposal-fixture.ts';

const pausedDir = (board: Fixture) => board.serverEnv().LAT_HCOM_PAUSED_DIR;
export const pauseFile = (board: Fixture) => join(pausedDir(board), 'session-ctrl.json');
export const pauseRecord = (board: Fixture) => (existsSync(pauseFile(board)) ? JSON.parse(readFileSync(pauseFile(board), 'utf8')) : null);
export const hcomCalls = (board: Fixture) => jsonLines(join(board.dir, 'hcom-calls.jsonl')) as { args: string[] }[];
export const resumes = (board: Fixture) => hcomCalls(board).filter((entry) => entry.args[0] === 'r');
/** The board's sends to the controller; the 任務提案 result messages to it are not among them. */
export const sends = (board: Fixture) => ((existsSync(join(board.dir, 'hcom-send-calls.jsonl')) ? jsonLines(join(board.dir, 'hcom-send-calls.jsonl')) : []) as { args: string[]; text: string }[]).filter((entry) => entry.args.includes('--json'));
export const promptOf = (entry: { args: string[] }) => entry.args[entry.args.indexOf('--hcom-prompt') + 1];

/** ctrl as hcom lists it on its link, in its Herdr pane. */
export const ctrlListed = (s: Board, overrides: Record<string, unknown> = {}) => listed(s.ctrl, { launch_context: { process_id: s.ctrl.processId, pane_id: 'wW:p-ctrl' }, ...overrides });

/** ctrl running in a pane of the Work workspace, listed by hcom; `resumed` is what `hcom r` brings back. */
export function ctrlRunning(s: Board, extra: object = {}) {
	const herdr = JSON.parse(readFileSync(join(s.board.dir, 'herdr.json'), 'utf8'));
	herdr.tabs.push({ tab_id: 'wW:t-ctrl', label: 'ctrl', workspace_id: 'wW' });
	herdr.panes.push({ pane_id: 'wW:p-ctrl', workspace_id: 'wW', cwd: s.ctrl.folder, tab_id: 'wW:t-ctrl' });
	herdr.agents.push({ agent: 'claude', agent_status: 'idle', cwd: s.ctrl.folder, pane_id: 'wW:p-ctrl', tab_id: 'wW:t-ctrl', workspace_id: 'wW', agent_session: { value: 'session-ctrl' } });
	writeFileSync(join(s.board.dir, 'herdr.json'), JSON.stringify(herdr));
	s.board.setHcom({ agents: [ctrlListed(s), listed(s.luna)], resumed: ctrlListed(s, { launch_context: { process_id: s.ctrl.processId, pane_id: 'wW:p-back' } }), ...extra });
}

/** The fake hcom's plan with ctrl gone (closed) and `resumed` as the session it brings back. */
export function ctrlClosed(s: Board, extra: object = {}) {
	s.board.setHcom({ agents: [listed(s.luna)], resumed: ctrlListed(s, { launch_context: { process_id: s.ctrl.processId, pane_id: 'wW:p-back' } }), ...extra });
}

export const resumeTask = (s: Board, event: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
	approved(s, event, { kind: undefined, agent: undefined, limitMinutes: undefined, handoff: 'resume', ...extra });

/** The board's read has ctrl in Herdr, so it knows its pane and can close it. */
export const seenInHerdr = (s: Board) =>
	eventually(async () => {
		const read = await (await call(s.board, 'POST', '/api/refresh', { cookie: s.cookie })).json();
		return read.agents?.some((agent: { id: string }) => agent.id === 'session-ctrl');
	}, 'the board to see ctrl in Herdr');

/** The board closed ctrl: after this the fake hcom's plan is the test's again (a kill rewrites it). */
export const closedOnce = (s: Board, count = 1) => eventually(async () => logged(s.board.serverOutput(), 'event_task_away_closed').length >= count, 'ctrl to be closed');

export const away = async (s: Board, task: string) => parsed(await asAgent(s.board, s.ctrl, ['--json', 'away', task]));

/** ctrl closed for its file event task: away, closed by the board, gone from hcom's list; the task's ID. */
export async function closedForTask(s: Board, extra: Record<string, unknown> = {}): Promise<string> {
	ctrlRunning(s);
	await seenInHerdr(s);
	const task = await resumeTask(s, { type: 'file', path: join(s.work, 'out.txt') }, extra);
	expect(await away(s, task)).toMatchObject({ ok: true });
	await closedOnce(s);
	ctrlClosed(s);
	return task;
}
