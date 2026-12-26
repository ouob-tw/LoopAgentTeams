// Bringing an agy conversation back (#1096): in the mode it was left in, skipping approvals only when it
// did and host-guard still watches it, and given its message only once that is seen. hcom, Herdr and
// agy (`fake-agy.mjs`) are fakes; what they show of agy was seen with agy 1.6.4 in Herdr.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGY_UNGUARDED_RESUME_REASON } from '../../src/lib/server/agy-resume.ts';
import { agySaid, guardAgy } from '../agy-fixture.ts';
import { jsonLines, NODE, startFixture, until, type Fixture } from '../harness.ts';

const SKIP = '--dangerously-skip-permissions';
const ASKS = ['--settings', '{"agentMode":""}'];

let fixture: Fixture;
let cookie: string;
let session: string;
/** A new one each time, as Herdr's are: the board keeps the session of an agy pane for a while. */
let pane: string;
let panes = 0;
let home: string;
let held: ReturnType<typeof Bun.spawn> | null = null;

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_LAUNCH_WAIT_SECONDS: '4', LAT_BOARD_INJECT_TIMEOUT_SECONDS: '1' } });
	cookie = await fixture.login();
	home = join(fixture.dir, 'home');
}, 30_000);
afterAll(() => fixture?.cleanup());
beforeEach(() => {
	for (const name of ['hcom.json', 'herdr.json', 'hcom-added.json', 'hcom-events.jsonl', 'hcom-calls.jsonl', 'inject-typed.jsonl', 'inject-calls.jsonl', 'inject.json', 'usage', 'transcripts']) rmSync(join(fixture.dir, name), { recursive: true, force: true });
	for (const link of readdirSync(join(fixture.dir, 'processes'))) rmSync(join(fixture.dir, 'processes', link));
	session = randomUUID();
	pane = `wA:p-new${++panes}`;
	guardAgy(home, true);
});
afterEach(() => {
	held?.kill();
	held = null;
});

/** An agy controller whose client was closed: hcom kept `args` of its launch, and agy last `said` this. */
async function closed(args: string[] | null, said: Parameters<typeof agySaid>[2] | null, at?: number): Promise<void> {
	const lead = fixture.bound('proj', 'lead', { client: 'agy', session_id: session, session_status: 'inactive', herdr_pane: 'wA:p-old' });
	fixture.list([lead]);
	fixture.report(session, { tag: 'DONE', summary: '做完', hcom_name: 'lead', client: 'agy', workspace: lead.workspace });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date(Date.now() - 1_000).toISOString(), text: '開始' }) + '\n');
	const snapshot = { name: 'lead', session_id: session, tool: 'antigravity', launch_args: args === null ? 'not json' : JSON.stringify(args) };
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ id: 1, instance: 'lead', type: 'life', ts: new Date().toISOString(), data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot } }) + '\n');
	if (said) agySaid(fixture.dir, session, said, at);
	back();
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ agents: [], panes: [], tabs: [], workspaces: [{ workspace_id: 'wA', number: 1, label: 'proj' }] }));
	await fixture.refresh(cookie);
}
/** What the resumed agy will say of itself, when not what its arguments give. */
const back = (agyClient: object = {}) =>
	fixture.setHcom({ agents: [], agyClient, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: pane } } });

async function wake(text = '繼續'): Promise<{ status: number; reason: string | null }> {
	const response = await fixture.fetch('/api/wake', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId: session, text }), cookie });
	return { status: response.status, reason: (await response.json()).reason };
}
const calls = (kind: string): string[][] => {
	const file = join(fixture.dir, 'hcom-calls.jsonl');
	return existsSync(file) ? jsonLines(file).map((call: { args: string[] }) => call.args).filter((args: string[]) => args[0] === kind) : [];
};
/** The arguments each resume gave besides where it opens. */
const given = () => calls('r').map((args) => args.slice(args.indexOf('--go') + 1));
const typed = (): string[] => (existsSync(join(fixture.dir, 'inject-typed.jsonl')) ? jsonLines(join(fixture.dir, 'inject-typed.jsonl')).map((line: { text: string }) => line.text) : []);
const listed = (): unknown[] => JSON.parse(readFileSync(join(fixture.dir, 'hcom-added.json'), 'utf8'));

