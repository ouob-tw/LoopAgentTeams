// scripts/dev-site.sh (#1042) on a port the system picks: deploy.sh's build-only route runs for real,
// with a copy of build-test/ standing in for the install and the vite build. Never port 7100 or 7110.
// The sites need the sandbox the script itself needs; a host without it only checks the refusal.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { BOARD_DIR, BUILD_DIR, PASSWORD, until } from '../harness.ts';
import { withOwner } from '../with-owner.ts';

const SCRIPT = join(BOARD_DIR, 'scripts/dev-site.sh');
const sandbox = spawnSync('bwrap', ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', 'true']).status === 0;
const siteTest = test.skipIf(!sandbox);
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

function start(commit: string, extra: Record<string, string> = {}) {
	const child = spawn(...withOwner(['bash', SCRIPT, commit], 'TERM'), { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
	started.push(child);
	const heard = { child, output: '' };
	child.stdout!.on('data', (chunk) => (heard.output += chunk));
	child.stderr!.on('data', (chunk) => (heard.output += chunk));
	return heard;
}

async function open() {
	const heard = start('HEAD');
	const { child } = heard;
	await until(() => {
		if (child.exitCode !== null) throw new Error(`dev-site exited ${child.exitCode}:\n${heard.output}`);
		return heard.output.includes('關閉：Ctrl-C');
	}, 60_000, 'the dev site');
	const link = /http:\/\/one\.example\.test:(\d+)(\/dev-login\?k=\S+)/.exec(heard.output)!;
	return { child, output: heard.output, url: `http://127.0.0.1:${link[1]}`, port: link[1]!, link: link[2]! };
}

/** Opens the login link as a browser does; the cookie it sets, or '' when the link does nothing. */
async function follow(site: { url: string }, link: string) {
	const response = await fetch(`${site.url}${link}`, { redirect: 'manual' });
	// Without the right key the board answers itself, redirecting to its login page with no cookie.
	return response.headers.getSetCookie()[0]?.split(';')[0] ?? '';
}

const post = (url: string, path: string, body: unknown, cookie = '') =>
	fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
const listens = (url: string) => fetch(`${url}/login`).then(() => true, () => false);
const gone = (url: string) => until(async () => !(await listens(url)) || undefined, 15_000, 'the port to be released');
const runs = () => readdirSync(join(dir, 'site')).filter((name) => name.startsWith('run-'));
const exited = (child: ChildProcess) => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(null) : child.once('exit', resolve)));

siteTest('shows the named commit on fake data, fully usable through one link, and stop releases everything', async () => {
	const site = await open();
	const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: BOARD_DIR, encoding: 'utf8' }).stdout.trim();
	expect(site.output).toContain(`DEV SITE READY  ${head.slice(0, 8)}`);
	expect(site.output).toContain(`http://two.example.test:${site.port}/`);
	// The password the demo and the tests share does not open a test site, and neither does another key.
	expect((await post(site.url, '/api/login', { password: PASSWORD })).status).toBe(401);
	expect(await follow(site, '/dev-login?k=wrong')).toBe('');
	const phone = await follow(site, site.link);
	const computer = await follow(site, site.link);
	expect(phone).not.toBe(computer);

	const read = async <T>(path: string, cookie: string) => (await (await fetch(`${site.url}${path}`, { headers: { cookie } })).json()) as T;
	const board = await read<{ controllers: { id: string; hcomName: string }[]; inbox: { kind: string; question?: { id: string; revision: number; section_sha256: string } }[] }>('/api/board', phone);
	expect(board.controllers.map((c) => c.hcomName).sort()).toEqual(['luna', 'rana']);
	// Answers a question and changes a setting.
	const luna = board.controllers.find((c) => c.hcomName === 'luna')!;
	const question = board.inbox.find((item) => item.question?.id === 'Q-1')!.question!;
	const answered = await post(site.url, '/api/answers', { controllerId: luna.id, questionId: question.id, revision: question.revision, sectionSha256: question.section_sha256, select: [1], text: '', note: '' }, computer);
	expect(answered.status).toBe(200);
	const setting = await fetch(`${site.url}/api/translate-mode`, { method: 'PUT', headers: { 'content-type': 'application/json', cookie: computer }, body: JSON.stringify({ mode: 'auto' }) });
	expect(setting.status).toBe(200);
	// The 資源 tab reads the made-up host, not this one.
	expect((await read<{ memory: { total: number } }>('/api/resources', phone)).memory.total).toBe(8 * 1024 ** 3);

	// An address no URL can be made of does not take the server down.
	const odd = await fetch(`${site.url}//`, { redirect: 'manual' });
	expect(odd.status).toBeLessThan(500);
	expect(await listens(site.url)).toBe(true);

	// Nothing of the host's files: a folder outside the site is not listed, and no launch reaches it.
	const real = join(dir, 'real-project');
	mkdirSync(join(real, 'inside'), { recursive: true });
	const browsed = await read<{ target: { state: string }; entries: unknown[] }>(`/api/browse?q=${encodeURIComponent(`${real}/`)}`, phone);
	expect(browsed).toMatchObject({ target: { state: 'missing' }, entries: [] });
	const beside = await read<{ entries: { name: string }[] }>(`/api/browse?q=${encodeURIComponent(`${dirname(BOARD_DIR)}/`)}`, phone);
	expect(beside.entries.map((entry) => entry.name)).toEqual(['board']);
	// What the sandbox may show in a folder: only the next step to the board or to the site's own folder.
	const onTheWay = (folder: string) => [...new Set([BOARD_DIR, join(dir, 'site')].filter((path) => path.startsWith(folder + sep)).map((path) => path.slice(folder.length + 1).split(sep)[0]!))].sort();
	const atHome = await read<{ entries: { name: string }[] }>(`/api/browse?q=${encodeURIComponent(`${homedir()}/.`)}`, phone);
	expect(atHome.entries.map((entry) => entry.name)).toEqual(onTheWay(homedir()).filter((name) => name.startsWith('.')));
	await post(site.url, '/api/launches', { client: 'claude', folder: real, text: 'x', gitInit: true, workspace: { kind: 'auto' } }, phone);
	expect(existsSync(join(real, '.git'))).toBe(false);
	// Nor its services: the served board is in a network of its own.
	const server = readdirSync('/proc').find((pid) => {
		try {
			return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, 'utf8').endsWith('build/index.js\0') && readFileSync(`/proc/${pid}/environ`, 'utf8').includes(join(dir, 'site'));
		} catch {
			return false;
		}
	})!;
	expect(readlinkSync(`/proc/${server}/ns/net`)).not.toBe(readlinkSync('/proc/self/ns/net'));
	for (let level = dirname(BOARD_DIR); level !== '/'; level = dirname(level))
		expect([level, ...readdirSync(`/proc/${server}/root${level}`).sort()]).toEqual([level, ...onTheWay(level)]);

	// The calling shell names a run folder in its own command line.
	const stopped = spawnSync('bash', ['-c', `bash '${SCRIPT}' stop; exit $? # ${join(dir, 'site', 'run-')}`], { env, encoding: 'utf8', timeout: 40_000 });
	expect(stopped.status).toBe(0);
	await exited(site.child);
	await gone(site.url);
	expect(runs()).toEqual([]);
}, 120_000);

