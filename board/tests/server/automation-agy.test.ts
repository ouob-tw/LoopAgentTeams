import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AutomationRun, AutomationSnapshot, AutomationTask } from '../../src/lib/board/automation.ts';
import { linuxBootId } from '../../src/lib/server/paused.ts';
import { startTicks } from '../../src/lib/server/client-exit.ts';
import { jsonLines, NODE, startFixture, until, type Fixture } from '../harness.ts';
import { eventually } from '../event-task-fixture.ts';

const FIRST = 'wA:p-runner';
const SECOND = 'wA:p-checker';
const RECHECK = 'wA:p-recheck';
const CORRECTION = 'wA:p-correction';
const QUOTA = `Quota limit reached  (Google AI Pro)

> Upgrade to AI Ultra
  You can upgrade to a Google AI Ultra plan to
  receive higher rate limits.
  Add AI credits
  Purchase top-up credits in your browser
  Switch model
  Continue with another available model (/model)
  Not now
  Wait until quota resets 8:00 PM

Keyboard: ↑/↓ Navigate  enter Select  esc Close

Gemini Neon M · ~/project`;
const WRAPPED_QUOTA = QUOTA.replace('enter Select  esc Close', 'enter\nSelect  esc Close').replace('M · ~/project', 'M ·\n~/project');
const screen = (input = '') => ['─'.repeat(45), `> ${input}`, '─'.repeat(45), 'Gemini Helium L · /tmp · 5h 100% · 7d 100%'].join('\n');
const APPROVAL = ['Requesting permission for:', 'echo ready', '  1. Yes, run command', '  2. No, cancel', '↑/↓ Navigate · tab Amend · ctrl+g edit/expand command'].join('\n');

let fixture: Fixture | undefined;
const children: ReturnType<typeof Bun.spawn>[] = [];
const resumedChildren: number[] = [];
afterEach(async () => {
	for (const child of children.splice(0)) {
		child.kill();
		await child.exited;
	}
	for (const pid of resumedChildren.splice(0)) {
		try { process.kill(pid, 'SIGTERM'); } catch { /* It already ended. */ }
	}
	await fixture?.cleanup();
	fixture = undefined;
});

