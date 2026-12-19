// When agy's hooks.json counts as having a working host-guard (#951).
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agyGuarded } from '../../src/lib/server/agy-guard.ts';

const dir = mkdtempSync(join(tmpdir(), 'agy-guard-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = join(dir, 'hooks.json');
const adapter = join(dir, 'agy-hook.py');
const guard = join(dir, 'host-guard.py');
writeFileSync(adapter, '');
writeFileSync(guard, '');

const hook = (command: string, matcher = '^(run_command)$', enabled?: boolean) => ({
	other: { Stop: [{ type: 'command', command: 'true' }] },
	'host-guard': { enabled, PreToolUse: [{ matcher, hooks: [{ command }] }] }
});
const COMMAND = `uv run python ${adapter} run --timeout 25 ${guard} hook`;

test.each([
	['installed', hook(COMMAND), true],
	['for every tool', hook(COMMAND, '*'), true],
	['with quoted paths', hook(`python '${adapter}' run "${guard}" hook`), true],
	['turned off', hook(COMMAND, undefined, false), false],
	['not on shell commands', hook(COMMAND, '^(view_file)$'), false],
	['without the adapter', hook(`python ${guard} hook`), false],
	['with a missing script', hook(COMMAND.replace(guard, join(dir, 'gone/host-guard.py'))), false],
	['with a broken matcher', hook(COMMAND, '('), false],
	['absent', { other: {} }, false],
	['not an object', null, false]
])('host-guard %s', (_, hooks, expected) => {
	writeFileSync(file, JSON.stringify(hooks));
	expect(agyGuarded(file)).toBe(expected);
});

test('a missing hooks.json has no host-guard', () => expect(agyGuarded(join(dir, 'none.json'))).toBe(false));
