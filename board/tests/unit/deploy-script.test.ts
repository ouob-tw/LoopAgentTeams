// scripts/deploy.sh against a throwaway repository and board folder: the build command is a
// copy, the restart command appends to a log and the "board" is a stand-in server on a free
// port. Nothing here touches the live service, its unit or port 7100.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '../../scripts/deploy.sh');
let dir: string;
let repo: string;
let board: string;
let log: string;
let loginStatus = 200;
let oldOnly = false;
let server: ReturnType<typeof Bun.serve>;

function git(...args: string[]) {
	const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
	if (r.status !== 0) throw new Error(r.stderr);
	return r.stdout;
}

beforeAll(() => {
	server = Bun.serve({ port: 0, fetch: (req) => {
			const live = oldOnly ? readFileSync(join(board, 'build/index.js'), 'utf8') === 'old' : true;
			return new Response('', { status: new URL(req.url).pathname === '/login' ? (live ? loginStatus : 500) : 404 });
		}
	});
	dir = mkdtempSync(join(tmpdir(), 'lat-board-deploy-test-'));
	// A stand-in for trash so the test does not fill the user's trash can.
	mkdirSync(join(dir, 'bin'));
	writeFileSync(join(dir, 'bin/trash'), '#!/bin/sh\nrm -rf "$@"\n');
	chmodSync(join(dir, 'bin/trash'), 0o755);
	repo = join(dir, 'repo');
	board = join(repo, 'board');
	log = join(dir, 'restarts.log');
});
afterAll(() => {
	server.stop(true);
	rmSync(dir, { recursive: true, force: true });
});

function fresh() {
	rmSync(repo, { recursive: true, force: true });
	rmSync(log, { force: true });
	loginStatus = 200;
	oldOnly = false;
	mkdirSync(join(board, 'node_modules'), { recursive: true });
	mkdirSync(join(board, 'build'));
	writeFileSync(join(board, 'build/index.js'), 'old');
	writeFileSync(join(board, 'source.txt'), 'committed');
	writeFileSync(join(repo, '.gitignore'), 'node_modules\nbuild\nbuild-new\nbuild-prev\n');
	git('init', '-q');
	git('add', '-A');
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
	writeFileSync(join(board, 'source.txt'), 'uncommitted edit');
}

// Async: the stand-in board answers from this process, so it must not be blocked while the script waits for it.
async function deploy(env: Record<string, string> = {}) {
	const proc = Bun.spawn(['bash', SCRIPT], {
		stdout: 'pipe',
		stderr: 'pipe',
		env: {
			PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
			HOME: dir,
			TMPDIR: dir,
			LAT_DEPLOY_BOARD_DIR: board,
			LAT_DEPLOY_UNIT: 'lat-board-deploy-test',
			PORT: String(server.port),
			LAT_DEPLOY_WAIT: '2',
			LAT_DEPLOY_INSTALL: 'mkdir node_modules',
			LAT_DEPLOY_BUILD: 'test -d node_modules && mkdir -p "$LAT_BOARD_BUILD_DIR" && cp source.txt "$LAT_BOARD_BUILD_DIR/index.js"',
			LAT_DEPLOY_RESTART: `echo restarted >> ${log}`,
			...env
		}
	});
	const [stderr, status] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	return { status, stderr };
}

/** The stand-in `board` script `bun run board inbox` finds in the committed HEAD. */
function standInBoard(script: string) {
	writeFileSync(join(board, 'package.json'), JSON.stringify({ scripts: { board: 'sh stand-in-board.sh' } }));
	writeFileSync(join(board, 'stand-in-board.sh'), script);
	git('add', 'board/package.json', 'board/stand-in-board.sh');
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'stand-in board');
}

const restarts = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0);
const worktrees = () => git('worktree', 'list').trim().split('\n').length;
const leftovers = () => ['build-new', 'build-prev'].filter((name) => existsSync(join(board, name)));

test('builds the committed HEAD, swaps it in, restarts and keeps nothing behind', async () => {
	fresh();
	const r = await deploy();
	expect(r.status).toBe(0);
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('committed');
	expect(restarts()).toBe(1);
	expect(leftovers()).toEqual([]);
	expect(worktrees()).toBe(1);
});

test('a deploy that succeeds prints the inbox from the committed HEAD', async () => {
	fresh();
	standInBoard('[ "$1" = inbox ] || exit 2\necho "待辦 2"\n');
	writeFileSync(join(board, 'stand-in-board.sh'), 'echo "uncommitted inbox"\n');
	const r = await deploy();
	expect(r.status).toBe(0);
	expect(r.stderr).toContain('待辦 2');
	expect(r.stderr).not.toContain('could not be read');
	expect(r.stderr).not.toContain('uncommitted inbox');
});

