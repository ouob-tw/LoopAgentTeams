// Pausing and resuming an agent's HCOM link on the 所有 Agent tab. Herdr and hcom are fakes: `hcom
// stop` takes the agent off the fake hcom's list and leaves its pane; a Herdr prompt to a pane listed
// under `reconnect` puts it back, as typing `hcom start --as` does. Pause records go to the
// fixture's own folder, never the one LAT's watcher reads.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent, BoardSnapshot } from '../../src/lib/board/types.ts';
import type { AgentActionResponse } from '../../src/lib/board/agent-actions.ts';
import { hcomStartedProcess, named, NODE, question, startFixture, until, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;
let pausedDir: string;
/** Every agent here was started through hcom; its pane's process says so. */
const started = hcomStartedProcess('');
const nativeClients: Bun.Subprocess[] = [];

beforeAll(async () => {
	fixture = await startFixture({
		env: {
			// The board runs in this pane; the agent listed in it must never be paused from the board.
			HERDR_PANE_ID: 'wA:p-s-board',
			LAT_BOARD_HERDR_TIMEOUT_SECONDS: '8',
			LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS: '2',
			LAT_BOARD_UNPAUSE_WAIT_SECONDS: '2'
		}
	});
	pausedDir = join(fixture.dir, 'hcom-paused');
	cookie = await fixture.login();
});
afterAll(async () => {
	started.child.kill();
	await fixture.cleanup();
});
afterEach(async () => {
	for (const child of nativeClients.splice(0)) {
		if (child.exitCode === null) child.kill();
		await child.exited;
	}
});
beforeEach(async () => {
	for (const file of ['herdr-calls.jsonl', 'herdr.json', 'hcom.json', 'hcom-calls.jsonl', 'hcom-added.json']) rmSync(join(fixture.dir, file), { force: true });
	rmSync(join(fixture.dir, 'board-state', 'sent-log.jsonl'), { force: true });
	rmSync(pausedDir, { recursive: true, force: true });
	fixture.list([]);
	setHerdr(['s-linked', 's-codex', 's-plain', 's-board']);
	fixture.setHcom({ agents: [hcomAgent('lino', 's-linked'), hcomAgent('coda', 's-codex'), hcomAgent('bord', 's-board')] });
	await fixture.refresh(cookie);
});

const pane = (session: string) => `wA:p-${session}`;
function herdrAgent(session: string, status = 'idle') {
	return {
		agent: session === 's-codex' ? 'codex' : 'claude',
		agent_session: { kind: 'id', value: session },
		agent_status: status,
		cwd: `/projects/${session}`,
		pane_id: pane(session),
		tab_id: `wA:t-${session}`,
		workspace_id: 'wA'
	};
}
const hcomAgent = (name: string, session: string, status = 'listening') => ({ name, session_id: session, status, launch_context: { pane_id: pane(session) } });
function setHerdr(sessions: string[], extra: object = {}, status: Record<string, string> = {}) {
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({
			agents: sessions.map((session) => herdrAgent(session, status[session])),
			panes: sessions.map((session) => ({ pane_id: pane(session), workspace_id: 'wA', tab_id: `wA:t-${session}` })),
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: sessions.map((session) => ({ tab_id: `wA:t-${session}`, workspace_id: 'wA', label: 'tab' })),
			processes: Object.fromEntries(sessions.map((session) => [pane(session), started.info])),
			...extra
		})
	);
}
const herdrPlan = () => JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
const hcomPlan = () => JSON.parse(readFileSync(join(fixture.dir, 'hcom.json'), 'utf8'));

