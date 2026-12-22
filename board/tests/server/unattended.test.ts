// Unattended mode through the board, down to the real helper, lat-unattended and the files: the
// settings page's reads and writes, turning a controller's grant on, changing it and turning it off,
// the human request each form leaves in the action log, and every open page being told: the new
// mode pushed as soon as the write is done, which a full read begun before it does not undo.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { morariPass, named, sleep, startFixture, until, uvPython, type Fixture } from '../harness.ts';
import { writeSession } from '../lat-session.ts';
import type { HelperController } from '../../src/lib/board/types.ts';

setDefaultTimeout(30_000);

let fixture: Fixture;
let cookie: string;
let config: string;
let globalFile: string;
let luna: HelperController;
let grantFile: string;

const json = { 'content-type': 'application/json' };
const FORM = { goal: '  修好登入頁 ', done: ['登入成功跳到首頁', ' ', '錯誤密碼顯示提示'], scope: { ticket_confirmation: true, assume_defaults: false, prototype_decide: true }, maxHours: 6 };

beforeAll(async () => {
	config = mkdtempSync(join(tmpdir(), 'lat-board-unattended-'));
	globalFile = join(config, 'lat/preauth.toml');
	fixture = await startFixture({ env: { XDG_CONFIG_HOME: config } });
	luna = fixture.bound('alpha', 'luna');
	spawnSync('git', ['init', '-q', '-b', 'dev', luna.workspace]);
	grantFile = join(luna.workspace, `.lat/v2/unattended/${luna.session_id}-r1.json`);
	fixture.setHelper({ output: { controllers: [luna] }, realUnattended: uvPython() });
	cookie = await fixture.login();
});
afterAll(async () => {
	await fixture?.cleanup();
	if (config) rmSync(config, { recursive: true, force: true });
});
beforeEach(async () => {
	rmSync(join(config, 'lat'), { recursive: true, force: true });
	rmSync(join(luna.workspace, '.lat/v2/unattended'), { recursive: true, force: true });
	rmSync(join(luna.workspace, '.lat/preauth.toml'), { force: true });
	writeSession(fixture, { sessionId: luna.session_id, workspace: luna.workspace, agent: 'luna' });
	await fixture.refresh(cookie);
});

const settings = async () => (await fixture.fetch('/api/unattended/settings', { cookie })).json();
const putSettings = (body: unknown, device: string | null = cookie) =>
	fixture.fetch('/api/unattended/settings', { method: 'PUT', ...(device ? { cookie: device } : {}), headers: json, body: JSON.stringify(body) });
const grant = (body: object, device: string | null = cookie) =>
	fixture.fetch('/api/unattended', { method: 'POST', ...(device ? { cookie: device } : {}), headers: json, body: JSON.stringify({ controllerId: luna.session_id, ...body }) });
const sentLog = () => {
	const path = join(fixture.dir, 'board-state/sent-log.jsonl');
	return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};
const lunaNow = async () => named(await fixture.refresh(cookie), 'luna')!.unattended;

test('not logged in: nothing is read or written', async () => {
	expect((await fixture.fetch('/api/unattended/settings')).status).toBe(401);
	expect((await putSettings({ layer: 'global', sha256: 'x', changes: { mode: 'unattended' } }, null)).status).toBe(401);
	expect((await grant({ op: 'create', ...FORM }, null)).status).toBe(401);
	expect(existsSync(globalFile)).toBe(false);
	expect(existsSync(grantFile)).toBe(false);
});

test('the settings page reads and writes the global and project layers, and every page hears of it', async () => {
	const read = await settings();
	expect(read.global.values).toEqual({});
	expect(read.projects.map((project: { name: string }) => project.name)).toEqual(['alpha']);
	const page = fixture.watch(cookie);
	await until(() => page.latest(), 5_000, 'the first snapshot');
	const response = await putSettings({ layer: 'global', sha256: read.global.sha256, changes: { mode: 'unattended', assume_defaults: false, max_hours: 8 } });
	expect(response.status).toBe(200);
	const after = await response.json();
	expect(after.global.values).toMatchObject({ mode: 'unattended', assume_defaults: false, max_hours: 8 });
	expect(readFileSync(globalFile, 'utf8')).toContain('mode = "unattended"');
	await until(() => page.unattendedChanges > 0, 5_000, 'the change announced');
	// The setting alone starts no grant; the time limit is the form's default.
	await until(() => {
		const view = named(page.latest(), 'luna')?.unattended;
		return view && 'maxHours' in view && view.maxHours === 8;
	}, 5_000, 'the new time limit');
	expect(named(page.latest(), 'luna')!.unattended).toMatchObject({ state: 'none', version: null });
	page.close();
	// The project, by the root the page was given; null follows the global again.
	const project = after.projects[0];
	expect((await putSettings({ layer: 'project', project: project.root, sha256: project.sha256, changes: { mode: 'manual' } })).status).toBe(200);
	expect(await lunaNow()).toMatchObject({ state: 'none', mode: 'manual', layerModes: { project: 'manual', global: 'unattended' } });
});

