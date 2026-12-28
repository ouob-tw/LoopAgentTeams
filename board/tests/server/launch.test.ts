// Starting a new controller from the board, against fake hcom and Herdr commands and folders in
// the fixture's temporary directory. Nothing here starts an agent or touches a real Herdr.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { launchSettingsText, type LaunchList, type LaunchResponse, type LaunchView } from '../../src/lib/board/launch.ts';
import { DEFAULT_MODEL_OPTIONS, DEFAULT_UNREADABLE_TEXT, type LaunchDefaults } from '../../src/lib/board/models.ts';
import { gitRoot } from '../../src/lib/server/git.ts';
import { AGENT_SHELL_ENV, checkRunHere, DAY, keptAgentShellEnv, linePass, morariPass, NODE, setModels, startFixture, type Fixture } from '../harness.ts';

// The fakes' plans and call logs live outside the fixture directory, because the command lines
// have to be known before the fixture creates its own.
const commandDir = mkdtempSync(join(tmpdir(), 'lat-board-launch-'));
const commandEnv = {
	LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), commandDir]),
	LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), commandDir])
};

// Folders outside any Git project need a temporary directory with no `.git` above it; a stray one
// in a shared temporary directory would make every folder there count as a Git project.
const plainBase = [tmpdir(), '/var/tmp', '/dev/shm'].find((base) => existsSync(base) && gitRoot(base) === null);
const plainDir = plainBase ? mkdtempSync(join(plainBase, 'lat-board-plain-')) : null;
const needsPlain = test.skipIf(plainDir === null);

let fixture: Fixture;
let cookie: string;
/** Claude's settings file in the fixture's home, which lists the folders it trusts. */
const CLAUDE_SETTINGS = '.claude.json';

beforeAll(async () => {
	// Started as from inside an agent's shell, the way QA starts a test board.
	fixture = await startFixture({ env: { ...AGENT_SHELL_ENV, ...commandEnv, LAT_BOARD_HCOM_TIMEOUT_SECONDS: '2' } });
	cookie = await fixture.login();
});
afterAll(async () => {
	await fixture.cleanup();
	rmSync(commandDir, { recursive: true, force: true });
	if (plainDir) rmSync(plainDir, { recursive: true, force: true });
});
// Whatever a test did, hcom was only ever asked to open agents in a Herdr tab.
afterEach(() => checkRunHere(commandDir));
beforeEach(() => {
	for (const name of ['hcom-calls.jsonl', 'hcom-env.jsonl', 'herdr-calls.jsonl', 'hcom.json', 'herdr.json']) rmSync(join(commandDir, name), { force: true });
	rmSync(join(fixture.dir, 'clock'), { force: true });
	fixture.list([]);
});

interface HcomCall {
	args: string[];
	workspace: string | null;
	tag: string | null;
}

const readLog = <T>(name: string): T[] => {
	const file = join(commandDir, name);
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};
const hcomCalls = () => readLog<HcomCall>('hcom-calls.jsonl');
const herdrCalls = () => readLog<string[]>('herdr-calls.jsonl');
const hcomPlan = (plan: object) => writeFileSync(join(commandDir, 'hcom.json'), JSON.stringify(plan));

interface PaneSpec {
	workspace_id: string;
	cwd: string;
}
function herdrPlan(plan: { panes?: PaneSpec[]; workspaces?: [string, number, string][]; created?: string | null; fail?: object; raw?: object }) {
	const workspaces = (plan.workspaces ?? []).map(([workspace_id, number, label]) => ({ workspace_id, number, label }));
	writeFileSync(join(commandDir, 'herdr.json'), JSON.stringify({ ...plan, workspaces }));
}

let folders = 0;
/** A new folder: with `git`, a Git project root in the fixture's directory, otherwise one outside any Git project. */
function folder(name: string, git: boolean): string {
	const path = join(git ? join(fixture.dir, 'projects') : plainDir!, `${++folders}-${name}`);
	mkdirSync(path, { recursive: true });
	if (git) mkdirSync(join(path, '.git'));
	return path;
}

async function launch(body: object, as = cookie): Promise<{ status: number; body: LaunchResponse }> {
	const response = await fixture.fetch('/api/launches', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ client: 'claude', text: '做一件事', gitInit: false, ...body }),
		cookie: as
	});
	return { status: response.status, body: await response.json() };
}

async function list(as = cookie): Promise<LaunchList> {
	return (await fixture.fetch('/api/launches', { cookie: as })).json();
}

/** Wait until every launch in the list that is followed has been followed through. The wait
 *  gives up after 3 one-second polls (appear.ts), so 12 s is far more than it needs. */
async function settled(): Promise<void> {
	const deadline = Date.now() + 12_000;
	for (;;) {
		const open = (await list()).launches.filter((entry) => entry.hcomName && entry.outcome !== 'failed' && entry.follow === null);
		if (open.length === 0) return;
		if (Date.now() > deadline) throw new Error(`launches still followed: ${open.map((entry) => entry.id).join(', ')}`);
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
}

async function launchOf(id: string, as = cookie): Promise<LaunchView | undefined> {
	return (await list(as)).launches.find((entry) => entry.id === id);
}

/** Bind a controller with this HCOM name and workspace, as LAT activation would, and have the board read it. */
async function bind(...controllers: { name: string; workspace: string }[]) {
	fixture.list(controllers.map(({ name, workspace }) => fixture.bound('p', name, { workspace })));
	await fixture.refresh(cookie);
}

// --- Starting ---------------------------------------------------------------------------------

test('Claude starts in a Git project root with /lat and the first message, in the workspace already there, with no model or effort', async () => {
	const repo = folder('alpha', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'alpha']] });

	const { status, body } = await launch({ client: 'claude', folder: repo, text: '第一行\r\n第二行' });

	expect(status).toBe(200);
	expect(body).toMatchObject({ ok: true, reason: null, logError: null });
	expect(body.entry).toMatchObject({ client: 'claude', folder: repo, scope: repo, hcomName: 'agent1', herdrWorkspace: 'wA', herdrWorkspaceLabel: 'alpha', workspaceCreated: false, outcome: 'started', state: 'starting' });
	// The whole argument list: no model, effort or other client flag, and the text as one argument.
	expect(hcomCalls()).toEqual([
		{ args: ['claude', '--dir', repo, '--terminal', 'herdr', '--no-run-here', '--go', '--hcom-prompt', '/lat 第一行\n第二行', '--dangerously-skip-permissions'], workspace: 'wA', tag: null }
	]);
	expect(herdrCalls().some((args) => args[0] === 'workspace' && args[1] === 'create')).toBe(false);
});

