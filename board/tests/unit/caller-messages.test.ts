// What each caller of an outside command tells the page when the command fails, runs out of time
// or prints something that is not JSON: word for word what it said before the commands were run
// one way (runCommand).
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import type { BoardConfig } from '../../src/lib/server/config.ts';
import { findAgent, findResumingAgent, launchAgent, listAgents, listStops, resumeAgent } from '../../src/lib/server/hcom.ts';
import {
	listControllers,
	notifyController,
	pruneReports,
	readAnswered,
	readLaunchArgs,
	readQuestions,
	readTranscript
} from '../../src/lib/server/helper.ts';
import { chooseWorkspace, closePane } from '../../src/lib/server/herdr.ts';
import { readClaudeQuota } from '../../src/lib/server/quota.ts';
import { tryInject } from '../../src/lib/server/send.ts';
import { NODE } from '../harness.ts';

const node = (script: string) => [NODE, '-e', script];

test('the board and lat_watch locate the same controller in a shared set of hcom rosters', async () => {
	const claude = { name: 'current', tool: 'claude', session_id: 's1', status: 'listening' };
	const codex = { ...claude, name: 'other', tool: 'codex' };
	const stopped = { ...claude, name: 'bound', status: 'inactive' };
	const tagged = { ...claude, name: 'tag-bound', base_name: 'bound' };
	const renamedAgy = { name: 'agy-now', tool: 'antigravity', transcript_path: '/a/brain/s1/steps.jsonl' };
	const cases = [
		{ agents: [codex, claude], client: 'claude', expected: 'current' },
		{ agents: [claude, codex], client: 'codex', expected: 'other' },
		{ agents: [codex], client: 'claude', expected: null },
		{ agents: [stopped, claude], client: 'claude', expected: 'current' },
		{ agents: [stopped], client: 'claude', expected: 'bound' },
		{ agents: [claude, tagged], client: 'claude', expected: 'tag-bound' },
		{ agents: [claude, { ...claude, name: 'bound' }], client: 'claude', expected: 'bound' },
		{ agents: [claude, { ...claude, name: 'another' }], client: 'claude', expected: null },
		{ agents: [claude, { ...claude, launch_context: { pane_id: 'new' } }], client: 'claude', expected: 'current' },
		{ agents: [tagged, { ...tagged, name: 'next-bound' }], client: 'claude', expected: null },
		{ agents: [renamedAgy], client: 'agy', expected: 'agy-now' },
		{ agents: [{ ...renamedAgy, session_id: 'different' }], client: 'agy', expected: null },
		{ agents: [{ ...renamedAgy, transcript_path: '/a/brain/../steps.jsonl' }], client: 'agy', expected: null },
		{ agents: [{ ...claude, name: 'bound', session_id: 'different' }], client: 'claude', expected: null }
	];
	const scripts = join(import.meta.dir, '../../../skills/local/lat/scripts');
	const python = Bun.spawnSync(['uv', 'run', '--no-project', 'python', '-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
from lat_watch import entries, locate
print(json.dumps([locate(entries(json.dumps(case['agents'])), case['client'], 's1', 'bound')
                  for case in json.load(sys.stdin)]))
`, scripts], { stdin: Buffer.from(JSON.stringify(cases)) });
	expect(python.stderr.toString()).toBe('');
	expect(python.exitCode).toBe(0);
	const expected = cases.map((scenario) => scenario.expected);
	expect(JSON.parse(python.stdout.toString())).toEqual(expected);

	const boardResults = await Promise.all(cases.map(async ({ agents, client }) => {
		const hcomCommand = node('console.log(process.argv[1])').concat(JSON.stringify(agents));
		const list = await listAgents(config({ hcomCommand }));
		if (!list.ok) throw new Error(list.reason);
		return findAgent(list.agents, client, 's1', ['bound'])?.name ?? null;
	}));
	expect(boardResults).toEqual(expected);
});

test('resume only uses a name fallback for a matching client that has no session yet', () => {
	const starting = { name: 'bound', client: 'claude', sessionId: null, pane: 'new-pane', status: 'launching' };
	expect(findResumingAgent([starting], 'claude', 's1', ['bound'])).toBe(starting);
	expect(findResumingAgent([starting], 'codex', 's1', ['bound'])).toBeUndefined();
	expect(findResumingAgent([{ ...starting, sessionId: 'different' }], 'claude', 's1', ['bound'])).toBeUndefined();
});

// Hcom 0.7.31 puts the prompt before its own -c settings. Use the installed
// Codex parser's help path, so this never starts a session or contacts a provider.
test.skipIf(Bun.which('codex') === null)('launch and resume accept a Markdown checkbox as the first message', async () => {
	const command = node(`
		const { spawnSync } = require('node:child_process');
		const args = process.argv.slice(1);
		const prompt = args[args.indexOf('--hcom-prompt') + 1];
		const result = spawnSync('codex', [prompt, '-c', 'model_reasoning_effort="high"', '--help'], { encoding: 'utf8' });
		if (result.status !== 0) { process.stderr.write(result.stderr); process.exit(1); }
		if (prompt.trimStart() !== '- [ ] test\\nsecond line') process.exit(1);
		console.log('Names: test');
	`);
	const settings = config({ hcomCommand: command });
	const prompt = '- [ ] test\nsecond line';
	expect(await launchAgent(settings, { client: 'codex', folder: '/nonexistent', herdrWorkspace: 'w1', prompt, extraArgs: [] })).toEqual({ outcome: 'started', hcomName: 'test', reason: null });
	expect(await resumeAgent(settings, { client: 'codex', sessionId: 'session-1', herdrWorkspace: 'w1', prompt, extraArgs: [] })).toEqual({ outcome: 'started', hcomName: 'test', reason: null });
});
/** Says something on both streams and fails. */
const FAILS = node(`process.stdout.write('out one\\nout two\\n'); process.stderr.write('notice\\nboom\\n'); process.exit(1)`);
const HANGS = node('setTimeout(() => {}, 60000)');
const NOT_JSON = node(`process.stdout.write('not json\\n')`);
const SILENT = node('process.exit(3)');

/** The time limit for a command: 0.3 s for the one that hangs, so its message names 0.3 s; the
 *  others end on their own and get 10 s, since starting Node alone can take longer than 0.3 s on a
 *  busy host and they would time out instead of failing as they do. */
const limit = (command: string[]) => (command === HANGS ? 300 : 10_000);
const config = (overrides: Partial<BoardConfig>) => {
	const ms = Object.values(overrides).includes(HANGS) ? 300 : 10_000;
	return {
		helperTimeoutMs: ms,
		hcomTimeoutMs: ms,
		hcomListTimeoutMs: ms,
		herdrTimeoutMs: ms,
		injectTimeoutMs: ms,
		reportsDir: '/nonexistent/reports',
		...overrides
	} as BoardConfig;
};

test('the panel helper', async () => {
	const helper = (helperCommand: string[]) => config({ helperCommand });
	for (const read of [
		(c: BoardConfig) => listControllers(c),
		(c: BoardConfig) => readAnswered(c, { paths: ['/nonexistent/q.md'], controllers: [] }),
		(c: BoardConfig) => readTranscript(c, 'claude', 'session-1')
	]) {
		expect(await read(helper(FAILS))).toMatchObject({ ok: false, reason: 'boom' });
		expect(await read(helper(HANGS))).toMatchObject({ ok: false, reason: '輔助工具逾時（0.3 秒）' });
		expect(await read(helper(NOT_JSON))).toMatchObject({ ok: false, reason: '輔助工具的輸出不是 JSON' });
		expect(await read(helper(SILENT))).toMatchObject({ ok: false, reason: '輔助工具結束碼 3' });
	}
	for (const read of [(c: BoardConfig) => readLaunchArgs(c, 'session-1'), (c: BoardConfig) => pruneReports(c, 0, ['session-1'])]) {
		expect(await read(helper(FAILS))).toMatchObject({ reason: 'boom' });
		expect(await read(helper(HANGS))).toMatchObject({ reason: '輔助工具逾時（0.3 秒）' });
		expect(await read(helper(NOT_JSON))).toMatchObject({ reason: '輔助工具的輸出不是預期的格式' });
	}
	const notify = (helperCommand: string[]) => notifyController(helper(helperCommand), '/nonexistent/q.md');
	expect(await notify(FAILS)).toEqual({ status: 'error', reason: 'boom', notified: null });
	expect(await notify(HANGS)).toEqual({ status: 'error', reason: '輔助工具逾時（0.3 秒）', notified: null });
	expect(await notify(NOT_JSON)).toEqual({ status: 'error', reason: '輔助工具的輸出不是預期的格式', notified: null });
	for (const command of [FAILS, HANGS, NOT_JSON]) expect(await readQuestions(helper(command), '/nonexistent/q.md')).toBeNull();
});

test('hcom', async () => {
	const hcom = (hcomCommand: string[]) => config({ hcomCommand });
	expect(await listAgents(hcom(FAILS))).toEqual({ ok: false, reason: 'hcom 的 Agent 清單讀不到：boom' });
	expect(await listAgents(hcom(HANGS))).toEqual({ ok: false, reason: 'hcom 的 Agent 清單讀不到：逾時（0.3 秒）' });
	expect(await listAgents(hcom(NOT_JSON))).toEqual({ ok: false, reason: 'hcom 的 Agent 清單不是預期的 JSON' });
	expect(await listStops(hcom(FAILS), 0)).toEqual({ ok: false, reason: 'hcom 的停止紀錄讀不到：boom' });
	expect(await listStops(hcom(HANGS), 0)).toEqual({ ok: false, reason: 'hcom 的停止紀錄讀不到：逾時（0.3 秒）' });
	expect(await listStops(hcom(NOT_JSON), 0)).toEqual({ ok: false, reason: 'hcom 的停止紀錄不是預期的 JSON' });
	const launch = (hcomCommand: string[]) =>
		launchAgent(hcom(hcomCommand), { client: 'claude', folder: '/nonexistent', herdrWorkspace: 'w1', prompt: '', extraArgs: [] });
	expect(await launch(FAILS)).toEqual({ outcome: 'failed', hcomName: null, reason: 'hcom 啟動失敗：boom' });
	expect(await launch(HANGS)).toEqual({ outcome: 'pending', hcomName: null, reason: 'hcom 啟動指令逾時（0.3 秒），分頁可能已經開了' });
	const resume = (hcomCommand: string[]) => resumeAgent(hcom(hcomCommand), { client: 'claude', sessionId: 'session-1', herdrWorkspace: 'w1', prompt: '', extraArgs: [] });
	expect(await resume(FAILS)).toEqual({ outcome: 'failed', hcomName: null, reason: 'hcom 接回失敗：boom' });
	expect(await resume(HANGS)).toEqual({ outcome: 'pending', hcomName: null, reason: 'hcom 接回指令逾時（0.3 秒），分頁可能已經開了' });
});

test('Herdr', async () => {
	const herdr = (herdrCommand: string[]) => config({ herdrCommand });
	expect(await chooseWorkspace(herdr(FAILS), '/nonexistent')).toEqual({ ok: false, reason: '讀不到 Herdr 的窗格清單：boom' });
	expect(await chooseWorkspace(herdr(HANGS), '/nonexistent')).toEqual({ ok: false, reason: '讀不到 Herdr 的窗格清單：逾時（0.3 秒）' });
	expect(await chooseWorkspace(herdr(NOT_JSON), '/nonexistent')).toEqual({ ok: false, reason: '讀不到 Herdr 的窗格清單：輸出不是預期的 JSON' });
	expect(await closePane(herdr(FAILS), 'p1')).toEqual({ ok: false, timedOut: false, code: null, reason: 'boom' });
	expect(await closePane(herdr(HANGS), 'p1')).toEqual({ ok: false, timedOut: true, code: null, reason: '逾時（0.3 秒）' });
	const refused = node(`process.stderr.write(JSON.stringify({ error: { code: 'pane_not_found', message: 'no such pane' } })); process.exit(1)`);
	expect(await closePane(herdr(refused), 'p1')).toEqual({ ok: false, timedOut: false, code: 'pane_not_found', reason: 'no such pane' });
});

test('claude-swap', async () => {
	expect(await readClaudeQuota(FAILS, limit(FAILS))).toEqual({ ok: false, reason: 'claude-swap 沒有回答（結束碼 1）' });
	expect(await readClaudeQuota(HANGS, limit(HANGS))).toEqual({ ok: false, reason: 'claude-swap 沒有回答（逾時）' });
	expect(await readClaudeQuota(NOT_JSON, limit(NOT_JSON))).toEqual({ ok: false, reason: 'claude-swap 沒有回答（結束碼 0）' });
	expect(await readClaudeQuota(['/nonexistent/cswap'], limit(['/nonexistent/cswap']))).toEqual({ ok: false, reason: '找不到或無法啟動 cswap 指令' });
});

test('the input command', async () => {
	const typing = (injectCommand: string[]) => tryInject(config({ injectCommand }), 'rufe', 'hello').then((failure) => failure?.reason);
	expect(await typing(FAILS)).toBe('輸入到 @rufe 的分頁失敗：out one');
	expect(await typing(node(`process.stderr.write('notice\\nboom\\n'); process.exit(1)`))).toBe('輸入到 @rufe 的分頁失敗：boom');
	expect(await typing(HANGS)).toBe('輸入到 @rufe 的分頁逾時（0.3 秒），文字可能已經打進輸入框但沒有送出。');
});
