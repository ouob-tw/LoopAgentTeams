// Whether a folder is in a Git project, found the way LAT itself finds a workspace root: the
// nearest folder up the tree that holds a `.git` entry (a directory, or a file in a worktree).
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runCommand } from './external.ts';

const GIT_INIT_TIMEOUT_MS = 30_000;
const GIT_READ_TIMEOUT_MS = 10_000;

/** The Git project root that holds this absolute folder, or null when there is none. */
export function gitRoot(folder: string): string | null {
	for (let path = folder; ; path = dirname(path)) {
		if (existsSync(join(path, '.git'))) return path;
		if (dirname(path) === path) return null;
	}
}

/** The project folder as the spawn tool names it (hcom-spawn's workspace.py): the main project of
 *  the Git work tree holding `folder`, so a worktree counts as its main project; null outside Git. */
export async function mainProject(folder: string): Promise<string | null> {
	const run = await runCommand(['git'], ['-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], { timeoutMs: GIT_READ_TIMEOUT_MS });
	// The first line is printed even where the second fails, as inside a `.git` folder.
	const [common, top] = run.stdout.split('\n').filter(Boolean);
	if (!common) return null;
	return basename(common) === '.git' ? dirname(common) : (top ?? null); // the second is a submodule's
}

/** Run `git init` once in the folder. Resolves with why it failed, or null when it succeeded. */
export async function gitInit(folder: string): Promise<string | null> {
	const result = await runCommand(['git'], ['init'], { timeoutMs: GIT_INIT_TIMEOUT_MS, cwd: folder });
	return result.failure;
}
