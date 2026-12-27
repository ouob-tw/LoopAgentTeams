// 任務提案 as the built board takes them (#759): the agent's command sends over the board's local
// socket, the board's acceptor verifies the sender from the connection (the first claude/codex
// ancestor, its HCOM environment, hcom's list), the board checks the task as 新增任務 does, keeps
// the proposal in its folder and lists it through its logged-in API. Agents here are stand-in
// processes named `claude` or `codex` that run the command as their child; hcom is the fake one.
// Every folder, the socket and hcom are the fixture's own.
import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { DAY, logged, runCli, until, uvPython, type Fixture } from '../harness.ts';
import { agySaid } from '../agy-fixture.ts';
import { call, ORIGIN, RP_ID } from '../event-task-fixture.ts';
import { SoftPasskey } from '../soft-passkey.ts';
import { writeSession, type LatSession } from '../lat-session.ts';
import { agentFolder, asAgent, CLI, clientBinary, commandEnv, commandTask, filesIn, listed, parsed, proposalsDir, stored, submit, agentTask, withAgents as startWithAgents, type AgentDouble } from '../task-proposal-fixture.ts';

let fixture: Fixture | undefined;
afterEach(async () => {
	await fixture?.cleanup();
	fixture = undefined;
});
const withAgents = (names: Parameters<typeof startWithAgents>[0], options?: Parameters<typeof startWithAgents>[1]) => startWithAgents(names, options, (board) => (fixture = board));

test('an agent submits a proposal: the board keeps its verified sender and the brief in full, and lists it to a logged-in device', async () => {
	const { board, agents } = await withAgents([{ name: 'luna', client: 'codex' }]);
	const [luna] = agents;
	writeFileSync(join(luna.folder, 'brief.md'), '# 每週整理\n\n把 needs-triage 的 issue 分類。\n');
	const result = await submit(board, luna, agentTask(luna.folder));
	expect(result.stderr).toBe('');
	const reply = parsed(result);
	expect(result.code).toBe(0);
	expect(reply).toMatchObject({ ok: true, status: 'pending' });
	expect(reply.id).toMatch(/^[a-f0-9]{12}$/);

	const file = stored(board, reply.id);
	expect(file.proposer).toMatchObject({ name: 'grp-luna', client: 'codex', role: 'agent', folder: luna.folder, processId: 'process-luna', sessionId: 'session-luna' });
	expect(Number.isInteger(file.proposer.pid) && Number.isInteger(file.proposer.startTime)).toBe(true);
	expect(Date.parse(file.expiresAt) - Date.parse(file.createdAt)).toBe(DAY);
	expect(file.brief).toMatchObject({ path: join(luna.folder, 'brief.md'), text: '# 每週整理\n\n把 needs-triage 的 issue 分類。\n' });
	expect(file.task).toMatchObject({ name: '每週整理 issue', kind: 'agent', agent: { client: 'codex', brief: 'brief.md' } });
	const mode = (path: string) => Bun.spawnSync(['stat', '-c', '%a', path]).stdout.toString().trim();
	expect(mode(proposalsDir(board))).toBe('700');
	expect(mode(join(proposalsDir(board), `${reply.id}.json`))).toBe('600');
	expect(mode(board.serverEnv().LAT_BOARD_PROPOSAL_SOCKET)).toBe('600');

	const cookie = await board.login();
	const list = await (await board.fetch('/api/task-proposals', { cookie })).json();
	expect(list.proposals).toHaveLength(1);
	expect(list.proposals[0]).toMatchObject({ id: reply.id, proposer: { name: 'grp-luna', role: 'agent' }, brief: { text: file.brief.text } });
	expect(list.proposals[0].contentHash).toBe(new Bun.CryptoHasher('sha256').update(readFileSync(join(proposalsDir(board), `${reply.id}.json`))).digest('hex'));
	const detail = await (await board.fetch(`/api/task-proposals/${reply.id}`, { cookie })).json();
	expect(detail).toMatchObject({ id: reply.id, status: 'pending', result: null });

	const status = await asAgent(board, luna, ['status', reply.id]);
	expect(status.stdout.trim()).toBe(`等待中：${reply.id}`);
	expect(logged(board.serverOutput(), 'task_proposal_received')).toMatchObject([{ proposal_id: reply.id, proposer: 'grp-luna', role: 'agent' }]);
});

test('two agents submitting at the same time each get their own verified name', async () => {
	const { board, agents } = await withAgents([
		{ name: 'luna', client: 'claude' },
		{ name: 'nova', client: 'codex' }
	]);
	const results = await Promise.all(agents.flatMap((agent) => [0, 1].map(() => submit(board, agent, commandTask(agent.folder)))));
	const replies = results.map(parsed);
	expect(replies.every((reply) => reply.ok && reply.status === 'pending')).toBe(true);
	const names = replies.map((reply) => stored(board, reply.id).proposer);
	expect(names.map((proposer) => [proposer.name, proposer.client])).toEqual([
		['grp-luna', 'claude'],
		['grp-luna', 'claude'],
		['grp-nova', 'codex'],
		['grp-nova', 'codex']
	]);
	expect(new Set(replies.map((reply) => reply.id)).size).toBe(4);
});

