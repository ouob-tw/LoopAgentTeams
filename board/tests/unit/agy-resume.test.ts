// What the board reads of an agy and gives it on a resume (#1096), against the shapes agy 1.6.4 showed
// in Herdr on 2026-12-26: its arguments and its status line's input.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agyModeArgs, agySkips, readAgyState, type AgyMode } from '../../src/lib/server/agy-resume.ts';

const SKIP = '--dangerously-skip-permissions';
const ASKS = '{"agentMode":""}';
const dir = mkdtempSync(join(tmpdir(), 'lat-agy-resume-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test.each([
	[[], false],
	[['--model', 'x', '--effort', 'low'], false],
	[[SKIP, '--mode', 'plan'], true],
	[['-dangerously-skip-permissions'], true],
	[[`${SKIP}=true`], true],
	[[SKIP, `${SKIP}=false`], false],
	[[`${SKIP}=0`, SKIP], true],
	[[`${SKIP}=maybe`], null],
	[[`${SKIP}-not`], false],
	// Taken as the value of the flag before it, as agy does.
	[['--project', SKIP], false],
	[['--project', SKIP, SKIP], true],
	// agy refuses to start with these: nothing after them counts.
	[['--', SKIP], false],
	[['word', SKIP], false]
] as [string[], boolean | null][])('%j skips approvals: %p', (args, expected) => expect(agySkips(args)).toBe(expected));

test.each([
	[[], 'auto', ['--mode', 'auto']],
	[['--mode', 'plan'], 'plan', []],
	[['--mode', 'plan', '--mode=accept-edits'], 'plan', ['--mode', 'plan']],
	[[], 'request-review', ['--settings', ASKS]],
	[['-mode', 'plan'], 'request-review', ['--mode=', '--settings', ASKS]],
	[['--mode', 'plan', '--mode=', '--settings', ASKS], 'request-review', []],
	[['--settings', ASKS], 'plan', ['--mode', 'plan']],
	[['--settings', '/some/file.json'], 'request-review', null],
	[['--settings', '/some/file.json'], 'plan', ['--mode', 'plan']]
] as [string[], AgyMode, string[] | null][])('%j comes back in %s with %j', (stored, mode, expected) => expect(agyModeArgs(stored, mode)).toEqual(expected));

/** Run the recorder as agy runs its status line command: under `sh -c`, in a process named agy. */
function recorded(input: object, args: string[] = [], name = 'agy') {
	const program = join(dir, name);
	rmSync(program, { force: true });
	// The kernel names a script's process after the script.
	writeFileSync(program, '#!/bin/bash\nsh -c "bash $RECORDER; true"\ntrue\n', { mode: 0o755 });
	const env = { PATH: process.env.PATH ?? '', RECORDER: join(import.meta.dir, '../../scripts/usage-recorder.sh'), LAT_USAGE_DIR: join(dir, 'usage') };
	const run = Bun.spawnSync([program, ...args], { env, stdin: Buffer.from(JSON.stringify({ session_id: 's-1', ...input })) });
	return { pid: run.pid, kept: JSON.parse(readFileSync(join(dir, 'usage/s-1.json'), 'utf8')) };
}
const AGY = { product: 'antigravity', agent_state: 'idle', plan_tier: 'Google AI Pro', email: 'someone@example.com' };
const state = () => readAgyState({ usageDir: join(dir, 'usage') }, 's-1');

test('the recorder keeps the mode, the skip and the PID of the agy it runs under, and nothing else of it', () => {
	const { pid, kept } = recorded({ ...AGY, cycle_mode: 'plan' }, [SKIP, '--prompt-interactive', '祕密的第一句話']);
	expect(kept.agy).toEqual({ pid: pid ?? expect.any(Number), skip: true, sandbox: false, settings: false, mode: 'plan' });
	expect(JSON.stringify(kept)).not.toMatch(/祕密|someone@example/);
	expect(state()).toMatchObject({ mode: 'plan', skip: true });
	expect(readAgyState({ usageDir: join(dir, 'usage') }, 's-2')).toBeNull();
});

test('a missing mode is the one that asks each time only once agy knows the account', () => {
	recorded(AGY);
	expect(state()).toMatchObject({ mode: 'request-review', skip: false });
	const { plan_tier: _, ...starting } = AGY;
	recorded(starting);
	expect(state()).toMatchObject({ mode: null, skip: false });
});

test('the recorder reads the skip as agy does', () => {
	recorded(AGY, [SKIP, `${SKIP}=false`]);
	expect(state()?.skip).toBe(false);
	recorded(AGY, [`${SKIP}=maybe`]);
	expect(state()?.skip).toBeNull();
});

test('the recorder tells whether there was a sandbox or settings, never which, and takes values as agy does', () => {
	const { kept } = recorded(AGY, ['-sandbox=true', '--settings={"secret":"x1y2"}', '--project', SKIP]);
	expect(kept.agy).toMatchObject({ sandbox: true, settings: true, skip: false });
	expect(JSON.stringify(kept)).not.toContain('x1y2');
	expect(recorded(AGY, ['--sandbox', '--settings', ASKS, '--sandbox=false']).kept.agy).toMatchObject({ sandbox: false, settings: false });
	expect(recorded(AGY, ['--', '--sandbox']).kept.agy).toMatchObject({ sandbox: false });
});

test('without an agy above it nothing is told of the skip; a Claude has no such record', () => {
	recorded({ ...AGY, cycle_mode: 'auto' }, [], 'other');
	expect(state()).toMatchObject({ mode: 'auto', skip: null, pid: null });
	expect(recorded({ context_window: { used_percentage: 1 } }, [SKIP]).kept).not.toHaveProperty('agy');
	expect(state()).toBeNull();
});
