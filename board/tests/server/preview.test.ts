// The preview board (#1041) beside a live one, both built boards on temporary folders: what it
// refuses, what it leaves to the live board, what it shows of the live board's, and its mark.
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PREVIEW_REFUSED, PREVIEW_STATE_DIR, PREVIEW_UNATTENDED } from '../../src/lib/board/preview.ts';
import { PREVIEW_RULES, previewRefusal } from '../../src/lib/server/preview-rules.ts';
import { readPeerLines } from '../../src/lib/server/sent-log.ts';
import { createProposalStore } from '../../src/lib/server/task-proposals.ts';
import { FAKE_CPA_KEY, startFakeCpa, usageBody, type FakeCpa } from '../fake-cpa.ts';
import { startTicks } from '../../src/lib/server/client-exit.ts';
import { agyHoldsSession } from '../../src/lib/server/held-conversation.ts';
import { guardAgy, lateAgy } from '../agy-fixture.ts';
import { NODE, jsonLines, sleep, startFixture, until, type Fixture } from '../harness.ts';

const ROOT = join(import.meta.dir, '../..');
/** Friday 2026-11-20 01:00 in Taipei. */
const NOW = Date.UTC(2026, 10, 19, 17);
const DUE = NOW + 6 * 60_000;
const TICK = { LAT_BOARD_AUTOMATION_TICK_SECONDS: '0.2' };

let live: Fixture;
let preview: Fixture;
let cpa: FakeCpa;
let liveCookie: string;
let cookie: string;
let work: string;
const commandDir = mkdtempSync(join(tmpdir(), 'lat-board-preview-'));

/** What both boards share on one host. */
const shared = () => ({
	LAT_REPORTS_DIR: join(live.dir, 'reports'),
	LAT_HCOM_PAUSED_DIR: join(live.dir, 'hcom-paused'),
	LAT_BOARD_ASKS_DIR: join(live.dir, 'board-asks'),
	LAT_BOARD_PROPOSALS_DIR: join(live.dir, 'task-proposals')
});