test('a sender outside an agent, with a name hcom does not list, or that ends while it is checked is refused and leaves nothing', async () => {
	const { board, agents } = await withAgents([{ name: 'luna', client: 'claude' }]);
	const [luna] = agents;

	const outside = await submit(board, null, commandTask(luna.folder), { HCOM_INSTANCE_NAME: 'luna', HCOM_TOOL: 'claude', HCOM_PROCESS_ID: 'process-luna' });
	expect(parsed(outside)).toMatchObject({ ok: false, error: 'refused', reason: '找不到送出它的 Claude 或 Codex 程序：請在 Agent 裡執行這個指令' });

	const impostor = await submit(board, { ...luna, name: 'mira' }, commandTask(luna.folder));
	expect(impostor.code).toBe(1);
	expect(parsed(impostor).reason).toBe('HCOM 名稱對不上：mira 和 hcom 名單裡的名稱不同');

	const unknown = await submit(board, { ...luna, processId: 'process-of-nobody' }, commandTask(luna.folder));
	expect(parsed(unknown).reason).toBe('HCOM 名稱對不上：hcom 的名單裡沒有 luna 這個程序，對話編號也對不上。請關掉這個對話後用 `hcom r luna` 重新開啟');

	const wrongClient = await submit(board, luna, commandTask(luna.folder), { HCOM_TOOL: 'codex' });
	expect(parsed(wrongClient).reason).toBe('HCOM 記錄的 client（codex）和送出的程序（claude）不符');

	// The agent ends after the walk, while its name is looked up in hcom's list.
	const gate = join(board.dir, 'gate');
	const ending = submit(board, luna, commandTask(luna.folder), { PROPOSAL_GATE: gate });
	const pid = Number(await until(() => existsSync(`${gate}.pid`) && readFileSync(`${gate}.pid`, 'utf8').trim(), 5_000, 'the agent to start'));
	board.setHcom({ agents: [listed(luna)], acceptorListKill: pid });
	writeFileSync(gate, '');
	const ended = await ending;
	expect(JSON.parse(ended.stdout)).toMatchObject({ ok: false, error: 'refused', reason: '送出的程序在查證途中結束或被替換' });

	expect(filesIn(board)).toEqual([]);
	expect(logged(board.serverOutput(), 'task_proposal_refused')).toHaveLength(5);
	expect(logged(board.serverOutput(), 'task_proposal_received')).toHaveLength(0);
});

