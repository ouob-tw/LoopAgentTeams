// Opening an agy (Antigravity) agent from the board (#944), against fake hcom, Herdr and agy
// commands, with folders under the fixture's own HOME. Nothing here starts a real agent.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGY_NO_LAT_REASON, AGY_UNGUARDED_NOTE, type LaunchList, type LaunchResponse } from '../../src/lib/board/launch.ts';
import { AGY_OUTSIDE_HOME_REASON } from '../../src/lib/server/trust-gate.ts';
import { checkRunHere, NODE, sleep, startFixture, type Fixture } from '../harness.ts';

const commandDir = mkdtempSync(join(tmpdir(), 'lat-board-agy-'));
const fakeAgy = join(commandDir, 'fake-agy.mjs');
writeFileSync(
	fakeAgy,
	"if (process.argv[2] === 'models') process.stdout.write('Fetching available models...\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-neon-low\\tGemini 4 Neon (Low)\\ngemini-5-zinc-medium\\tGemini 5 Zinc (Medium)\\n');\nelse process.exit(2);\n"
);

let fixture: Fixture;
let cookie: string;
let home: string;

beforeAll(async () => {
	fixture = await startFixture({
		env: {
			LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), commandDir]),
			LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), commandDir]),
			LAT_BOARD_AGY_COMMAND: JSON.stringify([NODE, fakeAgy]),
			LAT_BOARD_HCOM_TIMEOUT_SECONDS: '2',
			LAT_BOARD_LAUNCH_WAIT_SECONDS: '5'
		}
	});
	cookie = await fixture.login();
	home = join(fixture.dir, 'home');
});
afterAll(async () => {
	await fixture.cleanup();
	rmSync(commandDir, { recursive: true, force: true });
});
afterEach(() => checkRunHere(commandDir));
beforeEach(() => {
	for (const name of ['hcom-calls.jsonl', 'hcom-env.jsonl', 'herdr-calls.jsonl', 'hcom.json', 'hcom-added.json', 'herdr.json']) rmSync(join(commandDir, name), { force: true });
	writeFileSync(
		join(commandDir, 'herdr.json'),
		JSON.stringify({ workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }], tabs: [{ tab_id: 'wA:t1', label: 'one', workspace_id: 'wA' }], panes: [], agents: [] })
	);
	fixture.list([]);
});

const hcomCalls = (): { args: string[] }[] => {
	const file = join(commandDir, 'hcom-calls.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};

/** hcom names the launch `name` and lists it with session `s-<name>`; Herdr detects agy in its new
 *  tab without a session, as Herdr does for agy. */
function hcomPlan(name: string, folder: string) {
	writeFileSync(
		join(commandDir, 'hcom.json'),
		JSON.stringify({
			names: [name],
			agents: [],
			launched: [{ name, session_id: `s-${name}`, launch_context: { pane_id: `wA:p-${name}` } }],
			launchedHerdr: [{ agent: 'agy', agent_status: 'idle', cwd: folder, pane_id: `wA:p-${name}`, tab_id: `wA:t-${name}`, tab_label: name, workspace_id: 'wA' }]
		})
	);
}

async function launch(body: object): Promise<{ status: number; body: LaunchResponse }> {
	const response = await fixture.fetch('/api/launches', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ client: 'agy', text: '', gitInit: false, model: null, effort: null, ...body }),
		cookie
	});
	return { status: response.status, body: await response.json() };
}

/** Give agy's hooks.json the host-guard entry agy-hook.py installs, or take the file away. */
function guardAgy(on: boolean) {
	const config = join(home, '.gemini/config');
	mkdirSync(config, { recursive: true });
	if (!on) return rmSync(join(config, 'hooks.json'), { force: true });
	const [adapter, guard] = ['agy-hook.py', 'host-guard.py'].map((name) => join(import.meta.dir, '../../../skills/local/host-guard/scripts', name));
	const command = `uv run --no-project python ${adapter} run --timeout 25 ${guard} hook`;
	writeFileSync(join(config, 'hooks.json'), JSON.stringify({ 'host-guard': { PreToolUse: [{ matcher: '^(run_command|view_file)$', hooks: [{ type: 'command', command }] }] } }));
}