beforeAll(async () => {
	cpa = await startFakeCpa([{ authIndex: 'idx-a', email: 'one@example.com', status: 'active', disabled: false, unavailable: false, usage: { body: usageBody('plus', { used: 10, seconds: 18000, resetAt: NOW + 3_600_000 }, { used: 95, seconds: 604800, resetAt: NOW + 86_400_000 }) } }]);
	live = await startFixture({ env: TICK, clock: NOW });
	liveCookie = await live.login();
	work = join(live.dir, 'work');
	mkdirSync(work);
	preview = await startFixture({
		env: { ...TICK, ...shared(), LAT_BOARD_PREVIEW: '1', LAT_BOARD_PEER_STATE_DIR: join(live.dir, 'board-state'), LAT_BOARD_QUOTA_SECONDS: '0.2', LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-inject.mjs'), commandDir]) },
		cpa: { url: cpa.url, key: FAKE_CPA_KEY },
		clock: NOW
	});
	cookie = await preview.login();
}, 60_000);
afterAll(async () => {
	await preview?.cleanup();
	await live?.cleanup();
	await cpa?.close();
	rmSync(commandDir, { recursive: true, force: true });
});

const send = (fixture: Fixture, as: string, method: string, path: string, body?: unknown) =>
	fixture.fetch(path, { method, cookie: as, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const get = async (fixture: Fixture, as: string, path: string) => (await fixture.fetch(path, { cookie: as })).json();
const stateFiles = (dir: string) => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).sort() : []);

/** Every route method in src/routes that is not a read, as `METHOD /route/id`; a form action too. */
function writeRoutes(): string[] {
	const root = join(ROOT, 'src/routes');
	const found: string[] = [];
	for (const file of readdirSync(root, { recursive: true }) as string[]) {
		const name = file.split('/').at(-1);
		if (name !== '+server.ts' && name !== '+page.server.ts') continue;
		const id = `/${file.slice(0, -name.length - 1)}`;
		const text = readFileSync(join(root, file), 'utf8');
		if (name === '+page.server.ts') {
			if (/export\s+const\s+actions\b/.test(text)) found.push(`POST ${id}`);
		} else if (/export\s*(\{|\*)/.test(text)) found.push(`UNREADABLE ${id}`);
		else for (const [, method] of text.matchAll(/export\s+(?:const|(?:async\s+)?function)\s+(POST|PUT|PATCH|DELETE|fallback)\b/g)) found.push(`${method} ${id}`);
	}
	return found.sort();
}

test('every write route is classified for the preview board, and one that is not is refused', () => {
	expect(Object.keys(PREVIEW_RULES).sort()).toEqual(writeRoutes());
	expect(previewRefusal('POST', '/api/not-there-yet')?.status).toBe(403);
	expect(previewRefusal('PATCH', '/api/launches')?.status).toBe(403);
	expect(previewRefusal('GET', '/api/preauth')).toBeNull();
});

test('every refused route answers 403 saying to use the live board, and nothing changes on either', async () => {
	const before = stateFiles(join(live.dir, 'board-state'));
	const helperBefore = preview.helperCalls();
	const refused = Object.keys(PREVIEW_RULES).filter((key) => PREVIEW_RULES[key] === 'refused');
	for (const route of refused) {
		const [method, id] = route.split(' ') as [string, string];
		const response = await send(preview, cookie, method, id.replace(/\[\w+\]/g, 'x'), { layer: 'global', sha256: '0'.repeat(64), changes: {}, id: 'x' });
		expect([route, response.status, (await response.json()).reason]).toEqual([route, 403, PREVIEW_REFUSED]);
	}
	expect(refused.length).toBeGreaterThan(30);
	expect(stateFiles(join(live.dir, 'board-state'))).toEqual(before);
	for (const command of ['unattended'] as const) expect(preview.helperArgs(command).filter((args) => args.includes('grant'))).toEqual([]);
	expect(preview.helperCalls()).toBeGreaterThanOrEqual(helperBefore);
});

test('a new controller is manual only: an unattended request is refused and starts nothing', async () => {
	const response = await send(preview, cookie, 'POST', '/api/launches', { client: 'claude', folder: work, text: '做事', gitInit: false, mode: 'unattended' });
	expect([response.status, (await response.json()).reason]).toEqual([403, PREVIEW_UNATTENDED]);
	expect(existsSync(join(preview.dir, 'board-state/sent-log.jsonl')) ? readFileSync(join(preview.dir, 'board-state/sent-log.jsonl'), 'utf8') : '').not.toContain('"launch"');
});

test('a due automation task runs once, on the live board; preview shows it and stopping preview changes nothing', async () => {
	const created = await send(live, liveCookie, 'POST', '/api/automation', {
		name: '到期測試',
		schedule: { type: 'daily' },
		time: '01:05',
		limitMinutes: 5,
		kind: 'command',
		command: { command: 'echo run >> marker', folder: work, checks: [] },
		review: { enabled: false, checklist: [] }
	});
	expect(created.status).toBe(201);
	const { id } = await created.json();
	live.setClock(DUE);
	preview.setClock(DUE);
	const marker = () => (existsSync(join(work, 'marker')) ? readFileSync(join(work, 'marker'), 'utf8') : '');
	await until(() => marker() !== '', 10_000, 'the live board to run it');
	await sleep(1_000);
	expect(marker()).toBe('run\n');
	const shown = await get(preview, cookie, '/api/automation');
	expect(shown.tasks.map((view: { task: { id: string }; runs: unknown[] }) => [view.task.id, view.runs.length])).toEqual([[id, 1]]);
	expect(existsSync(join(preview.dir, 'board-state/automation'))).toBe(false);
	await preview.stop();
	const after = await get(live, liveCookie, '/api/automation');
	expect(after.tasks[0].runs).toHaveLength(1);
	await preview.start();
	await sleep(500);
	expect(marker()).toBe('run\n');
}, 30_000);

test('the live board’s proposals are listed, never swept, and preview listens on no socket', async () => {
	const dir = join(live.dir, 'task-proposals');
	const store = createProposalStore({ dir, now: () => DUE });
	const proposer = { name: 'luna', client: 'claude', role: 'agent', folder: work, sessionId: 's-luna', pid: 4242, startTime: 1, processId: 'p-1' } as const;
	const submitted = store.submit(proposer, { name: '提案測試', schedule: { type: 'daily' }, time: '09:00', limitMinutes: 5, kind: 'command', command: { command: 'echo OK', folder: work, checks: [] }, review: { enabled: false, checklist: [] } });
	expect(submitted).toMatchObject({ ok: true, status: 'pending' });
	const shown = await get(preview, cookie, '/api/task-proposals');
	expect(shown.proposals.map((entry: { task: { name: string } }) => entry.task.name)).toContain('提案測試');
	expect(existsSync(preview.serverEnv().LAT_BOARD_PROPOSAL_SOCKET!)).toBe(false);
});

test('each board keeps its own settings', async () => {
	const style = async (fixture: Fixture, as: string) => (await get(fixture, as, '/api/usage-style')).style;
	expect(await style(live, liveCookie)).toBe('detailed');
	expect((await send(preview, cookie, 'PUT', '/api/usage-style', { style: 'compact' })).status).toBe(200);
	expect(await style(live, liveCookie)).toBe('detailed');
	const mode = async (fixture: Fixture, as: string) => (await get(fixture, as, '/api/translate-mode')).mode;
	const kept = await mode(preview, cookie);
	expect((await send(live, liveCookie, 'PUT', '/api/translate-mode', { mode: kept === 'auto' ? 'manual' : 'auto' })).status).toBe(200);
	expect(await mode(preview, cookie)).toBe(kept);
});

test('reading changes nothing the boards share: no heartbeat, no cleared pause, no pruned report, no CPA change', async () => {
	// The live board's reserve: the weekly quota left is under it, so the live rule would turn the account off.
	mkdirSync(join(live.dir, 'board-state'), { recursive: true });
	const key = (await get(preview, cookie, '/api/quota'))?.codex?.accounts?.[0]?.resetKey as string | undefined;
	expect(key).toBeDefined();
	writeFileSync(join(live.dir, 'board-state/codex-reserve.json'), JSON.stringify({ accounts: { [key!]: { percent: 20 } } }));
	const paused = join(live.dir, 'hcom-paused/s-paused.json');
	mkdirSync(join(live.dir, 'hcom-paused'), { recursive: true });
	writeFileSync(paused, JSON.stringify({ session_id: 's-paused', hcom_name: 'vega', client: 'claude', pane: null, paused_at: new Date(Date.now() - 60_000).toISOString() }));
	preview.setHcom({ agents: [{ name: 'vega', session_id: 's-paused', status: 'listening' }] });
	const old = join(live.dir, 'reports/s-old.jsonl');
	appendFileSync(old, JSON.stringify({ time: '2020-01-01T00:00:00Z', tag: 'DONE', text: 'old', hcom_name: 'old', client: 'claude', workspace: work }) + '\n');
	const heartbeats = () => stateFiles(join(live.dir, 'board-asks')).filter((name) => name.includes('heartbeat'));
	const liveBeat = heartbeats();
	await preview.stop();
	for (const name of liveBeat) writeFileSync(join(live.dir, 'board-asks', name), 'from-live');
	await preview.start();
	for (let read = 0; read < 3; read++) await preview.refresh(cookie);
	await sleep(1_000);
	// The rule's own inputs are there: the live reserve, and less left than it.
	const account = (await get(preview, cookie, '/api/quota')).codex.accounts[0];
	expect([account.reserve?.percent, account.windows.length > 0]).toEqual([20, true]);
	expect(existsSync(paused)).toBe(true);
	expect(existsSync(old)).toBe(true);
	for (const name of liveBeat) expect(readFileSync(join(live.dir, 'board-asks', name), 'utf8')).toBe('from-live');
	expect([cpa.patches(), cpa.calls.filter((call) => call.path.endsWith('/cooldown/reset')), cpa.accounts[0]!.disabled]).toEqual([[], [], false]);
}, 30_000);

const agySession = 'a1800000-0000-4000-8000-000000000001';
const agyPane = 'wA:p-agy';
const agyLink = { name: 'lead', session_id: agySession, status: 'listening', tool: 'antigravity', launch_context: { pane_id: agyPane } };

async function withPreviewAgy(run: (board: Fixture, as: string, child: Awaited<ReturnType<typeof lateAgy>>) => Promise<void>) {
	const board = await startFixture({ env: { LAT_BOARD_PREVIEW: '1', LAT_BOARD_STATUS_POLL_SECONDS: '0.5' } });
	let child: Awaited<ReturnType<typeof lateAgy>> | undefined;
	try {
		const project = join(board.dir, 'home/project');
		mkdirSync(project);
		guardAgy(join(board.dir, 'home'), true);
		child = await lateAgy(board, { session: agySession, pane: agyPane, name: 'lead', args: ['--mode', 'plan'], cwd: project, says: { staysUnlinked: true } });
		const herdr = join(board.dir, 'herdr.json');
		const screen = ['─'.repeat(45), '> ', '─'.repeat(45), 'Gemini Helium L · /tmp · 5h 100% · 7d 26%'].join('\n');
		writeFileSync(herdr, JSON.stringify({ ...JSON.parse(readFileSync(herdr, 'utf8')), screens: { [agyPane]: [screen] }, reconnect: { [agyPane]: agyLink } }));
		await run(board, await board.login(), child);
	} finally {
		child?.kill();
		await child?.exited;
		await board.cleanup();
	}
}

const pauseBytes = (dir: string) => stateFiles(dir).map((name) => {
	const file = join(dir, name);
	return [name, statSync(file).isFile() ? readFileSync(file).toString('base64') : null];
});

for (const read of ['full', 'light'] as const) {
	test.each(['linked', 'disconnected', 'delayed stop', 'legacy record', 'exited run'])(
		`preview agy ${read} read keeps pause files byte-for-byte for %s`, async (state) => {
			await withPreviewAgy(async (board, as, child) => {
				const dir = join(board.dir, 'hcom-paused');
				const links = join(board.dir, 'hcom-added.json');
				const ordinary = join(dir, `${agySession}.json`);
				const related = { session_id: agySession, hcom_name: 'lead', client: 'agy', pane: agyPane, paused_at: new Date(Date.now() - 10_000).toISOString(), agy_process: { pid: child.pid, ticks: startTicks(child.pid).ticks } };
				const { pid, ticks } = related.agy_process;
				const shouldLink = state === 'linked' || state === 'legacy record';
				const agent = (snapshot?: Awaited<ReturnType<Fixture['refresh']>>) => snapshot?.agents.find((entry) => entry.id === agySession);
				writeFileSync(links, JSON.stringify([{ ...agyLink, name: 'before' }]));
				await board.refresh(as);
				const page = read === 'light' ? board.watch(as) : undefined;
				try {
					if (page) await until(() => agent(page.latest())?.hcomName === 'before', 5_000, 'initial link from SSE');
					mkdirSync(join(dir, 'agy-input'), { recursive: true });
					mkdirSync(join(dir, 'agy-pause'), { recursive: true });
					if (state !== 'legacy record') writeFileSync(join(dir, 'agy-pause', `${agySession}.json`), JSON.stringify(related));
					if (state === 'linked' || state === 'disconnected' || state === 'legacy record') writeFileSync(ordinary, JSON.stringify({ ...related, stop_check: related.paused_at }));
					const claim = { id: 'preview-test', owner: { pid: 99999999, ticks: 1 }, run: related.agy_process, unknownAt: 0, stage: 'sending' };
					writeFileSync(join(dir, 'agy-input', `${agySession}-${pid}-${ticks}-pause-lead`), JSON.stringify(claim));
					writeFileSync(join(dir, 'agy-input', `${agySession}-${pid}-${ticks}-unpause-${Date.parse(related.paused_at)}`), JSON.stringify(claim));
					if (state === 'exited run') {
						child.kill();
						await child.exited;
						const file = join(board.dir, 'herdr.json');
						writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), agents: [], panes: [] }));
					}
					const before = pauseBytes(dir);
					const matches = (snapshot?: Awaited<ReturnType<Fixture['refresh']>>) => {
						const shown = agent(snapshot);
						if (!snapshot) return false;
						if (state === 'exited run') return shown === undefined;
						return shown?.hcom === (shouldLink ? 'linked' : 'paused') && shown.hcomName === 'lead';
					};
					writeFileSync(links, JSON.stringify(shouldLink ? [agyLink] : []));
					if (page) {
						await until(() => matches(page.latest()), 8_000, 'updated agy status from the light poll');
					} else {
						expect(matches(await board.refresh(as))).toBe(true);
					}
					expect(pauseBytes(dir)).toEqual(before);
					if (state === 'delayed stop' && read === 'full') {
						expect(existsSync(ordinary)).toBe(false);
						const response = await send(board, as, 'POST', '/api/agents/unpause', { session: agySession });
						expect(await response.json()).toMatchObject({ ok: true });
						expect(agent(await board.refresh(as))).toMatchObject({ hcom: 'linked', hcomName: 'lead' });
						expect(child.exitCode).toBeNull();
					}
				} finally {
					page?.close();
				}
			});
		}, 30_000
	);
}