test('an identity taken back with hcom start --as (an empty launch_context) is verified by the conversation ID the agent hands down, never by its name alone', async () => {
	const { board, agents } = await withAgents([
		{ name: 'luna', client: 'claude' },
		{ name: 'nova', client: 'codex' }
	]);
	const [luna, nova] = agents;
	const handDown = (session: string, variable = 'CLAUDE_CODE_SESSION_ID') => ({ PROPOSAL_HAND_DOWN: `${variable}=${session}` });
	const reopen = (name: string) => `HCOM 名稱對不上：hcom 的名單裡沒有 ${name} 這個程序，對話編號也對不上。請關掉這個對話後用 \`hcom r ${name}\` 重新開啟`;
	// Luna took her name back: hcom lists her with an empty launch_context; her HCOM_PROCESS_ID is the
	// one left over from before. Nova's launch_context is not there at all, and she has no process ID.
	board.setHcom({ agents: [listed(luna, { launch_context: {} }), { ...listed(nova), launch_context: undefined }] });
	const stale = { ...luna, processId: 'process-luna-before' };
	const noProcess = { ...nova, processId: '' };

	const accepted = parsed(await submit(board, stale, commandTask(luna.folder), handDown('session-luna')));
	expect(accepted).toMatchObject({ ok: true, status: 'pending' });
	expect(stored(board, accepted.id).proposer).toMatchObject({ name: 'grp-luna', client: 'claude', processId: 'session:session-luna', sessionId: 'session-luna' });
	const withoutProcessId = parsed(await submit(board, noProcess, commandTask(nova.folder), handDown('session-nova', 'CODEX_THREAD_ID')));
	expect(withoutProcessId).toMatchObject({ ok: true, status: 'pending' });
	expect(stored(board, withoutProcessId.id).proposer).toMatchObject({ name: 'grp-nova', client: 'codex', processId: 'session:session-nova', sessionId: 'session-nova' });
	// The same conversation can withdraw what it sent; the other agent cannot, nor a later
	// conversation that took luna's name back, even with the same left-over process ID.
	expect(parsed(await asAgent(board, noProcess, ['--json', 'withdraw', accepted.id], { env: handDown('session-nova', 'CODEX_THREAD_ID') }))).toMatchObject({ ok: false, error: 'not-yours' });
	board.setHcom({ agents: [listed(luna, { launch_context: {}, session_id: 'session-luna-later' }), { ...listed(nova), launch_context: undefined }] });
	expect(parsed(await asAgent(board, stale, ['--json', 'withdraw', accepted.id], { env: handDown('session-luna-later') }))).toMatchObject({ ok: false, error: 'not-yours' });
	board.setHcom({ agents: [listed(luna, { launch_context: {} }), { ...listed(nova), launch_context: undefined }] });
	expect(parsed(await asAgent(board, stale, ['--json', 'withdraw', accepted.id], { env: handDown('session-luna') }))).toMatchObject({ ok: true });

	// A conversation ID that differs, or is missing on either side, is refused with how to fix it.
	expect(parsed(await submit(board, stale, commandTask(luna.folder), handDown('session-other'))).reason).toBe(reopen('luna'));
	expect(parsed(await submit(board, stale, commandTask(luna.folder))).reason).toBe(reopen('luna'));
	board.setHcom({ agents: [listed(luna, { launch_context: {}, session_id: undefined }), listed(nova, { launch_context: {} })] });
	expect(parsed(await submit(board, stale, commandTask(luna.folder), handDown('session-luna'))).reason).toBe(reopen('luna'));

	// Never the name alone: another agent's conversation ID with luna's name, luna's name and
	// conversation ID from a codex, or a process further down giving luna's ID over the one handed down.
	board.setHcom({ agents: [listed(luna, { launch_context: {} }), listed(nova, { launch_context: {} })] });
	expect(parsed(await submit(board, stale, commandTask(luna.folder), handDown('session-nova'))).reason).toBe(reopen('luna'));
	const asCodex = await submit(board, { ...noProcess, name: 'luna' }, commandTask(nova.folder), handDown('session-luna', 'CODEX_THREAD_ID'));
	expect(parsed(asCodex).reason).toBe('HCOM 名稱對不上：hcom 的名單裡沒有 luna 這個程序，對話編號也對不上。請關掉這個對話後用 `hcom r luna` 重新開啟');
	const replaced = await runCli('/bin/sh', ['-c', 'cd "$0" && exec "$@"', luna.folder, clientBinary(board, 'claude'),
		'/bin/sh', '-c', 'CLAUDE_CODE_SESSION_ID=session-luna "$@"; exit $?', 'sender', uvPython(), CLI, '--json', 'submit'],
		{ env: commandEnv(board, stale, handDown('session-other')), input: JSON.stringify(commandTask(luna.folder)) });
	expect(parsed(replaced).reason).toBe(reopen('luna'));
	// Handed down empty: nothing further down counts either.
	const emptied = await runCli('/bin/sh', ['-c', 'cd "$0" && exec "$@"', luna.folder, clientBinary(board, 'claude'),
		'/bin/sh', '-c', 'CLAUDE_CODE_SESSION_ID=session-luna "$@"; exit $?', 'sender', uvPython(), CLI, '--json', 'submit'],
		{ env: commandEnv(board, stale, { PROPOSAL_HAND_DOWN: 'CLAUDE_CODE_SESSION_ID=' }), input: JSON.stringify(commandTask(luna.folder)) });
	expect(parsed(emptied).reason).toBe(reopen('luna'));

	// A listed process ID that differs is refused even with the right conversation ID.
	board.setHcom({ agents: [listed(luna), listed(nova)] });
	expect(parsed(await submit(board, stale, commandTask(luna.folder), handDown('session-luna'))).reason).toBe(reopen('luna'));
	// A matching process ID is accepted as before, whatever conversation ID is handed down.
	expect(parsed(await submit(board, luna, commandTask(luna.folder), handDown('session-other')))).toMatchObject({ ok: true, status: 'pending' });

	expect(logged(board.serverOutput(), 'task_proposal_refused')).toHaveLength(8);
	expect(logged(board.serverOutput(), 'task_proposal_received')).toHaveLength(3);
});

test('the role comes from LAT session records: LAT 主控 for an active match, 一般 Agent otherwise, 無法判斷 for a broken record, which is still accepted', async () => {
	const { board, agents } = await withAgents([
		{ name: 'ctrl', client: 'claude' },
		{ name: 'done', client: 'claude' },
		{ name: 'other', client: 'codex' },
		{ name: 'plain', client: 'codex' },
		{ name: 'broken', client: 'claude' }
	]);
	const record = (agent: AgentDouble, fields: Partial<LatSession> = {}) => writeSession(board, { sessionId: `session-${agent.name}`, client: agent.client, workspace: agent.folder, agent: agent.name, ...fields });
	const [ctrl, done, other, plain, broken] = agents;
	record(ctrl);
	record(done, { status: 'inactive' });
	record(other, { agent: 'someone-else' });
	writeFileSync(record(broken), '{"status": "act');
	// The record file of a LAT that is gone makes no one a controller.
	mkdirSync(join(plain.folder, '.lat/sessions'), { recursive: true });
	writeFileSync(join(plain.folder, '.lat/sessions/session-plain.json'), JSON.stringify({ client: 'codex', session_id: 'session-plain', hcom_name: 'plain', workspace: plain.folder, status: 'active' }));
	// A controller working in a subfolder of its git checkout: its record is at the checkout's top.
	const checkout = join(board.dir, 'checkout');
	mkdirSync(join(checkout, 'board'), { recursive: true });
	expect(Bun.spawnSync(['git', 'init', '-q', checkout]).exitCode).toBe(0);
	const sub: AgentDouble = { name: 'sub', client: 'claude', processId: 'process-sub', folder: join(checkout, 'board') };
	board.setHcom({ agents: [...agents, sub].map((agent) => listed(agent)) });
	record(sub, { workspace: checkout });
	const roles: Record<string, string> = {};
	for (const agent of [...agents, sub]) {
		const reply = parsed(await submit(board, agent, commandTask(agent.folder)));
		expect(reply).toMatchObject({ ok: true, status: 'pending' });
		roles[agent.name] = stored(board, reply.id).proposer.role;
	}
	expect(roles).toEqual({ ctrl: 'controller', done: 'agent', other: 'agent', plain: 'agent', broken: 'unknown', sub: 'controller' });
});

