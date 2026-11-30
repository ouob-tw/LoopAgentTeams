// What the board reads off a client hcom has no PID for: hcom's refusal, and the client's own launch
// arguments. The refusal's words and the command lines are as hcom 0.7.31 gave them for disposable
// Claude Code 2.1.332 and codex-cli 0.164.0 agents (paths and IDs replaced).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTicks } from '../../src/lib/server/client-exit.ts';
import type { ExternalResult } from '../../src/lib/server/external.ts';
import { ownLaunchArgs } from '../../src/lib/server/running-args.ts';
import { noTrackedPid, saysNoTrackedPid, stillRuns } from '../../src/lib/server/untracked-stop.ts';

const REFUSAL = "Error: No tracked PID for 'hula' — use 'hcom stop hula' instead";
const run = (fields: Partial<ExternalResult> = {}): ExternalResult => ({ code: 1, stdout: '', stderr: `${REFUSAL}\n`, timedOut: false, failure: REFUSAL, ended: 'exit', signal: null, ...fields });

describe('noTrackedPid', () => {
	test("is hcom's refusal of this agent, which names it without its tag", () => {
		expect(noTrackedPid(run(), { name: 'hula', tag: null })).toBe(true);
		expect(noTrackedPid(run(), { name: 'team-hula', tag: 'team' })).toBe(true);
	});
	test('is not another agent\'s, another failure, or one that did not end by itself', () => {
		expect(noTrackedPid(run(), { name: 'risa', tag: null })).toBe(false);
		// Without the tag hcom gives, a name that only ends the same is another agent's.
		expect(noTrackedPid(run(), { name: 'team-hula', tag: null })).toBe(false);
		expect(noTrackedPid(run({ failure: "Error: No agent named 'hula'" }), { name: 'hula', tag: null })).toBe(false);
		expect(noTrackedPid(run({ failure: `${REFUSAL} (retry)` }), { name: 'hula', tag: null })).toBe(false);
		expect(noTrackedPid(run({ code: 2 }), { name: 'hula', tag: null })).toBe(false);
		expect(noTrackedPid(run({ code: null, ended: 'timeout', timedOut: true }), { name: 'hula', tag: null })).toBe(false);
		expect(noTrackedPid(run({ code: 0, failure: null, ended: null }), { name: 'hula', tag: null })).toBe(false);
	});
	test('is told from the error an earlier board logged', () => {
		expect(saysNoTrackedPid(`停止失敗，沒有接回：${REFUSAL}`)).toBe(true);
		expect(saysNoTrackedPid("停止失敗，沒有接回：Error: No agent named 'hula'")).toBe(false);
		expect(saysNoTrackedPid(null)).toBe(false);
	});
});