const asAgent = { workspace: { kind: 'existing', id: 'wA' }, agent: { tabName: '' } };

test('the form lists the model families `agy models` gives, once read', async () => {
	const list = async (): Promise<LaunchList> => (await fixture.fetch('/api/launches', { cookie })).json();
	await list();
	let models: string[] = [];
	for (let tries = 0; tries < 50 && !models.includes('gemini-5-zinc'); tries++) {
		await sleep(100);
		models = (await list()).modelOptions.agy.models;
	}
	expect(models).toEqual(['gemini-4-neon', 'gemini-5-zinc']);
	expect((await list()).modelOptions.agy.efforts).toContain('max');
});

test('a plain agy agent opens through hcom with --model and --effort, its folder trusted, and is listed under hcom\'s session', async () => {
	const folder = join(home, 'proj-agy');
	mkdirSync(folder, { recursive: true });
	hcomPlan('agyone', folder);
	guardAgy(true);

	const { status, body } = await launch({ folder, text: '看一下', model: 'gemini-4-neon', effort: 'high', ...asAgent });

	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ client: 'agy', role: 'agent', hcomName: 'agyone', model: 'gemini-4-neon', effort: 'high' });
	expect(body.entry).not.toHaveProperty('note');
	expect(hcomCalls().map((call) => call.args)).toEqual([
		['agy', '--dir', folder, '--terminal', 'herdr', '--no-run-here', '--go', '--hcom-prompt', '看一下', '--dangerously-skip-permissions', '--model', 'gemini-4-neon', '--effort', 'high']
	]);
	const settings = JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8'));
	expect(settings.trustedWorkspaces).toEqual([folder]);
	// Herdr gives no session for agy: the board takes hcom's for the same pane.
	let agent;
	for (let tries = 0; tries < 50 && !agent; tries++) {
		agent = (await fixture.refresh(cookie)).agents.find((candidate) => candidate.herdr.pane === 'wA:p-agyone');
		if (!agent) await sleep(100);
	}
	expect(agent).toMatchObject({ id: 's-agyone', client: 'agy', hcomName: 'agyone', hcom: 'linked' });
});

test('without host-guard in its hooks agy opens with its approvals on, and the launch says so', async () => {
	const folder = join(home, 'proj-unguarded');
	mkdirSync(folder, { recursive: true });
	hcomPlan('agytwo', folder);
	guardAgy(false);

	const { status, body } = await launch({ folder, ...asAgent });

	expect(status).toBe(200);
	expect(hcomCalls().flatMap((call) => call.args)).not.toContain('--dangerously-skip-permissions');
	expect(body.entry?.note).toBe(AGY_UNGUARDED_NOTE);
	const listed: LaunchList = await (await fixture.fetch('/api/launches', { cookie })).json();
	expect(listed.launches.find((entry) => entry.hcomName === 'agytwo')?.note).toBe(AGY_UNGUARDED_NOTE);
});

test('agy is refused as a LAT controller: nothing is started or logged', async () => {
	const folder = join(home, 'proj-lat');
	mkdirSync(join(folder, '.git'), { recursive: true });

	const { status, body } = await launch({ folder, text: '做事' });

	expect(status).toBe(409);
	expect(body).toEqual({ ok: false, reason: AGY_NO_LAT_REASON, entry: null, logError: null });
	expect(hcomCalls()).toEqual([]);
});

test('agy in a folder outside the home folder fails with the reason and never reaches hcom', async () => {
	const outside = join(fixture.dir, 'outside');
	mkdirSync(outside, { recursive: true });

	const { status, body } = await launch({ folder: outside, ...asAgent });

	expect(status).toBe(502);
	expect(body.reason).toBe(AGY_OUTSIDE_HOME_REASON);
	expect(hcomCalls()).toEqual([]);
});