test('the role requires the active Codex session, controller and workspace', async () => {
	const { board, agents: [ctrl] } = await withAgents([{ name: 'ctrl', client: 'codex' }]);
	const sessions = join(board.serverEnv().HOME, '.local/state/lat2/sessions');
	mkdirSync(sessions, { recursive: true });
	const session = { version: 2, client: 'codex', session_id: 'session-ctrl', workspace: ctrl.folder, agent: 'grp-ctrl', status: 'active' };
	const role = async (fields: Record<string, unknown>) => {
		writeFileSync(join(sessions, 'codex-session-ctrl.json'), JSON.stringify({ ...session, ...fields }));
		const reply = parsed(await submit(board, ctrl, commandTask(ctrl.folder)));
		expect(reply.ok).toBe(true);
		return stored(board, reply.id).proposer.role;
	};
	expect(await role({})).toBe('controller');
	for (const mismatch of [{ version: 1 }, { client: 'claude' }, { session_id: 'other' }, { workspace: board.dir }, { agent: 'other' }, { status: 'inactive' }]) {
		expect(await role(mismatch)).toBe('agent');
	}
});

test('a proposal the 新增任務 checks refuse is 無效 with the field errors, and never waits', async () => {
	const { board, agents } = await withAgents([{ name: 'luna', client: 'codex' }]);
	const [luna] = agents;
	const result = await submit(board, luna, commandTask(join(luna.folder, 'missing'), { time: '25:00', limitMinutes: 0 }));
	expect(result.code).toBe(1);
	const reply = parsed(result);
	expect(reply).toMatchObject({ ok: true, status: 'invalid', errors: { time: '時間請寫成 00:00 到 23:59，例如 09:30', limitMinutes: '上限請填 1 到 1440 分鐘' } });
	expect(reply.errors.folder).toContain('找不到這個資料夾');
	const missingBrief = parsed(await submit(board, luna, agentTask(luna.folder)));
	expect(missingBrief).toMatchObject({ status: 'invalid', errors: { brief: '資料夾裡找不到這個檔案：brief.md' } });

	const text = await asAgent(board, luna, ['status', reply.id]);
	expect(text.stdout).toContain(`無效：${reply.id}\n- `);
	const cookie = await board.login();
	expect((await (await board.fetch('/api/task-proposals', { cookie })).json()).proposals).toEqual([]);
	expect(await (await board.fetch(`/api/task-proposals/${reply.id}`, { cookie })).json()).toMatchObject({ status: 'invalid', task: null, result: { status: 'invalid' } });
});

test('only the agent that sent a proposal can withdraw it, and only one result ever lands', async () => {
	const { board, agents } = await withAgents([
		{ name: 'luna', client: 'codex' },
		{ name: 'nova', client: 'codex' }
	]);
	const [luna, nova] = agents;
	const first = parsed(await submit(board, luna, commandTask(luna.folder))).id;
	const second = parsed(await submit(board, luna, commandTask(luna.folder))).id;

	const foreign = await asAgent(board, nova, ['--json', 'withdraw', first]);
	expect(foreign.code).toBe(1);
	expect(parsed(foreign)).toMatchObject({ ok: false, error: 'not-yours' });
	// A later agent that hcom gave the same name is not the one that sent it.
	board.setHcom({ agents: [listed(luna, { launch_context: { process_id: 'process-luna-later' } }), listed(nova)] });
	const namesake = await asAgent(board, { ...luna, processId: 'process-luna-later' }, ['--json', 'withdraw', first]);
	expect(parsed(namesake)).toMatchObject({ ok: false, error: 'not-yours' });
	board.setHcom({ agents: [listed(luna), listed(nova)] });
	expect(existsSync(join(proposalsDir(board), `${first}.result.json`))).toBe(false);

	// Two withdrawals at once: one takes the result, the other finds it taken.
	const both = await Promise.all([0, 1].map(() => asAgent(board, luna, ['--json', 'withdraw', first])));
	expect(both.map((result) => result.code).sort()).toEqual([0, 1]);
	expect(both.map(parsed).find((reply) => !reply.ok)).toMatchObject({ error: 'ended', status: 'withdrawn' });
	expect((await asAgent(board, luna, ['status', first])).stdout.trim()).toBe(`已撤回：${first}`);

	// Another result got there first (a rejection, linked the same way): the withdrawal loses.
	const rejected = { version: 1, id: second, status: 'rejected', at: new Date().toISOString() };
	writeFileSync(join(proposalsDir(board), `${second}.result.json`), JSON.stringify(rejected));
	const late = await asAgent(board, luna, ['withdraw', second]);
	expect(late.code).toBe(1);
	expect(late.stdout.trim()).toBe('這個提案已經有結果：已拒絕');
	expect(JSON.parse(readFileSync(join(proposalsDir(board), `${second}.result.json`), 'utf8'))).toEqual(rejected);

	const cookie = await board.login();
	expect((await (await board.fetch('/api/task-proposals', { cookie })).json()).proposals).toEqual([]);
});

