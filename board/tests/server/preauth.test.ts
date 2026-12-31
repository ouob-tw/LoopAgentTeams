// Editing the global pre-authorization file through the board, down to the real helper and the
// file: what a save writes, when it is refused, and what the controller's own tool then says.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { morariPass, startFixture, uvPython, type Fixture } from '../harness.ts';
import { writeSession } from '../lat-session.ts';
import { BRANCH_TABLE, siteLock } from '../branch-table.ts';

setDefaultTimeout(30_000);

const TOOL = join(import.meta.dirname, '../../../skills/local/lat/scripts/lat.py');
const FILE_TEXT = `# my notes
[actions.push]
allow = true
branches = ["dev"]
source = "D-1"

# advisor scope
[advisor]
may_settle = ["a"]
`;

let fixture: Fixture;
let cookie: string;
let python: string;
let config: string;
let file: string;
let repo: string;

beforeAll(async () => {
	// The helper the board starts sees the board's environment.
	config = mkdtempSync(join(tmpdir(), 'lat-board-preauth-'));
	fixture = await startFixture({ env: { XDG_CONFIG_HOME: config } });
	python = uvPython();
	fixture.setHelper({ output: { controllers: [] }, realPreauth: python });
	cookie = await fixture.login();
	file = join(config, 'lat/preauth.toml');
	repo = join(fixture.dir, 'repo');
	mkdirSync(repo);
	spawnSync('git', ['init', '-q', '-b', 'dev', repo]);
});
afterAll(async () => {
	chmodSync(join(fixture.dir, 'board-state'), 0o700);
	await fixture.cleanup();
	rmSync(config, { recursive: true, force: true });
});

const load = async () => (await (await fixture.fetch('/api/preauth', { cookie })).json()).layers.global;
const put = (sha256: string, changes: unknown, device: string | null = cookie) =>
	fixture.fetch('/api/preauth', {
		method: 'PUT',
		...(device ? { cookie: device } : {}),
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ layer: 'global', sha256, changes })
	});
const tool = (...args: string[]) =>
	spawnSync(python, [TOOL, 'preauth', ...args], { cwd: repo, encoding: 'utf8', env: { ...fixture.serverEnv(), CLAUDE_CODE_SESSION_ID: 'SESSION-1' } });
function reset(text = FILE_TEXT) {
	mkdirSync(join(config, 'lat'), { recursive: true });
	writeFileSync(file, text);
}

test('not logged in: neither read nor written', async () => {
	reset();
	expect((await fixture.fetch('/api/preauth')).status).toBe(401);
	expect((await put('a'.repeat(64), { actions: { push: { allow: false } } }, null)).status).toBe(401);
	expect(readFileSync(file, 'utf8')).toBe(FILE_TEXT);
});

test('a save writes the changed key, keeps the rest, and the tools see it', async () => {
	reset();
	const layer = await load();
	expect(layer.actions.push.allow).toBe(true);
	const response = await put(layer.sha256, { actions: { push: { allow: false } }, advisor: { may_settle: ['a', '新的一條'] } });
	expect(response.status).toBe(200);
	const after = await response.json();
	expect(after.layers.global.actions.push.allow).toBe(false);
	const text = readFileSync(file, 'utf8');
	expect(text).toContain('# my notes\n[actions.push]\nallow = false\nbranches = ["dev"]\nsource = "board:');
	expect(text).toContain('# advisor scope\n[advisor]');
	const check = tool('check', '--action=push', '--branch=dev', '--json');
	expect(JSON.parse(check.stdout).reason_kinds).toContain('allow-false');
	expect(tool('show').stdout).toContain('新的一條');
});

test('through the Morari pass a save writes as from a device; the branch and target conditions still hold', async () => {
	reset('[actions.push]\nallow = false\n');
	spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start']);
	spawnSync('git', ['-C', repo, 'branch', '-f', 'main']);
	const assistant = await morariPass(fixture, cookie);
	const save = async (changes: unknown) => {
		const { sha256 } = await load();
		return assistant.fetch('/api/preauth', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ layer: 'global', sha256, changes }) });
	};
	const saved = await save({ actions: { push: { allow: true, branches: ['dev'] }, 'deploy-test': { allow: true } } });
	expect(saved.status).toBe(200);
	expect(saved.headers.getSetCookie()).toEqual([]);
	expect((await saved.json()).layers.global.actions.push).toMatchObject({ allow: true, branches: ['dev'] });
	expect(readFileSync(file, 'utf8')).toContain('source = "board:');
	const check = (...args: string[]) => JSON.parse(tool('check', ...args, '--json').stdout);
	// The pass's allow is in effect: a commit with no ticket is only noted on the branch it names. On
	// another branch that commit and the branch list still stop the push.
	const named = check('--action=push', '--branch=dev');
	expect(named).toMatchObject({ verdict: 'allow', reasons: [] });
	expect(named.notes.join('\n')).toContain('(no ticket)');
	expect(named.basis[0]).toStartWith('allow=true from global (source board:');
	const other = check('--action=push', '--branch=main');
	expect(other.reasons.join('\n')).toContain('branch `main` is not in');
	expect(other.reasons.join('\n')).toContain('(no ticket)');
	// A deploy with no target the file names is still asked.
	expect(check('--action=deploy-test').verdict).not.toBe('allow');
	// Refused as for a device: a save from an older read.
	const stale = await assistant.fetch('/api/preauth', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ layer: 'global', sha256: 'a'.repeat(64), changes: { actions: { merge: { allow: true } } } }) });
	expect(stale.status).toBe(409);
	expect(assistant.uses().map(({ action, result }) => [action, result])).toEqual([
		['改預先授權', 'ok'],
		['改預先授權', 'failed']
	]);
});