for (const [what, args, said, extra] of [
	['plan mode it was launched in', ['--mode', 'plan'], { mode: 'plan' }, []],
	['plan mode it was switched to later', [], { mode: 'plan' }, ['--mode', 'plan']],
	['accept-edits after a launch in plan mode', ['--mode', 'plan'], { mode: 'accept-edits' }, ['--mode', 'accept-edits']],
	['the mode that asks each time, which only the settings can give', [], { mode: 'request-review' }, ASKS],
	['the mode that asks each time after a launch in plan mode', ['--mode=plan'], { mode: 'request-review' }, ['--mode=', ...ASKS]],
	['skipping approvals, which hcom repeats itself', [SKIP, '--mode', 'auto'], { mode: 'auto', skip: true }, []],
	['skipping approvals, started without hcom', [], { mode: 'auto', skip: true }, [SKIP, '--mode', 'auto']]
] as [string, string[], object, string[]][]) {
	test(`it comes back in ${what}, and only then gets the message`, async () => {
		await closed(args, said);
		expect(await wake()).toEqual({ status: 200, reason: null });
		// The resume itself carries no work.
		expect(given()).toEqual([extra]);
		expect(typed()).toEqual(['繼續']);
	});
}

for (const [what, args, said, reason] of [
	['its mode was never recorded', [], null, '讀不到這段對話最後的權限模式'],
	['its mode is one the board does not know', [], { mode: 'yolo' }, '讀不到這段對話最後的權限模式'],
	['nothing tells whether it skipped approvals', [], { skip: null }, '讀不到這段對話最後的權限模式'],
	['it skipped approvals, but hcom would not', ['--mode', 'plan'], { skip: true }, '互相矛盾'],
	['hcom would skip approvals, but it did not', [SKIP], { skip: false }, '互相矛盾'],
	['what hcom would repeat cannot be read', null, {}, '互相矛盾'],
	['settings of its own would be lost', ['--settings', '{"model":"x"}'], { mode: 'request-review' }, '--settings']
] as [string, string[] | null, object | null, string][]) {
	test(`refused before anything starts, saying what to do: ${what}`, async () => {
		await closed(args, said);
		const { status, reason: told } = await wake();
		expect(status).toBe(409);
		expect(told).toContain(reason);
		expect(told).toContain(`command agy --conversation ${session}`);
		expect(calls('r')).toEqual([]);
		expect(typed()).toEqual([]);
	});
}

test('a record from before the conversation went on does not count', async () => {
	await closed([], { mode: 'auto' }, Date.now() - 600_000);
	expect((await wake()).reason).toContain('讀不到這段對話最後的權限模式');
	expect(calls('r')).toEqual([]);
});

test('without host-guard one that skipped approvals is refused, and one that did not comes back', async () => {
	guardAgy(home, false);
	await closed([SKIP], { skip: true });
	expect(await wake()).toEqual({ status: 409, reason: AGY_UNGUARDED_RESUME_REASON });
	expect(calls('r')).toEqual([]);

	session = randomUUID();
	pane += 'b';
	await closed([], { skip: false });
	expect((await wake()).status).toBe(200);
	expect(given().flat()).not.toContain(SKIP);
});

for (const [what, says, reason] of [
	['in another mode', { mode: 'auto' }, '「自動」，原本是「計畫」'],
	['skipping approvals it did not skip', { skip: true }, '會跳過權限確認，和原本不同']
] as [string, object, string][]) {
	test(`one that comes back ${what} is closed again without the message`, async () => {
		await closed([], {});
		back(says);
		const { status, reason: told } = await wake();
		expect(status).toBe(502);
		expect(told).toContain(reason);
		expect(told).toContain('已關閉它，訊息沒有送出');
		expect(calls('kill')).toEqual([['kill', 'lead']]);
		expect(typed()).toEqual([]);
	});
}

test('one that never tells its mode is left open, without the message', async () => {
	await closed([], {});
	back({ silent: true });
	const { status, reason } = await wake();
	expect(status).toBe(502);
	expect(reason).toContain('無法確認它的權限模式');
	expect(reason).toContain('訊息沒有送出');
	expect(calls('kill')).toEqual([]);
	expect(listed()).toHaveLength(1);
	expect(typed()).toEqual([]);
}, 15_000);

test('one that hcom lists in another pane than its process runs in is not told apart: no message, and nothing is ended', async () => {
	await closed([], {});
	const herdr = { agent: 'agy', agent_status: 'idle', cwd: '/', pane_id: pane, tab_id: 'wA:t-new', workspace_id: 'wA' };
	fixture.setHcom({ agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-other' } }, resumedHerdr: herdr });
	const { status, reason } = await wake();
	expect(status).toBe(502);
	expect(reason).toContain('對不起來');
	expect(calls('kill')).toEqual([]);
	expect(typed()).toEqual([]);
}, 15_000);

const wakes = async (): Promise<any[]> => (await (await fixture.fetch(`/api/messages?controller=${session}`, { cookie })).json()).entries.filter((entry: any) => entry.kind === 'wake');
const slowInput = () => writeFileSync(join(fixture.dir, 'inject.json'), JSON.stringify({ lead: { sleepMs: 2_500 } }));

test('a message whose input ran out of time is not called unsent: the conversation tells that it arrived, and it is typed once', async () => {
	await closed([], {});
	slowInput();
	expect(await wake()).toEqual({ status: 200, reason: null });
	await until(async () => (await wakes())[0].message === 'delivered', 5_000, 'the message seen in the conversation');
	expect(typed()).toEqual(['繼續']);
});

test('one the conversation never shows after its input ran out of time is unknown, with nothing sent again', async () => {
	await closed([], {});
	fixture.setHcom({ agents: [], agyClient: {}, prompt: { silent: true }, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: pane } } });
	slowInput();
	expect((await wake()).status).toBe(200);
	await until(async () => (await wakes())[0].message === 'unknown', 10_000, 'the wait to run out');
	expect(typed()).toEqual(['繼續']);
}, 20_000);