test('Codex gets $lat in front of the first message', async () => {
	const repo = folder('beta', true);
	herdrPlan({ panes: [{ workspace_id: 'wB', cwd: repo }], workspaces: [['wB', 2, 'beta']] });

	const { status } = await launch({ client: 'codex', folder: repo, text: 'fix the tests' });

	expect(status).toBe(200);
	expect(hcomCalls().map((call) => call.args)).toEqual([['codex', '--dir', repo, '--terminal', 'herdr', '--no-run-here', '--go', '--hcom-prompt', '$lat fix the tests']]);
});

test('a chosen model and effort go to Claude as --model and --effort after hcom\'s own flags, and are logged', async () => {
	const repo = folder('modelled', true);
	herdrPlan({ panes: [{ workspace_id: 'wM', cwd: repo }], workspaces: [['wM', 1, 'modelled']] });

	const { status, body } = await launch({ client: 'claude', folder: repo, model: 'claude-sonnet-5-6', effort: 'xhigh' });

	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ model: 'claude-sonnet-5-6', effort: 'xhigh' });
	expect(hcomCalls().map((call) => call.args)).toEqual([
		['claude', '--dir', repo, '--terminal', 'herdr', '--no-run-here', '--go', '--hcom-prompt', '/lat 做一件事', '--dangerously-skip-permissions', '--model', 'claude-sonnet-5-6', '--effort', 'xhigh']
	]);
	expect((await launchOf(body.entry!.id))).toMatchObject({ model: 'claude-sonnet-5-6', effort: 'xhigh' });
});

test('Codex gets the model and effort only as -c overrides, never --model or -m', async () => {
	const repo = folder('codex-modelled', true);
	herdrPlan({ panes: [{ workspace_id: 'wN', cwd: repo }], workspaces: [['wN', 1, 'codex-modelled']] });

	expect((await launch({ client: 'codex', folder: repo, model: 'gpt-6-astra', effort: 'low' })).status).toBe(200);
	const [call] = hcomCalls();
	expect(call.args.slice(-4)).toEqual(['-c', 'model="gpt-6-astra"', '-c', 'model_reasoning_effort="low"']);
	expect(call.args.some((arg) => arg === '--model' || arg === '-m' || arg.startsWith('--model='))).toBe(false);
});

test('only what was chosen is passed: client default leaves the other one out', async () => {
	const repo = folder('half', true);
	herdrPlan({ panes: [{ workspace_id: 'wH', cwd: repo }], workspaces: [['wH', 1, 'half']] });

	await launch({ client: 'codex', folder: repo, model: null, effort: 'high' });
	await launch({ client: 'claude', folder: repo, model: 'claude-haiku-5-5', effort: null });

	expect(hcomCalls().map((call) => call.args.slice(8))).toEqual([
		['$lat 做一件事', '-c', 'model_reasoning_effort="high"'],
		['/lat 做一件事', '--dangerously-skip-permissions', '--model', 'claude-haiku-5-5']
	]);
});

/** Write the fixture home's client settings (null removes one); never the real home's. */
function homeSettings(files: { claude?: object | string | null; codex?: string | null }) {
	const home = join(fixture.dir, 'home');
	for (const [path, content] of [['.claude/settings.json', files.claude], ['.codex/config.toml', files.codex]] as const) {
		if (content === undefined) continue;
		rmSync(join(home, path), { force: true });
		if (content === null) continue;
		mkdirSync(join(home, path, '..'), { recursive: true });
		writeFileSync(join(home, path), typeof content === 'string' ? content : JSON.stringify(content));
	}
}

async function defaultsFor(folder: string | null, as = cookie): Promise<LaunchDefaults> {
	const query = folder === null ? '' : `?folder=${encodeURIComponent(folder)}`;
	return (await fixture.fetch(`/api/launches/defaults${query}`, { cookie: as })).json();
}

test("the defaults are what the user's settings give, then the folder's, for each client", async () => {
	homeSettings({
		claude: { model: 'opus', effortLevel: 'medium', modelSettings: { 'claude-sonnet-5-5': { effortLevel: 'low' } } },
		codex: 'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "medium"\n'
	});
	try {
		expect(await defaultsFor(null)).toEqual({
			claude: { model: 'claude-opus-5-6', effort: 'medium', modelEfforts: { 'claude-sonnet-5-5': 'low' } },
			codex: { model: 'gpt-6.1-sol', effort: 'medium', modelEfforts: {} },
			agy: { model: null, effort: null, modelEfforts: {} }
		});
		const project = folder('own-settings', true);
		mkdirSync(join(project, '.claude'));
		writeFileSync(join(project, '.claude/settings.local.json'), JSON.stringify({ model: 'haiku', effortLevel: 'high' }));
		expect((await defaultsFor(project)).claude).toMatchObject({ model: 'claude-haiku-5-5', effort: 'high' });
		// Another folder is back to the user's.
		expect((await defaultsFor(folder('plain-settings', true))).claude).toMatchObject({ model: 'claude-opus-5-6', effort: 'medium' });
		expect((await fixture.fetch('/api/launches/defaults?folder=relative', { cookie })).status).toBe(400);
		expect((await fixture.fetch('/api/launches/defaults')).status).toBe(401);
	} finally {
		homeSettings({ claude: null, codex: null });
	}
});