test('a save from an older read is refused and asks for a reload', async () => {
	reset();
	const { sha256 } = await load();
	expect((await put(sha256, { actions: { merge: { allow: true } } })).status).toBe(200);
	const after = readFileSync(file, 'utf8');
	const refused = await put(sha256, { actions: { 'deploy-prod': { allow: true } } });
	expect(refused.status).toBe(409);
	expect((await refused.json()).reason).toContain('重新載入');
	expect(readFileSync(file, 'utf8')).toBe(after);
});

test('a broken file shows its error and refuses the write', async () => {
	const broken = `${FILE_TEXT}surprise = 1\n`;
	reset(broken);
	const layer = await load();
	expect(layer.problems.join()).toContain('surprise');
	const refused = await put(layer.sha256, { actions: { push: { allow: false } } });
	expect(refused.status).toBe(422);
	expect((await refused.json()).problems.join()).toContain('surprise');
	expect(readFileSync(file, 'utf8')).toBe(broken);
});

test('what the board does not offer is refused', async () => {
	reset();
	const { sha256 } = await load();
	for (const changes of [{ actions: { 'deploy-test': { target: 'stage' } } }, { actions: { spend: { allow: true } } }]) {
		expect((await put(sha256, changes)).status).toBe(422);
	}
	expect((await put('not-a-hash', {})).status).toBe(400);
	expect(readFileSync(file, 'utf8')).toBe(FILE_TEXT);
});

test('a write the log cannot take is undone and reported as failed', async () => {
	reset();
	const { sha256 } = await load();
	const log = join(fixture.dir, 'board-state/preauth-writes.jsonl');
	const lock = join(fixture.dir, 'board-state/.preauth-writes.jsonl.lock');
	if (!existsSync(lock)) writeFileSync(lock, '');
	chmodSync(join(fixture.dir, 'board-state'), 0o500);
	const before = existsSync(log) ? readFileSync(log, 'utf8') : '';
	const failed = await put(sha256, { actions: { push: { allow: false } } });
	chmodSync(join(fixture.dir, 'board-state'), 0o700);
	expect(failed.status).toBe(500);
	const body = await failed.json();
	expect(body.status).toBe('log_failed');
	expect(body.reason).toContain('已還原');
	expect(readFileSync(file, 'utf8')).toBe(FILE_TEXT);
	expect(existsSync(log) ? readFileSync(log, 'utf8') : '').toBe(before);
});