/** Processes whose command line or environment names the site's folder. */
const left = () =>
	readdirSync('/proc').filter((pid) => {
		try {
			return /^\d+$/.test(pid) && (readFileSync(`/proc/${pid}/cmdline`, 'utf8') + readFileSync(`/proc/${pid}/environ`, 'utf8')).includes(join(dir, 'site', 'run-'));
		} catch {
			return false;
		}
	});
const nothingLeft = () => until(() => (left().length === 0 && runs().length === 0) || undefined, 15_000, 'the killed site to leave nothing');

siteTest('a second start closes the first; a mistyped commit and a killed site leave nothing behind', async () => {
	const first = await open();
	const mistyped = spawnSync('bash', [SCRIPT, 'no-such-commit'], { env, encoding: 'utf8', timeout: 40_000 });
	expect(mistyped.status).toBe(1);
	expect(await listens(first.url)).toBe(true);

	const second = await open();
	await exited(first.child);
	expect(runs()).toHaveLength(1);
	// The first site's link means nothing on the second.
	expect(await follow(second, first.link)).toBe('');

	second.child.kill('SIGKILL');
	await gone(second.url);
	// No further command is needed.
	await nothingLeft();
}, 180_000);

siteTest('a site whose server died closes itself', async () => {
	const site = await open();
	const server = left().find((pid) => readFileSync(`/proc/${pid}/cmdline`, 'utf8').endsWith('build/index.js\0'))!;
	process.kill(Number(server), 'SIGKILL');
	await exited(site.child);
	await gone(site.url);
	await nothingLeft();
}, 120_000);

siteTest('a start killed during its build leaves no build and no folder', async () => {
	const marker = join(dir, 'still-building');
	const heard = start('HEAD', { LAT_DEPLOY_BUILD: `touch '${marker}'; sleep 600` });
	await until(() => existsSync(marker) || undefined, 60_000, 'the build to start');
	heard.child.kill('SIGKILL');
	await nothingLeft();
}, 120_000);

siteTest('a taken port is said in one plain line, before any build', async () => {
	const other = createServer();
	await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
	const { port } = other.address() as { port: number };
	const heard = start('HEAD', { LAT_DEV_SITE_PORT: String(port) });
	await exited(heard.child);
	other.close();
	expect(heard.child.exitCode).toBe(1);
	expect(heard.output).toContain(`port ${port} is taken`);
	expect(heard.output).not.toContain('building');
	expect(runs()).toEqual([]);
}, 60_000);

test('a host that cannot make the sandbox gets no site', () => {
	const bin = join(dir, 'no-sandbox');
	mkdirSync(bin);
	writeFileSync(join(bin, 'bwrap'), '#!/bin/sh\nexit 1\n');
	chmodSync(join(bin, 'bwrap'), 0o755);
	const refused = spawnSync('bash', [SCRIPT, 'HEAD'], { env: { ...env, PATH: `${bin}:${env.PATH}` }, encoding: 'utf8', timeout: 40_000 });
	expect(refused.status).toBe(1);
	expect(refused.stderr).toContain('cannot make the sandbox');
}, 60_000);
