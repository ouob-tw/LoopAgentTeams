// A new agent or controller hcom gives up on for a moment (#954), on the built board against fake
// hcom and Herdr commands: the failed one's entry and empty tab go, the launch is tried again
// (waits shortened), and only the end result shows. Nothing here starts a real agent.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LaunchList, LaunchResponse } from '../../src/lib/board/launch.ts';
import { checkRunHere, NODE, sleep, startFixture, type Fixture } from '../harness.ts';

const LOCKED = 'Failed to spawn PTY: failed to persist PTY process: database is locked: Error code 5: database is locked';
const commandDir = mkdtempSync(join(tmpdir(), 'lat-board-launch-retry-'));

let fixture: Fixture;
let cookie: string;
let repo: string;

beforeAll(async () => {
	fixture = await startFixture({
		env: {
			LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), commandDir]),
			LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), commandDir]),
			LAT_BOARD_LAUNCH_RETRY_WAITS_SECONDS: '0.05,0.1,0.15',
			LAT_BOARD_LAUNCH_WAIT_SECONDS: '3'
		}
	});
	cookie = await fixture.login();
	repo = join(fixture.dir, 'projects/alpha');
	mkdirSync(join(repo, '.git'), { recursive: true });
});
afterAll(async () => {
	await fixture.cleanup();
	rmSync(commandDir, { recursive: true, force: true });
});
afterEach(() => checkRunHere(commandDir));
beforeEach(() => {
	for (const name of ['hcom-calls.jsonl', 'hcom-env.jsonl', 'herdr-calls.jsonl', 'hcom.json', 'hcom-added.json', 'hcom-gave-up-count.txt']) rmSync(join(commandDir, name), { force: true });
	herdrPlan();
	fixture.list([]);
});