test('a launch left to the defaults runs as before and logs the defaults its settings gave then', async () => {
	const repo = folder('defaults-logged', true);
	herdrPlan({ panes: [{ workspace_id: 'wD', cwd: repo }], workspaces: [['wD', 1, 'defaults-logged']] });
	homeSettings({
		claude: { model: 'opus', effortLevel: 'medium', modelSettings: { 'claude-sonnet-5-6': { effortLevel: 'low' } } },
		codex: 'profile = "deep"\nmodel = "gpt-6.1-sol"\n[profiles.deep]\nmodel_reasoning_effort = "xhigh"\n'
	});
	try {
		const claude = await launch({ client: 'claude', folder: repo, model: null, effort: null });
		const sonnet = await launch({ client: 'claude', folder: repo, model: 'claude-sonnet-5-6', effort: null });
		const codex = await launch({ client: 'codex', folder: repo, model: null, effort: null });
		expect(hcomCalls().map((call) => call.args.slice(8))).toEqual([
			['/lat 做一件事', '--dangerously-skip-permissions'],
			['/lat 做一件事', '--dangerously-skip-permissions', '--model', 'claude-sonnet-5-6'],
			['$lat 做一件事']
		]);
		expect(claude.body.entry).toMatchObject({ model: null, effort: null, defaults: { model: 'claude-opus-5-6', effort: 'medium' } });
		// The effort left to the client is the one its settings give the model chosen.
		expect(sonnet.body.entry).toMatchObject({ model: 'claude-sonnet-5-6', effort: null, defaults: { model: 'claude-opus-5-6', effort: 'low' } });
		expect(codex.body.entry).toMatchObject({ defaults: { model: 'gpt-6.1-sol', effort: 'xhigh' } });
		// What was read then stays, whatever the settings say later.
		homeSettings({ claude: { model: 'haiku' } });
		expect(await launchOf(claude.body.entry!.id)).toMatchObject({ defaults: { model: 'claude-opus-5-6', effort: 'medium' } });
		expect(launchSettingsText(claude.body.entry!)).toBe('模型 claude-opus-5-6（預設）・思考強度 medium（預設）');
		expect(launchSettingsText(sonnet.body.entry!)).toBe('模型 claude-sonnet-5-6・思考強度 low（預設）');

		// Settings that cannot be read are not guessed at.
		homeSettings({ claude: '{ broken', codex: null });
		const unread = await launch({ client: 'claude', folder: repo, model: null, effort: null });
		expect(unread.body.entry).toMatchObject({ defaults: { model: null, effort: null } });
		expect(launchSettingsText(unread.body.entry!)).toBe(`模型與思考強度：${DEFAULT_UNREADABLE_TEXT}`);
		const halfUnread = await launch({ client: 'codex', folder: repo, model: null, effort: 'low' });
		expect(launchSettingsText(halfUnread.body.entry!)).toBe(`模型 ${DEFAULT_UNREADABLE_TEXT}・思考強度 low`);
		expect(await defaultsFor(repo)).toEqual({
			claude: { model: null, effort: null, modelEfforts: {} },
			codex: { model: null, effort: null, modelEfforts: {} },
			agy: { model: null, effort: null, modelEfforts: {} }
		});
	} finally {
		homeSettings({ claude: null, codex: null });
	}
	// Each launch waits for the one before to be followed through.
}, 30_000);

test('a launch logged before the defaults were kept reads as it did', () => {
	expect(launchSettingsText({ model: null, effort: null })).toBeNull();
	expect(launchSettingsText({})).toBeNull();
	expect(launchSettingsText({ model: 'claude-opus-5-5', effort: null })).toBe('模型 claude-opus-5-5・思考強度 client 預設');
});

test('the lists are offered with the launches, and a value they do not offer is rejected without running anything', async () => {
	const repo = folder('unlisted', true);
	const { modelOptions } = await list();
	expect(modelOptions.claude.models).toEqual(['claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']);
	expect(modelOptions.codex).toEqual({ models: ['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.2-astra'], efforts: ['low', 'medium', 'high', 'xhigh'] });

	for (const body of [
		{ client: 'claude', model: 'gpt-6-astra' },
		{ client: 'codex', model: 'claude-opus-5-6' },
		{ client: 'codex', effort: 'max' },
		{ client: 'claude', model: 3 }
	]) {
		expect((await launch({ folder: repo, ...body })).status).toBe(400);
	}
	expect(hcomCalls()).toEqual([]);
});

test('a board started inside an agent shell launches without that agent\'s identity, keeping hcom\'s data folder', async () => {
	// The fixture's environment has an agent's HCOM_TAG, HCOM_INSTANCE_NAME, CLAUDE_CODE_* and more.
	const repo = folder('tagless', true);
	herdrPlan({ panes: [{ workspace_id: 'wT', cwd: repo }], workspaces: [['wT', 1, 'tagless']] });

	await launch({ folder: repo });

	// No group tag either, so the printed name is the whole name.
	expect(hcomCalls()[0].tag).toBeNull();
	expect(readLog('hcom-env.jsonl')).toEqual([keptAgentShellEnv(fixture, 'claude')]);
});

// --- Herdr workspace ----------------------------------------------------------------------------

test('a Git subfolder opens in the workspace of a pane elsewhere in the same project, and the controller starts in the subfolder', async () => {
	const repo = folder('mono', true);
	mkdirSync(join(repo, 'a'));
	mkdirSync(join(repo, 'b'));
	herdrPlan({ panes: [{ workspace_id: 'wM', cwd: join(repo, 'b') }], workspaces: [['wM', 3, 'mono']] });

	const { body } = await launch({ folder: join(repo, 'a') });

	expect(body.entry).toMatchObject({ folder: join(repo, 'a'), scope: repo, herdrWorkspace: 'wM' });
	expect(hcomCalls()[0]).toMatchObject({ args: ['claude', '--dir', join(repo, 'a'), '--terminal', 'herdr', '--no-run-here', '--go', '--hcom-prompt', '/lat 做一件事', '--dangerously-skip-permissions'], workspace: 'wM' });
});

test('of several matching workspaces the one with the most panes in the project wins, then the lowest number', async () => {
	const repo = folder('busy', true);
	herdrPlan({
		panes: [
			{ workspace_id: 'w9', cwd: repo },
			{ workspace_id: 'w5', cwd: join(repo, 'x') },
			{ workspace_id: 'w5', cwd: repo },
			{ workspace_id: 'w2', cwd: repo },
			{ workspace_id: 'w2', cwd: repo },
			{ workspace_id: 'w0', cwd: `${repo}-other` }
		],
		workspaces: [['w9', 1, 'one'], ['w5', 7, 'seven'], ['w2', 4, 'four'], ['w0', 0, 'zero']]
	});
	expect((await launch({ folder: repo })).body.entry?.herdrWorkspace).toBe('w2');

	herdrPlan({ panes: [{ workspace_id: 'w9', cwd: repo }, { workspace_id: 'w5', cwd: repo }], workspaces: [['w9', 6, 'six'], ['w5', 3, 'three']] });
	expect((await launch({ folder: repo })).body.entry?.herdrWorkspace).toBe('w5');
});