/** A native holder in the fake Herdr pane, so sends can verify the actual conversation. */
async function nativeHolds(session: string, client: 'claude' | 'codex' = 'claude') {
	const script = join(fixture.dir, client);
	const rollout = join(fixture.dir, `rollout-2026-12-26T08-00-00-${session}.jsonl`);
	writeFileSync(script, "if (process.argv[2]) require('node:fs').openSync(process.argv[2], 'a'); console.log('ready'); setInterval(() => {}, 60000)");
	const child = Bun.spawn([NODE, script, ...(client === 'codex' ? [rollout] : [])],
		{ stdout: 'pipe', env: { PATH: process.env.PATH ?? '', HCOM_PROCESS_ID: 'test-process' } });
	nativeClients.push(child);
	const ready = child.stdout.getReader();
	expect(new TextDecoder().decode((await ready.read()).value)).toBe('ready\n');
	ready.releaseLock();
	if (client === 'claude') {
		const stat = readFileSync(`/proc/${child.pid}/stat`, 'latin1');
		const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
		const dir = join(fixture.dir, 'home', '.claude', 'sessions');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${child.pid}.json`), JSON.stringify({ sessionId: session, procStart }));
	}
	const plan = herdrPlan();
	plan.processes[pane(session)] = {
		...started.info, pane_id: pane(session), foreground_process_group_id: child.pid,
		foreground_processes: [{ pid: child.pid, argv: [NODE, script] }]
	};
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(plan));
}

const lines = (file: string): any[] => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
/** The Herdr commands that act on something, not the lists every read makes nor the pane list. */
const herdrCalls = () => lines(join(fixture.dir, 'herdr-calls.jsonl')).filter((call: string[]) => call.join(' ') !== 'pane list');
const hcomCalls = () => lines(join(fixture.dir, 'hcom-calls.jsonl')).map((call: { args: string[] }) => call.args);
const records = () => (existsSync(pausedDir) ? readdirSync(pausedDir) : []);
const record = (session: string) => JSON.parse(readFileSync(join(pausedDir, `${session}.json`), 'utf8'));

async function act(action: 'pause' | 'unpause' | 'close', session: unknown, board = fixture, login = cookie): Promise<{ status: number; body: AgentActionResponse }> {
	const response = await board.fetch(`/api/agents/${action}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ session }),
		cookie: login
	});
	return { status: response.status, body: await response.json() };
}
async function agent(session: string): Promise<Agent | undefined> {
	return (await fixture.refresh(cookie)).agents.find((candidate) => candidate.id === session);
}
/** Write a record as the board's pause does, dated a minute ago. */
function paused(session: string, name: string, client = 'claude') {
	mkdirSync(pausedDir, { recursive: true });
	const at = new Date(Date.now() - 60_000).toISOString();
	writeFileSync(join(pausedDir, `${session}.json`), JSON.stringify({ session_id: session, hcom_name: name, client, pane: pane(session), paused_at: at }));
}

test('pausing stops the agent with hcom stop, keeps its pane, writes its record and shows it paused', async () => {
	const result = await act('pause', 's-linked');
	expect(result.status).toBe(200);
	expect(result.body).toMatchObject({ ok: true, reason: null, entry: { action: 'pause', route: 'hcom', agentId: 's-linked', pane: pane('s-linked'), ok: true } });
	expect(hcomCalls()).toEqual([['stop', 'lino']]);
	expect(herdrCalls()).toEqual([]);
	const written = record('s-linked');
	expect(written).toMatchObject({ session_id: 's-linked', hcom_name: 'lino', client: 'claude', pane: pane('s-linked') });
	expect(Object.keys(written).sort()).toEqual(['client', 'hcom_name', 'pane', 'paused_at', 'session_id', 'stop_check']);
	expect(Date.parse(written.paused_at)).toBeGreaterThan(Date.now() - 60_000);
	expect(Date.parse(written.stop_check)).toBeGreaterThanOrEqual(Date.parse(written.paused_at));
	// Still listed, under its HCOM name, as paused rather than not linked.
	expect(await agent('s-linked')).toMatchObject({ hcom: 'paused', name: 'lino', hcomName: 'lino', statusSource: 'herdr', inHerdr: true });
	// Paused again: refused, nothing run.
	const again = await act('pause', 's-linked');
	expect(again.status).toBe(409);
	expect(again.body.reason).toContain('已經暫停通訊');
	expect(hcomCalls()).toEqual([['stop', 'lino']]);
});

const startPreview = () => startFixture({ env: {
	LAT_BOARD_PREVIEW: '1',
	LAT_BOARD_PEER_STATE_DIR: join(fixture.dir, 'board-state'),
	LAT_HCOM_PAUSED_DIR: pausedDir,
	LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS: '8',
	LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), fixture.dir]),
	LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), fixture.dir])
} });