async function board(plan: { checker?: boolean; runner?: Record<string, unknown>; review?: Record<string, unknown>; limit?: number } = {}) {
	const owned = fixture = await startFixture({ env: {
		LAT_BOARD_AUTOMATION_AGENT_POLL_SECONDS: '0.1',
		LAT_BOARD_AUTOMATION_TICK_SECONDS: '0.2',
		LAT_BOARD_LAUNCH_WAIT_SECONDS: '12'
	} });
	const cookie = await owned.login();
	const dir = owned.dir;
	const folder = join(dir, 'home/project');
	mkdirSync(folder);
	writeFileSync(join(folder, 'brief.md'), 'Do the owned fixture task.');
	const settings = join(dir, 'home/.gemini/antigravity-cli');
	mkdirSync(settings, { recursive: true });
	writeFileSync(join(settings, 'settings.json'), JSON.stringify({ trustedWorkspaces: [folder] }));
	const herdrFile = join(dir, 'herdr.json');
	const listFile = join(dir, 'hcom-added.json');
	const places = [FIRST, SECOND, RECHECK].map((pane) => ({ pane_id: pane, workspace_id: 'wA', tab_id: `${pane}-t`, cwd: folder }));
	writeFileSync(herdrFile, JSON.stringify({
		workspaces: [{ workspace_id: 'wA', number: 1, label: 'AUTOMATION' }],
		tabs: [{ tab_id: 'wA:t0', workspace_id: 'wA', label: 'CMD' }],
		panes: [{ pane_id: 'wA:p0', tab_id: 'wA:t0', workspace_id: 'wA', cwd: folder }],
		agents: [],
		screens: { [FIRST]: [screen()], [SECOND]: [screen()], [RECHECK]: [screen()], [CORRECTION]: [screen()] }
	}));
	const launches = ['runner', 'checker', 'recheck'].map((name, at) => ({ name, tool: 'antigravity', session_id: randomUUID(), status: 'listening', launch_context: { pane_id: places[at].pane_id } }));
	owned.setHcom({
		names: ['runner', 'checker', null, 'recheck'],
		agents: [],
		launched: [launches[0], launches[1], null, launches[2]],
		launchedHerdr: [places[0], places[1], null, places[2]].map((place) => place && ({ ...place, agent: 'agy', agent_status: 'idle', tab_label: place.pane_id }))
	});
	const path = '/api/automation';
	const day = Number(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Taipei', day: 'numeric' }).format());
	const offDay = day === 1 ? 2 : 1;
	const request = (route: string, body?: unknown) => owned.fetch(route, {
		cookie,
		...(body !== undefined && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
	});
	const saved = await request(path, {
		name: 'Antigravity fixture',
		schedule: { type: 'monthly', fromDay: offDay, toDay: offDay },
		time: '02:00',
		limitMinutes: plan.limit ?? 30,
		kind: 'agent',
		agent: { client: 'agy', model: 'gemini-4-neon', effort: 'low', folder, brief: 'brief.md', ...plan.runner },
		review: { enabled: plan.checker === true, client: 'agy', model: 'gemini-4-carbon', effort: 'medium', checklist: plan.checker ? ['The report exists'] : [], ...plan.review }
	});
	if (saved.status !== 201) throw new Error(`save ${saved.status}: ${await saved.text()}`);
	const task: AutomationTask = await saved.json();
	expect((await request(`${path}/${task.id}/run`, {})).status).toBe(202);
	const run = async () => (await (await request(path)).json() as AutomationSnapshot).tasks.find(({ task: each }) => each.id === task.id)!.runs[0];
	const calls = () => jsonLines(join(dir, 'hcom-calls.jsonl')) as { args: string[] }[];
	const typed = () => existsSync(join(dir, 'inject-typed.jsonl')) ? jsonLines(join(dir, 'inject-typed.jsonl')) as { text: string; enter: boolean }[] : [];
	const set = (file: string, edit: (value: any) => unknown) => writeFileSync(file, JSON.stringify(edit(JSON.parse(readFileSync(file, 'utf8')))));
	const quotaWhileReading = async () => {
		const ready = join(dir, 'quota-ready');
		const release = join(dir, 'quota-release');
		set(herdrFile, (herdr) => ({ ...herdr,
			screens: { ...herdr.screens, [FIRST]: [QUOTA] },
			barriers: { 'pane read': { ready, release } }
		}));
		await until(() => existsSync(ready), 8_000, 'the board to read the quota screen');
		return () => writeFileSync(release, '');
	};
	const show = (pane: string, text: string, status = 'idle', signalFirst = false) => set(herdrFile, (herdr) => ({
		...herdr, screens: { ...herdr.screens, [pane]: [text] },
		...(signalFirst && { endOnClose: { ...herdr.endOnClose, [pane]: null } }),
		agents: herdr.agents.map((agent: { pane_id: string }) => agent.pane_id === pane ? { ...agent, agent_status: status } : agent)
	}));
	function bindHolder(session: string, pane: string, pid: number) {
		const ticks = startTicks(pid).ticks;
		set(listFile, (agents) => agents.map((agent: { session_id: string; launch_context: object }) => agent.session_id === session
			? { ...agent, process_bound: true, launch_context: { ...agent.launch_context, pid_identity: `linux:${linuxBootId()}:${ticks}` } } : agent));
		set(herdrFile, (herdr) => ({ ...herdr, endOnClose: { ...herdr.endOnClose, [pane]: pid } }));
	}
	async function holder(index = 0, { noReceipt = false, ...says }: { noReceipt?: boolean; silent?: boolean } = {}) {
		const expected = launches[index];
		const pane = places[index].pane_id;
		await until(() => existsSync(listFile) && JSON.parse(readFileSync(listFile, 'utf8')).some((agent: { session_id: string }) => agent.session_id === expected.session_id) &&
			JSON.parse(readFileSync(herdrFile, 'utf8')).agents.some((agent: { pane_id: string }) => agent.pane_id === pane), 8_000, 'the launched agy');
		const args = calls().filter(({ args }) => args[0] === 'agy')[index].args;
		const choice = args.flatMap((flag, at) => flag === '--model' || flag === '--effort' ? [flag, args[at + 1]] : []);
		const name = JSON.parse(readFileSync(listFile, 'utf8')).find((agent: { session_id: string }) => agent.session_id === expected.session_id).name;
		const job = { ...says, board: dir, lists: dir, session: expected.session_id, pane, name, hcomDir: join(dir, 'home/.hcom') };
		const child = Bun.spawn([NODE, join(import.meta.dir, '../fake-agy.mjs'), '--conversation', expected.session_id, ...choice], {
			argv0: 'agy', cwd: folder, stdio: ['ignore', 'ignore', 'ignore'], env: { PATH: process.env.PATH, FAKE_AGY: JSON.stringify(job) }
		});
		children.push(child);
		await until(() => existsSync(join(dir, 'processes', String(child.pid))), 4_000, 'the native holder');
		bindHolder(expected.session_id, pane, child.pid);
		const prompt = args.indexOf('--hcom-prompt');
		if (prompt >= 0 && !noReceipt) reply(expected.session_id, args[prompt + 1], 'user');
		return { child, args, pane, name, session: expected.session_id };
	}
	function planCorrection(runner: { name: string; session: string }, unreadable = false) {
		// The fake Herdr does not write HCOM's stop snapshot when it closes a pane.
		set(listFile, (agents) => agents.filter((agent: { session_id: string }) => agent.session_id !== runner.session));
		writeFileSync(join(dir, 'hcom-events.jsonl'), JSON.stringify({ type: 'life', id: 3, ts: new Date().toISOString(), data: {
			action: 'stopped', snapshot: { session_id: runner.session, tool: 'antigravity', launch_args: JSON.stringify(['--model', 'gemini-4-neon', '--effort', 'low']) }
		} }) + '\n');
		if (unreadable) writeFileSync(join(dir, 'usage', `${runner.session}.json`), '{}');
		set(join(dir, 'hcom.json'), (plan) => ({ ...plan, agyClient: {}, resumed: {
			name: runner.name, tag: runner.name.slice(0, runner.name.lastIndexOf('-')), session_id: runner.session, tool: 'antigravity', status: 'listening', launch_context: { pane_id: CORRECTION }
		} }));
	}
	async function correctionHolder(session: string) {
		const pid = await until(() => {
			const plan = JSON.parse(readFileSync(herdrFile, 'utf8'));
			return plan.processes?.[CORRECTION]?.foreground_processes?.[0]?.pid as number | undefined;
		}, 10_000, 'the resumed holder');
		resumedChildren.push(pid);
		bindHolder(session, CORRECTION, pid);
		return pid;
	}
	function reply(session: string, text: string, kind = 'assistant') {
		mkdirSync(join(dir, 'transcripts'), { recursive: true });
		appendFileSync(join(dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind, text, time: new Date().toISOString() }) + '\n');
	}
	async function reaches(want: (run: AutomationRun) => boolean) {
		return eventually(async () => {
			const current = await run();
			return want(current) && current;
		}, 'the automation state', 14_000);
	}
	return { fixture: owned, task, request, calls, run, holder, reaches, reply, show, typed, planCorrection, correctionHolder, quotaWhileReading };
}

test('native Antigravity starts runner and checker with independent selections and closes both verified holders', async () => {
	const b = await board({ checker: true });
	const runner = await b.holder();
	expect(runner.args).toEqual(expect.arrayContaining(['--model', 'gemini-4-neon', '--effort', 'low']));
	expect(runner.args[runner.args.indexOf('--hcom-prompt') + 1]).toContain('brief.md');
	await b.reaches((run) => run.agyPrompt?.confirmed === true);
	b.reply(runner.session, 'The report exists.\nDONE');
	const checker = await b.holder(1);
	expect(checker.args).toEqual(expect.arrayContaining(['--model', 'gemini-4-carbon', '--effort', 'medium']));
	expect(checker.args[checker.args.indexOf('--hcom-prompt') + 1]).toContain('你是只讀的檢查 Agent');
	await b.reaches((run) => run.review?.agyPrompt?.confirmed === true);
	b.reply(checker.session, '1. PASS: the report exists\nPASS');
	expect(await b.reaches((run) => run.review?.status === 'pass')).toMatchObject({ status: 'success', review: { client: 'agy', status: 'pass' } });
	expect(await runner.child.exited).toBeDefined();
	expect(await checker.child.exited).toBeDefined();
	expect(b.calls().filter(({ args }) => args[0] === 'kill')).toHaveLength(0);
	expect(b.typed()).toHaveLength(0);
}, 40_000);

test('the bound startup quota modal ends the attempt without prompt, account switch or retry', async () => {
	const b = await board({ runner: { model: '', effort: null } });
	b.show(FIRST, WRAPPED_QUOTA, 'blocked');
	const runner = await b.holder(0, { noReceipt: true });
	expect(runner.args).not.toContain('--model');
	expect(runner.args).not.toContain('--effort');
	expect(await b.reaches((run) => run.status !== 'running')).toMatchObject({
		status: 'quota', reason: expect.stringContaining('額度用完'), closeError: expect.any(String)
	});
	expect(b.typed()).toEqual([]);
	expect(b.calls().filter(({ args }) => ['agy', 'r', 'kill'].includes(args[0]))).toHaveLength(1);
	expect(runner.child.exitCode).toBeNull();
}, 30_000);

for (const [why, shown, status] of [
	['draft', screen('leave this draft'), 'idle'],
	['multiline draft', screen('leave this first line\n  and second line'), 'working'],
	['unreadable draft', screen('leave this first line\nand this incomplete frame'), 'working'],
	['permission', APPROVAL, 'blocked'],
	['work', screen(), 'working']
] as const) {
	test(`the time limit preserves drafts and stops a verified Antigravity at ${why}`, async () => {
		const b = await board({ limit: 1 });
		const runner = await b.holder();
		await b.reaches((run) => run.agyPrompt?.confirmed === true);
		const draft = why.includes('draft');
		b.show(FIRST, shown, status, !draft);
		b.fixture.setClock(Date.now() + 61_000);
		const timed = await b.reaches((run) => run.status !== 'running');
		expect(timed).toMatchObject({ status: 'timeout', reason: expect.stringContaining('無法確認是否額度用完') });
		if (draft) {
			expect(timed.closeError).toContain('草稿');
			expect(runner.child.exitCode).toBeNull();
		} else {
			expect(timed.closeError).toBeUndefined();
			await until(() => runner.child.signalCode || runner.child.exitCode !== null, 2_000, 'the signalled process to exit');
		}
		expect(b.typed()).toHaveLength(0);
		expect(b.calls().filter(({ args }) => ['r', 'kill'].includes(args[0]))).toHaveLength(0);
	}, 27_000);
}

test('the waiting Antigravity runner resumes after a board restart and exactly one user answer', async () => {
	const b = await board();
	const runner = await b.holder();
	await b.reaches((run) => run.agyPrompt?.confirmed === true);
	b.reply(runner.session, 'ASK: Which result should I report?');
	await b.reaches((run) => run.asks?.length === 1);
	await b.fixture.stop();
	await b.fixture.start();
	expect((await b.request(`/api/automation/${b.task.id}/reply`, { text: 'Report the small result.' })).status).toBe(200);
	expect((await b.request(`/api/automation/${b.task.id}/reply`, { text: 'Do not send again.' })).status).toBe(409);
	b.reply(runner.session, 'The small result.\nDONE');
	expect(await b.reaches((run) => run.status === 'success')).toMatchObject({ asks: [{ answer: 'Report the small result.' }] });
	expect(b.typed().map(({ text }) => text)).toEqual(['Report the small result.']);
	expect(b.calls().filter(({ args }) => args[0] === 'agy')).toHaveLength(1);
}, 40_000);

test('an own quota modal ends an open question, while a copied modal in transcript and another pane do not', async () => {
	const b = await board();
	const runner = await b.holder();
	await b.reaches((run) => run.agyPrompt?.confirmed === true);
	b.show(FIRST, `${QUOTA}\n${screen()}`);
	b.show(SECOND, QUOTA, 'blocked');
	b.reply(runner.session, `Quoted screen:\n${QUOTA}\nASK: Which result?`);
	await b.reaches((run) => run.asks?.length === 1);
	b.show(FIRST, QUOTA, 'blocked');
	expect(await b.reaches((run) => run.status === 'quota')).toMatchObject({ reason: expect.stringContaining('額度用完') });
	expect(b.typed()).toHaveLength(0);
	expect(b.calls().filter(({ args }) => ['agy', 'r', 'kill'].includes(args[0]))).toHaveLength(1);
}, 35_000);

test('the unattended Antigravity controller keeps running on NO REPLY and honors Stop', async () => {
	const b = await board({ runner: {
		unattended: { goal: 'Own fixture goal', done: ['A result exists'], scope: { ticket_confirmation: true } }
	} });
	const runner = await b.holder();
	await b.reaches((run) => run.agyPrompt?.confirmed === true);
	b.reply(runner.session, 'NO REPLY: my own agent has not finished.');
	await b.reaches((run) => (run.judgeAfter ?? -1) >= 0);
	const prompt = runner.args[runner.args.indexOf('--hcom-prompt') + 1];
	expect(prompt).toMatch(/^\/lat /);
	expect(prompt).toContain('create --source board-task');
	b.show(FIRST, screen(), 'working', true);
	expect((await b.request(`/api/automation/${b.task.id}/stop`, {})).status).toBe(202);
	expect(await b.reaches((run) => run.status === 'stopped')).toMatchObject({ reason: '使用者按了停止這次' });
	expect(await runner.child.exited).toBeDefined();
}, 35_000);

test('unreadable Antigravity permission evidence keeps a user answer unsent and the holder untouched', async () => {
	const b = await board();
	const runner = await b.holder(0, { silent: true });
	await b.reaches((run) => run.agyPrompt?.confirmed === true);
	b.reply(runner.session, 'ASK: Which result?');
	await b.reaches((run) => run.asks?.length === 1);
	const answer = await b.request(`/api/automation/${b.task.id}/reply`, { text: 'A new result' });
	expect(answer.status).toBe(502);
	expect(await answer.json()).toMatchObject({ message: expect.stringContaining('權限模式') });
	expect(b.typed()).toEqual([]);
	expect(runner.child.exitCode).toBeNull();
	expect(b.calls().filter(({ args }) => ['r', 'kill'].includes(args[0]))).toHaveLength(0);
}, 30_000);

test('a HCOM takeover during the quota read cannot classify, replace or close the Antigravity run', async () => {
	const b = await board();
	const runner = await b.holder();
	await b.reaches((run) => run.agyPrompt?.confirmed === true);
	const file = join(b.fixture.dir, 'hcom-added.json');
	const [original] = JSON.parse(readFileSync(file, 'utf8'));
	const release = await b.quotaWhileReading();
	writeFileSync(file, JSON.stringify([{ ...original, session_id: randomUUID() }]));
	release();
	expect(await b.reaches((run) => run.status === 'failed')).toMatchObject({
		sessionId: runner.session, reason: expect.stringContaining('通訊登記已換成其他對話')
	});
	expect(b.calls().filter(({ args }) => ['r', 'kill'].includes(args[0]))).toHaveLength(0);
	expect(b.typed()).toHaveLength(0);
}, 30_000);

test('a restart with no Antigravity receipt observes the same launch without repeating its prompt', async () => {
	const b = await board();
	await b.holder(0, { noReceipt: true });
	await b.reaches((run) => run.agyProcess !== undefined);
	await b.fixture.stop();
	await b.fixture.start();
	expect(await b.reaches((run) => run.status === 'failed')).toMatchObject({
		reason: expect.stringContaining('無法確認 Antigravity 已收到第一則訊息')
	});
	expect(b.calls().filter(({ args }) => args[0] === 'agy' && args.includes('--hcom-prompt'))).toHaveLength(1);
	expect(b.typed()).toHaveLength(0);
}, 40_000);

for (const unreadable of [false, true]) {
	test(`Antigravity correction ${unreadable ? 'refuses an unreadable permission record' : 'resumes the original conversation once and opens a new check'}`, async () => {
		const b = await board({ checker: true });
		const runner = await b.holder();
		await b.reaches((run) => run.agyPrompt?.confirmed === true);
		b.reply(runner.session, 'The report is ready.\nDONE');
		const first = await b.holder(1);
		await b.reaches((run) => run.review?.agyPrompt?.confirmed === true);
		await runner.child.exited;
		b.planCorrection(runner, unreadable);
		b.reply(first.session, '1. FAIL: the report is missing\nFAIL');
		if (unreadable) {
			expect(await b.reaches((run) => run.fix?.status === 'failed')).toMatchObject({
				fix: { reason: expect.stringContaining('權限模式') }
			});
			expect(b.calls().filter(({ args }) => args[0] === 'r')).toHaveLength(0);
			expect(b.typed()).toHaveLength(0);
			return;
		}
		await b.correctionHolder(runner.session);
		const fixing = await b.reaches((run) => run.fix?.resumedAt !== undefined);
		expect(fixing.sessionId).toBe(runner.session);
		expect(fixing.fix?.status).toBe('fixing');
		expect(b.calls().filter(({ args }) => args[0] === 'r').map(({ args }) => args[1])).toEqual([runner.session]);
		expect(b.typed()[0].text).toContain('the report is missing');
		b.reply(runner.session, 'I put the report in the expected location.\nDONE');
		const second = await b.holder(2);
		await b.reaches((run) => run.review?.agyPrompt?.confirmed === true && run.review.sessionId === second.session);
		b.reply(second.session, '1. PASS: the corrected report exists\nPASS');
		expect(await b.reaches((run) => run.review?.status === 'pass')).toMatchObject({
			firstReview: { status: 'fail', client: 'agy' },
			fix: { status: 'replied' },
			review: { status: 'pass', client: 'agy', sessionId: second.session }
		});
		expect(b.calls().filter(({ args }) => args[0] === 'r')).toHaveLength(1);
	}, 60_000);
}

for (const [draft, rows] of [
	['wrapped', ['> Keep this unsent line', '  and this one', '  and the rest']],
	['long', ['> Keep this unsent line', ...Array.from({ length: 20 }, (_, row) => `  wrapped line ${row + 1}`)]],
	['blank-first-line', ['>', '  Keep this unsent line', '  and this one']]
] as const) test(`a working Antigravity repaint protects a ${draft} draft without its bottom rule`, async () => {
	const b = await board({ limit: 1 });
	const runner = await b.holder();
	await b.reaches((run) => run.agyPrompt?.confirmed === true);
	b.show(FIRST, ['─'.repeat(45), ...rows].join('\n'), 'working', true);
	b.fixture.setClock(Date.now() + 61_000);
	const stopped = await b.reaches((run) => run.status === 'timeout');
	expect(stopped.closeError).toContain('草稿');
	expect(runner.child.signalCode).toBeNull();
	expect(runner.child.exitCode).toBeNull();
}, 30_000);

test('a current approval supersedes an older Antigravity quota menu', async () => {
	const b = await board();
	await b.holder();
	await b.reaches((run) => run.agyPrompt?.confirmed === true);
	b.show(FIRST, [QUOTA, APPROVAL].join('\n\n'), 'blocked');
	const waiting = await b.reaches((run) => !!run.agyWaitingForTerminal || run.status !== 'running');
	expect(waiting.status).toBe('running');
	expect(waiting.agyWaitingForTerminal).toBe(true);
}, 30_000);

test('a missing correction folder settles the failure and the board still answers', async () => {
	const b = await board({ checker: true });
	const runner = await b.holder();
	await b.reaches((run) => run.agyPrompt?.confirmed === true);
	b.reply(runner.session, 'Report ready.\nDONE');
	const first = await b.holder(1);
	await b.reaches((run) => run.review?.agyPrompt?.confirmed === true);
	await runner.child.exited;
	b.planCorrection(runner);
	const folder = join(b.fixture.dir, 'home/project');
	renameSync(folder, folder + '-moved');
	b.reply(first.session, '1. FAIL: missing\nFAIL');
	first.child.kill();
	await first.child.exited;
	writeFileSync(join(b.fixture.dir, 'hcom-added.json'), '[]');
	const run = await b.reaches((run) => run.fix?.status === 'failed');
	expect(run.fix?.reason).toContain('資料夾');
	expect(run.fix?.reason).toContain('無法確認是否額度用完');
	expect((await b.request('/api/automation')).status).toBe(200);
	expect(b.calls().filter(({ args }) => args[0] === 'r')).toHaveLength(0);
	expect(b.calls().filter(({ args }) => args[0] === 'agy')).toHaveLength(2);
}, 35_000);