test('自動 takes the workspace named after the project over one holding more of its panes (#1050)', async () => {
	const repo = folder('named', true);
	rmSync(join(repo, '.git'), { recursive: true });
	expect(Bun.spawnSync(['git', '-C', repo, 'init', '-q']).exitCode).toBe(0);
	const study = { workspace_id: 'wS', cwd: repo };
	herdrPlan({ panes: [study, study, study], workspaces: [['wS', 1, 'STUDY'], ['wOwn', 2, basename(repo)]] });

	expect((await launch({ folder: repo })).body.entry).toMatchObject({ herdrWorkspace: 'wOwn', workspaceCreated: false });
	expect(hcomCalls()[0].workspace).toBe('wOwn');
});

test('with no pane in the project a workspace named after the project is created without focus, and the tab opens there', async () => {
	const repo = folder('fresh', true);
	// A folder whose name only starts with the project's is not in it.
	herdrPlan({ panes: [{ workspace_id: 'wX', cwd: `${repo}2` }], workspaces: [['wX', 1, 'x']], created: 'wFresh' });

	const { status, body } = await launch({ folder: repo });

	expect(status).toBe(200);
	expect(herdrCalls()).toContainEqual(['workspace', 'create', '--cwd', repo, '--label', basename(repo), '--no-focus']);
	expect(body.entry).toMatchObject({ herdrWorkspace: 'wFresh', workspaceCreated: true });
	expect(hcomCalls()[0].workspace).toBe('wFresh');
});

test('Herdr failures stop the launch with the reason, keep nothing running, and are logged', async () => {
	const repo = folder('herdrless', true);
	for (const command of ['pane list', 'workspace list', 'workspace create']) {
		herdrPlan({ fail: { [command]: { exit: 1, stderr: `${command} broke: socket not found\n` } } });

		const { status, body } = await launch({ folder: repo });

		expect(status).toBe(502);
		expect(body.ok).toBe(false);
		expect(body.reason).toContain(`${command} broke: socket not found`);
		expect(body.entry).toMatchObject({ outcome: 'failed', state: 'failed' });
		expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'failed', error: body.reason });
	}
	expect(hcomCalls()).toEqual([]);
});

test('Herdr output that cannot be used stops the launch with the reason', async () => {
	const repo = folder('garbled', true);
	herdrPlan({ raw: { 'pane list': 'not json' } });
	const garbled = await launch({ folder: repo });
	expect(garbled.status).toBe(502);
	expect(garbled.body.reason).toContain('窗格清單');

	herdrPlan({ created: null });
	const noId = await launch({ folder: repo });
	expect(noId.status).toBe(502);
	expect(noId.body.reason).toContain('缺少工作區編號');
	expect(hcomCalls()).toEqual([]);
});

test('Herdr lists in an unexpected shape stop the launch: no workspace is created and nothing is started', async () => {
	const repo = folder('misshapen', true);
	const cases: { plan: Parameters<typeof herdrPlan>[0]; reason: string }[] = [
		{ plan: { raw: { 'pane list': JSON.stringify({ result: { wrong_field: [] } }) } }, reason: '窗格清單' },
		{ plan: { raw: { 'workspace list': JSON.stringify({ result: { wrong_field: [] } }) } }, reason: '工作區清單' },
		{ plan: { raw: { 'pane list': JSON.stringify({ result: { panes: [{ workspace_id: 'wA', cwd: repo }, { workspace_id: 'wB' }] } }) } }, reason: '窗格清單' },
		{ plan: { raw: { 'workspace list': JSON.stringify({ result: { workspaces: [{ workspace_id: 'wA', label: 'a' }] } }) } }, reason: '工作區清單' },
		// A pane in the project whose workspace the list does not have.
		{ plan: { panes: [{ workspace_id: 'wGone', cwd: repo }], workspaces: [['wA', 1, 'a']] }, reason: '工作區清單' }
	];
	for (const { plan, reason } of cases) {
		herdrPlan(plan);

		const { status, body } = await launch({ folder: repo });

		expect(status).toBe(502);
		expect(body.reason).toContain(reason);
		expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'failed' });
	}
	expect(herdrCalls().some((args) => args[0] === 'workspace' && args[1] === 'create')).toBe(false);
	expect(hcomCalls()).toEqual([]);
});

// --- Folders and git init -----------------------------------------------------------------------

needsPlain('a folder outside any Git project is refused without the box ticked: nothing runs, changes or is logged', async () => {
	const plain = folder('plain', false);
	const before = (await list()).launches.length;

	const { status, body } = await launch({ folder: plain, gitInit: false });

	expect(status).toBe(409);
	expect(body).toMatchObject({ ok: false, entry: null });
	expect(body.reason).toContain('先 git init 再開');
	expect(existsSync(join(plain, '.git'))).toBe(false);
	expect(hcomCalls()).toEqual([]);
	expect(herdrCalls()).toEqual([]);
	expect((await list()).launches).toHaveLength(before);
});

needsPlain('with the box ticked, git init runs first and the controller starts in that folder as its own project', async () => {
	const plain = folder('newproject', false);
	herdrPlan({ created: 'wNP' });

	const { status, body } = await launch({ folder: plain, gitInit: true });

	expect(status).toBe(200);
	expect(existsSync(join(plain, '.git/HEAD'))).toBe(true);
	expect(body.entry).toMatchObject({ gitInit: true, scope: plain, herdrWorkspace: 'wNP' });
	expect(hcomCalls()).toHaveLength(1);
});

test('the box is ignored for a folder already in a Git project', async () => {
	const repo = folder('already', true);
	mkdirSync(join(repo, 'sub'));
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });

	const { body } = await launch({ folder: join(repo, 'sub'), gitInit: true });

	expect(body.entry).toMatchObject({ gitInit: false, scope: repo });
	expect(existsSync(join(repo, 'sub/.git'))).toBe(false);
});

test.skipIf(plainDir === null || process.getuid?.() === 0)('a failed git init is reported and nothing is started', async () => {
	const locked = folder('locked', false);
	chmodSync(locked, 0o555);
	try {
		const { status, body } = await launch({ folder: locked, gitInit: true });

		expect(status).toBe(502);
		expect(body.reason).toContain('git init 失敗');
		expect(body.entry).toMatchObject({ gitInit: false, state: 'failed' });
		expect(hcomCalls()).toEqual([]);
		expect(herdrCalls()).toEqual([]);
	} finally {
		chmodSync(locked, 0o755);
	}
});

