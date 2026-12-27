// A delivered controller is sent to and works again (#1017): 進行中 from the moment the message is
// accepted until it and the agents it launched have stopped, then 已交付; LAT is not started again.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { WakeResponse } from '../../src/lib/board/wake.ts';
import { delivered, lists, recordLaunch, recordTurn, type Client } from '../delivered-working-fixture.ts';
import { jsonLines, sleep, startFixture, until, type Fixture } from '../harness.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let board: Fixture;
let cookie: string;
beforeAll(async () => {
	board = await startFixture({ env: { LAT_BOARD_STATUS_POLL_SECONDS: '0.3', LAT_BOARD_STATUS_POLL_TIMEOUT_SECONDS: '2' } });
	cookie = await board.login();
}, 30_000);
afterAll(() => board?.cleanup());

const post = (path: string, body: object) =>
	fetch(`${board.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: board.url, cookie }, body: JSON.stringify(body) });

async function expectStatus(response: Response, status: number): Promise<void> {
	expect(response.status, response.status === status ? undefined : await response.text()).toBe(status);
}

/** A page's stream, and every status of the controller it was given, the same in a row once. */
function follow(id: string) {
	const page = board.watch(cookie);
	const of = (snapshot = page.latest()) => snapshot?.controllers.find((controller) => controller.id === id);
	const seen = () => page.snapshots.map((snapshot) => of(snapshot)?.status).filter((status, index, all) => status !== all[index - 1]);
	/** Wait until the board has read this agent at work, or not: a busy host may skip a short turn. */
	const reads = (agent: string, status: string) => until(() => page.latest()?.agents.find((entry) => entry.id === agent)?.status === status, 10_000, `${agent} ${status}`);
	return { page, now: () => of()?.status, of, seen, reads };
}

for (const client of ['claude', 'codex', 'agy'] as Client[]) {
	test(`${client}: 已交付, 進行中 through its turn and its agent's, then 已交付, with no other status between`, async () => {
		const lead = delivered(board, client);
		lists(board, lead, { lead: 'listening', worker: 'listening' });
		await board.refresh(cookie);
		const { page, now, of, seen, reads } = follow(lead.session_id);
		await until(() => now() === 'delivered', 5_000, 'delivered');

		await expectStatus(await post('/api/messages', { controllerId: lead.session_id, text: '再改一下' }), 200);
		// Neither list has it at work yet, for a few polls.
		await until(() => now() === 'working', 1_000, 'working at once');
		await sleep(1_000);
		lists(board, lead, { lead: 'active', worker: 'listening' });
		await reads(lead.session_id, 'working');
		lists(board, lead, { lead: 'listening', worker: 'active' });
		await reads('s-worker', 'working');
		await reads(lead.session_id, 'idle');
		expect(now()).toBe('working');
		expect(of()).toMatchObject({ session_status: 'inactive' });
		lists(board, lead, { lead: 'listening', worker: 'listening' });
		await until(() => now() === 'delivered', 5_000, 'delivered again');
		expect(seen()).toEqual(['delivered', 'working', 'delivered']);
		page.close();
	}, 40_000);

	test(`${client}: closed, it is 進行中 while the message brings it back; a resume that fails puts 已交付 back`, async () => {
		const lead = delivered(board, client);
		const pane = 'wA:p-new';
		const input = () => jsonLines(join(board.dir, 'inject-typed.jsonl'));
		const typedBeforeWake = input().length;
		lists(board, lead, { lead: null, worker: 'listening' }, {
			// agy's transcript can lag behind the wake response and the running status.
			...(client === 'agy' ? { prompt: { delayMs: 2_000 } } : {}),
			resumeDelayMs: 5_000, resumed: { name: 'lead', session_id: lead.session_id, status: client === 'agy' ? 'listening' : 'active', created_at: Date.now() / 1000, launch_context: { pane_id: pane } },
			resumedHerdr: { agent: client, agent_status: client === 'agy' ? 'unknown' : 'working', pane_id: pane, ...(client === 'agy' ? { cwd: lead.workspace, tab_id: 'wA:t-new', workspace_id: 'wA' } : { agent_session: { kind: 'id', value: lead.session_id } }) }
		});
		await board.refresh(cookie);
		const { page, now, of, seen } = follow(lead.session_id);
		await until(() => now() === 'delivered', 5_000, 'delivered');

		const waking = post('/api/wake', { controllerId: lead.session_id, text: '再改一下' });
		await until(() => now() === 'working', 4_500, 'working while it is resumed');
		expect(of()).toMatchObject({ running: false, herdr: null });
		const herdrFile = join(board.dir, 'herdr.json');
		const readHerdr = () => JSON.parse(readFileSync(herdrFile, 'utf8'));
		const setPaneStatus = (status: 'idle' | 'working') => {
			const herdr = readHerdr();
			const row = herdr.agents.find((agent: { pane_id: string }) => agent.pane_id === pane);
			row.agent_status = status;
			writeFileSync(herdrFile, JSON.stringify(herdr));
		};
		let agyPid: number | null = null;
		if (client === 'agy') {
			// agy starts without its prompt. Herdr is unknown, then idle; work begins after typing.
			agyPid = await until<number>(() => readHerdr().processes?.[pane]?.foreground_process_group_id, 12_000, 'the resumed agy PID');
			expect(readHerdr().agents.find((agent: { pane_id: string }) => agent.pane_id === pane).agent_status).toBe('unknown');
			expect(input()).toHaveLength(typedBeforeWake);
			setPaneStatus('idle');
		}
		const answer = await waking;
		await expectStatus(answer, 200);
		const body = await answer.text();
		const { entry } = JSON.parse(body) as WakeResponse;
		const wakeId = entry?.id;
		expect(wakeId, body).toBeDefined();
		if (client === 'agy') {
			expect(input().slice(typedBeforeWake)).toEqual([{ text: '再改一下', enter: true }]);
			const hcomFile = join(board.dir, 'hcom-added.json');
			const agents = JSON.parse(readFileSync(hcomFile, 'utf8'));
			const resumed = agents.find((agent: { session_id: string }) => agent.session_id === lead.session_id);
			resumed.status = 'active';
			writeFileSync(hcomFile, JSON.stringify(agents));
			setPaneStatus('working');
		}
		await until(() => of()?.running === true, 5_000, 'its client back');
		const sentLog = join(board.dir, 'board-state', 'sent-log.jsonl');
		await until(() => jsonLines(sentLog).some((line) =>
			line.kind === 'resume-message' && line.wakeId === wakeId && line.result === 'delivered'
		), 10_000, `the board to confirm delivery of wake ${wakeId}`);
		expect(seen()).toEqual(['delivered', 'working']);
		page.close();

		lists(board, lead, { lead: null, worker: 'listening' }, { exit: 1, stderr: 'no terminal' });
		// The fake keeps what a resume added in a file of its own.
		await Bun.file(join(board.dir, 'hcom-added.json')).delete().catch(() => {});
		if (agyPid !== null) await until(() => !existsSync(`/proc/${agyPid}`), 5_000, `the resumed agy (${agyPid}) to exit`);
		await board.refresh(cookie);
		const failing = follow(lead.session_id);
		await until(() => failing.now() === 'delivered', 5_000, 'closed again');
		await expectStatus(await post('/api/wake', { controllerId: lead.session_id, text: '再改一下' }), 502);
		await until(() => failing.now() === 'delivered', 2_000, 'delivered after the failure');
		failing.page.close();
		expect(jsonLines(join(board.dir, 'hcom-calls.jsonl')).length).toBeGreaterThan(0);
	}, 40_000);
}

