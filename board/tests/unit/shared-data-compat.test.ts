// The data files the preview board, the live board and the installed skills share must be readable
// across versions (Spec #1036, decision 24): a newer writer only adds fields, which an older reader
// skips, and a newer reader reads what an older writer left. Each case here writes one file as the
// oldest writer did, with only what every version has, and as a newer one might, with fields and
// line kinds this version has never heard of.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readAsks } from '../../src/lib/server/board-asks.ts';
import { openRequest, publishedFolder } from '../../src/lib/server/demo-share-requests.ts';
import { readPauses } from '../../src/lib/server/paused.ts';
import { peerSends } from '../../src/lib/server/peer-records.ts';
import { readQuotaFile } from '../../src/lib/server/quota-file.ts';
import { createReportReader } from '../../src/lib/server/reports.ts';
import { readPeerLines } from '../../src/lib/server/sent-log.ts';
import { openSwitches, readAgentActions, readSent } from '../../src/lib/server/sent-views.ts';
import { createProposalStore } from '../../src/lib/server/task-proposals.ts';
import { readStatusLineUsage } from '../../src/lib/server/usage.ts';
import type { BoardConfig } from '../../src/lib/server/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'lat-board-compat-'));
const time = '2026-12-01T00:00:00.000Z';
/** What a later version might add to any record. */
const LATER = { addedLater: { nested: [1] } };

beforeAll(() => mkdirSync(dir, { recursive: true }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const folder = (name: string) => {
	const path = resolve(dir, name);
	mkdirSync(path, { recursive: true });
	return path;
};
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value) + '\n');

describe.each([
	['an older writer', {}],
	['a newer writer', LATER]
])('files left by %s', (writer, added) => {
	const own = () => folder(writer.replaceAll(' ', '-'));

	test("a board's action log, as the other board reads it", () => {
		const state = folder(join(own(), 'state'));
		const lines = [
			{ kind: 'message', id: 'm1', time, controllerId: 's', hcomName: 'luna', text: 'hi', ok: true, error: null, ...added },
			// A close from before `controllerClosed` was written.
			{ kind: 'agent-action', action: 'close', id: 'c1', time, agentId: 's', name: 'luna', route: 'hcom', pane: null, text: null, ok: true, error: null, ...added },
			{ kind: 'switch', id: 'w1', time, controllerId: 's', hcomName: 'luna', client: 'claude', from: null, to: { model: null, effort: null, ...added }, route: 'restart', state: 'stopping', error: null, pane: null, ...added },
			// A kind of line this version does not know, about the same controller.
			...(writer === 'a newer writer' ? [{ kind: 'something-new', id: 'n1', time, controllerId: 's', agentId: 's' }] : [])
		];
		writeFileSync(join(state, 'sent-log.jsonl'), lines.map((line) => JSON.stringify(line) + '\n').join(''));
		const read = readPeerLines(state);
		const now = Date.parse(time);
		expect(readSent(read, 's', now, 1000).map((entry) => entry.id)).toEqual(['w1', 'm1']);
		expect(readAgentActions(read, 's').map((entry) => entry.id)).toEqual(['c1']);
		expect(openSwitches(read, now, 1000).map((view) => view.controllerId)).toEqual(['s']);
		expect(peerSends(read, now, 1000).map((send) => send.id)).toEqual(['m1']);
	});

	test('report records and duties', async () => {
		const reports = folder(join(own(), 'reports'));
		write(join(reports, 's.jsonl'), { time, session_id: 's', hcom_name: 'luna', client: 'claude', workspace: '/w', round: 1, tag: 'DONE', summary: 'done', message: 'done', final: true, ...added });
		write(join(reports, 's.duty.json'), { text: 'task', expected: 'result', time, ...added });
		const read = await createReportReader(reports)();
		expect(read.files[0].reports.map((report) => report.summary)).toEqual(['done']);
		expect(read.files[0].invalidLines).toBe(0);
		expect(read.duties.get('s')?.text).toBe('task');
	});

	test('a status line usage record', () => {
		const usageDir = folder(join(own(), 'usage'));
		write(join(usageDir, 's.json'), { context_window: { used_percentage: 42, ...added }, ...added });
		expect(readStatusLineUsage({ usageDir } as BoardConfig, 's')?.context).toBe(42);
	});

	test('a pause record', () => {
		const paused = folder(join(own(), 'paused'));
		write(join(paused, 's.json'), { session_id: 's', hcom_name: 'luna', client: 'claude', pane: null, paused_at: time, ...added });
		expect(readPauses(paused).get('s')?.hcom_name).toBe('luna');
	});

	test('a board ask and its answer', () => {
		const asks = folder(join(own(), 'asks'));
		write(join(asks, 'a1.json'), { id: 'a1', client: 'claude', session_id: 's', tool_input: { questions: [{ question: 'Which?', options: [], ...added }] }, created_at: time, deadline_at: time, outcome: null, ...added });
		write(join(asks, 'a1.result.json'), { kind: 'answer', answers: { 'Which?': 'A' }, ...added });
		const [ask] = readAsks(asks, { now: Date.parse(time) });
		expect([ask.id, ask.state, ask.answers]).toEqual(['a1', 'answered', { 'Which?': 'A' }]);
	});

	test('a demo share request', () => {
		const root = folder(join(own(), 'demo'));
		const config = { demoRequestsDir: folder(join(root, 'requests')), demoSiteDir: folder(join(root, 'site')), stateDir: folder(join(root, 'state')) };
		folder(join(config.demoSiteDir, 'page'));
		write(join(config.demoRequestsDir, 'page.json'), { name: 'page', folder: publishedFolder(config.demoSiteDir, 'page'), at: time, ...added });
		expect(openRequest(config, 'page')?.name).toBe('page');
	});

	test('a task proposal and its result', () => {
		const proposals = folder(join(own(), 'proposals'));
		const proposer = { name: 'luna', client: 'claude', role: 'controller', folder: '/w', pid: 1, startTime: 1, processId: 'p', sessionId: null, ...added };
		const id = '0123456789ab';
		write(join(proposals, `${id}.json`), { version: 1, id, createdAt: time, expiresAt: time, proposer, input: {}, task: null, brief: null, ...added });
		write(join(proposals, `${id}.result.json`), { version: 1, id, status: 'rejected', at: time, ...added });
		const detail = createProposalStore({ dir: proposals, now: () => Date.parse(time) }).detail(id);
		expect(detail?.result?.status).toBe('rejected');
		expect(detail?.proposer.name).toBe('luna');
	});

	test('the kept quota reading', () => {
		const state = folder(join(own(), 'quota'));
		write(join(state, 'quota.json'), { readAt: 1, claude: { ok: true, accounts: [], ...added }, codex: { ok: false, reason: 'x' }, ...added });
		expect(readQuotaFile(state)?.claude.ok).toBe(true);
	});
});