test('a folder that does not exist outside the home folder is refused: nothing is created, runs or is logged', async () => {
	const missing = join(fixture.dir, 'projects', 'nowhere');
	const before = (await list()).launches.length;

	const { status, body } = await launch({ folder: missing });

	expect(status).toBe(409);
	expect(body).toMatchObject({ ok: false, entry: null });
	expect(body.reason).toContain('只會在家目錄');
	expect(existsSync(missing)).toBe(false);
	expect((await list()).launches).toHaveLength(before);
	expect(hcomCalls()).toEqual([]);
	expect(herdrCalls()).toEqual([]);
});

test('a path that is a file, not a folder, is reported and nothing runs', async () => {
	const file = join(fixture.dir, 'projects', 'a-file');
	writeFileSync(file, '');

	const { status, body } = await launch({ folder: file });

	expect(status).toBe(502);
	expect(body.reason).toBe(`這不是資料夾：${file}`);
	expect(hcomCalls()).toEqual([]);
});

// --- hcom's three results -----------------------------------------------------------------------

test('hcom failing is a failed launch with its reason', async () => {
	const repo = folder('fails', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ exit: 1, stdout: '', stderr: 'update available\nError: claude not found on PATH\n' });

	const { status, body } = await launch({ folder: repo });

	expect(status).toBe(502);
	expect(body.reason).toContain('claude not found on PATH');
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'failed', outcome: 'failed' });
});

test('hcom exit 2 is still launching: not a failure, followed like a started one', async () => {
	const repo = folder('slow', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ exit: 2, names: ['kiso'] });

	const { status, body } = await launch({ folder: repo });

	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ outcome: 'pending', hcomName: 'kiso', state: 'starting' });
	expect(body.entry!.error).toContain('仍在啟動');
});

test('an hcom launch that runs out of time is not a failure either', async () => {
	const repo = folder('hangs', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ sleepMs: 10_000, names: ['tema'] });

	const started = Date.now();
	const { status, body } = await launch({ folder: repo });

	expect(Date.now() - started).toBeLessThan(6_000);
	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ outcome: 'pending', hcomName: 'tema', state: 'starting' });
	expect(body.entry!.error).toContain('逾時');
});

test('without an HCOM name in the output the result is uncertain, and no binding is matched to it', async () => {
	const repo = folder('nameless', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ names: [null] });

	const { status, body } = await launch({ folder: repo });
	await bind({ name: 'agent1', workspace: repo });

	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ hcomName: null, state: 'uncertain' });
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'uncertain', controllerId: null });
});

test('still launching without an HCOM name is uncertain too', async () => {
	const repo = folder('nameless-slow', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ exit: 2, names: [null] });

	const { status, body } = await launch({ folder: repo });

	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ outcome: 'pending', hcomName: null, state: 'uncertain' });
});

// --- Following a launch -------------------------------------------------------------------------

test('two launches in one folder each find their own binding by HCOM name, and show in that controller\'s sent log', async () => {
	const repo = folder('twins', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ names: ['vemo', 'rasu'] });

	const first = (await launch({ folder: repo, text: '第一個' })).body.entry!;
	const second = (await launch({ folder: repo, text: '第二個' })).body.entry!;
	await bind({ name: 'rasu', workspace: repo });

	expect(await launchOf(first.id)).toMatchObject({ state: 'starting', controllerId: null });
	const rasu = fixture.listed()[0].session_id;
	expect(await launchOf(second.id)).toMatchObject({ state: 'active', controllerId: rasu });

	await bind({ name: 'rasu', workspace: repo }, { name: 'vemo', workspace: repo });
	const vemo = fixture.listed().find((controller) => controller.hcom_name === 'vemo')!.session_id;
	expect(await launchOf(first.id)).toMatchObject({ state: 'active', controllerId: vemo });

	const sent = await (await fixture.fetch(`/api/messages?controller=${encodeURIComponent(vemo)}`, { cookie })).json();
	expect(sent.entries).toMatchObject([{ kind: 'launch', id: first.id, text: '第一個', client: 'claude', state: 'active' }]);
});

test('a binding left under the same name from before the launch is not the launch\'s controller', async () => {
	const repo = folder('reused', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ names: ['lodi'] });
	const stale = fixture.bound('p', 'lodi', { workspace: repo });
	fixture.list([stale]);

	const { body } = await launch({ folder: repo });
	await fixture.refresh(cookie);
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'starting', controllerId: null });

	const fresh = fixture.bound('p', 'lodi', { workspace: repo });
	fixture.list([stale, fresh]);
	await fixture.refresh(cookie);
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'active', controllerId: fresh.session_id });
});

needsPlain('without the bindings from before the launch nothing runs, and a same-name binding seen later never makes it active', async () => {
	const plain = folder('nobaseline', false);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: plain }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ names: ['pemi'] });
	fixture.setHelper({ output: { status: 'error', reason: 'invalid bindings file' }, exit: 1 });

	const { status, body } = await launch({ folder: plain, gitInit: true });

	expect(status).toBe(502);
	expect(body.reason).toContain('讀不到面板綁定登記');
	expect(body.reason).toContain('invalid bindings file');
	expect(existsSync(join(plain, '.git'))).toBe(false);
	expect(herdrCalls()).toEqual([]);
	expect(hcomCalls()).toEqual([]);

	fixture.list([fixture.bound('p', 'pemi', { workspace: plain })]);
	await fixture.refresh(cookie);
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'failed', hcomName: null, controllerId: null });
});

test('when hcom hands out a name again, the binding belongs to the newest launch with it', async () => {
	const repo = folder('again', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ names: ['mavu', 'mavu'] });

	const older = (await launch({ folder: repo })).body.entry!;
	const newer = (await launch({ folder: repo })).body.entry!;
	await bind({ name: 'mavu', workspace: repo });

	expect(await launchOf(newer.id)).toMatchObject({ state: 'active' });
	expect(await launchOf(older.id)).toMatchObject({ state: 'starting', controllerId: null });
});