test('an agent launched after the last full read counts within seconds, its launch record written after hcom lists it; then the records are left alone', async () => {
	const lead = delivered(board, 'claude', false);
	lists(board, lead, { lead: 'listening', worker: null });
	await board.refresh(cookie);
	const { page, now, seen, reads } = follow(lead.session_id);
	await until(() => now() === 'delivered', 5_000, 'delivered');

	// It launches the agent in its turn, which then ends; the record comes a moment later.
	lists(board, lead, { lead: 'active', worker: 'active', workerAgo: 0 });
	await reads('s-worker', 'working');
	await until(() => now() === 'working', 5_000, 'its own turn');
	recordLaunch(board, 0);
	await sleep(1_500);
	lists(board, lead, { lead: 'listening', worker: 'active', workerAgo: 2 });
	await reads(lead.session_id, 'idle');
	await sleep(1_500);
	expect(seen()).toEqual(['delivered', 'working']);

	// Its record known, no poll reads them again.
	const calls = () => jsonLines(join(board.dir, 'hcom-events-calls.jsonl')).length;
	const before = calls();
	await sleep(2_000);
	expect(calls()).toBe(before);

	// A list that cannot be read leaves the last status.
	board.setHcom({ listFail: { exit: 1, stderr: 'database is locked' } });
	await sleep(1_000);
	expect(now()).toBe('working');
	lists(board, lead, { lead: 'listening', worker: 'listening', workerAgo: 8 });
	await until(() => now() === 'delivered', 5_000, 'delivered again');
	page.close();
}, 40_000);