test('a write against a changed file, a bad change or another project is refused and changes nothing', async () => {
	const read = await settings();
	expect((await putSettings({ layer: 'global', sha256: read.global.sha256, changes: { mode: 'manual' } })).status).toBe(200);
	const before = readFileSync(globalFile, 'utf8');
	expect((await putSettings({ layer: 'global', sha256: read.global.sha256, changes: { mode: 'unattended' } })).status).toBe(409);
	const sha256 = (await settings()).global.sha256;
	expect((await putSettings({ layer: 'global', sha256, changes: { mode: 'follow-global' } })).status).toBe(422);
	expect((await putSettings({ layer: 'global', sha256, changes: { max_hours: 0 } })).status).toBe(422);
	expect((await putSettings({ layer: 'global', sha256, changes: { other: 1 } })).status).toBe(400);
	expect((await putSettings({ layer: 'project', project: config, sha256, changes: { mode: 'manual' } })).status).toBe(404);
	expect(readFileSync(globalFile, 'utf8')).toBe(before);
});

test('the form turns the grant on, 修改 makes a new version, 關掉 turns it off; each is in the action log', async () => {
	expect(await lunaNow()).toMatchObject({ state: 'none', mode: 'manual', layerModes: { project: null, global: null } });
	const created = await grant({ op: 'create', ...FORM });
	expect(created.status).toBe(200);
	const view = await lunaNow();
	expect(view).toMatchObject({ state: 'active', mode: 'unattended', layer: 'controller' });
	if (view.state !== 'active') throw new Error('not active');
	expect(view.version).toMatchObject({ version: 1, goal: '修好登入頁', done: ['登入成功跳到首頁', '錯誤密碼顯示提示'], source: 'board-form', stop: { max_hours: 6 } });
	expect(view.version!.scope).toEqual(FORM.scope);
	// The device's request is in the log before the tool ran, and the grant cites it.
	const [request, action] = sentLog().slice(-2);
	expect(request).toMatchObject({ kind: 'unattended-request', op: 'create', controllerId: luna.session_id, goal: '修好登入頁', done: ['登入成功跳到首頁', '錯誤密碼顯示提示'], maxHours: 6 });
	expect(JSON.parse(readFileSync(grantFile, 'utf8')).versions[0].evidence).toBe(`board-action:${request.id}`);
	expect(action).toMatchObject({ kind: 'agent-action', action: 'unattended', agentId: luna.session_id, ok: true, request: request.id });
	expect(action.text).toContain('目標：修好登入頁');

	expect((await grant({ op: 'update', ...FORM, goal: '修好登入頁與註冊頁' })).status).toBe(200);
	expect(await lunaNow()).toMatchObject({ state: 'active', version: { version: 2, goal: '修好登入頁與註冊頁', source: 'user-edit' } });
	expect(sentLog().at(-2)).toMatchObject({ kind: 'unattended-request', op: 'update' });

	const page = fixture.watch(cookie);
	await until(() => named(page.latest(), 'luna')?.unattended.state === 'active', 5_000, 'the grant on the page');
	const at = Date.now();
	expect((await grant({ op: 'close' })).status).toBe(200);
	await until(() => named(page.latest(), 'luna')?.unattended.state === 'none', 5_000, 'the grant off on the page');
	expect(Date.now() - at).toBeLessThan(5_000);
	expect(named(page.latest(), 'luna')!.unattended).toMatchObject({ mode: 'manual', layer: 'controller' });
	page.close();
	expect(sentLog().at(-1)).toMatchObject({ action: 'unattended', text: '關掉無人模式', ok: true });
});