test('a listed controller reads and writes its own project file; an unknown one is refused', async () => {
	reset();
	const orin = fixture.bound('gamma', 'orin');
	spawnSync('git', ['init', '-q', '-b', 'dev', orin.workspace]);
	fixture.setHelper({ output: { controllers: [orin] }, realPreauth: python });
	await fixture.refresh(cookie);
	const url = `/api/preauth?controller=${orin.session_id}`;
	const read = await (await fixture.fetch(url, { cookie })).json();
	const put = (body: object) => fixture.fetch('/api/preauth', { method: 'PUT', cookie, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
	const written = await put({ layer: 'project', controller: orin.session_id, sha256: read.layers.project.sha256, changes: { actions: { 'install-host': { allow: true } } } });
	expect(written.status).toBe(200);
	const after = await written.json();
	expect(after.effective.actions['install-host'].allow).toMatchObject({ value: true, layer: 'project' });
	expect(readFileSync(join(orin.workspace, '.lat/preauth.toml'), 'utf8')).toContain('[actions.install-host]\nallow = true');
	expect((await fixture.fetch('/api/preauth?controller=nobody', { cookie })).status).toBe(404);
	expect((await put({ layer: 'project', controller: 'nobody', sha256: read.layers.project.sha256, changes: {} })).status).toBe(404);
	fixture.setHelper({ output: { controllers: [] }, realPreauth: python });
	await fixture.refresh(cookie);
});

test('the controller report lists a board write', async () => {
	reset();
	writeSession(fixture, { sessionId: 'SESSION-1', workspace: repo, agent: 'kira' });
	const { sha256 } = await load();
	expect((await put(sha256, { actions: { 'install-host': { allow: true } } })).status).toBe(200);
	const report = tool('report');
	expect(report.stdout.split('### 設定寫入')[1]).toContain('[actions.install-host] allow = true');
});

test('a project file: what it says over the global file, a section emptied by a save, and its errors', async () => {
	reset('[actions.push]\nallow = false\n\n[actions.install-host]\nallow = true\n\n[advisor]\nmay_settle = ["全域的一條"]\n');
	const kira = fixture.bound('delta', 'kira');
	spawnSync('git', ['init', '-q', '-b', 'dev', kira.workspace]);
	const projectFile = join(kira.workspace, '.lat/preauth.toml');
	writeFileSync(projectFile, '# project notes\n[actions.push]\nallow = true\n\n[actions.install-host]\nallow = false\n\n[advisor]\nmay_settle = ["專案的一條"]\n');
	fixture.setHelper({ output: { controllers: [kira] }, realPreauth: python });
	await fixture.refresh(cookie);
	const url = `/api/preauth?controller=${kira.session_id}`;
	const read = async () => (await fixture.fetch(url, { cookie })).json();
	const save = (sha256: string, changes: unknown) =>
		fixture.fetch('/api/preauth', { method: 'PUT', cookie, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ layer: 'project', controller: kira.session_id, sha256, changes }) });

	const before = await read();
	expect(before.effective.actions.push.allow).toMatchObject({ value: true, layer: 'project' });
	expect(before.project_advisor).toBe(true);
	expect(before.effective.advisor.may_settle).toMatchObject({ value: ['全域的一條'], layer: 'global' });

	const written = await save(before.layers.project.sha256, { actions: { 'install-host': { allow: null } } });
	expect(written.status).toBe(200);
	const after = await written.json();
	expect(after.effective.actions['install-host'].allow).toMatchObject({ value: true, layer: 'global' });
	const text = readFileSync(projectFile, 'utf8');
	expect(text).toContain('# project notes\n[actions.push]\nallow = true\n');
	expect(text).not.toContain('allow = false');
	// Its old branch settings are only to look at (#1154).
	expect((await save(after.layers.project.sha256, { actions: { push: { allow: false } } })).status).toBe(422);
	expect(readFileSync(projectFile, 'utf8')).toBe(text);

	// Its controller sees the write in its report.
	writeSession(fixture, { sessionId: 'SESSION-2', workspace: kira.workspace, agent: 'kira' });
	const report = spawnSync(python, [TOOL, 'preauth', 'report'], { cwd: kira.workspace, encoding: 'utf8', env: { ...fixture.serverEnv(), CLAUDE_CODE_SESSION_ID: 'SESSION-2' } });
	expect(report.stdout.split('### 設定寫入')[1]).toContain('[actions.install-host] allow 移除');

	// `[advisor]` in the project file is not refused, but a save may not change it.
	const refused = await save(after.layers.project.sha256, { advisor: { may_settle: ['x'] } });
	expect(refused.status).toBe(422);

	const broken = `${text}surprise = 1\n`;
	writeFileSync(projectFile, broken);
	const bad = await read();
	expect(bad.problems.join()).toContain('surprise');
	expect(bad.effective).toEqual({ actions: {}, advisor: {} });
	expect((await save(bad.layers.project.sha256, { actions: { push: { allow: false } } })).status).toBe(422);
	expect(readFileSync(projectFile, 'utf8')).toBe(broken);

	fixture.setHelper({ output: { controllers: [] }, realPreauth: python });
	await fixture.refresh(cookie);
});