for (const [client, herdr] of [['claude', true], ['codex', true], ['agy', true], ['claude', false]] as [Client, boolean][]) {
	test(`${client}${herdr ? '' : ", Herdr's list unreadable once it is back"}: a turn no read sees at work ends 進行中 by hcom's records, for a message typed in and for one that brings it back`, async () => {
		const lead = delivered(board, client);
		lists(board, lead, { lead: 'listening', worker: 'listening' });
		await board.refresh(cookie);
		const { page, now, of, seen } = follow(lead.session_id);
		await until(() => now() === 'delivered', 5_000, 'delivered');
		const statusReads = () => jsonLines(join(board.dir, 'hcom-events-calls.jsonl')).filter((args: string[]) => args.includes('status')).length;

		await expectStatus(await post('/api/messages', { controllerId: lead.session_id, text: '好嗎' }), 200);
		await until(() => now() === 'working', 5_000, 'working at once');
		recordTurn(board, lead);
		// Well inside the 15 seconds a message is waited for without any sign.
		await until(() => now() === 'delivered', 9_000, 'its turn over');

		lists(board, lead, { lead: null, worker: 'listening' }, {
			resumed: { name: 'lead', session_id: lead.session_id, status: 'listening', process_bound: true, created_at: Date.now() / 1000, launch_context: { pane_id: 'wA:p-new' } },
			// An incomplete row makes the board refuse Herdr's whole list.
			resumedHerdr: { agent: client, agent_status: 'idle', pane_id: 'wA:p-new', ...(herdr ? { cwd: lead.workspace, tab_id: 'wA:t-new', workspace_id: 'wA' } : {}), ...(client === 'agy' ? {} : { agent_session: { kind: 'id', value: lead.session_id } }) }
		});
		await board.refresh(cookie);
		await until(() => of()?.running === false, 5_000, 'its client closed');
		await expectStatus(await post('/api/wake', { controllerId: lead.session_id, text: '好嗎' }), 200);
		await until(() => now() === 'working' && of()?.running === true, 8_000, 'back, not at work yet');
		// Listed and idle, its turn still to come: it stays.
		await sleep(1_000);
		expect(now()).toBe('working');
		recordTurn(board, lead, true);
		await until(() => now() === 'delivered', 15_000, 'its turn over');
		expect(seen()).toEqual(['delivered', 'working', 'delivered', 'working', 'delivered']);

		// Settled: no poll asks again.
		const before = statusReads();
		await sleep(2_500);
		expect(statusReads()).toBe(before);
		page.close();
		await Bun.file(join(board.dir, 'hcom-added.json')).delete().catch(() => {});
	}, 60_000);
}

test('a resume whose client ends before it has the message puts 已交付 back, though hcom called it ready; one still waiting for it stays 進行中 and only its conversation is read', async () => {
	const lead = delivered(board, 'claude');
	const back = {
		resumed: { name: 'lead', session_id: lead.session_id, status: 'listening', process_bound: true, created_at: Date.now() / 1000, launch_context: { pane_id: 'wA:p-new' } },
		resumedHerdr: { agent: 'claude', agent_status: 'idle', cwd: lead.workspace, pane_id: 'wA:p-new', tab_id: 'wA:t-new', workspace_id: 'wA', agent_session: { kind: 'id', value: lead.session_id } }
	};
	lists(board, lead, { lead: null, worker: 'listening' }, { ...back, prompt: { lost: true, afterMs: 3_000 } });
	await board.refresh(cookie);
	const { page, now, of, seen } = follow(lead.session_id);
	await until(() => now() === 'delivered', 5_000, 'delivered');
	await expectStatus(await post('/api/wake', { controllerId: lead.session_id, text: '會丟掉' }), 200);
	await until(() => of()?.running === true, 5_000, 'its client back');
	expect(now()).toBe('working');
	await until(() => now() === 'delivered', 15_000, 'its message lost');
	expect(seen()).toEqual(['delivered', 'working', 'delivered']);

	lists(board, lead, { lead: null, worker: 'listening' }, { ...back, prompt: { silent: true } });
	const statusReads = () => jsonLines(join(board.dir, 'hcom-events-calls.jsonl')).filter((args: string[]) => args.includes('status')).length;
	const before = statusReads();
	await expectStatus(await post('/api/wake', { controllerId: lead.session_id, text: '還沒讀' }), 200);
	await until(() => of()?.running === true, 5_000, 'its client back');
	await sleep(4_000);
	expect(now()).toBe('working');
	expect(statusReads()).toBe(before);
	page.close();
	await Bun.file(join(board.dir, 'hcom-added.json')).delete().catch(() => {});
}, 60_000);