test('through the Morari pass the settings and the grant change as from a device, marked Morari 助理 where logged', async () => {
	const assistant = await morariPass(fixture, cookie);
	const send = (path: string, method: string, body: object) => assistant.fetch(path, { method, headers: json, body: JSON.stringify(body) });
	const read = await settings();
	const written = await send('/api/unattended/settings', 'PUT', { layer: 'global', sha256: read.global.sha256, changes: { max_hours: 5 } });
	expect(written.status).toBe(200);
	expect((await written.json()).global.values).toMatchObject({ max_hours: 5 });

	const created = await send('/api/unattended', 'POST', { controllerId: luna.session_id, op: 'create', ...FORM });
	expect(created.status).toBe(200);
	expect(created.headers.getSetCookie()).toEqual([]);
	const [request, action] = sentLog().slice(-2);
	expect(request).toMatchObject({ kind: 'unattended-request', op: 'create', via: 'morari' });
	expect(action).toMatchObject({ kind: 'agent-action', action: 'unattended', ok: true, request: request.id, via: 'morari' });
	// The tool took the pass's form as the user's own: the grant cites it.
	expect(await lunaNow()).toMatchObject({ state: 'active', version: { version: 1, goal: '修好登入頁', source: 'board-form' } });
	expect(JSON.parse(readFileSync(grantFile, 'utf8')).versions[0].evidence).toBe(`board-action:${request.id}`);

	expect((await send('/api/unattended', 'POST', { controllerId: luna.session_id, op: 'update', ...FORM, goal: '也修註冊頁' })).status).toBe(200);
	expect(await lunaNow()).toMatchObject({ state: 'active', version: { version: 2, goal: '也修註冊頁', source: 'user-edit' } });
	expect((await send('/api/unattended', 'POST', { controllerId: luna.session_id, op: 'close' })).status).toBe(200);
	expect(await lunaNow()).toMatchObject({ state: 'none', mode: 'manual' });
	expect(sentLog().at(-1)).toMatchObject({ action: 'unattended', text: '關掉無人模式', ok: true, via: 'morari' });
	expect(assistant.uses().map(({ action, result }) => [action, result])).toEqual([
		['改無人模式設定', 'ok'],
		['開關無人模式', 'ok'],
		['開關無人模式', 'ok'],
		['開關無人模式', 'ok']
	]);
	expect(JSON.stringify(assistant.uses())).not.toContain('修好登入頁');
});

test('a form without a goal or done conditions is refused and nothing is written', async () => {
	const logged = sentLog().length;
	for (const body of [{ ...FORM, goal: ' ' }, { ...FORM, done: [' '] }, { ...FORM, maxHours: 0 }, { ...FORM, scope: {} }, { ...FORM, op: 'other' }]) {
		const response = await grant({ op: 'create', ...body });
		expect(response.status).toBe(422);
	}
	expect(existsSync(grantFile)).toBe(false);
	expect(sentLog().length).toBe(logged);
	expect((await lunaNow()).state).toBe('none');
});

test('a refusal of the tool is the outcome logged and shown', async () => {
	expect((await grant({ op: 'update', ...FORM })).status).toBe(409);
	const action = sentLog().at(-1);
	expect(action).toMatchObject({ action: 'unattended', ok: false });
	expect(action.error).toContain('Grant changed');
	expect(existsSync(grantFile)).toBe(false);
});

/** Refresh until a full read takes luna's mode from what the last one read, without the helper. */
async function untilKept(): Promise<void> {
	for (const from = Date.now(); Date.now() - from < 15_000; await sleep(300)) {
		const calls = fixture.helperArgs('unattended').length;
		await fixture.refresh(cookie);
		if (fixture.helperArgs('unattended').length === calls) return;
	}
	throw new Error('every full read asked the helper for the mode');
}