const read = (name: string) => JSON.parse(readFileSync(join(commandDir, name), 'utf8'));
const calls = (): string[] =>
	existsSync(join(commandDir, 'hcom-calls.jsonl')) ? readFileSync(join(commandDir, 'hcom-calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).args[0]) : [];
/** The labels of the tabs open now, sorted: the new one is moved to the front in the background. */
const tabs = () => (read('herdr.json').tabs as { label: string }[]).map((tab) => tab.label).sort();
const listed = () => (existsSync(join(commandDir, 'hcom-added.json')) ? (read('hcom-added.json') as { name: string }[]).map((agent) => agent.name) : []);

function herdrPlan(more: object = {}) {
	writeFileSync(
		join(commandDir, 'herdr.json'),
		JSON.stringify({
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: [{ tab_id: 'wA:t1', label: 'shell', workspace_id: 'wA' }],
			panes: [{ pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA', cwd: '/' }],
			agents: [],
			...more
		})
	);
}
/** hcom gives the first `times` launches up; the one at call `works` (stops count too) opens `nova`. */
function hcomPlan(givesUp: { times: number; detail: string; afterMs?: number; waits?: boolean }, works: number) {
	const at = <T>(value: T) => Array.from({ length: works }, (_, index) => (index === works - 1 ? value : null));
	writeFileSync(
		join(commandDir, 'hcom.json'),
		JSON.stringify({
			names: at('nova'),
			agents: [],
			launchGivesUp: givesUp,
			launched: at({ name: 'nova', session_id: 's-nova', status: 'listening', launch_context: { pane_id: 'wA:p-nova', pid_identity: 'linux:1' } }),
			launchedHerdr: at({ agent: 'claude', agent_status: 'idle', cwd: repo, pane_id: 'wA:p-nova', tab_id: 'wA:t-nova', tab_label: 'nova', workspace_id: 'wA', agent_session: { value: 's-nova' } })
		})
	);
}
async function launch(body: object): Promise<{ status: number; body: LaunchResponse }> {
	const response = await fixture.fetch('/api/launches', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ client: 'claude', folder: repo, text: '做一件事', gitInit: false, model: null, effort: null, workspace: { kind: 'existing', id: 'wA' }, ...body }),
		cookie
	});
	return { status: response.status, body: await response.json() };
}
const asAgent = { agent: { tabName: '' } };
const logged = async () => ((await (await fixture.fetch('/api/launches', { cookie })).json()) as LaunchList).launches;

for (const [what, body, plan] of [
	['a new agent', asAgent, { times: 1, detail: LOCKED }],
	['a new agent given up only a while after hcom answered', asAgent, { times: 1, detail: LOCKED, afterMs: 900 }],
	['a new agent hcom waited for and failed with exit code 1', asAgent, { times: 1, detail: LOCKED, waits: true }],
	['a new controller', {}, { times: 1, detail: LOCKED }]
] as const) {
	test(`${what}: locked once, then started; only the success shows, with one agent and no empty tab`, async () => {
		hcomPlan(plan, 3);
		const known = (await logged()).length;
		const { status, body: answer } = await launch(body);
		expect(answer).toMatchObject({ ok: true, reason: null, entry: { state: 'starting', hcomName: 'nova', error: null } });
		expect(status).toBe(200);
		expect(calls()).toEqual(['claude', 'stop', 'claude']);
		expect(tabs()).toEqual(['nova', 'shell']);
		expect(listed()).toEqual(['nova']);
		expect(await logged()).toHaveLength(known + 1);
	});
}

test('locked every time: three retries, then the error with their count, and nothing left behind', async () => {
	hcomPlan({ times: 9, detail: LOCKED }, 9);
	const { status, body } = await launch(asAgent);
	expect(status).toBe(502);
	expect(body.reason).toContain('已重試 3 次');
	expect(body.reason).toContain('database is locked');
	expect(calls().filter((call) => call === 'claude')).toHaveLength(4);
	expect(tabs()).toEqual(['shell']);
	expect(listed()).toEqual([]);
	expect((await logged()).find((entry) => entry.id === body.entry!.id)).toMatchObject({ state: 'failed', error: body.reason });
});

for (const detail of ["exited 0s after spawn before binding (exit code 1)\nPTY output:\nerror: unknown option '--bogus'", 'Failed to spawn PTY: No such file or directory', 'Please run /login']) {
	test(`not retried: ${detail.split('\n').at(-1)}`, async () => {
		hcomPlan({ times: 9, detail }, 9);
		const { status, body } = await launch(asAgent);
		expect(status).toBe(502);
		expect(body.reason).toContain(detail.split('\n').at(-1)!);
		expect(body.reason).not.toContain('重試');
		expect(calls()).toEqual(['claude']);
	});
}

test('an empty tab that cannot be closed stops the retries and is named', async () => {
	hcomPlan({ times: 1, detail: LOCKED }, 3);
	herdrPlan({ fail: { 'pane close': { exit: 1, stderr: 'herdr says no' } } });
	const { status, body } = await launch(asAgent);
	expect(status).toBe(502);
	expect(body.reason).toContain('清不掉');
	expect(body.reason).toContain('herdr says no');
	expect(calls().filter((call) => call === 'claude')).toHaveLength(1);
});

test('a tab someone else opened meanwhile is left alone', async () => {
	hcomPlan({ times: 1, detail: LOCKED, afterMs: 900 }, 3);
	const pending = launch(asAgent);
	const deadline = Date.now() + 5_000;
	while (!tabs().includes('gone1') && Date.now() < deadline) await sleep(20);
	const herdr = read('herdr.json');
	herdr.tabs.push({ tab_id: 'wA:t9', label: 'mine', workspace_id: 'wA' });
	herdr.panes.push({ pane_id: 'wA:p9', tab_id: 'wA:t9', workspace_id: 'wA', cwd: '/' });
	writeFileSync(join(commandDir, 'herdr.json'), JSON.stringify(herdr));
	expect((await pending).body.ok).toBe(true);
	expect(tabs()).toEqual(['mine', 'nova', 'shell']);
});