test.each(['requested before the pause', 'judged during stop', 'judged after stop'])('the live full read keeps the preview pause with a stale list %s', async (when) => {
	const peer = await startPreview();
	const list = { ready: join(peer.dir, 'list-ready'), release: join(peer.dir, 'list-release') };
	const stop = { ready: join(peer.dir, 'stop-ready'), release: join(peer.dir, 'stop-release') };
	let action: ReturnType<typeof act> | undefined;
	let full: ReturnType<Fixture['refresh']> | undefined;
	try {
		fixture.list([fixture.bound('alpha', 'lino', { session_id: 's-linked', herdr_pane: pane('s-linked') })]);
		await fixture.refresh(cookie);
		const login = await peer.login();
		await peer.refresh(login);
		const plan = hcomPlan();
		const pause = () => act('pause', 's-linked', peer, login);
		if (when === 'requested before the pause') {
			fixture.setHcom({ ...plan, listBarrier: list });
			full = fixture.refresh(cookie);
			await until(() => existsSync(list.ready), 5_000, 'the full read holding the linked list');
			fixture.setHcom(plan);
			action = pause();
		} else {
			fixture.setHcom({ ...plan, stop: { barrier: stop } });
			action = pause();
			await until(() => existsSync(stop.ready), 5_000, 'the preview pause at hcom stop');
			expect(records()).toContain('s-linked.json');
			fixture.setHcom({ ...plan, listBarrier: list });
			full = fixture.refresh(cookie);
			await until(() => existsSync(list.ready), 5_000, 'the full read during the stop');
		}
		if (when !== 'judged during stop') {
			writeFileSync(stop.release, '');
			expect((await action).status).toBe(200);
		}
		writeFileSync(list.release, '');
		const stale = await full;
		expect(records()).toContain('s-linked.json');
		if (when !== 'judged during stop') {
			expect(named(stale, 'lino')).toMatchObject({ running: true, paused: true });
			expect(stale.agents.find(({ id }) => id === 's-linked')).toMatchObject({ hcom: 'paused', hcomName: 'lino' });
		}
		if (when === 'judged during stop') {
			writeFileSync(stop.release, '');
			expect((await action).status).toBe(200);
		}
		expect(await agent('s-linked')).toMatchObject({ hcom: 'paused', hcomName: 'lino' });
	} finally {
		writeFileSync(stop.release, '');
		writeFileSync(list.release, '');
		await Promise.allSettled([action, full]);
		await peer.cleanup();
	}
}, 30_000);

test.each(['the same board', 'the preview board'])('a full read waiting on a pane shows the pause completed by %s in that snapshot', async (who) => {
	const peer = who === 'the preview board' ? await startPreview() : undefined;
	const preflight = { ready: join(fixture.dir, 'pause-list-ready'), release: join(fixture.dir, 'pause-list-release') };
	const lookup = { ready: join(fixture.dir, 'pause-lookup-ready'), release: join(fixture.dir, 'pause-lookup-release') };
	for (const file of [preflight.ready, preflight.release, lookup.ready, lookup.release]) rmSync(file, { force: true });
	let action: ReturnType<typeof act> | undefined;
	let full: ReturnType<Fixture['refresh']> | undefined;
	let finished = false;
	let page: ReturnType<Fixture['watch']> | undefined;
	try {
		fixture.list([fixture.bound('alpha', 'lino', { session_id: 's-linked', herdr_pane: pane('s-linked') })]);
		await fixture.refresh(cookie);
		const login = peer ? await peer.login() : cookie;
		const plan = hcomPlan();
		fixture.setHcom({ ...plan, listSeries: [plan.agents, { agents: plan.agents, barrier: preflight }] });
		action = act('pause', 's-linked', peer ?? fixture, login);
		await until(() => existsSync(preflight.ready), 5_000, 'the action checking its target before writing the pause');
		expect(records()).not.toContain('s-linked.json');

		// This unrelated record makes the full read wait after loading the pause directory.
		paused('s-gone', 'gone');
		writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdrPlan(), barriers: { 'pane list': lookup } }));
		full = fixture.refresh(cookie).then((snapshot) => {
			finished = true;
			return snapshot;
		});
		await until(() => existsSync(lookup.ready), 5_000, 'the full read waiting on the pane list');
		page = fixture.watch(cookie);
		writeFileSync(preflight.release, '');
		await until(() => records().includes('s-linked.json') && typeof record('s-linked').stop_check === 'string' &&
			named(page?.latest(), 'lino')?.paused === true &&
			page?.latest()?.agents.some(({ id, hcom }) => id === 's-linked' && hcom === 'paused'), 5_000, 'a poll showing the completed pause');
		expect(finished).toBe(false);

		writeFileSync(lookup.release, '');
		const late = await full;
		expect(late.agents.find(({ id }) => id === 's-linked')).toMatchObject({ hcom: 'paused', hcomName: 'lino' });
		expect(named(late, 'lino')).toMatchObject({ running: true, paused: true });
		expect(late.closed.agents.some(({ id }) => id === 's-linked')).toBe(false);
		expect(records()).toEqual(['s-linked.json']);
		expect((await action).status).toBe(200);
	} finally {
		writeFileSync(preflight.release, '');
		writeFileSync(lookup.release, '');
		await Promise.allSettled([action, full]);
		page?.close();
		await peer?.cleanup();
	}
}, 30_000);