// The older mode a held full read has comes from the helper, or is the one kept from an earlier read
// while no file of it changed (#1025). Either way a grant or a revoke after it must stand.
for (const from of ['the helper', 'an earlier read'] as const) {
	for (const [what, old, wanted] of [['a grant', 'none', 'active'], ['a revoke', 'active', 'none']] as const) {
		test(`${what} pushes the new mode at once, and a full read begun before it, with the old mode from ${from}, does not put that back`, async () => {
			if (old === 'active') expect((await grant({ op: 'create', ...FORM })).status).toBe(200);
			await untilKept();
			expect(await lunaNow()).toMatchObject({ state: old });
			const page = fixture.watch(cookie);
			await until(() => page.latest(), 5_000, 'the first snapshot');
			const hcomFile = join(fixture.dir, 'hcom.json');
			const hcomPlan = existsSync(hcomFile) ? readFileSync(hcomFile, 'utf8') : null;
			const restore = () => (hcomPlan === null ? rmSync(hcomFile, { force: true }) : writeFileSync(hcomFile, hcomPlan));
			// hcom's list holds the full read back after it has read the controller's mode, still the old one.
			fixture.setHcom({ ...(hcomPlan ? JSON.parse(hcomPlan) : {}), listDelayMs: 6_000 });
			try {
				// A file the mode depends on is written: the next full read has to ask the helper.
				if (from === 'the helper') writeSession(fixture, { sessionId: luna.session_id, workspace: luna.workspace, agent: 'luna' });
				const lists = fixture.helperArgs('list').length;
				const reads = fixture.helperArgs('unattended').length;
				const older = fixture.refresh(cookie);
				await until(() => fixture.helperArgs('list').length > lists, 5_000, 'the full read');
				if (from === 'the helper') await until(() => fixture.helperArgs('unattended').length > reads, 5_000, 'the full read reading the modes');
				// The full read has had time to have the mode, from either.
				await sleep(1_500);
				if (from === 'an earlier read') expect(fixture.helperArgs('unattended').length).toBe(reads);
				const at = Date.now();
				const written = await grant(old === 'none' ? { op: 'create', ...FORM } : { op: 'close' });
				expect(written.status).toBe(200);
				const { revision } = await written.json();
				expect(typeof revision).toBe('number');
				// Pushed by the write itself, not by the held full read.
				const pushed = await until(() => page.snapshots.find((snapshot) => snapshot.revision === revision), 2_000, 'the push of the new mode');
				expect(named(pushed, 'luna')?.unattended.state).toBe(wanted);
				expect(Date.now() - at).toBeLessThan(4_000);
				const sent = page.snapshots.length;
				// The full read ends with the mode from before the write; the page keeps the new one.
				expect(named(await older, 'luna')?.unattended.state).toBe(wanted);
				// So does the full read after it, no longer held.
				restore();
				expect(await lunaNow()).toMatchObject({ state: wanted });
				expect(page.snapshots.slice(sent).map((snapshot) => named(snapshot, 'luna')?.unattended.state).filter((state) => state !== wanted)).toEqual([]);
			} finally {
				restore();
				page.close();
			}
		}, 60_000);
	}
}

test('a grant or a revoke written outside the board, by LAT itself, is shown though the mode was kept from an earlier read', async () => {
	expect((await grant({ op: 'create', ...FORM })).status).toBe(200);
	const active = readFileSync(grantFile, 'utf8');
	expect((await grant({ op: 'close' })).status).toBe(200);
	const closed = readFileSync(grantFile, 'utf8');
	for (const [text, state] of [[active, 'active'], [closed, 'none'], [active, 'active']] as const) {
		await untilKept();
		writeFileSync(grantFile, text);
		expect(await lunaNow()).toMatchObject({ state });
	}
	await untilKept();
	rmSync(grantFile);
	expect(await lunaNow()).toMatchObject({ state: 'none' });
}, 60_000);

test('a read of the controller alone that comes back after a newer mode was applied does not put its older mode back', async () => {
	const page = fixture.watch(cookie);
	await until(() => page.latest(), 5_000, 'the first snapshot');
	const hold = { claim: join(fixture.dir, 'hold-claim'), ready: join(fixture.dir, 'hold-ready'), release: join(fixture.dir, 'hold-release') };
	for (const path of Object.values(hold)) rmSync(path, { force: true });
	// A second controller: the full read asks for both, the write's own read for luna alone, which is the one held.
	const nova = fixture.bound('alpha', 'nova');
	fixture.setHelper({ output: { controllers: [luna, nova] }, realUnattended: uvPython() });
	await fixture.refresh(cookie);
	// The hold only once the board lists both: a full read begun before then listed luna alone, and its
	// read of luna would take the hold meant for the write's own read.
	fixture.setHelper({ output: { controllers: [luna, nova] }, realUnattended: uvPython(), holdOneUnattended: hold });
	try {
		let answered = false;
		const first = grant({ op: 'create', ...FORM }).then((response) => ((answered = true), response));
		// The write's own read has read the grant (active) and is held; the full read after it is not.
		await until(() => existsSync(hold.ready), 10_000, 'the read alone held');
		await until(() => named(page.latest(), 'luna')?.unattended.state === 'active', 10_000, 'the grant from the full read');
		expect(answered).toBe(false);
		// Turned off meanwhile, and a full read after that applied.
		expect((await grant({ op: 'close' })).status).toBe(200);
		await until(() => named(page.latest(), 'luna')?.unattended.state === 'none', 10_000, 'the grant off');
		expect(named(await fixture.refresh(cookie), 'luna')?.unattended.state).toBe('none');
		const before = page.snapshots.length;
		writeFileSync(hold.release, '');
		const response = await first;
		expect(response.status).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(page.snapshots.slice(before).map((snapshot) => named(snapshot, 'luna')?.unattended.state).filter((state) => state !== 'none')).toEqual([]);
		expect(named(await fixture.board(cookie), 'luna')?.unattended.state).toBe('none');
	} finally {
		writeFileSync(hold.release, '');
		fixture.setHelper({ output: { controllers: [luna] }, realUnattended: uvPython() });
		page.close();
	}
});