test('a launch in a Git subfolder is active once its controller binds at the project root', async () => {
	const repo = folder('rooted', true);
	mkdirSync(join(repo, 'pkg'));
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ names: ['sumi'] });

	const { body } = await launch({ folder: join(repo, 'pkg') });
	await bind({ name: 'sumi', workspace: repo });

	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'active', folder: join(repo, 'pkg'), scope: repo });
});

test('a controller that bound and ended between two reads is still found through its report', async () => {
	const repo = folder('brief', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ names: ['bilo'] });

	const { body } = await launch({ folder: repo });
	// An old report under the same name, from before the launch, does not count.
	fixture.report('session-old-bilo', { tag: 'DONE', hcom_name: 'bilo', workspace: repo, time: new Date(Date.now() - DAY).toISOString() });
	await fixture.refresh(cookie);
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'starting' });

	fixture.report('session-new-bilo', { tag: 'DONE', hcom_name: 'bilo', workspace: repo });
	await fixture.refresh(cookie);
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'active', controllerId: 'session-new-bilo' });
});

test('after the wait (3 minutes by default) an unbound launch asks to look in Herdr, until its binding appears', async () => {
	const repo = folder('waiting', true);
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ names: ['wago'] });
	const start = Date.now();
	fixture.setClock(start);

	const { body } = await launch({ folder: repo });
	fixture.setClock(start + 179_000);
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'starting' });
	fixture.setClock(start + 180_000);
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'overdue' });

	await bind({ name: 'wago', workspace: repo });
	expect(await launchOf(body.entry!.id)).toMatchObject({ state: 'active' });
});

test('the launch records are the same on every device and are still there after the board restarts', async () => {
	const repo = folder('kept', true);
	herdrPlan({ fail: { 'pane list': { stderr: 'no herdr\n' } } });
	const failed = (await launch({ folder: repo })).body.entry!;
	herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
	hcomPlan({ names: ['keta'] });
	const waiting = (await launch({ folder: repo })).body.entry!;
	// The board follows every launch in the background and writes a follow-up line when it gives up
	// (about 3 s after the launch here: hcom never lists these names). That line changes the
	// launch's `follow`, so it must not land between the two reads. It is this launch's own, and the
	// one of the earlier tests' launches whose line is still to come. Read once none is left.
	await settled();

	const phone = await fixture.login('phone');
	const onPhone = await list(phone);
	expect(onPhone.launches.slice(0, 2).map((entry) => [entry.id, entry.state])).toEqual([
		[waiting.id, 'starting'],
		[failed.id, 'failed']
	]);
	expect((await list()).launches).toEqual(onPhone.launches);

	await fixture.stop();
	await fixture.start();
	expect((await list(phone)).launches.slice(0, 2)).toEqual(onPhone.launches.slice(0, 2));
});

// --- The folder list and the requests -------------------------------------------------------------

needsPlain('the folders to choose from are the report workspaces, each once, most recently used first', async () => {
	const older = folder('older', true);
	const newer = folder('newer', true);
	const plain = folder('plainold', false);
	const gone = join(fixture.dir, 'projects', 'gone');
	const now = Date.now();
	const at = (days: number) => new Date(now - days * DAY).toISOString();
	fixture.report('s-older-1', { tag: 'DONE', workspace: older, time: at(5) });
	fixture.report('s-older-2', { tag: '', workspace: older, time: at(1) });
	fixture.report('s-newer', { tag: '', workspace: newer, time: at(2) });
	fixture.report('s-plain', { tag: '', workspace: plain, time: at(3) });
	fixture.report('s-gone', { tag: '', workspace: gone, time: at(4) });
	await fixture.refresh(cookie);

	const projects = (await list()).projects.filter((project) => [older, newer, plain, gone].includes(project.path));

	expect(projects).toEqual([
		{ path: older, lastUsedAt: at(1), exists: true, git: true },
		{ path: newer, lastUsedAt: at(2), exists: true, git: true },
		{ path: plain, lastUsedAt: at(3), exists: true, git: false },
		{ path: gone, lastUsedAt: at(4), exists: false, git: false }
	]);
});

// --- The new controller's mode (#656) -----------------------------------------------------------

const modeLines = () => {
	const file = join(fixture.dir, 'board-state', 'sent-log.jsonl');
	return existsSync(file)
		? readFileSync(file, 'utf8')
				.trim()
				.split('\n')
				.map((line) => JSON.parse(line))
				.filter((line) => line.kind === 'launch-mode')
		: [];
};

test('the chosen mode is logged for the controller as soon as hcom names it, before the launch command ends', async () => {
	const repo = folder('mode-early', true);
	herdrPlan({ panes: [{ workspace_id: 'wE', cwd: repo }], workspaces: [['wE', 1, 'mode-early']] });
	hcomPlan({ names: ['mode-early-agent'], sleepMs: 1500 });
	const before = modeLines().length;

	const pending = launch({ folder: repo, mode: 'unattended' });
	// hcom has printed the name but is still running: activate may already read the log.
	let early: Record<string, unknown>[] = [];
	for (let tries = 0; tries < 50 && early.length === 0; tries++) {
		await Bun.sleep(20);
		early = modeLines().slice(before);
	}
	expect(early).toMatchObject([{ kind: 'launch-mode', hcomName: 'mode-early-agent', mode: 'unattended' }]);
	const { status, body } = await pending;
	expect(status).toBe(200);
	// Once only, citing the launch.
	expect(modeLines().slice(before)).toEqual([expect.objectContaining({ launchId: body.entry!.id })]);
});

test('a controller sent without a mode starts manual; a plain agent has none and may not be given one', async () => {
	const repo = folder('mode-default', true);
	herdrPlan({ panes: [{ workspace_id: 'wF', cwd: repo }], workspaces: [['wF', 1, 'mode-default']] });
	hcomPlan({ names: ['mode-default-agent'] });
	const before = modeLines().length;

	expect((await launch({ folder: repo })).status).toBe(200);
	expect(modeLines().slice(before)).toMatchObject([{ hcomName: 'mode-default-agent', mode: 'manual' }]);

	for (const mode of ['auto', 'MANUAL', 1]) expect((await launch({ folder: repo, mode })).status).toBe(400);
	const agentBody = { folder: repo, text: '', workspace: { kind: 'existing', id: 'wF' }, agent: { tabName: '' } };
	expect((await launch({ ...agentBody, mode: 'manual' })).status).toBe(400);
	expect(modeLines().length).toBe(before + 1);
});