test('an unanswered proposal expires after 24 hours, and an ended one goes with its result 7 days later', async () => {
	const start = Date.now();
	const { board, agents } = await withAgents([{ name: 'luna', client: 'codex' }], { clock: start });
	const [luna] = agents;
	const kept = parsed(await submit(board, luna, commandTask(luna.folder))).id;
	const withdrawn = parsed(await submit(board, luna, commandTask(luna.folder))).id;
	expect((await asAgent(board, luna, ['withdraw', withdrawn])).code).toBe(0);
	const cookie = await board.login();

	board.setClock(start + DAY - 60_000);
	expect((await (await board.fetch('/api/task-proposals', { cookie })).json()).proposals.map((proposal: { id: string }) => proposal.id)).toEqual([kept]);
	board.setClock(start + DAY);
	expect((await (await board.fetch('/api/task-proposals', { cookie })).json()).proposals).toEqual([]);
	expect((await asAgent(board, luna, ['status', kept])).stdout.trim()).toBe(`已過期：${kept}`);
	expect(logged(board.serverOutput(), 'task_proposal_expired')).toMatchObject([{ proposal_id: kept }]);
	// The expiry's message is sent behind the answers above: wait for its record.
	await until(() => logged(board.serverOutput(), 'task_proposal_notified').length === 1, 10_000, 'the expiry to be told');

	// The withdrawal ended at the start, the expiry a day later; the expiry's message record goes with it.
	board.setClock(start + 7 * DAY + 60_000);
	await board.fetch('/api/task-proposals', { cookie });
	expect(filesIn(board)).toEqual([`${kept}.json`, `${kept}.notify.json`, `${kept}.result.json`]);
	board.setClock(start + 8 * DAY);
	await board.fetch('/api/task-proposals', { cookie });
	expect(filesIn(board)).toEqual([]);
	expect((await asAgent(board, luna, ['status', kept])).stdout.trim()).toBe(`找不到這個提案：${kept}`);
});

test('with the board stopped, submit and withdraw say 看板沒在執行 and leave nothing; a dead acceptor is started again and logged', async () => {
	const { board, agents } = await withAgents([{ name: 'luna', client: 'codex' }]);
	const [luna] = agents;
	const id = parsed(await submit(board, luna, commandTask(luna.folder))).id;

	const acceptor = Number(logged(board.serverOutput(), 'proposal_acceptor_ready')[0].pid);
	process.kill(acceptor, 'SIGKILL');
	await until(() => logged(board.serverOutput(), 'proposal_acceptor_ready').length === 2, 15_000, 'the acceptor to be started again');
	expect(logged(board.serverOutput(), 'proposal_acceptor_exited')).toMatchObject([{ pid: acceptor, signal: 'SIGKILL' }]);
	expect(logged(board.serverOutput(), 'proposal_acceptor_restarted')).toHaveLength(1);
	expect(parsed(await submit(board, luna, commandTask(luna.folder)))).toMatchObject({ ok: true, status: 'pending' });

	await board.stop();
	const before = filesIn(board);
	const offline = await asAgent(board, luna, ['submit'], { input: JSON.stringify(commandTask(luna.folder)) });
	expect([offline.code, offline.stdout.trim()]).toEqual([3, '看板沒在執行']);
	const gone = await asAgent(board, luna, ['withdraw', id]);
	expect([gone.code, gone.stdout.trim()]).toEqual([3, '看板沒在執行']);
	expect(filesIn(board)).toEqual(before);
	// Query reads the files without the board.
	expect((await asAgent(board, luna, ['status', id])).stdout.trim()).toBe(`等待中：${id}`);

	// Started again, the board still has what it took in.
	await board.start();
	await until(() => logged(board.serverOutput(), 'proposal_acceptor_ready').length === 3, 10_000, 'the acceptor of the restarted board');
	const cookie = await board.login();
	expect((await (await board.fetch('/api/task-proposals', { cookie })).json()).proposals.map((proposal: { id: string }) => proposal.id)).toContain(id);
});