// #1154: down to the real helper; the rules themselves are in test_board_helper.py.
test('a project with a branch table: switches, standing yeses and site locks, each refused when it is stale', async () => {
	const vega = fixture.bound('epsilon', 'vega');
	spawnSync('git', ['init', '-q', '-b', 'dev', vega.workspace]);
	const projectFile = join(vega.workspace, '.lat/preauth.toml');
	const lockFile = join(vega.workspace, '.lat/site-locks.json');
	writeFileSync(projectFile, BRANCH_TABLE);
	writeFileSync(lockFile, JSON.stringify({ shared: siteLock('shared') }));
	fixture.setHelper({ output: { controllers: [vega] }, realPreauth: python });
	await fixture.refresh(cookie);
	const read = async () => (await fixture.fetch(`/api/preauth?controller=${vega.session_id}`, { cookie })).json();
	const send = (changes: unknown, sha256?: string, device: string | null = cookie) =>
		fixture.fetch('/api/preauth', { method: 'PUT', ...(device ? { cookie: device } : {}), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ layer: 'project', controller: vega.session_id, sha256, changes }) });
	const before = await read();
	expect(before.schema_mode).toBe('branch_targets');
	expect(before.layers.project.branch_targets.dev).toMatchObject({ auto_push: false, push_always_asks: false, always: [{ action: 'push', source: 'D12', in_effect: true }] });
	const { sha256 } = before.layers.project;
	const unlock = { unlock_site: { site: 'shared', expected_revision: 1798700000001 } };
	const flip = { branch_targets: { dev: { auto_merge: false } } };

	// Not logged in: nothing changes, and the answer names no path.
	for (const changes of [flip, unlock]) {
		const refused = await send(changes, sha256, null);
		expect(refused.status).toBe(401);
		expect(await refused.text()).not.toContain(vega.workspace);
	}
	expect((await send(flip)).status).toBe(400);
	// An operation on a lock is sent alone.
	expect((await send({ ...unlock, ...flip })).status).toBe(400);
	for (const bad of [null, {}, 'dev']) expect((await send({ branch_targets: { preview: { auto_deploy: true } }, close_branch_always: bad }, sha256)).status).toBe(422);
	expect((await send({ branch_targets: { main: { auto_push: true } } }, sha256)).status).toBe(422);
	expect((await send({ branch_targets: { main: { auto_deploy: true } } }, sha256)).status).toBe(422);
	expect(readFileSync(projectFile, 'utf8')).toBe(BRANCH_TABLE);

	const started = performance.now();
	const flipped = await send(flip, sha256);
	expect(performance.now() - started).toBeLessThan(2_000);
	expect(flipped.status).toBe(200);
	expect(readFileSync(projectFile, 'utf8')).toContain('auto_merge = false  # fast lane\n');
	expect((await send(flip, sha256)).status).toBe(409);
	const closed = await (await send({ close_branch_always: { branch: 'dev', action: 'push' } }, (await flipped.json()).layers.project.sha256)).json();
	expect(closed.layers.project.branch_targets.dev.always).toEqual([]);

	// Written, but the answer's settings cannot be read: neither a success nor a refusal.
	reset();
	const now = (await read()).layers.project.sha256;
	chmodSync(file, 0);
	const unread = await send({ branch_targets: { preview: { auto_deploy: true } } }, now);
	chmodSync(file, 0o600);
	expect(unread.status).toBe(500);
	expect((await unread.json()).reason).toStartWith('已寫入，但無法讀回設定');
	expect((await read()).layers.project.branch_targets.preview.auto_deploy).toBe(true);

	const stale = await send({ unlock_site: { site: 'shared', expected_revision: 1 } });
	expect(stale.status).toBe(409);
	expect((await stale.json()).site_locks.sites.shared).toMatchObject({ status: 'locked', revision: 1798700000001 });
	const unlocked = await send(unlock);
	expect(unlocked.status).toBe(200);
	expect((await unlocked.json()).site_locks.sites.shared.status).toBeNull();
	writeFileSync(lockFile, JSON.stringify({ shared: 'damaged' }));
	const old = 'a'.repeat(64);
	const repair = await send({ repair_site_lock: { site: 'shared', expected_file_sha256: old } });
	expect(repair.status).toBe(409);
	expect((await send({ repair_site_lock: { site: 'shared', expected_file_sha256: (await repair.json()).site_locks.file_sha256 } })).status).toBe(200);
	writeFileSync(lockFile, '{broken');
	const cleared = await send({ reset_corrupt_locks: { confirm: true, expected_file_sha256: old } });
	expect(cleared.status).toBe(409);
	expect((await send({ reset_corrupt_locks: { confirm: true, expected_file_sha256: (await cleared.json()).site_locks.file_sha256 } })).status).toBe(200);
	expect(readFileSync(lockFile, 'utf8')).toBe('{}\n');
	fixture.setHelper({ output: { controllers: [] }, realPreauth: python });
	await fixture.refresh(cookie);
});

// #1047: what the board saves is what the tool spends by; a hand edit cannot raise it.
test('spending limits are saved through the board and shown with what this month used', async () => {
	reset();
	const before = await load();
	expect(before.spend).toEqual({});
	const saved = await put(before.sha256, { spend: { per_case_usd: 5, per_month_usd: 20 } });
	expect(saved.status).toBe(200);
	const after = await saved.json();
	expect(after.layers.global.spend).toEqual({ per_case_usd: 5, per_month_usd: 20 });
	expect(after.spend).toEqual({ month: expect.stringMatching(/^\d{4}-\d{2}$/), used_usd: 0, unknown: [] });
	writeFileSync(file, readFileSync(file, 'utf8').replace('per_case_usd = 5', 'per_case_usd = 50'));
	expect(tool('show').stdout).toContain('per_case_usd = US$5.00');
	expect((await put((await load()).sha256, { spend: { per_case_usd: '6' } })).status).toBe(422);
});
