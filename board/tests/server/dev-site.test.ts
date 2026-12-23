// scripts/dev-site.sh (#1042) on a port the system picks: deploy.sh's build-only route runs for real,
// with a copy of build-test/ standing in for the install and the vite build. Never port 7100 or 7110.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOARD_DIR, BUILD_DIR, PASSWORD, until } from '../harness.ts';
import { withOwner } from '../with-owner.ts';

const SCRIPT = join(BOARD_DIR, 'scripts/dev-site.sh');
let dir: string;
let env: Record<string, string>;
const started: ChildProcess[] = [];

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'lat-dev-site-test-'));
	writeFileSync(join(dir, 'private.md'), '測試伺服器請使用 7110 PORT， ALLOW one.example.test,two.example.test domain\n');
	env = {
		...(process.env as Record<string, string>),
		LAT_DEV_SITE_DIR: join(dir, 'site'),
		LAT_DEV_SITE_PORT: '0',
		LAT_DEV_SITE_BIND: '127.0.0.1',
		LAT_PRIVATE_FILE: join(dir, 'private.md'),
		LAT_DEPLOY_INSTALL: 'true',
		LAT_DEPLOY_BUILD: `mkdir -p "$LAT_BOARD_BUILD_DIR" && cp -a '${join(BOARD_DIR, BUILD_DIR)}/.' "$LAT_BOARD_BUILD_DIR"`
	};
});
afterEach(() => {
	for (const child of started.splice(0)) child.kill('SIGTERM');
	spawnSync('bash', [SCRIPT, 'stop'], { env, timeout: 40_000 });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function open(commit = 'HEAD') {
	const child = spawn(...withOwner(['bash', SCRIPT, commit], 'TERM'), { env, stdio: ['ignore', 'pipe', 'pipe'] });
	started.push(child);
	let output = '';
	child.stdout!.on('data', (chunk) => (output += chunk));
	child.stderr!.on('data', (chunk) => (output += chunk));
	await until(() => {
		if (child.exitCode !== null) throw new Error(`dev-site exited ${child.exitCode}:\n${output}`);
		return output.includes('關閉：Ctrl-C');
	}, 60_000, 'the dev site');
	const link = /http:\/\/one\.example\.test:(\d+)\/login\/test#(\S+)/.exec(output)!;
	return { child, output, url: `http://127.0.0.1:${link[1]}`, port: link[1]!, code: link[2]! };
}

const post = (url: string, path: string, body: unknown, cookie = '') =>
	fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
const listens = (url: string) => fetch(`${url}/login`).then(() => true, () => false);
const gone = (url: string) => until(async () => !(await listens(url)) || undefined, 15_000, 'the port to be released');
const runs = () => readdirSync(join(dir, 'site')).filter((name) => name.startsWith('run-'));
const exited = (child: ChildProcess) => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(null) : child.once('exit', resolve)));

test('shows the named commit on fake data behind one test login, and stop releases everything', async () => {
	const site = await open();
	const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: BOARD_DIR, encoding: 'utf8' }).stdout.trim();
	expect(site.output).toContain(`DEV SITE READY  ${head.slice(0, 8)}`);
	expect(site.output).toContain(`http://two.example.test:${site.port}/`);
	// The password the demo and the tests share does not open a test site.
	expect((await post(site.url, '/api/login', { password: PASSWORD })).status).toBe(401);
	const login = await post(site.url, '/api/login/test', { code: site.code });
	expect(login.status).toBe(200);
	const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
	expect((await post(site.url, '/api/login/test', { code: site.code })).status).toBe(401);
	const board = (await (await fetch(`${site.url}/api/board`, { headers: { cookie } })).json()) as { controllers: { hcomName: string }[] };
	expect(board.controllers.map((c) => c.hcomName).sort()).toEqual(['luna', 'rana']);
	// The 資源 tab reads the made-up host, not this one.
	const resources = await (await fetch(`${site.url}/api/resources`, { headers: { cookie } })).json() as { memory: { total: number } };
	expect(resources.memory.total).toBe(8 * 1024 ** 3);

	expect(spawnSync('bash', [SCRIPT, 'stop'], { env, timeout: 40_000 }).status).toBe(0);
	await exited(site.child);
	await gone(site.url);
	expect(runs()).toEqual([]);
}, 120_000);

test('a second start closes the first; a mistyped commit and a killed start leave nothing behind', async () => {
	const first = await open();
	const mistyped = spawnSync('bash', [SCRIPT, 'no-such-commit'], { env, encoding: 'utf8', timeout: 40_000 });
	expect(mistyped.status).toBe(1);
	expect(await listens(first.url)).toBe(true);

	const second = await open();
	await exited(first.child);
	await gone(first.url);
	expect(runs()).toHaveLength(1);
	// The first site's link means nothing on the second.
	expect((await post(second.url, '/api/login/test', { code: first.code })).status).toBe(401);

	second.child.kill('SIGKILL');
	await gone(second.url);
	// The demo cleans up after its killed parent; the next command removes what is left.
	await Bun.sleep(1_000);
	expect(spawnSync('bash', [SCRIPT, 'stop'], { env, timeout: 40_000 }).status).toBe(0);
	expect(runs()).toEqual([]);
	// Nothing of either site still runs.
	const left = readdirSync('/proc').filter((pid) => {
		try {
			return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(join(dir, 'site'));
		} catch {
			return false;
		}
	});
	expect(left).toEqual([]);
	expect(existsSync(join(dir, 'site'))).toBe(true);
}, 180_000);