test('the list and detail APIs give a device not logged in, expired or revoked only the generic answer, and a malformed ID the generic 400', async () => {
	const start = Date.now();
	const { board, agents } = await withAgents([{ name: 'luna', client: 'codex' }], { clock: start });
	const [luna] = agents;
	const id = parsed(await submit(board, luna, commandTask(luna.folder, { command: { command: 'echo secret-command', folder: luna.folder, checks: [] } }))).id;
	const paths = ['/api/task-proposals', `/api/task-proposals/${id}`];
	const generic = async (cookie?: string) => {
		for (const path of paths) {
			const response = await board.fetch(path, cookie ? { cookie } : {});
			const body = await response.text();
			expect([response.status, body]).toEqual([401, '{"error":"unpaired"}']);
		}
	};
	await generic();
	await generic('lat_board_device=not-a-token');

	const revoked = await board.login('phone-browser');
	const listedDevices = (await board.cli('devices')).stdout.trim().split('\n').map((line) => line.split(/\s+/));
	const phone = listedDevices.find((row) => row.includes('phone-browser'))!;
	expect((await board.cli('revoke', phone[0])).code).toBe(0);
	await generic(revoked);

	const cookie = await board.login();
	for (const bad of ['NOT-AN-ID', 'abc', `${id}0`]) {
		const response = await board.fetch(`/api/task-proposals/${bad}`, { cookie });
		expect([response.status, await response.text()]).toEqual([400, '{"error":"bad-request"}']);
	}
	expect((await board.fetch('/api/task-proposals/0123456789ab', { cookie })).status).toBe(404);
	expect((await board.fetch('/api/task-proposals', { cookie })).status).toBe(200);

	// 31 days on, the login is over (and the proposal long expired): the generic answer again.
	board.setClock(start + 31 * DAY);
	await generic(cookie);
});

/** Run the actual CLI beneath a stand-in agy holding its native presence FD. The test runner is
 * itself sometimes an agent's descendant, so this independent pane is orphaned before it starts. */
async function agyProposal(board: Fixture, what: string, afterStart?: (agent: { folder: string; sessionId: string; pid: number }) => Promise<void>) {
	const folder = agentFolder(board, 'agy-' + what);
	const sessionId = 'ba26bce0-db81-430c-8600-13bb325f3180';
	const proposal = join(folder, 'proposal.json');
	const gate = join(folder, 'go');
	const pidFile = join(folder, 'pid');
	const result = join(folder, 'result');
	const agy = join(folder, 'agy');
	const lock = join(folder, 'presence', sessionId + '.lock');
	mkdirSync(join(folder, 'presence'));
	writeFileSync(lock, '');
	const event = what === 'park';
	const selfClose = what === 'close-self';
	writeFileSync(proposal, JSON.stringify(event
		? { name: '等檔案', trigger: 'event', handoff: 'resume', deadlineMinutes: 30, event: { type: 'file', path: join(folder, 'ready') } }
		: commandTask(folder)));
	writeFileSync(agy, `#!/bin/sh
if [ "$1" = nested ]; then shift; "$0" "$@"; exit; fi
if [ -n "$LOCK" ]; then exec 8<"$LOCK"; fi
echo $$ >"$PID_FILE"
while [ ! -e "$GATE" ]; do sleep 0.05; done
"$@" >"$RESULT.tmp"
mv "$RESULT.tmp" "$RESULT"
if [ -n "$AFTER" ]; then
	while [ ! -e "$AFTER" ]; do sleep 0.05; done
	"$LAT_PY" "$PROPOSALS" --json away "$(cat "$AFTER")" >"$RESULT.away.tmp"
	mv "$RESULT.away.tmp" "$RESULT.away"
fi
if [ -n "$KEEP_OPEN" ]; then
	while :; do sleep 0.05; done
fi
`, { mode: 0o700 });
	const nested = what === 'nested-agy' ? ['nested'] : [];
	const parent = what === 'nested-codex' ? [clientBinary(board, 'codex')] : [];
	const submitArgs = [uvPython(), CLI, '--json', 'submit', proposal];
	const closeScript = join(import.meta.dir, '../../../skills/local/closed-when-done/scripts/close-self.py');
	const task = selfClose
		? ['/bin/sh', '-c', `out=$("$@"); jq -n --arg text "$out" --argjson status "$?" '{status:$status,text:$text}'`, 'close-self', uvPython(), closeScript]
		: what === 'withdraw-verified'
		? ['/bin/sh', '-c', '"$@" >"$RESULT.submit"; id=$(jq -r .id "$RESULT.submit"); "$1" "$2" --json withdraw "$id"', 'withdraw', ...submitArgs]
		: submitArgs;
	const env = commandEnv(board, undefined, {
		HCOM_INSTANCE_NAME: 'qube', HCOM_TOOL: 'antigravity', HCOM_PROCESS_ID: 'agy-launch',
		LOCK: what === 'missing-lock' ? '' : lock, PID_FILE: pidFile, GATE: gate, RESULT: result,
		...(event && { AFTER: join(folder, 'approved'), LAT_PY: uvPython(), PROPOSALS: CLI }),
		...((event || selfClose) && { KEEP_OPEN: '1' })
	});
	const command = runCli('/bin/sh', ['-c', 'cd "$1" && shift && ( timeout 45 "$@" </dev/null >/dev/null 2>&1 & )', 'new-pane', folder, ...parent, agy, ...nested, ...task], { env });
	await until(() => existsSync(pidFile), 10_000, 'the proposal caller');
	const pid = Number(readFileSync(pidFile, 'utf8'));
	const ticks = Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[19]);
	const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
	const pane = 'wA:p-agy';
	if (event || selfClose) {
		if (event) writeSession(board, { sessionId, workspace: folder, agent: 'qube', client: 'agy' });
		mkdirSync(join(board.dir, 'processes'), { recursive: true });
		symlinkSync(`/proc/${pid}`, join(board.dir, 'processes', String(pid)));
		agySaid(board.dir, sessionId, { mode: 'auto', pid });
		const rule = '─'.repeat(45);
		const screen = [rule, '>', rule, 'Gemini Helium L · /tmp · 5h 100% · 7d 100%'].join('\n');
		const place = { pane_id: pane, tab_id: 'wA:t-agy', workspace_id: 'wA', cwd: folder };
		writeFileSync(join(board.dir, 'herdr.json'), JSON.stringify({
			agents: [{ ...place, agent: 'agy', agent_status: 'idle' }],
			panes: [place, { ...place, pane_id: 'wA:p-spare', tab_id: 'wA:t-spare' }],
			tabs: [{ ...place, label: 'agy' }, { ...place, tab_id: 'wA:t-spare', label: 'shell' }],
			workspaces: [{ workspace_id: 'wA', number: 1, label: 'proj' }],
			processes: { [pane]: { pane_id: pane, shell_pid: 1, foreground_processes: [{ pid, name: 'agy', argv: [agy] }] } },
			screens: { [pane]: [screen] },
			endOnClose: { [pane]: pid }
		}));
	}
	board.setHcom({ agents: [{
		name: 'grp-qube', base_name: 'qube', tool: 'antigravity', status: event || selfClose ? 'listening' : 'active', process_bound: true,
		directory: what === 'other-folder' ? board.dir : folder,
		session_id: what === 'other-session' ? '6de09510-ebe2-4539-9a57-c37463381a3c' : sessionId,
		launch_context: {
			process_id: what === 'taken-over' ? 'other-launch' : 'agy-launch',
			pid_identity: `linux:${boot}:${what === 'reused-pid' ? ticks - 1 : ticks}`,
			...((event || selfClose) && { pane_id: pane })
		}
	}] });
	writeFileSync(gate, '');
	await command;
	await until(() => existsSync(result), 10_000, 'the proposal result');
	if (afterStart) {
		try {
			await afterStart({ folder, sessionId, pid });
		} finally {
			try { process.kill(pid, 'SIGTERM'); } catch {}
		}
	}
	return JSON.parse(readFileSync(result, 'utf8'));
}