test('input that is refused outright is a failure', async () => {
	await closed([], {});
	writeFileSync(join(fixture.dir, 'inject.json'), JSON.stringify({ lead: { exit: 1, stdout: 'no such agent' } }));
	const { status, reason } = await wake();
	expect(status).toBe(502);
	expect(reason).toContain('訊息沒有送出');
});

for (const exit of [0, 2]) {
	test(`hcom ends with ${exit} but no agy is seen: not called back, the message said unsent, and no second one started though the first comes late`, async () => {
		await closed([], {});
		fixture.setHcom({ agents: [], exit, names: ['lead'] });
		const response = await fixture.fetch('/api/wake', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId: session, text: '繼續' }), cookie });
		const { entry } = await response.json();
		expect(entry).toMatchObject({ outcome: 'pending', open: true, message: 'lost' });
		expect(entry.messageReason).toContain('無法確認 agy 是否已啟動');
		expect(entry.messageReason).toContain('訊息沒有送出');
		expect(entry.messageReason).not.toContain('已接回');
		expect((await wakes())[0]).toMatchObject({ outcome: 'pending', open: true, message: 'lost' });
		const again = await wake('再一次');
		expect(again.status).toBe(409);
		expect(calls('r')).toHaveLength(1);

		// It comes up after all: it is found running, and is what the next message goes to.
		fixture.setHcom({ agents: [{ name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: pane } }] });
		await fixture.refresh(cookie);
		expect((await wake('再一次')).status).toBe(200);
		expect(calls('r')).toHaveLength(1);
		expect(typed()).toEqual(['再一次']);
	}, 20_000);
}

test('the same check holds for 接回 of a closed agent', async () => {
	await closed([], null);
	// Listed as closed once the board has seen it in Herdr and it has gone.
	fixture.list([]);
	rmSync(fixture.reportsDir, { recursive: true, force: true });
	mkdirSync(fixture.reportsDir);
	const old = { pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA', cwd: '/projects/x' };
	const herdr = { workspaces: [{ workspace_id: 'wA', number: 1, label: 'proj' }], tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: '分頁' }], panes: [old] };
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdr, agents: [{ ...old, agent: 'agy', agent_status: 'idle', agent_session: { kind: 'id', value: session } }] }));
	await fixture.refresh(cookie);
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdr, agents: [], panes: [], tabs: [] }));
	expect((await fixture.refresh(cookie)).closed.agents.map((agent) => agent.id)).toEqual([session]);
	const resume = async () => {
		const response = await fixture.fetch('/api/agents/closed/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, text: '/lat 繼續\n- 第一點' }), cookie });
		return { status: response.status, reason: (await response.json()).reason as string | null };
	};
	expect((await resume()).reason).toContain('讀不到這段對話最後的權限模式');
	expect(calls('r')).toEqual([]);
	agySaid(fixture.dir, session, { mode: 'accept-edits' });
	expect((await resume()).status).toBe(200);
	expect(given()).toEqual([['--mode', 'accept-edits']]);
	expect(typed()).toEqual(['/lat 繼續\n- 第一點']);
});

test('a second agy is never made beside one that still has the conversation open', async () => {
	await closed([], {});
	const lock = join(fixture.dir, 'presence', `${session}.lock`);
	mkdirSync(join(fixture.dir, 'presence'), { recursive: true });
	held = Bun.spawn([NODE, '-e', `require('node:fs').openSync(${JSON.stringify(lock)}, 'a'); setInterval(() => {}, 1e6)`], { argv0: 'agy' });
	await until(() => existsSync(lock), 5_000, 'the stand-in agy');
	symlinkSync(`/proc/${held.pid}`, join(fixture.dir, 'processes', String(held.pid)));
	expect((await wake()).status).toBe(409);
	expect(calls('r')).toEqual([]);
	expect(calls('kill')).toEqual([]);
});