test('through the Morari pass a controller starts manual or unattended, and a plain agent opens, as from a device, marked Morari 助理', async () => {
	const repo = folder('pass', true);
	herdrPlan({ panes: [{ workspace_id: 'wP', cwd: repo }], workspaces: [['wP', 1, 'pass']] });
	hcomPlan({ names: ['own-manual', 'pass-manual', 'own-unattended', 'pass-unattended', 'own-agent', 'pass-agent'] });
	const assistant = await morariPass(fixture, cookie);
	const before = modeLines().length;
	const forms = [
		{ folder: repo, mode: 'manual' },
		{ folder: repo, mode: 'unattended' },
		{ folder: repo, text: '', workspace: { kind: 'existing', id: 'wP' }, agent: { tabName: '助理開的' } }
	];
	for (const form of forms) {
		const own = await launch(form);
		const theirs = await assistant.post('/api/launches', { client: 'claude', text: '做一件事', gitInit: false, ...form });
		const { id: _, time: __, hcomName: ___, ...entry } = own.body.entry!;
		expect(theirs).toMatchObject({ status: own.status, body: { ok: true, reason: null, logError: null, entry } });
		const [byDevice, byAssistant] = hcomCalls().slice(-2);
		expect(byAssistant).toEqual(byDevice);
	}
	expect(hcomCalls()).toHaveLength(6);
	expect(modeLines().slice(before).map((line) => [line.hcomName, line.mode])).toEqual([
		['own-manual', 'manual'],
		['pass-manual', 'manual'],
		['own-unattended', 'unattended'],
		['pass-unattended', 'unattended']
	]);
	const launches = readFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line))
		.filter((line) => line.kind === 'launch' && forms.some((form) => form.folder === line.folder));
	expect(launches.map((line) => [line.hcomName, line.via ?? 'device'])).toEqual([
		['own-manual', 'device'],
		['pass-manual', 'morari'],
		['own-unattended', 'device'],
		['pass-unattended', 'morari'],
		['own-agent', 'device'],
		['pass-agent', 'morari']
	]);
	expect(assistant.uses().map(({ action, result }) => [action, result])).toEqual(Array(3).fill(['新建主控或 Agent', 'ok']));
});

test('through the LINE agent pass only a controller starts, where nothing is created or trusted, and unattended only with the owner’s consent (ouob-tw/LoopAgentTeams-work#1015)', async () => {
	const repo = folder('line', true);
	herdrPlan({ panes: [{ workspace_id: 'wL', cwd: repo }], workspaces: [['wL', 1, 'line']] });
	hcomPlan({ names: ['own-first', 'line-manual', 'line-unattended'] });
	const agent = await linePass(fixture, cookie);
	const before = modeLines().length;
	const form = { client: 'claude', folder: repo, text: '做一件事', gitInit: false };
	let ids = 0;
	const send = (body: object) => agent.post('/api/launches', { ...form, ...body, requestId: `line-launch-${++ids}` });

	// The pass starts only where Claude's settings say the folder is trusted. Settings that are not
	// there, or cannot be read, do not say so: refused, and nothing is written to them.
	const settings = join(fixture.dir, 'home', CLAUDE_SETTINGS);
	mkdirSync(join(fixture.dir, 'home'), { recursive: true });
	rmSync(settings, { force: true });
	expect(await send({})).toMatchObject({ status: 409, body: { ok: false, entry: null, code: 'folder_untrusted' } });
	expect(existsSync(settings)).toBe(false);
	writeFileSync(settings, 'not json');
	expect(await send({})).toMatchObject({ status: 409, body: { ok: false, entry: null, code: 'folder_untrusted' } });
	expect(readFileSync(settings, 'utf8')).toBe('not json');
	// They list the folders it trusts, and this one is not among them.
	writeFileSync(settings, JSON.stringify({ projects: {} }));
	const untrusted = await send({});
	expect(readFileSync(settings, 'utf8')).toBe(JSON.stringify({ projects: {} }));
	expect(untrusted).toMatchObject({ status: 409, body: { ok: false, entry: null, code: 'folder_untrusted' } });
	// What the route takes from a device, the pass may not ask for.
	const missing = join(fixture.dir, 'projects', 'line-not-there');
	for (const [body, error] of [
		[{ folder: missing }, 'folder_missing'],
		[{ gitInit: true }, 'line_pass_limit'],
		[{ agent: { tabName: '一般 Agent' }, text: '', workspace: { kind: 'existing', id: 'wL' } }, 'line_pass_limit'],
		[{ workspace: { kind: 'new', label: '新的' } }, 'line_pass_limit'],
		[{ workspace: { kind: 'existing', id: 'wL' } }, 'line_pass_limit'],
		[{ model: 'opus' }, 'line_pass_limit'],
		[{ effort: 'high' }, 'line_pass_limit'],
		[{ mode: 'unattended' }, 'consent_required'],
		[{ mode: 'unattended', ownerConsent: false }, 'consent_required']
	] as const) {
		const refused = await send(body);
		expect([body, refused.status, refused.body.code]).toEqual([body, error === 'folder_missing' ? 409 : 403, error]);
	}
	expect(existsSync(missing)).toBe(false);
	expect(hcomCalls()).toEqual([]);
	expect(herdrCalls().filter((args) => args.includes('create'))).toEqual([]);

	// Once the owner started one there from the board, the folder is trusted and the pass may too.
	expect((await launch({ folder: repo })).body.ok).toBe(true);
	const manual = await send({});
	expect(manual).toMatchObject({ status: 200, replayed: false, body: { ok: true, entry: { folder: repo, herdrWorkspace: 'wL', workspaceCreated: false, folderCreated: false, gitInit: false } } });
	const unattended = await send({ mode: 'unattended', ownerConsent: true });
	expect(unattended).toMatchObject({ status: 200, body: { ok: true } });
	// The same ID again starts nothing more.
	expect(await agent.post('/api/launches', { ...form, mode: 'unattended', ownerConsent: true, requestId: `line-launch-${ids}` })).toEqual({ ...unattended, replayed: true });
	expect(hcomCalls()).toHaveLength(3);
	expect(modeLines().slice(before).map((line) => [line.hcomName, line.mode])).toEqual([
		['own-first', 'manual'],
		['line-manual', 'manual'],
		['line-unattended', 'unattended']
	]);
	const launches = readFileSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line))
		.filter((line) => line.kind === 'launch' && line.folder === repo);
	expect(launches.map((line) => [line.hcomName, line.via ?? 'device', line.ownerConsent ?? false])).toEqual([
		['own-first', 'device', false],
		['line-manual', 'line', false],
		['line-unattended', 'line', true]
	]);
	expect((await agent.lookup(`line-launch-${ids}`)).body).toMatchObject({ state: 'done', action: 'POST /api/launches', ownerConsent: true, status: 200 });
	// The launches it may read list what it started.
	const listed = (await (await agent.fetch('/api/launches')).json()) as LaunchList;
	expect(listed.launches.filter((entry) => entry.folder === repo)).toHaveLength(3);

	// Held in the queue behind another launch, the folder is asked about again once its turn comes.
	const ahead = folder('line-ahead', true);
	herdrPlan({ panes: [{ workspace_id: 'wL', cwd: repo }, { workspace_id: 'wL', cwd: ahead }], workspaces: [['wL', 1, 'line']] });
	const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	/** A device's slow launch, the pass's launch queued behind it, and `change` made while it waits. */
	const behind = async (names: string[], change: () => void) => {
		hcomPlan({ names, sleepMs: 900 });
		const first = launch({ folder: ahead });
		await pause(250);
		const queued = send({});
		await pause(250);
		change();
		const answer = await queued;
		expect((await first).body.ok).toBe(true);
		return answer;
	};
	// Its trust is gone meanwhile: refused, and nothing puts the trust back. The device's launch ahead
	// may write its own folder's trust again; only that one.
	const emptied = JSON.stringify({ projects: {} });
	expect(await behind(['ahead-a', 'never-a'], () => writeFileSync(settings, emptied))).toMatchObject({ status: 409, body: { ok: false, entry: null, code: 'folder_untrusted' } });
	expect(Object.keys(JSON.parse(readFileSync(settings, 'utf8')).projects).filter((path) => path !== ahead)).toEqual([]);
	expect(hcomCalls()).toHaveLength(4);
	// The folder itself is gone meanwhile: refused, and nothing is created in its place.
	hcomPlan({ names: ['own-again'] });
	expect((await launch({ folder: repo })).body.ok).toBe(true);
	expect(await behind(['ahead-b', 'never-b'], () => rmSync(repo, { recursive: true }))).toMatchObject({ status: 409, body: { ok: false, entry: null, code: 'folder_missing' } });
	expect(existsSync(repo)).toBe(false);
	expect(hcomCalls()).toHaveLength(6);
	rmSync(settings);
});