test('a poll reflects a controller paused by the other board without showing it as closed', async () => {
	// With the page open, a pause from another board can first be learned through the light poll.
	fixture.list([fixture.bound('alpha', 'lino', { session_id: 's-linked', herdr_pane: pane('s-linked') })]);
	await fixture.refresh(cookie);
	const page = fixture.watch(cookie);
	try {
		await until(() => named(page.latest(), 'lino')?.running === true, 5_000, 'the linked controller');
		// The other board is represented by its effects on the two shared sources.
		paused('s-linked', 'lino');
		fixture.setHcom({ ...hcomPlan(), agents: hcomPlan().agents.filter(({ name }: { name: string }) => name !== 'lino') });
		await until(() => page.latest()?.agents.some(({ id, hcom }) => id === 's-linked' && hcom === 'paused') === true, 5_000, 'the poll seeing the pause');
		expect(named(page.latest(), 'lino')).toMatchObject({ running: true, paused: true });
		expect(page.latest()?.closed.agents.some(({ id }) => id === 's-linked')).toBe(false);
	} finally {
		page.close();
	}
}, 15_000);

test('an agent not linked, or in the pane the board itself runs in, is not paused', async () => {
	const plain = await act('pause', 's-plain');
	expect(plain.status).toBe(409);
	expect(plain.body).toMatchObject({ ok: false, entry: { action: 'pause', route: null } });
	expect(plain.body.reason).toContain('沒有接 HCOM');
	const own = await act('pause', 's-board');
	expect(own.status).toBe(409);
	expect(own.body.reason).toContain('看板自己所在的窗格');
	// hcom's pane for it may be the board's own though Herdr lists it in another.
	fixture.setHcom({ agents: [{ ...hcomAgent('lino', 's-linked'), launch_context: { pane_id: pane('s-board') } }] });
	await fixture.refresh(cookie);
	const hcomOwn = await act('pause', 's-linked');
	expect(hcomOwn.body.reason).toContain('看板自己所在的窗格');
	expect(hcomCalls()).toEqual([]);
	expect(records()).toEqual([]);
});

test('a failed hcom stop leaves it linked and no record behind', async () => {
	fixture.setHcom({ ...hcomPlan(), stop: { exit: 1, stderr: 'boom' } });
	const result = await act('pause', 's-linked');
	expect(result.status).toBe(502);
	expect(result.body.reason).toContain('hcom stop 失敗');
	expect(result.body.reason).toContain('仍接著 HCOM');
	expect(records()).toEqual([]);
	expect((await agent('s-linked'))?.hcom).toBe('linked');
});

test('a stop out of time is judged by hcom\'s list read again: stopped, or still linked', async () => {
	// Stopped before it ran out of time.
	fixture.setHcom({ ...hcomPlan(), stop: { sleepMs: 4000 } });
	const stopped = await act('pause', 's-linked');
	expect(stopped.body).toMatchObject({ ok: true, reason: null });
	expect(records()).toEqual(['s-linked.json']);
	expect((await agent('s-linked'))?.hcom).toBe('paused');

	// Still on its link once it ran out of time.
	fixture.setHcom({ ...hcomPlan(), stop: { sleepMs: 4000, stays: true } });
	const linked = await act('pause', 's-codex');
	expect(linked.status).toBe(502);
	expect(linked.body.reason).toContain('逾時');
	expect(linked.body.reason).toContain('仍接著 HCOM');
	expect(records()).toEqual(['s-linked.json']);
	expect((await agent('s-codex'))?.hcom).toBe('linked');
}, 30_000);

