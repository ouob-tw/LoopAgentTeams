// Which GitHub repository a project's tickets are in, as its `docs/agents/issue-tracker.md` says,
// and that repository's newest number, asked of GitHub once a day and kept in the state directory.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { IssueTracker } from '../board/issue-links.ts';
import type { BoardConfig } from './config.ts';
import { runCommand } from './external.ts';
import { gitRoot } from './git.ts';
import { ownEnv } from './hcom.ts';
import { exceptionFields, log } from './log.ts';
import { writeJson } from './state-file.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** After GitHub could not be asked, how long until it is asked again. */
const RETRY_MS = 10 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 10_000;
const FILE = 'issue-trackers.json';

const REPO = '[A-Za-z0-9][\\w.-]*/[A-Za-z0-9][\\w.-]*[A-Za-z0-9_-]';
const PASSED = new RegExp(`(?:-R|--repo)[ =](${REPO})`);
const REMOTE = new RegExp(`github\\.com[:/](${REPO}?)(?:\\.git)?/?\\s`, 'g');

/** The repository the document names: the first its commands pass with `-R`, as later ones may be
 *  the code's own, for pull requests. `remote` when it says GitHub and names none, which leaves it
 *  to the clone's remote; null when the tickets are not on GitHub or it cannot be told. */
export function documentRepo(text: string): { repo: string } | 'remote' | null {
	const passed = PASSED.exec(text);
	if (passed) return { repo: passed[1]! };
	return /^# Issue tracker: GitHub\b/m.test(text) ? 'remote' : null;
}

/** The one GitHub repository `git remote -v` lists; null for none, or for several. */
export function remoteRepo(remotes: string): string | null {
	const found = new Set([...`${remotes}\n`.matchAll(REMOTE)].map((match) => match[1]!.replace(/\.git$/, '')));
	return found.size === 1 ? [...found][0]! : null;
}

/** The repository of the tickets of the project with this root; null when it cannot be told. */
async function trackerRepo(root: string): Promise<string | null> {
	let text: string;
	try {
		text = readFileSync(join(root, 'docs/agents/issue-tracker.md'), 'utf8');
	} catch {
		return null;
	}
	const named = documentRepo(text);
	if (named !== 'remote') return named?.repo ?? null;
	const run = await runCommand(['git'], ['remote', '-v'], { cwd: root, env: ownEnv(), timeoutMs: COMMAND_TIMEOUT_MS });
	return run.failure === null ? remoteRepo(run.stdout) : null;
}

/** The names of the other Git projects beside this one, or beside the checkout it is a worktree of. */
function neighbours(root: string): string[] {
	let project = root;
	try {
		project = /^gitdir: (.+)\/\.git\/worktrees\//.exec(readFileSync(join(root, '.git'), 'utf8'))?.[1] ?? root;
	} catch {
		// A folder of its own, as a checkout that is not a worktree has, or no Git project.
	}
	const parent = dirname(project);
	try {
		return readdirSync(parent).filter((name) => name !== basename(project) && existsSync(join(parent, name, '.git')));
	} catch {
		return [];
	}
}

/** A repository's newest number, and when it was read. */
type Kept = Record<string, { max: number; at: number }>;
type TrackerConfig = Pick<BoardConfig, 'ghCommand' | 'stateDir' | 'now'>;

function readKept(stateDir: string): Kept {
	try {
		const kept: unknown = JSON.parse(readFileSync(join(stateDir, FILE), 'utf8'));
		if (typeof kept !== 'object' || kept === null) return {};
		return Object.fromEntries(Object.entries(kept as Kept).filter(([, entry]) => Number.isInteger(entry?.max) && Number.isFinite(entry?.at)));
	} catch {
		return {};
	}
}

/** Reads under way, so pages opened together ask GitHub once. By state directory and repository. */
const asking = new Map<string, Promise<number | null>>();
/** When a read last failed, by the same key. */
const failedAt = new Map<string, number>();

/** The newest issue or pull request number (they share one count): at most a day old, or the last
 *  one read when GitHub cannot be asked; null when it never could be. */
function newestNumber(config: TrackerConfig, repo: string): Promise<number | null> {
	const kept = readKept(config.stateDir)[repo];
	const key = `${config.stateDir}\0${repo}`;
	const since = (at: number | undefined) => (at === undefined ? Infinity : Math.abs(config.now() - at));
	if (since(kept?.at) < DAY_MS || since(failedAt.get(key)) < RETRY_MS) return Promise.resolve(kept?.max ?? null);
	let read = asking.get(key);
	if (!read) {
		read = askNewest(config, repo)
			.then((max) => {
				if (max === null) failedAt.set(key, config.now());
				else failedAt.delete(key);
				return max ?? kept?.max ?? null;
			})
			.finally(() => asking.delete(key));
		asking.set(key, read);
	}
	return read;
}

async function askNewest(config: TrackerConfig, repo: string): Promise<number | null> {
	const path = `repos/${repo}/issues?state=all&per_page=1&sort=created&direction=desc`;
	const run = await runCommand(config.ghCommand, ['api', path, '--jq', '.[0].number // 0'], {
		env: { ...ownEnv(), GH_PROMPT_DISABLED: '1' },
		timeoutMs: COMMAND_TIMEOUT_MS
	});
	const said = run.stdout.trim();
	if (run.failure !== null || !/^\d+$/.test(said)) {
		log('WARNING', 'board.issues', 'issue_number_read_failed', { repo, reason: run.failure ?? 'not a number' });
		return null;
	}
	const max = Number(said);
	try {
		writeJson(join(config.stateDir, FILE), { ...readKept(config.stateDir), [repo]: { max, at: config.now() } });
	} catch (error) {
		// Not kept: this page gets its links all the same, and the next one asks again.
		log('ERROR', 'board.issues', 'issue_number_not_kept', { repo, ...exceptionFields(error) });
	}
	return max;
}

/** The tracker of the project this folder is in; null when its ticket numbers cannot be linked. */
export async function issueTracker(config: TrackerConfig, folder: string): Promise<IssueTracker | null> {
	const root = gitRoot(folder) ?? folder;
	const repo = await trackerRepo(root);
	if (repo === null) return null;
	const max = await newestNumber(config, repo);
	return max === null ? null : { repo, max, projects: neighbours(root) };
}