test('an inbox that cannot be read gets a hint and the deploy still succeeds', async () => {
	fresh();
	standInBoard('echo "讀不到：輔助工具"\nexit 1\n');
	const r = await deploy();
	expect(r.status).toBe(0);
	expect(r.stderr).toContain('讀不到：輔助工具');
	expect(r.stderr).toContain('the inbox could not be read in full');
	expect(r.stderr).toContain('deployed');
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('committed');
});

test('an inbox that hangs is cut off and the deploy still succeeds', async () => {
	fresh();
	standInBoard('sleep 30\n');
	const r = await deploy();
	expect(r.status).toBe(0);
	expect(r.stderr).toContain('the inbox could not be read in full');
}, 15_000);

test('a failed build leaves build/ alone, does not restart and removes the worktree', async () => {
	fresh();
	const r = await deploy({ LAT_DEPLOY_BUILD: 'mkdir -p "$LAT_BOARD_BUILD_DIR" && exit 1' });
	expect(r.status).toBe(1);
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('old');
	expect(restarts()).toBe(0);
	expect(leftovers()).toEqual([]);
	expect(worktrees()).toBe(1);
});

test('a build that produces no index.js is a failure before the swap', async () => {
	fresh();
	const r = await deploy({ LAT_DEPLOY_BUILD: 'true' });
	expect(r.status).toBe(1);
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('old');
	expect(restarts()).toBe(0);
});

test('a login page that never answers 200 puts the previous build back and restarts again', async () => {
	fresh();
	loginStatus = 500;
	const r = await deploy();
	expect(r.status).toBe(1);
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('old');
	expect(restarts()).toBe(2);
	expect(leftovers()).toEqual([]);
	expect(worktrees()).toBe(1);
});

test('a rollback that brings the login page back says the previous build is running', async () => {
	fresh();
	oldOnly = true;
	const r = await deploy();
	expect(r.status).toBe(1);
	expect(r.stderr).toContain('previous build restored and running');
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('old');
	expect(restarts()).toBe(2);
});

test('a rollback whose restart does not bring the login page back does not claim it is running', async () => {
	fresh();
	loginStatus = 500;
	const r = await deploy();
	expect(r.status).toBe(1);
	expect(r.stderr).not.toContain('restored and running');
	expect(r.stderr).toContain('check the service');
});

test('a failed first rename stops before the restart and leaves build/ and its contents alone', async () => {
	fresh();
	writeFileSync(join(dir, 'bin/mv'), '#!/bin/sh\nfor last; do :; done\ncase "$last" in *build-prev) exit 62;; esac\nexec /bin/mv "$@"\n');
	chmodSync(join(dir, 'bin/mv'), 0o755);
	try {
		const r = await deploy();
		expect(r.status).toBe(1);
		expect(r.stderr).not.toContain('deployed');
		expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('old');
		expect(existsSync(join(board, 'build/build-new'))).toBe(false);
		expect(restarts()).toBe(0);
		expect(leftovers()).toEqual([]);
	} finally {
		rmSync(join(dir, 'bin/mv'));
	}
});

test('a failed rename into place puts the live build back', async () => {
	fresh();
	writeFileSync(join(dir, 'bin/mv'), '#!/bin/sh\ncase "$2" in *build-new) exit 1;; esac\nexec /bin/mv "$@"\n');
	chmodSync(join(dir, 'bin/mv'), 0o755);
	try {
		const r = await deploy();
		expect(r.status).toBe(1);
		expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('old');
		expect(restarts()).toBe(0);
		expect(leftovers()).toEqual([]);
	} finally {
		rmSync(join(dir, 'bin/mv'));
	}
});

test('the default restart command restarts the named systemd user unit', async () => {
	fresh();
	const stub = join(dir, 'bin/systemctl');
	writeFileSync(stub, `#!/bin/sh\necho "$@" >> ${log}\n`);
	chmodSync(stub, 0o755);
	const r = await deploy({ LAT_DEPLOY_UNIT: 'lat-board-test', LAT_DEPLOY_RESTART: '' });
	expect(r.status).toBe(0);
	expect(readFileSync(log, 'utf8').split('\n')).toContain('--user restart lat-board-test');
	rmSync(stub);
});

test('LAT_DEPLOY_COMMIT builds that commit, not HEAD, and leaves the main workspace alone', async () => {
	fresh();
	const first = git('rev-parse', 'HEAD').trim();
	writeFileSync(join(board, 'source.txt'), 'second');
	git('add', '-A');
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'second');
	writeFileSync(join(board, 'source.txt'), 'uncommitted edit');
	const headBefore = git('rev-parse', 'HEAD');
	const branchBefore = git('branch', '--show-current');
	const r = await deploy({ LAT_DEPLOY_COMMIT: first });
	expect(r.status).toBe(0);
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('committed');
	expect(r.stderr).toContain(`deployed ${first.slice(0, 7)}`);
	expect(git('rev-parse', 'HEAD')).toBe(headBefore);
	expect(git('branch', '--show-current')).toBe(branchBefore);
	expect(readFileSync(join(board, 'source.txt'), 'utf8')).toBe('uncommitted edit');
	expect(leftovers()).toEqual([]);
	expect(worktrees()).toBe(1);
});