test('when hcom\'s list cannot be read after the stop, the record stays and the link shows as not known until a list tells', async () => {
	fixture.setHcom({ ...hcomPlan(), stop: { breaksList: { exit: 1, stderr: 'down' } } });
	const result = await act('pause', 's-linked');
	expect(result.status).toBe(502);
	expect(result.body.reason).toContain('無法確認是否已暫停通訊');
	expect(records()).toEqual(['s-linked.json']);
	expect((await agent('s-linked'))?.hcom).toBe('unknown');
	// Read again: off its link, so paused.
	const { listFail, ...readable } = hcomPlan();
	fixture.setHcom(readable);
	expect((await agent('s-linked'))?.hcom).toBe('paused');
	expect(records()).toEqual(['s-linked.json']);
});

test('when the list read again shows it still linked, its record is removed', async () => {
	fixture.setHcom({ ...hcomPlan(), stop: { stays: true, breaksList: { exit: 1, stderr: 'down' } } });
	const result = await act('pause', 's-linked');
	expect(result.body.reason).toContain('無法確認是否已暫停通訊');
	expect(records()).toEqual(['s-linked.json']);
	const { listFail, ...readable } = hcomPlan();
	fixture.setHcom(readable);
	expect((await agent('s-linked'))?.hcom).toBe('linked');
	expect(records()).toEqual([]);
});

test('resuming types the reconnect line into its pane and is done once the same session is back under its name', async () => {
	const codexSession = 'fc0e3e76-4bed-40b0-9e0e-882a6429a0d1';
	const plan = herdrPlan();
	plan.agents = plan.agents.map((agent: ReturnType<typeof herdrAgent>) => agent.agent === 'codex'
		? { ...agent, agent_session: { kind: 'id', value: codexSession }, pane_id: pane(codexSession) } : agent);
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(plan));
	fixture.setHcom({ agents: [hcomAgent('lino', 's-linked'), hcomAgent('coda', codexSession)] });
	await act('pause', 's-linked');
	await act('pause', codexSession);
	await nativeHolds('s-linked');
	await nativeHolds(codexSession, 'codex');
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({ ...herdrPlan(), reconnect: { [pane('s-linked')]: hcomAgent('lino', 's-linked'), [pane(codexSession)]: hcomAgent('coda', codexSession) } })
	);
	const claude = await act('unpause', 's-linked');
	expect(claude.status).toBe(200);
	expect(claude.body).toMatchObject({ ok: true, entry: { action: 'unpause', route: 'herdr', text: '!hcom start --as lino' } });
	const codex = await act('unpause', codexSession);
	expect(codex.body).toMatchObject({ ok: true, entry: { text: 'Run this shell command exactly and do nothing else: hcom start --as coda' } });
	expect(herdrCalls()).toEqual([
		['agent', 'prompt', pane('s-linked'), '!hcom start --as lino'],
		['agent', 'prompt', pane(codexSession), 'Run this shell command exactly and do nothing else: hcom start --as coda']
	]);
	expect(records()).toEqual([]);
	expect((await agent('s-linked'))?.hcom).toBe('linked');
	expect((await agent(codexSession))?.hcom).toBe('linked');
});

test('the same name under another session is not the agent back: the record stays', async () => {
	await act('pause', 's-linked');
	await nativeHolds('s-linked');
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdrPlan(), reconnect: { [pane('s-linked')]: hcomAgent('lino', 's-other') } }));
	const result = await act('unpause', 's-linked');
	expect(result.status).toBe(502);
	expect(result.body.reason).toContain('另一個 session');
	expect(records()).toEqual(['s-linked.json']);
	expect((await agent('s-linked'))?.hcom).toBe('paused');
	// The name now held by another session: the next resume is refused before typing.
	const refused = await act('unpause', 's-linked');
	expect(refused.status).toBe(409);
	expect(refused.body.reason).toContain('另一個 session');
	expect(herdrCalls()).toHaveLength(1);
});

test('a resume whose line does not bring it back, or does not get in, says why and keeps the record', async () => {
	await act('pause', 's-linked');
	await nativeHolds('s-linked');
	// Typed, but it never shows in hcom's list.
	const silent = await act('unpause', 's-linked');
	expect(silent.status).toBe(502);
	expect(silent.body.reason).toContain('沒有以原本的 @lino 回到 hcom 的清單');
	// Herdr refuses: it waits at an approval prompt.
	writeFileSync(
		join(fixture.dir, 'herdr.json'),
		JSON.stringify({ ...herdrPlan(), fail: { 'agent prompt': { exit: 1, stderr: JSON.stringify({ error: { code: 'agent_blocked', message: 'needs approval' } }) } } })
	);
	const blocked = await act('unpause', 's-linked');
	expect(blocked.status).toBe(502);
	expect(blocked.body.reason).toContain('確認畫面');
	// At work, as Herdr sees it: refused before typing.
	setHerdr(['s-linked', 's-codex', 's-plain', 's-board'], {}, { 's-linked': 'working' });
	await fixture.refresh(cookie);
	const working = await act('unpause', 's-linked');
	expect(working.status).toBe(409);
	expect(working.body.reason).toContain('正在工作');
	expect(records()).toEqual(['s-linked.json']);
});