test('agy submits via the existing proposal socket with native conversation evidence', async () => {
	const { board } = await withAgents([]);
	const reply = await agyProposal(board, 'verified');
	expect(reply).toMatchObject({ ok: true, status: 'pending' });
	expect(stored(board, reply.id).proposer).toMatchObject({ client: 'agy', name: 'grp-qube' });
});

for (const what of ['nested-agy', 'nested-codex', 'missing-lock', 'taken-over', 'reused-pid', 'other-session', 'other-folder']) {
	test(`agy proposal refuses ${what} before writing a proposal`, async () => {
		const { board } = await withAgents([]);
		expect(await agyProposal(board, what)).toMatchObject({ ok: false, error: 'refused' });
		expect(filesIn(board)).toEqual([]);
	});
}

test('agy withdraws its own pending proposal from the same conversation and process', async () => {
	const { board } = await withAgents([]);
	expect(await agyProposal(board, 'withdraw-verified')).toMatchObject({ ok: true, status: 'withdrawn' });
});

test('an agy controller parks and closes after the user approves its event with a passkey', async () => {
	const { board } = await withAgents([], { env: {
		LAT_BOARD_URL: ORIGIN, LAT_BOARD_TRUSTED_PROXIES: '127.0.0.1', LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS: '0.2'
	} });
	const cookie = await board.login('phone');
	const key = new SoftPasskey(ORIGIN, RP_ID);
	const { options, enrollment } = await (await call(board, 'POST', '/api/passkeys/options', { cookie })).json();
	expect((await call(board, 'POST', '/api/passkeys', { cookie, body: { enrollment, response: key.register(options) } })).status).toBe(200);
	await agyProposal(board, 'park', async ({ folder, sessionId }) => {
		const result = join(folder, 'result');
		const { id } = JSON.parse(readFileSync(result, 'utf8'));
		const card = await (await call(board, 'GET', `/api/task-proposals/${id}`, { cookie })).json();
		expect(card.proposer).toMatchObject({ client: 'agy', role: 'controller', sessionId });
		expect((await (await call(board, 'GET', '/api/automation', { cookie })).json()).tasks).toEqual([]);
		const { options } = await (await call(board, 'POST', `/api/task-proposals/${id}/challenge`, { cookie, body: { contentHash: card.contentHash } })).json();
		const approval = await (await call(board, 'POST', `/api/task-proposals/${id}/approve`, { cookie, body: { response: key.answer(options) } })).json();
		expect(approval).toMatchObject({ ok: true, status: 'approved' });
		writeFileSync(join(folder, 'approved'), approval.taskId);
		await until(() => existsSync(result + '.away'), 10_000, 'the agy away result');
		expect(JSON.parse(readFileSync(result + '.away', 'utf8'))).toMatchObject({ ok: true, status: 'away' });
		await until(() => logged(board.serverOutput(), 'event_task_away_closed').length, 15_000, 'the verified agy pane to close');
		const park = JSON.parse(readFileSync(join(board.serverEnv().LAT_HCOM_PAUSED_DIR, sessionId + '.json'), 'utf8'));
		expect(park).toMatchObject({ reason: 'event-task', task_id: approval.taskId });
	});
}, 35_000);