test('pressing Pause for agy on preview writes the shared pause and stops its link', async () => {
	await withPreviewAgy(async (board, as, child) => {
		const response = await send(board, as, 'POST', '/api/agents/pause', { session: agySession });
		expect(await response.json()).toMatchObject({ ok: true });
		const dir = join(board.dir, 'hcom-paused');
		expect(JSON.parse(readFileSync(join(dir, `${agySession}.json`), 'utf8'))).toMatchObject({ hcom_name: 'lead', agy_process: { pid: child.pid } });
		expect((await board.refresh(as)).agents.find((entry) => entry.id === agySession)).toMatchObject({ hcom: 'paused' });
		expect(child.exitCode).toBeNull();
	});
}, 30_000);

test.each(['relink', 'close', 'wake'])('preview %s works with only an agy pause fallback', async (action) => {
	await withPreviewAgy(async (board, as, child) => {
		const project = join(board.dir, 'home/project');
		const dir = join(board.dir, 'hcom-paused');
		const ordinary = join(dir, `${agySession}.json`);
		const file = join(board.dir, 'herdr.json');
		const herdr = JSON.parse(readFileSync(file, 'utf8'));
		delete herdr.reconnect;
		mkdirSync(join(dir, 'agy-pause'), { recursive: true });
		writeFileSync(join(dir, 'agy-pause', `${agySession}.json`), JSON.stringify({
			session_id: agySession, hcom_name: 'lead', client: 'agy', pane: agyPane,
			paused_at: new Date(Date.now() - 10_000).toISOString(),
			agy_process: { pid: child.pid, ticks: startTicks(child.pid).ticks }
		}));
		writeFileSync(join(board.dir, 'hcom-added.json'), '[]');
		if (action === 'relink') {
			herdr.exitOnPrompt = { [agyPane]: { ends: child.pid, foreground: [] } };
			mkdirSync(join(board.dir, 'transcripts'));
			writeFileSync(join(board.dir, 'transcripts', `${agySession}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'fixture conversation' }) + '\n');
			board.setHcom({ agents: [], agyClient: {}, resumed: { ...agyLink, launch_context: { pane_id: 'wA:p-back' } } });
		} else if (action === 'close') {
			herdr.endOnClose = { [agyPane]: child.pid };
		} else {
			board.list([board.bound('project', 'lead', { client: 'agy', session_id: agySession, session_status: 'inactive', herdr_pane: agyPane })]);
			board.report(agySession, { tag: 'DONE', summary: 'fixture', hcom_name: 'lead', client: 'agy', workspace: project });
		}
		writeFileSync(file, JSON.stringify(herdr));
		expect((await board.refresh(as)).agents.find((entry) => entry.id === agySession)).toMatchObject({ hcom: 'paused' });
		expect(existsSync(ordinary)).toBe(false);
		try {
			const response = action === 'wake'
				? await send(board, as, 'POST', '/api/wake', { controllerId: agySession, text: 'fixture wake' })
				: await send(board, as, 'POST', `/api/agents/${action}`, { session: agySession });
			expect(await response.json()).toMatchObject({ ok: true });
			const resumes = jsonLines(join(board.dir, 'hcom-calls.jsonl')).filter((call: { args: string[] }) => call.args[0] === 'r');
			expect(resumes).toHaveLength(action === 'relink' ? 1 : 0);
			if (action === 'wake') {
				expect(child.exitCode).toBeNull();
				expect(jsonLines(join(board.dir, 'herdr-calls.jsonl'))).toContainEqual(['agent', 'prompt', agyPane, 'fixture wake']);
			} else {
				await until(() => child.exitCode !== null || child.signalCode !== null, 5_000, 'the original agy to exit');
			}
			expect(existsSync(ordinary)).toBe(false);
		} finally {
			// The isolated fake HCOM may have started a replacement for Restart.
			if (action === 'relink') {
				for (const pid of readdirSync(join(board.dir, 'processes')).map(Number)) {
					if (pid !== child.pid && Number.isSafeInteger(pid) && pid > 0) {
						try {
							if (agyHoldsSession({ pid, ticks: startTicks(pid).ticks }, agySession)) process.kill(pid);
						} catch (error) {
							if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
						}
					}
				}
			}
		}
	});
}, 30_000);

test('a message and a close from preview reach the agent, and are recorded as the live board reads them', async () => {
	writeFileSync(
		join(preview.dir, 'herdr.json'),
		JSON.stringify({
			agents: [{ agent: 'claude', agent_session: { kind: 'id', value: 's-real' }, agent_status: 'idle', cwd: work, pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA' }],
			panes: [{ pane_id: 'wA:p1', workspace_id: 'wA', tab_id: 'wA:t1' }],
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }],
			tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: 'tab' }]
		})
	);
	preview.setHcom({ agents: [{ name: 'lino', session_id: 's-real', status: 'listening', launch_context: { pane_id: 'wA:p1' } }] });
	await preview.refresh(cookie);
	const sent = await send(preview, cookie, 'POST', '/api/agents/send', { session: 's-real', text: '你好' });
	expect([sent.status, (await sent.json()).ok]).toEqual([200, true]);
	const closed = await send(preview, cookie, 'POST', '/api/agents/close', { session: 's-real' });
	expect([closed.status, (await closed.json()).ok]).toEqual([200, true]);
	expect(readPeerLines(join(preview.dir, 'board-state')).filter((line) => line.kind === 'agent-action').map((line) => [line.action, line.ok])).toContainEqual(['close', true]);
}, 30_000);

test('a controller waiting for a live event task is not brought back, and the refusal says why', async () => {
	mkdirSync(join(live.dir, 'hcom-paused'), { recursive: true });
	writeFileSync(join(live.dir, 'hcom-paused/s-wait.json'), JSON.stringify({ session_id: 's-wait', hcom_name: 'wait', client: 'claude', pane: null, paused_at: new Date(DUE - 60_000).toISOString(), reason: 'event-task', task_id: 'task-1' }));
	preview.setHcom({ agents: [] });
	const bound = preview.bound('wait-project', 'wait', { session_id: 's-wait' });
	preview.list([bound]);
	live.report('s-wait', { tag: 'DONE', hcom_name: 'wait', workspace: bound.workspace });
	const snapshot = await preview.refresh(cookie);
	expect(snapshot.controllers.find((entry) => entry.id === 's-wait')).toMatchObject({ status: 'closed', eventWait: { taskId: 'task-1' } });
	for (const [path, body] of [['/api/agents/closed/resume', { session: 's-wait' }], ['/api/messages', { controllerId: 's-wait', text: '你好' }], ['/api/wake', { controllerId: 's-wait', text: '你好' }]] as const) {
		const response = await send(preview, cookie, 'POST', path, body);
		expect([path, response.status, (await response.json()).reason]).toEqual([path, 409, expect.stringMatching(/等事件任務/)]);
	}
});

test('every page of the preview board carries the mark and its commit, the live board none', async () => {
	const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
	for (const [path, as] of [['/login', undefined], ['/login/test', undefined], ['/', cookie]] as const) {
		const html = await (await preview.fetch(path, { cookie: as })).text();
		expect([path, html.includes('data-preview-band'), html.includes(commit)]).toEqual([path, true, true]);
		expect([path, html.includes('<title>預覽版 · LAT 看板</title>'), html.includes('href="/preview.webmanifest"')]).toEqual([path, true, true]);
		const liveHtml = await (await live.fetch(path, { cookie: as && liveCookie })).text();
		expect([path, liveHtml.includes('預覽版'), liveHtml.includes('data-preview-band')]).toEqual([path, false, false]);
	}
	expect((await (await preview.fetch('/preview.webmanifest')).json()).name).toContain('預覽版');
});

test('a controller started on preview stays manual under an unattended default', async () => {
	const launches = mkdtempSync(join(tmpdir(), 'lat-board-preview-launch-'));
	const commands = {
		LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-hcom.mjs'), launches]),
		LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(ROOT, 'tests/fake-herdr.mjs'), launches])
	};
	// The real clock: the skill takes only a recent choice.
	const env = { ...commands, ...shared(), LAT_BOARD_PREVIEW: '1', LAT_BOARD_PEER_STATE_DIR: join(live.dir, 'board-state') };
	const beside = await startFixture({ env: { ...env, LAT_BOARD_STATE_DIR: join(live.dir, 'board-state-preview') } });
	const elsewhere = await startFixture({ env });
	try {
		// The harness puts the TOTP secret in the fixture's own folder.
		cpSync(join(beside.dir, 'board-state'), join(live.dir, 'board-state-preview'), { recursive: true });
		const project = join(beside.dir, 'projects/app');
		mkdirSync(join(project, '.git'), { recursive: true });
		const request = { client: 'codex', folder: project, text: 'hello', gitInit: false, mode: 'manual' };
		const refused = await send(elsewhere, await elsewhere.login(), 'POST', '/api/launches', request);
		expect([refused.status, ((await refused.json()) as { reason: string }).reason]).toEqual([403, PREVIEW_STATE_DIR]);
		expect((await send(beside, await beside.login(), 'POST', '/api/launches', request)).status).toBe(200);
		const log = readFileSync(join(live.dir, 'board-state-preview/sent-log.jsonl'), 'utf8');
		const choice = log.trim().split('\n').map((line) => JSON.parse(line)).find((line) => line.kind === 'launch-mode');
		// What the new controller runs when it activates, told where the live board keeps its records.
		const config = join(beside.dir, 'skill-config');
		mkdirSync(join(config, 'lat'), { recursive: true });
		writeFileSync(join(config, 'lat/preauth.toml'), '[unattended]\nmode = "unattended"\n');
		const skill = { PATH: process.env.PATH!, HOME: beside.dir, XDG_STATE_HOME: join(beside.dir, 'skill-state'), XDG_CONFIG_HOME: config, LAT_BOARD_STATE_DIR: join(live.dir, 'board-state'), CODEX_THREAD_ID: 'preview-launch', HCOM_INSTANCE_NAME: choice.hcomName };
		const record = execFileSync('uv', ['run', '--no-project', 'python', join(ROOT, '../skills/local/lat/scripts/lat.py'), 'session', 'activate'], { cwd: project, env: skill, encoding: 'utf8' });
		expect(JSON.parse(readFileSync(record.trim().split(/\s+/).at(-1)!, 'utf8')).unattended).toEqual({ mode: 'manual', source: `board-launch:${choice.launchId}` });
	} finally {
		await beside.cleanup();
		await elsewhere.cleanup();
		rmSync(launches, { recursive: true, force: true });
	}
}, 60_000);

test('preview shows the live residents, shares and passes, which open nothing on preview', async () => {
	const demos = mkdtempSync(join(tmpdir(), 'lat-board-preview-demos-'));
	mkdirSync(join(demos, 'site/pub'), { recursive: true });
	writeFileSync(join(demos, 'site/pub/index.html'), '<!doctype html><title>pub</title>');
	const env = { LAT_BOARD_DEMO_DIR: demos };
	const real = await startFixture({ env });
	const beside = await startFixture({ env: { ...env, LAT_BOARD_PREVIEW: '1', LAT_BOARD_PEER_STATE_DIR: join(real.dir, 'board-state') } });
	try {
		const [as, seen] = [await real.login(), await beside.login()];
		mkdirSync(join(real.dir, 'board-state/residents'), { recursive: true });
		const command = ['/bin/true'];
		writeFileSync(join(real.dir, 'board-state/residents/guard.json'), JSON.stringify({ id: 'guard', name: 'guard', service: 'guard.service', statusCommand: command, pauseCommand: command, resumeCommand: command }));
		expect((await send(real, as, 'PUT', '/api/demo-share', { name: 'pub', shared: true })).status).toBe(200);
		const made = (await (await send(real, as, 'POST', '/api/morari-pass', {})).json()) as { pass: string };
		await send(real, as, 'POST', '/api/line-agent-pass', {});

		expect(((await get(beside, seen, '/api/residents')) as { residents: { id: string }[] }).residents.map((each) => each.id)).toEqual(['guard']);
		expect(((await get(beside, seen, '/api/demo-share')) as { demos: { name: string; shared: boolean }[] }).demos).toMatchObject([{ name: 'pub', shared: true }]);
		for (const path of ['/api/morari-pass', '/api/line-agent-pass']) expect((await get(beside, seen, path)) as { exists: boolean }).toEqual(await get(real, as, path));
		// Seen, not honoured: the demo stays behind the login and the pass gets nothing here.
		expect((await real.fetch('/demo/pub/', { redirect: 'manual' })).status).toBe(200);
		expect((await beside.fetch('/demo/pub/', { redirect: 'manual' })).status).not.toBe(200);
		const byPass = (board: Fixture) => board.fetch('/api/demo-share', { headers: { 'x-morari-pass': made.pass } });
		expect([(await byPass(real)).status, (await byPass(beside)).status]).toEqual([200, 401]);
	} finally {
		await beside.cleanup();
		await real.cleanup();
		rmSync(demos, { recursive: true, force: true });
	}
}, 60_000);