test('a resume whose list cannot be read while it waits cannot be told, and keeps the record', async () => {
	await act('pause', 's-linked');
	await nativeHolds('s-linked');
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdrPlan(), reconnect: { [pane('s-linked')]: hcomAgent('lino', 's-linked') } }));
	// The lists read before typing (the board's own read, then the check) work; every one after the line went in fails.
	const plan = hcomPlan();
	fixture.setHcom({ ...plan, listSeries: [plan.agents, plan.agents, ...Array(10).fill({ fail: { exit: 1, stderr: 'down' } })] });
	const result = await act('unpause', 's-linked');
	expect(result.status).toBe(502);
	expect(result.body.reason).toContain('無法確認是否接回');
	expect(records()).toEqual(['s-linked.json']);
});

test('a record ends when its session is back by hand, when the agent is closed, and when its pane is gone', async () => {
	fixture.setHcom({ agents: [...hcomPlan().agents, hcomAgent('plai', 's-plain')] });
	for (const session of ['s-linked', 's-codex', 's-plain']) {
		expect((await act('pause', session)).status).toBe(200);
	}
	expect((await agent('s-linked'))?.hcom).toBe('paused');
	expect(records().sort()).toEqual(['s-codex.json', 's-linked.json', 's-plain.json']);

	// Back by hand, under any name: over.
	fixture.setHcom({ agents: [hcomAgent('bord', 's-board'), hcomAgent('lino2', 's-linked')] });
	expect((await agent('s-linked'))?.hcom).toBe('linked');
	expect(records().sort()).toEqual(['s-codex.json', 's-plain.json']);

	// Closed from the board: through Herdr, since hcom no longer has it.
	const closed = await act('close', 's-codex');
	expect(closed.body).toMatchObject({ ok: true, entry: { route: 'herdr' } });
	expect(records()).toEqual(['s-plain.json']);

	// Its pane gone from Herdr: over.
	setHerdr(['s-linked', 's-board']);
	await fixture.refresh(cookie);
	expect(records()).toEqual([]);
});

test('a paused agent is typed into through Herdr, and that does not resume it', async () => {
	await act('pause', 's-linked');
	await nativeHolds('s-linked');
	const response = await fixture.fetch('/api/agents/send', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ session: 's-linked', text: 'hello' }),
		cookie
	});
	expect(response.status).toBe(200);
	expect(herdrCalls()).toEqual([['agent', 'prompt', pane('s-linked'), 'hello']]);
	expect((await agent('s-linked'))?.hcom).toBe('paused');
	expect(records()).toEqual(['s-linked.json']);
});

test('a paused controller stays on the roster as running, marked paused, with its questions; a message to it goes through Herdr', async () => {
	const boss = fixture.bound('alpha', 'boss', { session_id: 's-linked', herdr_pane: pane('s-linked'), questions: [question({ id: 'Q-1', title: '要哪個？' })] });
	fixture.list([boss]);
	fixture.setHcom({ agents: [hcomAgent('boss', 's-linked'), hcomAgent('bord', 's-board')] });
	await fixture.refresh(cookie);
	expect((await act('pause', 's-linked')).body.ok).toBe(true);
	const snapshot: BoardSnapshot = await fixture.refresh(cookie);
	const controller = named(snapshot, 'boss');
	expect(controller).toMatchObject({ status: 'waiting', running: true, paused: true, pendingCount: 1 });
	expect(snapshot.inbox.some((item) => item.kind === 'question' && item.title === '要哪個？')).toBe(true);
	expect(snapshot.agents.find((candidate) => candidate.id === 's-linked')).toMatchObject({ hcom: 'paused', controller: true });
	await nativeHolds('s-linked');

	const response = await fixture.fetch('/api/messages', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ controllerId: 's-linked', text: 'keep going' }),
		cookie
	});
	expect(response.status).toBe(200);
	expect(herdrCalls()).toEqual([['agent', 'prompt', pane('s-linked'), 'keep going']]);
});