test('a commit that does not exist stops before touching build/ or restarting', async () => {
	fresh();
	const r = await deploy({ LAT_DEPLOY_COMMIT: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' });
	expect(r.status).toBe(1);
	expect(r.stderr).toContain('commit not found');
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('old');
	expect(restarts()).toBe(0);
	expect(leftovers()).toEqual([]);
	expect(worktrees()).toBe(1);
});

test("the earlier builds' browser source maps stay beside the new build's, the new one's winning, until they are a month old", async () => {
	fresh();
	const maps = (build: string) => join(board, build, 'sourcemaps/_app/immutable/nodes');
	mkdirSync(maps('build'), { recursive: true });
	writeFileSync(join(maps('build'), '2.earlier.js.map'), 'earlier');
	writeFileSync(join(maps('build'), '2.both.js.map'), 'earlier');
	writeFileSync(join(maps('build'), '2.ancient.js.map'), 'ancient');
	const old = new Date(Date.now() - 40 * 24 * 3600_000);
	utimesSync(join(maps('build'), '2.ancient.js.map'), old, old);
	const build = 'mkdir -p "$LAT_BOARD_BUILD_DIR/sourcemaps/_app/immutable/nodes" && cp source.txt "$LAT_BOARD_BUILD_DIR/index.js"';
	const write = (name: string) => ` && echo new > "$LAT_BOARD_BUILD_DIR/sourcemaps/_app/immutable/nodes/${name}"`;

	const r = await deploy({ LAT_DEPLOY_BUILD: build + write('2.new.js.map') + write('2.both.js.map') });

	expect(r.status).toBe(0);
	expect(readdirSync(maps('build')).sort()).toEqual(['2.both.js.map', '2.earlier.js.map', '2.new.js.map']);
	expect(readFileSync(join(maps('build'), '2.both.js.map'), 'utf8')).toBe('new\n');
	expect(readFileSync(join(maps('build'), '2.earlier.js.map'), 'utf8')).toBe('earlier');
	expect(leftovers()).toEqual([]);
});

test('a number of days to keep source maps that is not a whole number stops before anything is built', async () => {
	fresh();
	const r = await deploy({ LAT_DEPLOY_MAPS_DAYS: 'thirty' });
	expect(r.status).toBe(1);
	expect(r.stderr).toContain('LAT_DEPLOY_MAPS_DAYS');
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('old');
	expect(restarts()).toBe(0);
	expect(worktrees()).toBe(1);
});

test('a deploy reports the commit it built to the caller that asked', async () => {
	fresh();
	const proof = join(dir, 'proof');
	rmSync(proof, { force: true });
	expect((await deploy({ LAT_RELEASE_PROOF: proof })).status).toBe(0);
	expect(readFileSync(proof, 'utf8').trim()).toBe(git('rev-parse', 'HEAD').trim());
});

// The real install: a `file:` package, so nothing is fetched.
test('the build has the lockfile versions, not what the main checkout installed', async () => {
	fresh();
	mkdirSync(join(board, 'vendor/pkg'), { recursive: true });
	writeFileSync(join(board, 'vendor/pkg/package.json'), '{"name":"pkg","version":"1.0.0"}');
	writeFileSync(join(board, 'package.json'), '{"name":"b","dependencies":{"pkg":"file:./vendor/pkg"}}');
	const lock = spawnSync('bun', ['install'], { cwd: board, encoding: 'utf8' });
	expect(lock.status).toBe(0);
	git('add', 'board/vendor', 'board/package.json', 'board/bun.lock');
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'packages');
	// The main checkout now has another version installed.
	rmSync(join(board, 'node_modules'), { recursive: true, force: true });
	mkdirSync(join(board, 'node_modules/pkg'), { recursive: true });
	writeFileSync(join(board, 'node_modules/pkg/package.json'), '{"name":"pkg","version":"9.0.0"}');
	const build = 'mkdir -p "$LAT_BOARD_BUILD_DIR" && cp node_modules/pkg/package.json "$LAT_BOARD_BUILD_DIR/index.js"';
	const real = { LAT_DEPLOY_INSTALL: 'bun install --frozen-lockfile', LAT_DEPLOY_BUILD: build };
	const preview = join(dir, 'preview-build');
	const only = await deploy({ ...real, LAT_DEPLOY_BUILD_ONLY: preview });
	expect(only.status).toBe(0);
	expect(readFileSync(join(preview, 'index.js'), 'utf8')).toContain('1.0.0');
	expect(readFileSync(join(preview, 'release-commit'), 'utf8').trim()).toBe(git('rev-parse', 'HEAD').trim());
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toBe('old');
	expect(restarts()).toBe(0);
	expect((await deploy(real)).status).toBe(0);
	expect(readFileSync(join(board, 'build/index.js'), 'utf8')).toContain('1.0.0');
});