describe('ownLaunchArgs', () => {
	let hcomDir: string;
	let plugin: string[];
	const SESSION = '00000000-0000-4000-8000-000000000776';
	beforeAll(() => {
		hcomDir = mkdtempSync(join(tmpdir(), 'lat-board-args-'));
		plugin = ['--plugin-dir', join(hcomDir, 'integrations/claude-mod/50f6')];
	});
	afterAll(() => rmSync(hcomDir, { recursive: true, force: true }));

	const hcomOwn = {
		env: { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: '0', HCOM_DIR: '/x/.hcom', HCOM_PROCESS_ID: 'fe19' },
		hooks: { Stop: [{ hooks: [{ type: 'command', command: 'hcom' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'hcom' }] }] }
	};
	/** hcom's end of a Claude command line, with this settings file. */
	function tail(settings: object | string = hcomOwn): string[] {
		const folder = join(hcomDir, 'integrations/claude/60e6');
		mkdirSync(folder, { recursive: true });
		const file = join(folder, 'settings.json');
		writeFileSync(file, typeof settings === 'string' ? settings : JSON.stringify(settings));
		return [...plugin, '--settings', file];
	}
	const claude = (...args: string[]) => ownLaunchArgs('claude', ['/home/user/.local/bin/claude', ...args], hcomDir);

	test("gives a launched Claude's, without hcom's part or the first message", () => {
		const own = ['--model', 'claude-opus-5-5', '--effort', 'high', '--dangerously-skip-permissions'];
		expect(claude(...own, ...tail(), '--', 'Your task --model x')).toEqual({ args: own });
	});
	test('leaves out the conversation a resumed or forked Claude names, in every form', () => {
		expect(claude('--permission-mode', 'bypassPermissions', '--effort', 'medium', '--resume', SESSION, ...tail())).toEqual({
			args: ['--permission-mode', 'bypassPermissions', '--effort', 'medium']
		});
		expect(claude('-r', SESSION, '--fork-session', `--session-id=${SESSION}`, '--continue', '--add-dir', '/x', ...tail())).toEqual({ args: ['--add-dir', '/x'] });
	});
	test("gives back the --settings hcom merged into its own file, which the command line lacks", () => {
		expect(claude('--effort', 'medium', ...tail({ ...hcomOwn, permissions: { disableBypassPermissionsMode: 'disable' } }))).toEqual({
			args: ['--effort', 'medium', '--settings', '{"permissions":{"disableBypassPermissionsMode":"disable"}}']
		});
	});
	test('refuses what it cannot tell apart', () => {
		const refused = { refuse: expect.stringContaining('看不出它自己的啟動參數') };
		expect(claude('--model', 'x')).toEqual(refused);
		expect(claude('--model', 'x', ...plugin)).toEqual(refused);
		expect(claude('--model', 'x', '--', 'a message', ...tail())).toEqual(refused);
		expect(claude(...tail({ ...hcomOwn, env: { ...hcomOwn.env, MY_SETTING: '1' } }))).toEqual(refused);
		expect(claude(...tail({ ...hcomOwn, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-hook' }] }] } }))).toEqual(refused);
		expect(claude(...tail('not json'))).toEqual(refused);
		expect(claude('--settings', '/x/settings.json', ...tail())).toEqual(refused);
		// Something hcom does not add by itself, after its part begins.
		expect(claude('--model', 'x', ...tail(), '--append-system-prompt', 'merged')).toEqual(refused);
		expect(claude(...plugin, '--settings', join(hcomDir, 'integrations/claude/none/settings.json'))).toEqual(refused);
		expect(ownLaunchArgs('claude', ['node', '/x/other', ...tail()], hcomDir)).toEqual(refused);
		expect(ownLaunchArgs('gemini', ['gemini'], hcomDir)).toEqual(refused);
	});
	test("gives Codex's, run by Node, launched or resumed", () => {
		const context = '\n<hcom_system_context>\n[HCOM SESSION]\n</hcom_system_context>';
		const resumedLine = "\n---\nYOUR SESSION HAS BEEN RESUMED! You are still 'risa'.";
		const start = ['-c', 'features.hooks=true', '-c', 'hooks.Interrupt=[{ "hooks" = [{ "command" = "hcom codex-interrupt", "type" = "command" }] }]'];
		const roots = `sandbox_workspace_write.writable_roots=["${hcomDir}"]`;
		const added = [...start, 'Reply OK', '-c', roots, '-c', 'sandbox_workspace_write.network_access=true', '-c', `developer_instructions="""${context}"""`];
		const resumed = [...start, '-c', roots, '-c', `developer_instructions="""${context}${resumedLine}"""`];
		const own = ['--no-daemon', '--model', 'gpt-6.1-terra', '-c', 'model_reasoning_effort="low"', '--yolo'];
		expect(ownLaunchArgs('codex', ['node', '/home/user/.bun/bin/codex', ...own, ...added], hcomDir)).toEqual({ args: own });
		expect(ownLaunchArgs('codex', ['/x/bin/codex', 'resume', SESSION, '-c', 'model_reasoning_effort="low"', ...resumed], hcomDir)).toEqual({ args: ['-c', 'model_reasoning_effort="low"'] });
		// A launch that resumes the conversation (the board's Codex permission switch): hcom's default option comes first.
		const relaunched = ['node', '/x/bin/codex', '--no-daemon', 'resume', SESSION, '-c', 'model="gpt-6-astra"', '--add-dir', hcomDir, ...added];
		expect(ownLaunchArgs('codex', relaunched, hcomDir)).toEqual({ args: ['--no-daemon', '-c', 'model="gpt-6-astra"', '--add-dir', hcomDir] });
		expect(ownLaunchArgs('codex', ['codex', 'resume', '--last', ...added], hcomDir)).toEqual({ refuse: expect.stringContaining('看不出它自己的啟動參數') });
		// What hcom merged of the agent's own into its part cannot be given back.
		for (const merged of [
			`sandbox_workspace_write.writable_roots=["${hcomDir}","/shared"]`,
			`developer_instructions="""mine${context}"""`,
			`developer_instructions="""${context}\nmine"""`,
			'hooks.Stop=[{ "hooks" = [{ "command" = "my-hook", "type" = "command" }] }]',
			'model="x"'
		]) {
			expect(ownLaunchArgs('codex', ['codex', ...own, ...start, '-c', merged], hcomDir)).toEqual({ refuse: expect.stringContaining('看不出它自己的啟動參數') });
		}
		expect(ownLaunchArgs('codex', ['codex', ...own], hcomDir)).toEqual({ refuse: expect.stringContaining('看不出它自己的啟動參數') });
	});
});

test('stillRuns tells one run of a process by its PID and start time', async () => {
	const child = spawn('sleep', ['60'], { stdio: 'ignore' });
	const { ticks } = startTicks(child.pid!);
	expect(stillRuns({ pid: child.pid!, ticks })).toBe(true);
	// The same PID given to a later process.
	expect(stillRuns({ pid: child.pid!, ticks: ticks - 1 })).toBe(false);
	const ended = new Promise((resolve) => child.on('exit', resolve));
	child.kill();
	await ended;
	expect(stillRuns({ pid: child.pid!, ticks })).toBe(false);
});
