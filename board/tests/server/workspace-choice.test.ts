// The automatic workspace choice of the board and of the spawn tool (workspace.py), each on the
// same Herdr lists (#1050). Real Git repositories and the fake Herdr; nothing touches a real one.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { loadConfig, type BoardConfig } from '../../src/lib/server/config.ts';
import { chooseWorkspace } from '../../src/lib/server/herdr.ts';
import { NODE, uvPython } from '../harness.ts';
import cases from '../fixtures/workspace-choice-cases.json';

const SPAWN = join(import.meta.dir, '../../../skills/local/hcom-spawn/scripts/workspace.py');
const FAKE = join(import.meta.dir, '../fake-herdr.mjs');
const PYTHON = uvPython();
const made: string[] = [];
afterAll(() => made.forEach((path) => rmSync(path, { recursive: true, force: true })));

interface Case {
	name: string;
	project: string;
	from?: string;
	workspaces: (string | number)[][];
	panes: string[][];
	mapping?: object;
	mappingText?: string;
	expected: string;
}

function temporary(base: string): string {
	const path = realpathSync(mkdtempSync(join(base, 'lat-board-choice-')));
	made.push(path);
	return path;
}

function git(cwd: string, ...args: string[]) {
	const done = Bun.spawnSync(['git', '-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
	if (done.exitCode !== 0) throw new Error(done.stderr.toString());
}

/** The folders a case names, a fake Herdr holding its lists and both sides' settings. */
function setUp(spec: Case) {
	const root = temporary(tmpdir());
	// A project outside Git has to be outside the temporary folders too: there the board keeps its
	// old rule and the spawn tool stays where its caller is.
	const plain = temporary('/var/tmp');
	const folders: Record<string, string> = { plain: join(plain, 'plain'), 'plain/sub': join(plain, 'plain/sub'), other: join(root, 'other') };
	mkdirSync(folders['plain/sub'], { recursive: true });
	mkdirSync(folders.other);
	const main = join(root, spec.project === 'plain' ? 'unused' : spec.project);
	for (const repo of [main, `${main}-side`]) {
		mkdirSync(repo);
		git(repo, 'init', '-q');
		git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
	}
	git(main, 'worktree', 'add', '-q', join(root, 'worktree'));
	mkdirSync(join(main, 'sub'));
	folders[spec.project] ??= main;
	folders[`${spec.project}/sub`] ??= join(main, 'sub');
	folders[`${spec.project}-side`] = `${main}-side`;
	folders.worktree = join(root, 'worktree');

	const config = join(root, 'config');
	mkdirSync(join(config, 'hcom-spawn'), { recursive: true });
	const mapping = spec.mappingText ?? (spec.mapping && JSON.stringify(spec.mapping).replace('$PROJECT', main));
	if (mapping) writeFileSync(join(config, 'hcom-spawn/workspaces.json'), mapping);
	const herdr = join(root, 'herdr');
	mkdirSync(herdr);
	writeFileSync(join(herdr, 'herdr.json'), JSON.stringify({
		workspaces: spec.workspaces.map(([workspace_id, number, label]) => ({ workspace_id, number, label })),
		panes: spec.panes.map(([workspace_id, cwd, front]) => ({ workspace_id, cwd: folders[cwd], ...(front ? { foreground_cwd: folders[front] } : {}) })),
		created: 'wNew'
	}));
	const env = { HOME: join(root, 'home'), XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, 'state') };
	return { root, herdr, env, folder: folders[spec.from ?? spec.project], project: folders[spec.project] };
}

const creations = (herdr: string): string[][] => {
	const log = join(herdr, 'herdr-calls.jsonl');
	const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : [];
	return calls.filter((call) => call[0] === 'workspace' && call[1] === 'create');
};

const expected = (spec: Case, project: string) =>
	spec.expected === 'new'
		? { id: 'wNew', created: [['workspace', 'create', '--cwd', project, '--label', basename(project), '--no-focus']] }
		: { id: spec.expected, created: [] };

const boardConfig = (env: Record<string, string>, herdr: string): BoardConfig =>
	loadConfig({ ...env, LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, FAKE, herdr]) });

for (const spec of cases as Case[]) {
	test(`board: ${spec.name}`, async () => {
		const { herdr, env, folder, project } = setUp(spec);
		const choice = await chooseWorkspace(boardConfig(env, herdr), folder);
		expect(choice).toMatchObject({ ok: true });
		expect({ id: choice.ok ? choice.id : '', created: creations(herdr) }).toEqual(expected(spec, project));
	});

	test(`spawn tool: ${spec.name}`, () => {
		const { root, herdr, env, folder, project } = setUp(spec);
		const bin = join(root, 'bin');
		mkdirSync(bin);
		writeFileSync(join(bin, 'herdr'), `#!/bin/sh\nexec '${NODE}' '${FAKE}' '${herdr}' "$@"\n`);
		chmodSync(join(bin, 'herdr'), 0o700);
		const run = Bun.spawnSync([PYTHON, SPAWN, 'ensure', folder], {
			env: { ...env, PATH: `${bin}:${dirname(Bun.which('git')!)}`, HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'wCaller' }
		});
		expect(run.exitCode).toBe(0);
		expect({ id: run.stdout.toString().trim(), created: creations(herdr) }).toEqual(expected(spec, project));
	});
}

// Home and temporary folders belong to no project. The spawn tool stays in its caller's workspace;
// the board has none, so it keeps the rule it had: most panes under the folder, else a new one.
for (const where of ['home', 'temporary']) {
	test(`board: a ${where} folder keeps the most-panes rule, whatever the names say`, async () => {
		const root = temporary(where === 'home' ? '/var/tmp' : tmpdir());
		const folder = join(root, 'me');
		const herdr = join(root, 'herdr');
		mkdirSync(join(folder, 'sub'), { recursive: true });
		mkdirSync(herdr);
		writeFileSync(join(herdr, 'herdr.json'), JSON.stringify({
			workspaces: [{ workspace_id: 'w1', number: 1, label: 'me' }, { workspace_id: 'w2', number: 2, label: 'STUDY' }],
			panes: [{ workspace_id: 'w2', cwd: join(folder, 'sub') }, { workspace_id: 'w1', cwd: root }],
			created: 'wNew'
		}));
		const env = { HOME: where === 'home' ? folder : join(root, 'home') };
		expect(await chooseWorkspace(boardConfig(env, herdr), folder)).toMatchObject({ ok: true, id: 'w2', created: false });
	});
}

// Waking a controller prefers none; 接回 and a relaunch prefer the workspace the agent was in.
test('board: a preferred workspace that is still there stays, one that is gone gives way to the same rule', async () => {
	const spec = (cases as Case[])[0];
	const { herdr, env, folder } = setUp(spec);
	const config = boardConfig(env, herdr);
	expect(await chooseWorkspace(config, folder, 'w1')).toMatchObject({ ok: true, id: 'w1' });
	expect(await chooseWorkspace(config, folder, 'wGone')).toMatchObject({ ok: true, id: 'w2' });
	expect(creations(herdr)).toEqual([]);
});