test('the close-self script closes the verified agy process without an event park', async () => {
	const { board } = await withAgents([], { env: { LAT_BOARD_SELF_CLOSE_SECONDS: '0.2' } });
	const reply = await agyProposal(board, 'close-self', async () => {
		await until(() => logged(board.serverOutput(), 'self_close_done').length, 15_000, 'the verified process to close');
	});
	expect(reply).toMatchObject({ status: 0, text: expect.stringContaining('看板已收下') });
}, 25_000);

test('an accepted agy self-close refuses a rebound HCOM name at dispatch', async () => {
	const { board } = await withAgents([], { env: { LAT_BOARD_SELF_CLOSE_SECONDS: '2' } });
	const reply = await agyProposal(board, 'close-self', async ({ sessionId, pid }) => {
		board.setHcom({ agents: [{
			name: 'changed', tool: 'antigravity', status: 'listening', session_id: sessionId,
			launch_context: { pane_id: 'wA:p-agy' }
		}] });
		await until(() => logged(board.serverOutput(), 'self_close_undone').length, 12_000, 'the delayed close to refuse the rebound agent');
		expect(existsSync(`/proc/${pid}`)).toBe(true);
		expect(logged(board.serverOutput(), 'self_close_done')).toEqual([]);
	});
	expect(reply).toMatchObject({ status: 0 });
}, 25_000);

for (const state of ['draft', 'working']) {
	test(`agy self-close preserves the pane when ${state} arrives during the registration read`, async () => {
		const { board } = await withAgents([], { env: { LAT_BOARD_SELF_CLOSE_SECONDS: '2' } });
		await agyProposal(board, 'close-self', async ({ pid }) => {
			const calls = join(board.dir, 'external-calls.jsonl');
			const plan = JSON.parse(readFileSync(join(board.dir, 'hcom.json'), 'utf8'));
			board.setHcom({ ...plan, closeInputChange: { pane: 'wA:p-agy', state, after: readFileSync(calls, 'utf8').trim().split('\n').length } });
			await until(() => logged(board.serverOutput(), 'self_close_done').length || logged(board.serverOutput(), 'self_close_undone').length, 12_000, 'the close outcome');
			expect(existsSync(join(board.dir, 'close-input-changed'))).toBe(true);
			expect(existsSync(`/proc/${pid}`)).toBe(true);
			expect(logged(board.serverOutput(), 'self_close_undone')).toHaveLength(1);
		});
	}, 25_000);
}

test('agy leaves no registration read after the final input check where a draft could be lost', async () => {
	const { board } = await withAgents([], { env: { LAT_BOARD_SELF_CLOSE_SECONDS: '2' } });
	await agyProposal(board, 'close-self', async ({ pid }) => {
		const calls = join(board.dir, 'external-calls.jsonl');
		const plan = JSON.parse(readFileSync(join(board.dir, 'hcom.json'), 'utf8'));
		const after = readFileSync(calls, 'utf8').trim().split('\n').length;
		board.setHcom({ ...plan, closeInputChange: { pane: 'wA:p-agy', state: 'draft', late: true, after } });
		await until(() => logged(board.serverOutput(), 'self_close_done').length || logged(board.serverOutput(), 'self_close_undone').length, 12_000, 'the close outcome');
		if (existsSync(join(board.dir, 'close-input-changed'))) {
			expect(existsSync(`/proc/${pid}`)).toBe(true);
			expect(logged(board.serverOutput(), 'self_close_undone')).toHaveLength(1);
		} else {
			const order = readFileSync(calls, 'utf8').trim().split('\n').slice(after).map((line) => JSON.parse(line).slice(0, 3).join(' '));
			const close = order.indexOf('herdr pane close');
			expect(close).toBeGreaterThan(0);
			expect(order[close - 1]).toBe('herdr pane read');
		}
	});
}, 25_000);
