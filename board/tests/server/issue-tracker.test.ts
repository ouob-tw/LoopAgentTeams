// The tracker behind a folder's ticket numbers, through the board server with a fake GitHub CLI:
// read from the project's own document, its newest number asked once a day and kept on a failure.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DAY, jsonLines, startFixture, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;
const START = Date.parse('2026-12-19T00:00:00.000Z');

beforeAll(async () => {
	fixture = await startFixture();
	fixture.setClock(START);
	cookie = await fixture.login();
});
afterAll(() => fixture?.cleanup());

function project(name: string, document: string | null, remote?: string): string {
	const root = join(fixture.dir, 'projects', name);
	mkdirSync(join(root, 'docs/agents'), { recursive: true });
	expect(spawnSync('git', ['init', '-q'], { cwd: root }).status).toBe(0);
	if (remote) expect(spawnSync('git', ['remote', 'add', 'origin', remote], { cwd: root }).status).toBe(0);
	if (document !== null) writeFileSync(join(root, 'docs/agents/issue-tracker.md'), document);
	return root;
}
const newest = (numbers: Record<string, number>) => writeFileSync(join(fixture.dir, 'gh.json'), JSON.stringify(numbers));
const calls = () => (existsSync(join(fixture.dir, 'gh-calls.jsonl')) ? jsonLines(join(fixture.dir, 'gh-calls.jsonl')) : []);
const ask = (folder: string, useCookie = cookie) => fixture.fetch(`/api/issue-tracker?folder=${encodeURIComponent(folder)}`, { cookie: useCookie });
const answer = async (folder: string) => ((await (await ask(folder)).json()) as { tracker: { repo: string; max: number; projects: string[] } | null }).tracker;
/** Without the neighbours, which have a test of their own. */
const tracker = async (folder: string) => {
	const found = await answer(folder);
	return found && { repo: found.repo, max: found.max };
};

test('the newest number is asked once a day, and the last one stays when GitHub cannot be asked', async () => {
	const root = project('work', '# Issue tracker: GitHub\nalways pass `-R someone/work`; `gh pr view -R someone/code`\n');
	mkdirSync(join(root, 'src/deep'), { recursive: true });
	newest({ 'someone/work': 951 });
	const before = calls().length;
	// Pages opened together, one of an agent in a folder further down, share one question.
	expect(await Promise.all([tracker(root), tracker(join(root, 'src/deep'))])).toEqual([
		{ repo: 'someone/work', max: 951 },
		{ repo: 'someone/work', max: 951 }
	]);
	newest({ 'someone/work': 960 });
	fixture.setClock(START + DAY - 60_000);
	expect(await tracker(root)).toEqual({ repo: 'someone/work', max: 951 });
	expect(calls().length).toBe(before + 1);

	fixture.setClock(START + DAY + 60_000);
	expect(await tracker(root)).toEqual({ repo: 'someone/work', max: 960 });
	expect(calls().length).toBe(before + 2);

	newest({});
	fixture.setClock(START + 2 * DAY + 120_000);
	expect(await tracker(root)).toEqual({ repo: 'someone/work', max: 960 });
	// Failed a moment ago: not asked again at once.
	expect(await tracker(root)).toEqual({ repo: 'someone/work', max: 960 });
	expect(calls().length).toBe(before + 3);
	newest({ 'someone/work': 970 });
	fixture.setClock(START + 2 * DAY + 15 * 60_000);
	expect(await tracker(root)).toEqual({ repo: 'someone/work', max: 970 });
});

test('a GitHub document that names no repository means the clone\'s own', async () => {
	newest({ 'someone/cloned': 12 });
	expect(await tracker(project('cloned', '# Issue tracker: GitHub\n', 'git@github.com:someone/cloned.git'))).toEqual({ repo: 'someone/cloned', max: 12 });
});

test('without a tracker on GitHub, or a number ever read, there is none and GitHub is not asked in vain', async () => {
	const before = calls().length;
	expect(await tracker(project('bare', null, 'https://github.com/someone/bare'))).toBeNull();
	expect(await tracker(project('local', '# Issue tracker: Local Markdown\n', 'https://github.com/someone/local'))).toBeNull();
	expect(await tracker(project('no-remote', '# Issue tracker: GitHub\n'))).toBeNull();
	expect(await tracker(join(fixture.dir, 'not-there'))).toBeNull();
	expect(calls().length).toBe(before);
	expect(await tracker(project('unread', '# Issue tracker: GitHub\n-R someone/unread\n'))).toBeNull();
	expect(calls().length).toBe(before + 1);
});

test('the other projects beside the checkout are named, for a worktree of it too', async () => {
	newest({ 'someone/main': 5 });
	const root = project('main', '# Issue tracker: GitHub\n-R someone/main\n');
	mkdirSync(join(fixture.dir, 'projects/no-git'));
	const git = (...args: string[]) => expect(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root }).status).toBe(0);
	git('add', '.');
	git('commit', '-qm', 'docs');
	git('worktree', 'add', '-q', '.worktrees/one');
	for (const folder of [root, join(root, '.worktrees/one')]) {
		const { projects } = (await answer(folder))!;
		expect(projects).toContain('cloned');
		expect(projects).not.toContain('main');
		expect(projects).not.toContain('no-git');
	}
});

test('a login and an absolute folder are required', async () => {
	expect((await ask('/tmp', '')).status).toBe(401);
	expect((await ask('relative')).status).toBe(400);
	expect((await ask('')).status).toBe(400);
});