test('malformed launch requests are rejected without running anything', async () => {
	const repo = folder('bad', true);
	for (const body of [
		{ client: 'gemini', folder: repo },
		{ folder: 'relative/path' },
		{ folder: repo, text: '  \n ' },
		{ folder: repo, gitInit: 'yes' },
		{ folder: 42 }
	]) {
		expect((await launch(body)).status).toBe(400);
	}
	const notJson = await fixture.fetch('/api/launches', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{', cookie });
	expect(notJson.status).toBe(400);
	expect(hcomCalls()).toEqual([]);
	expect(herdrCalls()).toEqual([]);
});

test('a browser that is not logged in can neither launch nor see the folders and launches', async () => {
	const repo = folder('locked-out', true);

	expect((await launch({ folder: repo }, '')).status).toBe(401);
	expect((await fixture.fetch('/api/launches')).status).toBe(401);
	expect(hcomCalls()).toEqual([]);
});

test('LAT_BOARD_MODEL_OPTIONS replaces the lists it names and keeps the others', async () => {
	const options = { codex: { models: ['gpt-test-1'] } };
	const other = await startFixture({ env: { ...commandEnv, LAT_BOARD_MODEL_OPTIONS: JSON.stringify(options) } });
	try {
		const otherCookie = await other.login();
		const listed: LaunchList = await (await other.fetch('/api/launches', { cookie: otherCookie })).json();
		expect(listed.modelOptions.codex).toEqual({ models: ['gpt-test-1'], efforts: ['low', 'medium', 'high', 'xhigh'] });
		expect(listed.modelOptions.claude.models).toContain('claude-opus-5-6');
	} finally {
		await other.cleanup();
	}
});

test('the wait can be changed with LAT_BOARD_LAUNCH_WAIT_SECONDS', async () => {
	const other = await startFixture({ env: { ...commandEnv, LAT_BOARD_LAUNCH_WAIT_SECONDS: '60' } });
	try {
		const otherCookie = await other.login();
		const repo = join(other.dir, 'repo');
		mkdirSync(join(repo, '.git'), { recursive: true });
		herdrPlan({ panes: [{ workspace_id: 'wA', cwd: repo }], workspaces: [['wA', 1, 'a']] });
		const start = Date.now();
		other.setClock(start);
		const response = await other.fetch('/api/launches', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ client: 'claude', folder: repo, text: 'x', gitInit: false }),
			cookie: otherCookie
		});
		const { entry } = (await response.json()) as LaunchResponse;
		other.setClock(start + 60_000);
		const launches: LaunchView[] = (await (await other.fetch('/api/launches', { cookie: otherCookie })).json()).launches;
		expect(launches.find((candidate) => candidate.id === entry!.id)?.state).toBe('overdue');
	} finally {
		await other.cleanup();
	}
});

test("a model of the host's settings is listed and a launch with it is taken, without a restart", async () => {
	const repo = folder('own-model', true);
	expect((await launch({ folder: repo, model: 'claude-opus-9' })).status).toBe(400);
	setModels(fixture, '[models]\nopus = "claude-opus-9"\nsol = "gpt-9-sol"\n');
	try {
		const { modelOptions, modelNotice } = await list();
		expect(modelOptions.claude.models).toEqual([...DEFAULT_MODEL_OPTIONS.claude.models, 'claude-opus-9']);
		expect(modelOptions.codex.models).toEqual([...DEFAULT_MODEL_OPTIONS.codex.models, 'gpt-9-sol']);
		expect(modelNotice).toBeNull();
		expect((await launch({ folder: repo, model: 'claude-opus-9' })).body.ok).toBe(true);
		expect(hcomCalls().at(-1)!.args).toContain('claude-opus-9');
	} finally {
		setModels(fixture, null);
	}
});