test('while hcom\'s list cannot be read, a paused agent is still typed into through Herdr', async () => {
	await act('pause', 's-linked');
	await nativeHolds('s-linked');
	fixture.setHcom({ ...hcomPlan(), listFail: { exit: 1, stderr: 'down' } });
	expect((await agent('s-linked'))?.hcom).toBe('unknown');
	const response = await fixture.fetch('/api/agents/send', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ session: 's-linked', text: 'still there?' }),
		cookie
	});
	expect(response.status).toBe(200);
	expect(herdrCalls()).toEqual([['agent', 'prompt', pane('s-linked'), 'still there?']]);
});

test.each(['ordinary agents', 'controllers'])('paused Claude and Codex %s keep their identity across reads, outages and a board restart', async (role) => {
	const targets = [
		{ session: 's-linked', name: 'lino', client: 'claude' },
		{ session: 's-codex', name: 'coda', client: 'codex' }
	] as const;
	const controller = role === 'controllers';
	if (controller) {
		fixture.list(targets.map(({ session, name, client }) => fixture.bound('alpha', name, {
			session_id: session, client, herdr_pane: pane(session)
		})));
		await fixture.refresh(cookie);
	}
	for (const { session } of targets) expect((await act('pause', session)).status).toBe(200);

	async function check(hcom: 'paused' | 'unknown') {
		const snapshot: BoardSnapshot = await fixture.refresh(cookie);
		for (const { session, name, client } of targets) {
			expect(snapshot.agents.find(({ id }) => id === session)).toMatchObject({ hcom, hcomName: name, name, client, controller });
			expect(snapshot.closed.agents.some(({ id }) => id === session)).toBe(false);
			if (controller) {
				expect(named(snapshot, name)).toMatchObject({ running: true, paused: true });
				expect(named(snapshot, name)?.status).not.toBe('closed');
			}
		}
		expect(records().sort()).toEqual(['s-codex.json', 's-linked.json']);
	}
	await check('paused');
	const connectedHerdr = herdrPlan();
	const disconnectedHcom = hcomPlan();
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	for (const { session } of targets) {
		const turn = { kind: 'user', time: new Date().toISOString(), text: 'earlier message' };
		writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify(turn) + '\n');
	}
	fixture.setHcom({ ...disconnectedHcom, eventsRaw: targets.map(({ session, name, client }, index) => JSON.stringify({
		id: 200 + index, ts: new Date().toISOString(), type: 'life', instance: name,
		data: { action: 'stopped', by: 'cli', reason: 'stop', snapshot: { name, session_id: session, tool: client } }
	})).join('\n') + '\n' });
	// Herdr can omit an agent while its pane is still there. The hcom stop event alone
	// must not give a paused agent with a saved conversation a closed card.
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...connectedHerdr, agents: [] }));
	const omitted: BoardSnapshot = await fixture.refresh(cookie);
	expect(omitted.closed.agents.filter(({ id }) => targets.some(({ session }) => id === session))).toEqual([]);
	expect(records().sort()).toEqual(['s-codex.json', 's-linked.json']);
	fixture.setHcom(disconnectedHcom);
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(connectedHerdr));
	await check('paused');
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...connectedHerdr, fail: { 'agent list': { exit: 1, stderr: 'down' } } }));
	await check('paused');
	fixture.setHcom({ ...disconnectedHcom, listFail: { exit: 1, stderr: 'down' } });
	await check('unknown');

	await fixture.stop();
	await fixture.start();
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify(connectedHerdr));
	await check('unknown');
	fixture.setHcom(disconnectedHcom);
	await check('paused');

	// Both can reconnect by hand, either under the old name or under a new one.
	fixture.setHcom({ ...disconnectedHcom, agents: [...disconnectedHcom.agents, hcomAgent('lino', 's-linked'), hcomAgent('coda-new', 's-codex')] });
	const back: BoardSnapshot = await fixture.refresh(cookie);
	expect(back.agents.find(({ id }) => id === 's-linked')).toMatchObject({ hcom: 'linked', hcomName: 'lino' });
	expect(back.agents.find(({ id }) => id === 's-codex')).toMatchObject({ hcom: 'linked', hcomName: 'coda-new' });
	expect(records()).toEqual([]);
}, 30_000);
