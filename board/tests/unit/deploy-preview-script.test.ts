// scripts/deploy-preview.sh against a throwaway repository, preview folder and service: the build
// is a copy, restart and stop append to a log, and the "board" is a stand-in on a free port that
// serves the login page of whatever `current` names. Nothing here touches a unit or port 7101.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '../../scripts/deploy-preview.sh');
let dir: string;
let repo: string;
let root: string;
let log: string;
let server: ReturnType<typeof Bun.serve>;
/** A build holding this text does not serve its login page. */
const BROKEN = 'broken';

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').trim() : '');
function git(...args: string[]) {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' });
	if (r.status !== 0) throw new Error(r.stderr);
	return r.stdout.trim();
}
function commit(text: string) {
	writeFileSync(join(repo, 'board/source.txt'), text);
	git('add', '-A');
	git('commit', '-q', '-m', text);
	return git('rev-parse', 'HEAD');
}

beforeAll(() => {
	server = Bun.serve({ port: 0, fetch: () => {
			const build = join(root, 'current/build');
			if (read(join(build, 'index.js')) === BROKEN || !existsSync(build)) return new Response('', { status: 500 });
			return new Response(`<div data-preview-band><strong>預覽版</strong><span class="x">${read(join(build, 'release-commit')).slice(0, 7)}</span></div>`);
		}
	});
});
beforeEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = mkdtempSync(join(tmpdir(), 'lat-board-preview-deploy-'));
	mkdirSync(join(dir, 'bin'));
	writeFileSync(join(dir, 'bin/trash'), '#!/bin/sh\nrm -rf "$@"\n');
	chmodSync(join(dir, 'bin/trash'), 0o755);
	repo = join(dir, 'repo');
	root = join(dir, 'preview');
	log = join(dir, 'service.log');
	mkdirSync(join(repo, 'board'), { recursive: true });
	git('init', '-q');
});
afterAll(() => {
	server.stop(true);
	rmSync(dir, { recursive: true, force: true });
});

async function deploy(target: string, env: Record<string, string> = {}) {
	const proc = Bun.spawn(['bash', SCRIPT, target], {
		stdout: 'pipe',
		stderr: 'pipe',
		env: {
			PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
			HOME: dir,
			TMPDIR: dir,
			LAT_DEPLOY_BOARD_DIR: join(repo, 'board'),
			LAT_PREVIEW_DIR: root,
			LAT_PREVIEW_UNIT: 'lat-board-preview-deploy-test',
			LAT_PREVIEW_PORT: String(server.port),
			LAT_PREVIEW_WAIT: '2',
			LAT_PREVIEW_RESTART: `echo restart >> ${log}`,
			LAT_PREVIEW_STOP: `echo stop >> ${log}`,
			LAT_DEPLOY_INSTALL: 'true',
			LAT_DEPLOY_BUILD: 'mkdir -p "$LAT_BOARD_BUILD_DIR" && cp source.txt "$LAT_BOARD_BUILD_DIR/index.js"',
			...env
		}
	});
	const [stderr, status] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	return { status, stderr };
}
const current = () => readlinkSync(join(root, 'current'));
const running = () => read(join(root, 'current/build/release-commit'));
const versions = () => readdirSync(join(root, 'versions')).sort();

test('deploys the named commit, not the checkout, and keeps only it and the one before', async () => {
	const [a, b, c] = [commit('a'), commit('b'), commit('c')];
	writeFileSync(join(repo, 'board/source.txt'), 'uncommitted');
	for (const sha of [a, b, c]) {
		expect((await deploy(sha.slice(0, 10))).status).toBe(0);
		expect(running()).toBe(sha);
		expect(current()).toBe(`versions/${sha}`);
	}
	expect(read(join(root, 'current/build/index.js'))).toBe('c');
	expect(versions()).toEqual([b, c].sort());
	expect(read(log).split('\n')).toEqual(['restart', 'restart', 'restart']);
});

test('a version that does not come up gives way to the previous one, restarted and checked', async () => {
	const a = commit('a');
	const bad = commit(BROKEN);
	await deploy(a);
	const r = await deploy(bad);
	expect(r.status).toBe(1);
	expect(r.stderr).toContain('restored and running');
	expect(running()).toBe(a);
	expect(read(log).split('\n')).toEqual(['restart', 'restart', 'restart']);
});

test('a failed restart also goes back', async () => {
	const [a, b] = [commit('a'), commit('b')];
	await deploy(a);
	// Fails once: the restart of the new version, not the one that puts the old one back.
	const once = `if [ -e ${dir}/failed ]; then echo restart >> ${log}; else touch ${dir}/failed; exit 1; fi`;
	const r = await deploy(b, { LAT_PREVIEW_RESTART: once });
	expect(r.status).toBe(1);
	expect(r.stderr).toContain('restored and running');
	expect(running()).toBe(a);
});

test('a page that is not this commit’s preview board is not healthy', async () => {
	const a = commit('a');
	const r = await deploy(a, { LAT_PREVIEW_PORT: '1', LAT_PREVIEW_WAIT: '1' });
	expect(r.status).toBe(1);
	expect(existsSync(join(root, 'current'))).toBe(false);
	expect(read(log).split('\n')).toEqual(['restart', 'stop']);
});

test('a failed build or an unknown commit leaves the running version alone', async () => {
	const [a, b] = [commit('a'), commit('b')];
	await deploy(a);
	expect((await deploy(b, { LAT_DEPLOY_BUILD: 'exit 1' })).status).toBe(1);
	expect((await deploy('nope')).status).toBe(1);
	expect((await deploy('')).status).toBe(1);
	expect(running()).toBe(a);
	expect(read(log)).toBe('restart');
});

test('deploying the running version again does not rebuild it', async () => {
	const a = commit('a');
	await deploy(a);
	const r = await deploy(a, { LAT_DEPLOY_BUILD: 'exit 1' });
	expect(r.status).toBe(0);
	expect(running()).toBe(a);
});
