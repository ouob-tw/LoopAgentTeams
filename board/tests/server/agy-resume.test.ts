// Bringing an agy conversation back (#1096): in the mode it was left in, skipping approvals only when it
// did and host-guard still watches it, and given its message only once that is seen. hcom, Herdr and
// agy (`fake-agy.mjs`) are fakes; what they show of agy was seen with agy 1.6.4 in Herdr.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VOICE_TOOLS, type VoiceReadTool, type VoiceToolContext } from '../../src/lib/server/voice-tools.ts';
import { eventNoticeText } from '../../src/lib/server/automation.ts';
import { DEFAULT_MODEL_OPTIONS } from '../../src/lib/board/models.ts';
import { agyPaneSettingsMatch } from '../../src/lib/server/agy-models.ts';
import { AGY_UNGUARDED_RESUME_REASON } from '../../src/lib/server/agy-resume.ts';
import { eventually } from '../event-task-fixture.ts';
import { agySaid, guardAgy, lateAgy } from '../agy-fixture.ts';
import { jsonLines, NODE, question, startFixture, until, untilTold, type Fixture } from '../harness.ts';
import { begin, hangUp, setVoice, step, voiceLog } from '../voice-call-fixture.ts';

const SKIP = '--dangerously-skip-permissions';
const ASKS = ['--settings', '{"agentMode":""}'];

const peerDir = mkdtempSync(join(tmpdir(), 'lat-agy-peer-'));
let fixture: Fixture;
let cookie: string;
let session: string;
/** A new one each time, as Herdr's are: the board keeps the session of an agy pane for a while. */
let pane: string;
let panes = 0;
let home: string;
let homeProject: string;
let held: ReturnType<typeof Bun.spawn> | null = null;

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_LAUNCH_WAIT_SECONDS: '4', LAT_BOARD_AUTOMATION_TICK_SECONDS: '0.2', LAT_BOARD_INJECT_TIMEOUT_SECONDS: '1', LAT_BOARD_UNPAUSE_WAIT_SECONDS: '2', LAT_BOARD_PEER_STATE_DIR: peerDir,
		NODE_OPTIONS: `--require=${join(import.meta.dir, '../agy-switch-crash.cjs')}`,
		LAT_TEST_AGY_CRASH_DIR: peerDir
	} });
	cookie = await fixture.login();
	home = join(fixture.dir, 'home');
	homeProject = join(home, 'proj');
	mkdirSync(homeProject);
}, 30_000);
afterAll(() => {
	rmSync(peerDir, { recursive: true, force: true });
	return fixture?.cleanup();
});
beforeEach(() => {
	for (const name of ['hcom.json', 'herdr.json', 'herdr-calls.jsonl', 'hcom-added.json', 'hcom-events.jsonl', 'hcom-calls.jsonl', 'inject-typed.jsonl', 'inject-calls.jsonl', 'inject.json', 'usage', 'transcripts', 'hcom-paused', 'agy-restart-args-reads', 'agy-restart-replay-read']) rmSync(join(fixture.dir, name), { recursive: true, force: true });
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
async function closed(args: string[] | null, said: Parameters<typeof agySaid>[2] | null, at?: number, workspace?: string): Promise<void> {
	const lead = fixture.bound('proj', 'lead', { client: 'agy', session_id: session, session_status: 'inactive', herdr_pane: 'wA:p-old', ...(workspace && { workspace }) });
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
	['in another mode', { mode: 'auto' }, '「auto mode」，原本是「plan mode」'],
	['skipping approvals it did not skip', { skip: true }, '會跳過權限確認，和預期不同']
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

		// It comes up after all, as it was left: checked now, it is what the next message goes to.
		await late(['--mode', 'plan']);
		expect((await wake('再一次')).status).toBe(200);
		expect(calls('r')).toHaveLength(1);
		expect(typed()).toEqual(['再一次']);
	}, 20_000);
}

/** The client of a resume that was given up on comes up: listed, in its pane, its process running. */
async function late(args: string[], says: object = {}, status = 'idle'): Promise<number> {
	held = await lateAgy(fixture, { session, pane, name: 'lead', args, says, status });
	await fixture.refresh(cookie);
	return held.pid;
}
const post = async (path: string, body: object): Promise<{ status: number; reason: string | null }> => {
	const response = await fixture.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie });
	return { status: response.status, reason: (await response.json()).reason ?? null };
};
const confirm = () => post('/api/agents/agy-confirm', { session });
/** A resume whose client did not show in time. */
async function unseen(args: string[], said: Parameters<typeof agySaid>[2]): Promise<void> {
	await closed(args, said);
	fixture.setHcom({ agents: [], exit: 2, names: ['lead'] });
	await wake('第一次');
}

test('a client that comes up late in another mode gets nothing on any route, until the user puts it back', async () => {
	await unseen([], { mode: 'plan' });
	const pid = await late([]);
	for (const sent of [await wake('第二次'), await post('/api/messages', { controllerId: session, text: '第三次' }), await post('/api/agents/send', { session, text: '第四次' })]) {
		expect(sent.status).toBe(502);
		expect(sent.reason).toContain('接回後的權限模式是「auto mode」，原本是「plan mode」');
		expect(sent.reason).toContain('確認權限模式');
	}
	expect(typed()).toEqual([]);

	// Shift+Tab in the terminal, as its status line then tells.
	agySaid(fixture.dir, session, { pid, mode: 'plan' });
	expect((await wake('第五次')).status).toBe(200);
	// Checked once: what the user makes of it from here on is theirs.
	agySaid(fixture.dir, session, { pid, mode: 'auto' });
	expect((await post('/api/messages', { controllerId: session, text: '第六次' })).status).toBe(200);
	expect(typed()).toEqual(['第五次', '第六次']);
}, 40_000);

test('a client that comes up late skipping approvals without host-guard gets nothing, and cannot be confirmed', async () => {
	await unseen([], { mode: 'plan', skip: false });
	guardAgy(home, false);
	await late([SKIP, '--mode', 'plan']);
	expect((await wake('第二次')).reason).toContain('會跳過權限確認');
	const refused = await confirm();
	expect(refused.status).toBe(409);
	expect(refused.reason).toContain('host-guard');
	expect((await wake('第三次')).status).toBe(502);
	expect(typed()).toEqual([]);
}, 40_000);

test('voice confirms how a resumed agy came back only while its terminal shows no dialog', async () => {
	await closed([], { mode: 'plan' });
	back({ silent: true });
	expect((await wake('第一次')).status).toBe(502);
	const screen = (text: string) => {
		const file = join(fixture.dir, 'herdr.json');
		writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), screens: { [pane]: [text] } }));
	};
	const said = async (text: string) => {
		const tools = () => voiceLog(fixture).filter((entry) => entry.tool);
		const before = tools().length;
		setVoice(fixture, { turns: { [text]: { tools: [{ name: 'board_operate', args: { operation: 'POST /api/agents/agy-confirm', body: { session } } }] } } });
		step(fixture, { said: 'user', text });
		await until(() => tools().length > before, 12_000, text);
		return JSON.parse(tools().at(-1)!.result.contentItems[0].text);
	};
	const call = await begin(fixture, cookie);
	screen('Requesting permission for:\n   rm -r build\n> 1. Yes, run command\n  4. No, cancel\n  ↑/↓ Navigate · tab Amend');
	expect(await said('確認它')).toMatchObject({ state: 'failed', tell_user: expect.stringContaining('等你到終端機確認') });
	expect((await wake('第二次')).status).toBe(502);
	screen(agyScreen());
	expect(await said('現在確認它')).toMatchObject({ state: 'done' });
	expect((await wake('第三次')).status).toBe(200);
	await hangUp(fixture, cookie, call);
}, 60_000);

test('one that never told its mode gets nothing after a first refusal either, until the user confirms it', async () => {
	await closed([], { mode: 'plan' });
	back({ silent: true });
	expect((await wake('第一次')).status).toBe(502);
	const again = await wake('第二次');
	expect(again.status).toBe(502);
	expect(again.reason).toContain('確認權限模式');
	expect(typed()).toEqual([]);
	expect(await confirm()).toEqual({ status: 200, reason: null });
	expect((await wake('第三次')).status).toBe(200);
	expect(typed()).toEqual(['第三次']);
}, 40_000);

test('one that told a wider state only after the first refusal gets nothing', async () => {
	await closed([], { mode: 'plan' });
	back({ silent: true });
	await wake('第一次');
	guardAgy(home, false);
	const pid = Number(readdirSync(join(fixture.dir, 'processes'))[0]);
	agySaid(fixture.dir, session, { pid, mode: 'auto', skip: true });
	expect((await wake('第二次')).status).toBe(502);
	expect(typed()).toEqual([]);
}, 40_000);

test('a wrong one that could not be closed gets nothing', async () => {
	await closed([], { mode: 'plan' });
	fixture.setHcom({ agents: [], agyClient: { mode: 'auto' }, kill: { exit: 1 }, killExit: 1, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: pane } } });
	expect((await wake('第一次')).status).toBe(502);
	expect((await wake('第二次')).status).toBe(502);
	expect(typed()).toEqual([]);
}, 60_000);

test('a wrong one that was closed does not become what the conversation was left in', async () => {
	await closed([], { mode: 'plan' });
	back({ mode: 'auto' });
	expect((await wake('第一次')).status).toBe(502);
	expect(calls('kill')).toHaveLength(1);
	back();
	expect(await wake('第二次')).toEqual({ status: 200, reason: null });
	expect(given().at(-1)).toEqual(['--mode', 'plan']);
	expect(typed()).toEqual(['第二次']);
}, 40_000);

test("a word from before the client began, under the same PID, is not the client's", async () => {
	await unseen([], { mode: 'plan' });
	const pid = await late([], { silent: true });
	agySaid(fixture.dir, session, { pid, mode: 'plan' }, Date.now() - 86_400_000);
	expect((await wake('第二次')).status).toBe(502);
	expect(typed()).toEqual([]);
}, 40_000);

test('one that stops at a dialog, as for a folder no longer trusted, is given nothing to answer it with', async () => {
	await unseen([], { mode: 'plan' });
	await late(['--mode', 'plan'], {}, 'blocked');
	const held = await wake('第二次');
	expect(held.status).toBe(502);
	expect(held.reason).toContain('停在需要你回答的畫面');
	expect(typed()).toEqual([]);
	const file = join(fixture.dir, 'herdr.json');
	writeFileSync(file, readFileSync(file, 'utf8').replace('"blocked"', '"idle"'));
	expect((await wake('第三次')).status).toBe(200);
	expect(typed()).toEqual(['第三次']);
}, 40_000);

test('nothing is confirmed while no client runs', async () => {
	await unseen([], { mode: 'plan' });
	expect((await confirm()).status).toBe(409);
	await late([]);
	expect((await wake('第二次')).status).toBe(502);
	expect(typed()).toEqual([]);
}, 40_000);

test("the other board's unchecked resume holds a message here too, and its check lets it go", async () => {
	await closed([], { mode: 'plan' });
	mkdirSync(peerDir, { recursive: true });
	const line = (fields: object) => appendFileSync(join(peerDir, 'sent-log.jsonl'), JSON.stringify({ time: new Date().toISOString(), id: `peer-${session}`, sessionId: session, ...fields }) + '\n');
	line({ kind: 'agy-plan', mode: 'plan', skip: false, sandbox: false, settings: false });
	await late([]);
	expect((await post('/api/messages', { controllerId: session, text: '一' })).status).toBe(502);
	expect(typed()).toEqual([]);
	line({ kind: 'agy-plan-end', by: 'checked' });
	expect((await post('/api/messages', { controllerId: session, text: '二' })).status).toBe(200);
	expect(typed()).toEqual(['二']);
}, 40_000);

test('an agy the board never resumed gets its messages whatever its mode', async () => {
	await closed([], { mode: 'plan' });
	await late([SKIP]);
	expect((await post('/api/messages', { controllerId: session, text: '一' })).status).toBe(200);
	expect(typed()).toEqual(['一']);
}, 20_000);

for (const [limit, args] of [['sandbox', ['--sandbox']], ['settings', ['--settings', '{"a":1}']]] as ['sandbox' | 'settings', string[]][]) {
	test(`a ${limit} given in a terminal, which hcom would not repeat, is not dropped: refused, unlike one hcom has`, async () => {
		await closed([], { mode: 'plan', [limit]: true });
		const refused = await wake();
		expect(refused.status).toBe(409);
		expect(refused.reason).toContain(`--${limit}`);
		expect(calls('r')).toEqual([]);

		await closed([...args, '--mode', 'plan'], { mode: 'plan', [limit]: true });
		expect(await wake()).toEqual({ status: 200, reason: null });
	}, 20_000);
}

async function closedOrdinaryAgy() {
	await closed([], null);
	fixture.list([]);
	rmSync(fixture.reportsDir, { recursive: true, force: true });
	mkdirSync(fixture.reportsDir);
	return (await seeAgyThenGone()).map((agent) => agent.id);
}

/** Listed as closed once the board has seen it in Herdr and it has gone. */
async function seeAgyThenGone() {
	const old = { pane_id: 'wA:p1', tab_id: 'wA:t1', workspace_id: 'wA', cwd: homeProject };
	const herdr = { workspaces: [{ workspace_id: 'wA', number: 1, label: 'proj' }], tabs: [{ tab_id: 'wA:t1', workspace_id: 'wA', label: '分頁' }], panes: [old] };
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdr, agents: [{ ...old, agent: 'agy', agent_status: 'idle', agent_session: { kind: 'id', value: session } }] }));
	await fixture.refresh(cookie);
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ ...herdr, agents: [], panes: [], tabs: [] }));
	return (await fixture.refresh(cookie)).closed.agents;
}

test('the same check holds for 接回 of a closed agent', async () => {
	expect(await closedOrdinaryAgy()).toEqual([session]);
	const resume = async () => {
		const response = await fixture.fetch('/api/agents/closed/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, text: '/lat 繼續\n- 第一點', model: 'gemini-4-hydrogen', effort: 'low' }), cookie });
		return { status: response.status, reason: (await response.json()).reason as string | null };
	};
	expect((await resume()).reason).toContain('讀不到這段對話最後的權限模式');
	expect(calls('r')).toEqual([]);
	agySaid(fixture.dir, session, { mode: 'accept-edits' });
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	expect((await resume()).status).toBe(200);
	expect(given()).toEqual([['--mode', 'accept-edits', '--model', 'gemini-4-hydrogen', '--effort', 'low']]);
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

const agyScreen = (input = '') => ['─'.repeat(45), `> ${input}`, '─'.repeat(45), 'Gemini Helium L · /tmp · 5h 100% · 7d 26%'].join('\n');
const agyBackgroundScreen = () => agyScreen().replace('\nGemini', `\n> ● [15:07:18] bun run dev running\n${'─'.repeat(45)}\nGemini`);
const grey = (text: string) => `\x1b[38;5;8m${text}\x1b[0m`;

function agyInputScreens(target: string, input: string, styled: string) {
	return { screens: { [target]: [agyScreen(input)] }, recent: { [target]: agyScreen(styled) } };
}

function herdrChanges(fields: object) {
	const file = join(fixture.dir, 'herdr.json');
	writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...fields }));
}

async function linkAction(action: 'pause' | 'unpause' | 'relink') {
	const response = await fixture.fetch(`/api/agents/${action}`, {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session }), cookie
	});
	return response.json();
}

test('pausing agy with an unsent terminal draft leaves its link and input alone', async () => {
	held = await lateAgy(fixture, { session, pane, name: 'lead', args: [] });
	herdrChanges({ screens: { [pane]: [agyScreen('keep this draft')] } });
	const result = await linkAction('pause');
	expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('還沒送出的文字') });
	expect(calls('stop')).toEqual([]);
	expect(listed()).toHaveLength(1);
});

const prompts = () => jsonLines(join(fixture.dir, 'herdr-calls.jsonl')).filter((args) => args[0] === 'agent' && args[1] === 'prompt');
const pauseFile = () => join(fixture.dir, 'hcom-paused', `${session}.json`);

async function pausable(status = 'idle', says: object = {}, cwd = homeProject, args: string[] = []) {
	held = await lateAgy(fixture, { session, pane, name: 'lead', args: ['--mode', 'plan', ...args], status, cwd, says: { staysUnlinked: true, ...says } });
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	return held;
}

test('pausing agy with an empty composer above a background command stops its link', async () => {
	await pausable();
	herdrChanges({ screens: { [pane]: [agyBackgroundScreen()] } });
	const result = await linkAction('pause');
	expect(result).toMatchObject({ ok: true, reason: null });
	expect(calls('stop')).toEqual([['stop', 'lead']]);
	expect(existsSync(pauseFile())).toBe(true);
});

test('a paused agy stays visible without its HCOM record and accepts a new name in the moved pane', async () => {
	const old = await pausable();
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	expect(existsSync(pauseFile())).toBe(true);
	const moved = 'wB:p-moved';
	const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	const movedPlace = { pane_id: moved, tab_id: 'wB:t1', workspace_id: 'wB', cwd: '/' };
	const back = { name: 'newname', session_id: session, status: 'listening', tool: 'antigravity', launch_context: { pane_id: pane } };
	herdrChanges({
		agents: [{ ...movedPlace, agent: 'agy', agent_status: 'idle' }],
		panes: [movedPlace],
		tabs: [{ tab_id: 'wB:t1', workspace_id: 'wB', label: 'moved' }],
		workspaces: [{ workspace_id: 'wB', number: 2, label: 'moved' }],
		processes: { [moved]: { ...herdr.processes[pane], pane_id: moved } },
		screens: { [moved]: [agyScreen()] },
		reconnect: { [moved]: back }
	});
	expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)).toMatchObject({ hcom: 'paused', herdr: { pane: moved } });
	expect(await linkAction('unpause')).toMatchObject({ ok: true });
	expect(prompts()).toEqual([['agent', 'prompt', moved, 'Run this shell command exactly and do nothing else: hcom start --as lead']]);
	expect(jsonLines(join(fixture.dir, 'agy-model-input.jsonl'))).toContainEqual([moved, '/plan Run this shell command exactly and do nothing else: hcom start --as lead']);
	expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)).toMatchObject({ hcom: 'linked', hcomName: 'newname' });
	expect(old.exitCode).toBeNull();
	expect(existsSync(pauseFile())).toBe(false);
});

test('a reconnect waiting for permission is typed once, and its late registration ends the pause', async () => {
	await pausable();
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	herdrChanges({ agyReconnectPermission: [pane] });
	const results = await Promise.all([linkAction('unpause'), linkAction('unpause')]);
	expect(results.every((result) => result.ok === false && result.reason.includes('結果不明'))).toBe(true);
	expect(results[0].reason).toContain('詢問權限');
	expect(prompts()).toEqual([['agent', 'prompt', pane, 'Run this shell command exactly and do nothing else: hcom start --as lead']]);
	expect(await linkAction('relink')).toMatchObject({ ok: false, reason: expect.stringContaining('結果不明') });
	writeFileSync(join(fixture.dir, 'hcom-added.json'), JSON.stringify([{ name: 'late', session_id: session, status: 'listening', tool: 'antigravity' }]));
	expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)).toMatchObject({ hcom: 'linked', hcomName: 'late' });
	expect(existsSync(pauseFile())).toBe(false);
});

test('1126 restart protects a draft, then exits over a suggestion with a fresh agy still open', async () => {
	const old = await pausable('idle', { exitDelayMs: 1_200 });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing conversation' }) + '\n');
	herdrChanges({ screens: { [pane]: [agyScreen('keep the terminal draft')] }, exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
	expect(await linkAction('relink')).toMatchObject({ ok: false, reason: expect.stringContaining('還沒送出的文字') });
	expect(calls('r')).toEqual([]);
	const suggestion = 'Show me the next step.';
	herdrChanges(agyInputScreens(pane, suggestion, grey(suggestion)));
	fixture.setHcom({ agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } } });
	const fresh = standaloneAgy([SKIP]);
	try {
		const restart = linkAction('relink');
		await until(() => prompts().some((args) => args[3] === '/exit'), 5_000, 'exit requested');
		expect(old.exitCode).toBeNull();
		expect(calls('r')).toEqual([]);
		expect(await restart).toMatchObject({ ok: true });
		expect(old.exitCode).toBe(0);
		expect(given()).toEqual([['--mode', 'plan']]);
		expect(calls('r')[0]).not.toContain('--hcom-prompt');
		expect(calls('r')[0].slice(calls('r')[0].indexOf('--dir'), calls('r')[0].indexOf('--go'))).toEqual(['--dir', homeProject]);
		expect(typed()).toEqual([]);
		expect(existsSync(pauseFile())).toBe(false);
		expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)?.hcom).toBe('linked');
		expect(fresh.exitCode).toBeNull();
	} finally {
		fresh.kill();
	}
});

test('busy or unidentifiable agy is refused before stopping HCOM', async () => {
	await pausable('working');
	expect(await linkAction('pause')).toMatchObject({ ok: false, reason: expect.stringContaining('正在工作') });
	herdrChanges({ processes: {} });
	expect(await linkAction('pause')).toMatchObject({ ok: false, reason: expect.any(String) });
	expect(calls('stop')).toEqual([]);
});

test('a peer restart and an unguarded bypass both refuse an agy restart before /exit', async () => {
	held = await lateAgy(fixture, { session, pane, name: 'lead', args: ['--mode', 'plan', SKIP], cwd: homeProject, says: { staysUnlinked: true } });
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing conversation' }) + '\n');
	const peer = join(peerDir, 'sent-log.jsonl');
	const mark = { id: randomUUID(), kind: 'restart-mark', sessionId: session, op: 'restart', time: new Date().toISOString() };
	appendFileSync(peer, JSON.stringify(mark) + '\n');
	expect(await linkAction('relink')).toMatchObject({ ok: false, reason: expect.stringContaining('另一個看板') });
	appendFileSync(peer, JSON.stringify({ ...mark, done: true }) + '\n');
	guardAgy(home, false);
	expect(await linkAction('relink')).toMatchObject({ ok: false, reason: AGY_UNGUARDED_RESUME_REASON });
	expect(calls('r')).toEqual([]);
	expect(existsSync(pauseFile())).toBe(true);
});

test('a restart that may still start blocks a later wake from launching the same conversation again', async () => {
	const old = await pausable();
	const lead = fixture.bound('proj', 'lead', { client: 'agy', session_id: session, session_status: 'inactive', herdr_pane: pane });
	fixture.list([lead]);
	fixture.report(session, { tag: 'DONE', summary: '做完', hcom_name: 'lead', client: 'agy', workspace: lead.workspace });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing conversation' }) + '\n');
	herdrChanges({ exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
	fixture.setHcom({ agents: [], exit: 2 });
	expect(await linkAction('relink')).toMatchObject({ ok: false, reason: expect.stringContaining('重新啟動結果不明') });
	expect((await wake()).status).toBe(409);
	expect(calls('r')).toHaveLength(1);
	expect(typed()).toEqual([]);
});

test('review C: an uncertain stop that resolves permits another pause after same-name reconnect', async () => {
	await pausable();
	fixture.setHcom({ agents: [], stop: { breaksList: { exit: 1 } } });
	expect(await linkAction('pause')).toMatchObject({ ok: false, reason: expect.stringContaining('結果不明') });
	await fixture.stop();
	const peer = await startFixture({ env: {
		LAT_BOARD_PEER_STATE_DIR: join(fixture.dir, 'board-state'),
		LAT_HCOM_PAUSED_DIR: join(fixture.dir, 'hcom-paused'),
		LAT_BOARD_PROCESSES_DIR: join(fixture.dir, 'processes'),
		LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), fixture.dir]),
		LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), fixture.dir]),
		LAT_BOARD_UNPAUSE_WAIT_SECONDS: '2'
	} });
	try {
		const peerCookie = await peer.login();
		fixture.setHcom({ agents: [] });
		expect((await peer.refresh(peerCookie)).agents.find((agent) => agent.id === session)?.hcom).toBe('paused');
		herdrChanges({ reconnect: { [pane]: { name: 'lead', session_id: session, status: 'listening', tool: 'antigravity', launch_context: { pane_id: pane } } } });
		for (const action of ['unpause', 'pause']) {
			const response = await peer.fetch(`/api/agents/${action}`, {
				method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session }), cookie: peerCookie
			});
			expect(await response.json()).toMatchObject({ ok: true });
		}
		expect(calls('stop')).toHaveLength(2);
	} finally {
		await peer.cleanup();
		await fixture.start();
	}
}, 25_000);

test('review B: a draft entered while resume reads HCOM is never submitted', async () => {
	await pausable();
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	fixture.setHcom({ agents: [], listDelayMs: 450 });
	const reads = () => jsonLines(join(fixture.dir, 'herdr-list-calls.jsonl')).filter((args) => args[0] === 'pane' && args[1] === 'read').length;
	const count = reads();
	const action = linkAction('unpause');
	await until(() => reads() > count, 6_000, 'input read');
	await Bun.sleep(200);
	herdrChanges({ screens: { [pane]: [agyScreen('new draft')] } });
	expect(await action).toMatchObject({ ok: false, reason: expect.stringContaining('還沒送出的文字') });
	expect(existsSync(join(fixture.dir, 'herdr-calls.jsonl')) ? prompts() : []).toHaveLength(0);
});

for (const outside of [false, true]) {
	test(`review ${outside ? 'E: outside HOME' : 'D: conflicting inactive HCOM entries'} is refused before exit`, async () => {
		const old = await pausable('idle', {}, outside ? fixture.dir : homeProject);
		expect(await linkAction('pause')).toMatchObject({ ok: true });
		mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
		writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
		herdrChanges({ exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
		if (!outside) fixture.setHcom({ agents: ['lead', 'other'].map((name) => ({ name, session_id: session, status: 'inactive', tool: 'antigravity', launch_context: { pane_id: pane } })) });
		expect(await linkAction('relink')).toMatchObject({ ok: false, reason: expect.any(String) });
		expect(old.exitCode).toBeNull();
		expect(calls('r')).toEqual([]);
	});
}

test('review A: losing the host guard during the last HCOM check does not start a bypassing agy', async () => {
	held = await lateAgy(fixture, { session, pane, name: 'lead', args: ['--mode', 'plan', SKIP], cwd: homeProject, says: { staysUnlinked: true } });
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	herdrChanges({ exitOnPrompt: { [pane]: { ends: held.pid, foreground: [] } } });
	fixture.setHcom({ agents: [], removeGuardBeforeResume: true, exit: 2 });
	expect(await linkAction('relink')).toMatchObject({ ok: false });
	expect(readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8')).toBe('{}');
	expect(calls('r')).toHaveLength(0);
});

test.each([['without a pause', false], ['after pausing', true]] as const)('review D recovery: a failed native restart %s still offers 接回', async (_state, paused) => {
	const old = await pausable();
	if (paused) expect(await linkAction('pause')).toMatchObject({ ok: true });
	writeFileSync(join(fixture.dir, 'hcom-added.json'), '[]');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	herdrChanges({ exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
	fixture.setHcom({ agents: [], exit: 1, stderr: 'test launch refused' });
	expect(await linkAction('relink')).toMatchObject({ ok: false, reason: expect.stringContaining('等「已關閉」顯示這段對話再按「接回」') });
	await untilTold(async () => (await fixture.refresh(cookie)).closed.agents.some((agent) => agent.id === session), 7_000, 'closed agy');
	expect(existsSync(pauseFile())).toBe(false);
	expect(jsonLines(join(fixture.dir, 'board-state', 'sent-log.jsonl'))).toContainEqual(expect.objectContaining({ kind: 'agy-exit', sessionId: session }));
	fixture.setHcom({ agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } } });
	const response = await fixture.fetch('/api/agents/closed/resume', {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, text: '' }), cookie
	});
	expect(await response.json()).toMatchObject({ ok: true });
	expect(calls('r')).toHaveLength(2);
	expect(typed()).toEqual([]);
});

test('a paused agy whose restart cannot confirm exit keeps its pause and starts nothing', async () => {
	const old = await pausable();
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	expect(await linkAction('relink')).toMatchObject({ ok: false, reason: expect.stringContaining('關閉結果不明') });
	expect(old.exitCode).toBeNull();
	expect(existsSync(pauseFile())).toBe(true);
	expect(calls('r')).toHaveLength(0);
	expect(jsonLines(join(fixture.dir, 'board-state', 'sent-log.jsonl')).some((line) => line.kind === 'agy-exit' && line.sessionId === session)).toBe(false);
	expect(jsonLines(join(fixture.dir, 'board-state', 'sent-log.jsonl')).some((line) => line.kind === 'agy-exit-request' && line.sessionId === session)).toBe(true);
	expect((await fixture.refresh(cookie)).closed.agents.some((row) => row.id === session)).toBe(false);
	expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)?.hcom).toBe('paused');
}, 30_000);

test('an ended paused agy absent from Herdr can be closed without a stop event or a pane close', async () => {
	fixture.list([]);
	const old = await pausable();
	const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	herdrChanges({ agents: [{ ...herdr.agents[0], cwd: homeProject }] });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	herdrChanges({ agents: [], processes: {} });
	expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)).toMatchObject({
		hcom: 'paused', inHerdr: false, pausedUnconfirmed: true, folder: homeProject
	});
	const close = () => fixture.fetch('/api/agents/close', {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session }), cookie
	});
	const refused = await close();
	expect(refused.status).toBe(409);
	expect(await refused.json()).toMatchObject({ ok: false, reason: expect.stringContaining('無法確認原本的程序已結束') });
	expect(old.exitCode).toBeNull();
	expect(existsSync(pauseFile())).toBe(true);

	old.kill();
	await old.exited;
	const closed = await close();
	expect(await closed.json()).toMatchObject({ ok: true, reason: expect.stringContaining('保留 Herdr 原本的窗格') });
	expect(closed.status).toBe(200);
	expect(existsSync(pauseFile())).toBe(false);
	expect((await fixture.refresh(cookie)).agents.some((agent) => agent.id === session)).toBe(false);
	expect(jsonLines(join(fixture.dir, 'herdr-calls.jsonl')).filter((args) => args[0] === 'pane' && args[1] !== 'list')).toEqual([]);
	expect(calls('kill')).toEqual([]);
}, 30_000);

test.each(['board close', 'terminal close'])('1126 suggestion: a paused agy leaves the pause list after %s', async (how) => {
	const old = await pausable();
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	expect(existsSync(pauseFile())).toBe(true);
	const stop = { action: 'stopped', by: 'pty', reason: 'closed', snapshot: { name: 'lead', session_id: session, tool: 'antigravity', directory: homeProject } };
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	if (how === 'board close') {
		const suggestion = 'Can you give another example?';
		herdrChanges({ ...agyInputScreens(pane, suggestion, grey(suggestion)), endOnClose: { [pane]: old.pid } });
		const reply = await fixture.fetch('/api/agents/close', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session }), cookie });
		expect(await reply.json()).toMatchObject({ ok: true });
	} else {
		old.kill();
		await old.exited;
		herdrChanges({ agents: [], processes: {}, panes: [] });
	}
	appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ data: stop, id: 1, instance: 'lead', ts: new Date().toISOString(), type: 'life' }) + '\n');
	const snapshot = await fixture.refresh(cookie);
	expect(snapshot.agents.find((agent) => agent.id === session)?.hcom).not.toBe('paused');
	expect(existsSync(pauseFile())).toBe(false);
	expect(snapshot.closed.agents.some((agent) => agent.id === session)).toBe(true);
}, 25_000);

test('R2 sole inactive HCOM entry allows a disconnected agy to restart from HOME', async () => {
	const old = await pausable('idle', { exitDelayMs: 1_200 });
	writeFileSync(join(fixture.dir, 'hcom-added.json'), '[]');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	herdrChanges({ exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
	fixture.setHcom({
		agents: [{ name: 'lead', session_id: session, status: 'inactive', tool: 'antigravity', launch_context: { pane_id: pane } }],
		agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } }
	});
	expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)).toMatchObject({ hcom: 'none', status: 'idle' });
	const restarting = linkAction('relink');
	await until(() => prompts().some((args) => args[3] === '/exit'), 5_000, 'exit requested');
	expect(old.exitCode).toBeNull();
	expect(calls('stop')).toHaveLength(0);
	expect(calls('r')).toHaveLength(0);
	expect(await restarting).toMatchObject({ ok: true });
	expect(await old.exited).toBe(0);
	expect(calls('stop')).toHaveLength(1);
	expect(calls('r')).toHaveLength(1);
});

test.each(['live', 'preview'])('R2 both boards hold an overdue restart until the %s board abandons it', async (abandoner) => {
	const old = await pausable();
	writeFileSync(join(fixture.dir, 'hcom-added.json'), '[]');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	const peer = await startFixture({ env: {
		LAT_BOARD_PREVIEW: '1', LAT_BOARD_STATE_DIR: peerDir, LAT_BOARD_PEER_STATE_DIR: join(fixture.dir, 'board-state'),
		LAT_BOARD_LAUNCH_WAIT_SECONDS: '4', HOME: home, LAT_USAGE_DIR: join(fixture.dir, 'usage'),
		LAT_BOARD_HELPER_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-helper.mjs'), fixture.dir]),
		LAT_HCOM_PAUSED_DIR: join(fixture.dir, 'hcom-paused'), LAT_BOARD_PROCESSES_DIR: join(fixture.dir, 'processes'),
		LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), fixture.dir]),
		LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), fixture.dir])
	} });
	const resume = async (board: Fixture, login: string) => (await board.fetch('/api/agents/closed/resume', {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, text: '' }), cookie: login
	})).json();
	try {
		const previewCookie = await peer.login();
		expect((await peer.refresh(previewCookie)).agents.some((agent) => agent.id === session)).toBe(true);
		herdrChanges({ exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
		fixture.setHcom({ agents: [], exit: 2 });
		expect(await linkAction('relink')).toMatchObject({ ok: false, reason: expect.stringContaining('重新啟動結果不明') });
		await untilTold(async () => (await peer.refresh(previewCookie)).closed.agents.some((agent) => agent.id === session), 7_000, 'preview closed card');
		fixture.setHcom({ agents: [], exit: 1, stderr: 'a second launch was dispatched' });
		const local = await resume(fixture, cookie);
		const remote = await resume(peer, previewCookie);
		expect(calls('r')).toHaveLength(1);
		expect(local.ok).toBe(false);
		expect(typeof local.abandon).toBe('string');
		expect(remote.ok).toBe(false);
		expect(remote.abandon).toBe(local.abandon);
		const abandonBoard = abandoner === 'preview' ? peer : fixture;
		const abandonCookie = abandoner === 'preview' ? previewCookie : cookie;
		const retryBoard = abandoner === 'preview' ? fixture : peer;
		const retryCookie = abandoner === 'preview' ? cookie : previewCookie;
		const abandoned = await abandonBoard.fetch('/api/wake/abandon', {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId: session, wakeId: remote.abandon }), cookie: abandonCookie
		});
		expect(await abandoned.json()).toMatchObject({ ok: true });
		fixture.setHcom({ agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } } });
		expect(await resume(retryBoard, retryCookie)).toMatchObject({ ok: true });
		expect(calls('r')).toHaveLength(2);
	} finally {
		await peer.cleanup();
	}
}, 40_000);

test.each([['vanished', false], ['reused', true]] as const)('R3 inactive agy restart: %s old pane', async (_state, oldPanePresent) => {
	const old = await pausable('idle', { exitDelayMs: 500 });
	const oldPane = 'wOld:p-gone';
	writeFileSync(join(fixture.dir, 'hcom-added.json'), '[]');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	if (oldPanePresent) herdrChanges({ panes: [...herdr.panes, { pane_id: oldPane, workspace_id: 'wOld', tab_id: 'wOld:t1' }] });
	herdrChanges({ exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
	fixture.setHcom({
		agents: [{ name: 'lead', session_id: session, status: 'inactive', tool: 'antigravity', launch_context: { pane_id: oldPane } }],
		agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } }
	});
	expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)).toMatchObject({ hcom: 'none', status: 'idle' });
	expect(await linkAction('relink')).toMatchObject({ ok: !oldPanePresent });
	expect(calls('stop')).toHaveLength(oldPanePresent ? 0 : 1);
	expect(calls('r')).toHaveLength(oldPanePresent ? 0 : 1);
	if (oldPanePresent) expect(old.exitCode).toBeNull();
});

test('R3 an unreadable peer log refuses agy wake and closed resume with retry guidance', async () => {
	await closed([], { mode: 'plan' });
	const log = join(peerDir, 'sent-log.jsonl');
	rmSync(log, { force: true });
	mkdirSync(log);
	try {
		const result = await wake();
		expect(result.status).toBe(409);
		expect(result.reason).toContain('讀不到');
		expect(result.reason).toContain('再試');
		const closedReply = await fixture.fetch('/api/agents/closed/resume', {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, text: '' }), cookie
		});
		expect(closedReply.status).toBe(409);
		expect((await closedReply.json()).reason).toContain('讀不到');
		expect(calls('r')).toHaveLength(0);
	} finally {
		rmSync(log, { recursive: true, force: true });
	}
});

test.each(['clear', 'peer restart', 'overdue peer resume', 'unknown process'])('an ended paused agy with its shell open: %s', async (state) => {
	const old = await pausable();
	const lead = fixture.bound('proj', 'lead', { client: 'agy', session_id: session, session_status: 'inactive', herdr_pane: pane, workspace: homeProject });
	fixture.list([lead]);
	fixture.report(session, { tag: 'DONE', summary: 'existing', hcom_name: 'lead', client: 'agy', workspace: homeProject });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	old.kill();
	await old.exited;
	herdrChanges({ agents: [], processes: {} });
	const at = new Date(Date.now() - (state === 'overdue peer resume' ? 60_000 : 0)).toISOString();
	const peerLog = join(peerDir, 'sent-log.jsonl');
	if (state === 'peer restart') appendFileSync(peerLog, JSON.stringify({ kind: 'restart-mark', id: randomUUID(), time: at, sessionId: session, op: 'restart' }) + '\n');
	if (state === 'overdue peer resume') appendFileSync(peerLog, JSON.stringify({
		kind: 'agy-plan', id: randomUUID(), time: at, sessionId: session, mode: 'plan', skip: false, sandbox: false, settings: false
	}) + '\n');
	if (state === 'unknown process') {
		const bin = join(fixture.dir, 'bin');
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, 'agy'), 'setInterval(() => {}, 1000);');
		held = Bun.spawn([NODE, join(bin, 'agy')], { stdout: 'ignore', stderr: 'ignore' });
		symlinkSync(`/proc/${held.pid}`, join(fixture.dir, 'processes', String(held.pid)));
	}
	await fixture.refresh(cookie);
	const send = async (action: string) => {
		const response = await fixture.fetch('/api/agents/' + action, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session }), cookie });
		return { status: response.status, body: await response.json() };
	};
	if (state === 'clear') {
		for (const action of ['unpause', 'relink']) {
			const result = await send(action);
			expect(result.status).toBe(409);
			expect(result.body.reason).toContain('agy 已結束');
			expect(result.body.reason).toContain('「關閉」');
		}
	}
	const result = await send('close');
	const herdrLog = join(fixture.dir, 'herdr-calls.jsonl');
	expect(existsSync(herdrLog) ? jsonLines(herdrLog).filter((args) => args[1] === 'prompt' || args[1] === 'close') : []).toEqual([]);
	expect(calls('r')).toHaveLength(0);
	if (state === 'clear') {
		expect(result.status).toBe(200);
		expect(result.body.ok).toBe(true);
		expect(result.body.reason).toContain('保留 Herdr 原本的窗格');
		expect(existsSync(pauseFile())).toBe(false);
		expect((await fixture.refresh(cookie)).closed.agents.some((agent) => agent.id === session)).toBe(true);
		fixture.setHcom({ agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } } });
		expect((await send('closed/resume')).body.ok).toBe(true);
		expect(calls('r')).toHaveLength(1);
	} else {
		expect(result.body.ok).toBe(false);
		expect(result.body.reason).toContain(state === 'unknown process' ? 'Herdr' : '進行');
		expect(existsSync(pauseFile())).toBe(true);
		expect((await fixture.refresh(cookie)).closed.agents.some((agent) => agent.id === session)).toBe(false);
	}
}, 25000);

for (const unknown of [false, true]) {
	test.each(['live', 'preview'])('R7 close during a restart from %s preserves the binding (unknown = ' + unknown + ')', async (starter) => {
		const old = await pausable();
		const lead = fixture.bound('proj', 'lead', { client: 'agy', session_id: session, session_status: 'inactive', herdr_pane: pane, workspace: homeProject });
		fixture.list([lead]);
		fixture.report(session, { tag: 'DONE', summary: 'existing', hcom_name: 'lead', client: 'agy', workspace: homeProject });
		expect(await linkAction('pause')).toMatchObject({ ok: true });
		mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
		writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
		herdrChanges({ exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
		const peer = await startFixture({ env: {
			LAT_BOARD_PREVIEW: '1', LAT_BOARD_STATE_DIR: peerDir, LAT_BOARD_PEER_STATE_DIR: join(fixture.dir, 'board-state'),
			LAT_BOARD_LAUNCH_WAIT_SECONDS: '8', HOME: home, LAT_USAGE_DIR: join(fixture.dir, 'usage'),
			LAT_BOARD_CLOCK_FILE: join(fixture.dir, 'clock'),
			LAT_REPORTS_DIR: fixture.reportsDir, LAT_BOARD_HELPER_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-helper.mjs'), fixture.dir]),
			LAT_HCOM_PAUSED_DIR: join(fixture.dir, 'hcom-paused'), LAT_BOARD_PROCESSES_DIR: join(fixture.dir, 'processes'),
			LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), fixture.dir]),
			LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), fixture.dir])
		} });
		try {
			const peerCookie = await peer.login();
			await peer.refresh(peerCookie);
			const send = async (to: Fixture, login: string, action: string) => (await to.fetch('/api/agents/' + action, {
				method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session }), cookie: login
			})).json();
			const live = [fixture, cookie] as const;
			const preview = [peer, peerCookie] as const;
			const source = starter === 'live' ? live : preview;
			const other = starter === 'live' ? preview : live;
			const resumeBarrier = { ready: join(fixture.dir, session + '.ready'), release: join(fixture.dir, session + '.release') };
			fixture.setHcom(unknown ? { agents: [], exit: 2 } : {
				agents: [], resumeBarrier, agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } }
			});
			const restart = send(...source, 'relink');
			try {
				await until(() => calls('r').length === 1, 12_000, 'resume dispatched');
				if (!unknown) await until(() => existsSync(resumeBarrier.ready), 3_000, 'resume waits at the launch barrier');
				expect(existsSync(pauseFile())).toBe(false);
				if (unknown) {
					expect(await restart).toMatchObject({ ok: false, reason: expect.stringContaining('重新啟動結果不明') });
					expect(await send(...source, 'close')).toMatchObject({ ok: false });
				}
				expect(await send(...other, 'close')).toMatchObject({ ok: false });
			} finally {
				writeFileSync(resumeBarrier.release, '');
				const result = await restart;
				if (!unknown) expect(result).toMatchObject({ ok: true });
			}
			expect(fixture.listed().some((entry) => entry.session_id === session)).toBe(true);
			expect(calls('r')).toHaveLength(1);
		} finally {
			await peer.cleanup();
		}
	}, 45_000);
}

test.each(['ended', 'ended without stop event', 'unlisted live process', 'unknown process'])('R7 ordinary paused agy list: %s', async (state) => {
	const old = await pausable();
	const place = { pane_id: pane, tab_id: `${pane}-t`, workspace_id: 'wA', cwd: homeProject };
	herdrChanges({ agents: [{ ...place, agent: 'agy', agent_status: 'idle' }], panes: [place] });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	if (state !== 'unlisted live process') {
		old.kill();
		await old.exited;
	}
	herdrChanges({ agents: [], processes: {} });
	if (state === 'unknown process') {
		const bin = join(fixture.dir, 'bin');
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, 'agy'), 'setInterval(() => {}, 1000);');
		held = Bun.spawn([NODE, join(bin, 'agy')], { stdout: 'ignore', stderr: 'ignore' });
		symlinkSync(`/proc/${held.pid}`, join(fixture.dir, 'processes', String(held.pid)));
	}
	const stop = { action: 'stopped', by: 'pty', reason: 'closed', snapshot: { name: 'lead', session_id: session, tool: 'antigravity', directory: homeProject } };
	if (state !== 'ended without stop event') appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ data: stop, id: 1, instance: 'lead', ts: new Date().toISOString(), type: 'life' }) + '\n');
	const snapshot = await fixture.refresh(cookie);
	const listed = snapshot.agents.find((agent) => agent.id === session);
	const closed = snapshot.closed.agents.find((agent) => agent.id === session);
	expect(Number(!!listed) + Number(!!closed)).toBe(1);
	expect(existsSync(pauseFile())).toBe(true);
	if (state === 'unlisted live process' || state === 'unknown process') {
		expect(listed?.hcom).toBe('paused');
		expect(closed).toBeUndefined();
		return;
	}
	expect(closed?.controller).toBe(false);
	fixture.setHcom({ agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } } });
	const reply = await fixture.fetch('/api/agents/closed/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session }), cookie });
	expect(await reply.json()).toMatchObject({ ok: true });
	expect(existsSync(pauseFile())).toBe(false);
	expect(calls('r')).toHaveLength(1);
}, 20_000);

test.each([
	['restart', 'ordinary', false], ['restart', 'controller', false], ['restart', 'ordinary', true],
	['closed/resume', 'ordinary', true], ['wake', 'controller', true]
] as const)('R8 direct Close after a board stops during %s (%s, peer=%p)', async (launch, role, fromPeer) => {
	const old = await pausable();
	fixture.list([]);
	if (role === 'controller') {
		const lead = fixture.bound('proj', 'lead', { client: 'agy', session_id: session, session_status: 'inactive', herdr_pane: pane, workspace: homeProject });
		fixture.list([lead]);
		fixture.report(session, { tag: 'DONE', summary: 'existing', hcom_name: 'lead', client: 'agy', workspace: homeProject });
	}
	if (launch === 'restart') expect(await linkAction('pause')).toMatchObject({ ok: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	if (launch === 'restart') {
		herdrChanges({ exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
	} else {
		await fixture.refresh(cookie);
		old.kill();
		await old.exited;
		writeFileSync(join(fixture.dir, 'hcom-added.json'), '[]');
		herdrChanges({ agents: [], processes: {}, panes: [] });
		const stop = { action: 'stopped', by: 'pty', reason: 'closed', snapshot: { name: 'lead', session_id: session, tool: 'antigravity', directory: homeProject } };
		appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ data: stop, id: 1, instance: 'lead', ts: new Date().toISOString(), type: 'life' }) + '\n');
	}
	const backPane = 'wA:p-back';
	const barrier = { ready: join(fixture.dir, session + '.ready'), release: join(fixture.dir, session + '.release') };
	fixture.setHcom({ agents: [], resumeBarrier: barrier, agyClient: { staysUnlinked: true },
		resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: backPane } } });
	const dispatch = (launch === 'restart' ? linkAction('relink') :
		launch === 'wake' ? r8Request(fixture, cookie, '/api/wake', { controllerId: session, text: 'interrupted before sending' }) :
		r8Request(fixture, cookie, '/api/agents/closed/resume', { session, text: '' })).catch(() => null);
	const readPlan = () => JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	let resumedPid: number | undefined;
	let peer: Fixture | undefined;
	try {
		await until(() => existsSync(barrier.ready), 15_000, 'hcom r dispatched after old process exited');
		await fixture.stop();
		writeFileSync(barrier.release, '');
		await dispatch;
		await until(() => readPlan().processes?.[backPane]?.foreground_processes?.length, 5_000, 'resumed fixture agy');
		resumedPid = readPlan().processes[backPane].foreground_processes[0].pid;
		const panes = readPlan().panes;
		const backPlace = panes.find((entry: { pane_id: string }) => entry.pane_id === backPane);
		herdrChanges({ panes: [...panes, { ...backPlace, pane_id: 'wA:p-spare' }], screens: { [backPane]: [agyScreen()] }, endOnClose: { [backPane]: resumedPid } });
		await fixture.start({ anyPort: true });
		cookie = await fixture.login();
		if (fromPeer) peer = await r8Preview();
		const board = peer ?? fixture;
		const login = peer ? await peer.login() : cookie;
		const snapshot = await board.refresh(login);
		expect(snapshot.agents.find((agent) => agent.id === session)?.hcom).toBe('linked');
		expect(snapshot.closed.agents.some((agent) => agent.id === session)).toBe(false);
		expect(await r8Request(board, login, '/api/agents/close', { session })).toMatchObject({ ok: true });
		expect(calls('r')).toHaveLength(1);
		if (launch === 'wake') expect(typed()).toEqual([]);
		expect(fixture.listed().some((entry) => entry.session_id === session)).toBe(false);
	} finally {
		writeFileSync(barrier.release, '');
		if (resumedPid && existsSync(join(fixture.dir, 'processes', String(resumedPid)))) {
			try { process.kill(resumedPid, 'SIGTERM'); } catch {}
		}
		await peer?.cleanup();
	}
}, 55_000);

for (const controller of [false, true]) {
	for (const paused of [false, true]) {
		test.each(['alive', 'gone', 'unknown'] as const)(`R8 snapshot placement (controller=${controller}, pause=${paused}): %s`, async (native) => {
			fixture.list([]);
			const old = await pausable();
			const place = { pane_id: pane, tab_id: `${pane}-t`, workspace_id: 'wA', cwd: homeProject };
			herdrChanges({ agents: [{ ...place, agent: 'agy', agent_status: 'idle' }], panes: [place] });
			if (controller) {
				const lead = fixture.bound('proj', 'lead', { client: 'agy', session_id: session, session_status: 'inactive', herdr_pane: pane, workspace: homeProject });
				fixture.list([lead]);
				fixture.report(session, { tag: 'DONE', summary: 'existing', hcom_name: 'lead', client: 'agy', workspace: homeProject });
			}
			mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
			writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
			await fixture.refresh(cookie);
			if (paused) expect(await linkAction('pause')).toMatchObject({ ok: true });
			if (native !== 'alive') {
				old.kill();
				await old.exited;
				writeFileSync(join(fixture.dir, 'hcom-added.json'), '[]');
				herdrChanges({ agents: native === 'unknown' && !paused ? [{ ...place, agent: 'agy', agent_status: 'idle', agent_session: { value: session } }] : [], processes: {} });
				if (native === 'unknown') {
					const bin = join(fixture.dir, 'bin');
					mkdirSync(bin, { recursive: true });
					writeFileSync(join(bin, 'agy'), 'setInterval(() => {}, 1000);');
					held = Bun.spawn([NODE, join(bin, 'agy')], { stdout: 'ignore', stderr: 'ignore' });
					symlinkSync(`/proc/${held.pid}`, join(fixture.dir, 'processes', String(held.pid)));
				} else {
					const stop = { action: 'stopped', by: 'pty', reason: 'closed', snapshot: { name: 'lead', session_id: session, tool: 'antigravity', directory: homeProject } };
					appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ data: stop, id: 1, instance: 'lead', ts: new Date().toISOString(), type: 'life' }) + '\n');
				}
			}
			for (const attempt of ['none', 'here', 'peer'] as const) {
				const path = join(attempt === 'peer' ? peerDir : join(fixture.dir, 'board-state'), 'sent-log.jsonl');
				const mark = { kind: 'restart-mark', id: randomUUID(), sessionId: session, op: 'restart', time: new Date().toISOString() };
				if (attempt !== 'none') appendFileSync(path, JSON.stringify(mark) + '\n');
				try {
					const snapshot = await fixture.refresh(cookie);
					const agent = snapshot.agents.find((row) => row.id === session && !row.controller);
					const closed = snapshot.closed.agents.find((row) => row.id === session);
					const bound = [...snapshot.controllers, ...snapshot.offRoster].find((row) => row.id === session);
					const expected = native === 'gone' && (!paused || (!controller && attempt === 'none')) ? 'closed' :
						controller ? 'controller' : paused ? 'paused' : 'agent';
					// A closed controller can still appear on the roster, but its recovery is the closed card.
					const placements = [agent && (agent.hcom === 'paused' ? 'paused' : 'agent'), closed && 'closed', bound && !closed && 'controller'].filter(Boolean);
					expect({ attempt, placements }).toEqual({ attempt, placements: [expected] });
					if (expected === 'closed' && paused) expect(closed?.endedWhilePaused).toBe(true);
					if (expected === 'paused' && native !== 'alive') expect(agent?.pausedUnconfirmed).toBe(true);
				} finally {
					if (attempt !== 'none') appendFileSync(path, JSON.stringify({ ...mark, done: true }) + '\n');
				}
			}
		}, 25_000);
	}
}

const r8Request = async (board: Fixture, login: string, path: string, body: object) =>
	(await board.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie: login })).json();

const r8Preview = () => startFixture({ env: {
	LAT_BOARD_PREVIEW: '1', LAT_BOARD_STATE_DIR: peerDir, LAT_BOARD_PEER_STATE_DIR: join(fixture.dir, 'board-state'),
	LAT_BOARD_LAUNCH_WAIT_SECONDS: '4', LAT_BOARD_UNPAUSE_WAIT_SECONDS: '2',
	HOME: home, LAT_USAGE_DIR: join(fixture.dir, 'usage'), LAT_BOARD_CLOCK_FILE: join(fixture.dir, 'clock'),
	LAT_REPORTS_DIR: fixture.reportsDir, LAT_BOARD_HELPER_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-helper.mjs'), fixture.dir]),
	LAT_HCOM_PAUSED_DIR: join(fixture.dir, 'hcom-paused'), LAT_BOARD_PROCESSES_DIR: join(fixture.dir, 'processes'),
	LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), fixture.dir]),
	LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), fixture.dir])
} });

for (const owner of ['live', 'preview'] as const) {
	test.each(['active', 'missing', 'unknown', 'duplicate', 'wrong mode', 'verified', 'wake before plan'] as const)(`R8 recovery routes from a ${owner} operation: %s`, async (state) => {
		const old = await pausable();
		const lead = fixture.bound('proj', 'lead', { client: 'agy', session_id: session, session_status: 'inactive', herdr_pane: pane, workspace: homeProject });
		fixture.list([lead]);
		fixture.report(session, { tag: 'DONE', summary: 'existing', hcom_name: 'lead', client: 'agy', workspace: homeProject });
		mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
		writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
		const peer = await r8Preview();
		let additional: ReturnType<typeof Bun.spawn> | undefined;
		try {
			const peerCookie = await peer.login();
			const boards = [[fixture, cookie], [peer, peerCookie]] as const;
			for (const [board, login] of boards) await board.refresh(login);
			if (state === 'missing' || state === 'unknown' || state === 'wake before plan') {
				old.kill();
				await old.exited;
				writeFileSync(join(fixture.dir, 'hcom-added.json'), '[]');
				herdrChanges({ agents: [], processes: {} });
				const stop = { action: 'stopped', by: 'pty', reason: 'closed', snapshot: { name: 'lead', session_id: session, tool: 'antigravity', directory: homeProject } };
				appendFileSync(join(fixture.dir, 'hcom-events.jsonl'), JSON.stringify({ data: stop, id: 1, instance: 'lead', ts: new Date().toISOString(), type: 'life' }) + '\n');
			}
			if (state === 'unknown') {
				const bin = join(fixture.dir, 'bin');
				mkdirSync(bin, { recursive: true });
				writeFileSync(join(bin, 'agy'), 'setInterval(() => {}, 1000);');
				additional = Bun.spawn([NODE, join(bin, 'agy')], { stdout: 'ignore', stderr: 'ignore' });
				symlinkSync(`/proc/${additional.pid}`, join(fixture.dir, 'processes', String(additional.pid)));
			}
			if (state === 'duplicate') {
				additional = await lateAgy(fixture, { session, pane, name: 'lead', args: ['--mode', 'plan'], cwd: homeProject });
				herdrChanges({ screens: { [pane]: [agyScreen()] } });
			}
			const dir = owner === 'live' ? join(fixture.dir, 'board-state') : peerDir;
			const log = join(dir, 'sent-log.jsonl');
			const id = randomUUID();
			const time = new Date(Date.now() - 10_000).toISOString();
			const lines = state === 'wake before plan'
				? [{ kind: 'wake', id, time, controllerId: session, client: 'agy', hcomName: 'lead', route: 'resume', outcome: 'pending', text: '', pane: null, extraArgs: [] }]
				: [{ kind: 'agy-plan', id, time, sessionId: session, mode: state === 'wrong mode' ? 'auto' : 'plan', skip: false, sandbox: false, settings: false }];
			const ticks = Number(readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1)!.split(' ')[19]);
			if (state === 'active')
				appendFileSync(log, JSON.stringify({ kind: 'restart-mark', id: randomUUID(), time, sessionId: session, op: 'resume', owner: { pid: process.pid, ticks } }) + '\n');
			for (const line of lines) appendFileSync(log, JSON.stringify(line) + '\n');

			for (const [board, login] of boards) {
				const action = (endpoint: string) => r8Request(board, login, '/api/agents/' + endpoint, { session, text: '' });
				if (state !== 'verified') expect((await action('pause')).ok).toBe(false);
				expect((await action('unpause')).ok).toBe(false);
				expect((await action('relink')).ok).toBe(false);
				expect((await action('closed/resume')).ok).toBe(false);
				const wake = await r8Request(board, login, '/api/wake', { controllerId: session, text: 'check' });
				expect(wake.ok).toBe(state === 'verified');
				if (state === 'missing' || state === 'wake before plan') expect(wake.abandon).toBe(id);
				if (state === 'active') {
					expect(wake.abandon).toBeNull();
					expect((await r8Request(board, login, '/api/wake/abandon', { controllerId: session, wakeId: id })).ok).toBe(false);
				}
				if (state !== 'verified' && state !== 'wrong mode') expect((await action('close')).ok).toBe(false);
				expect(calls('r')).toHaveLength(0);
				expect(calls('stop')).toHaveLength(0);
			}
			if (state === 'verified' || state === 'wrong mode') {
				const board = owner === 'live' ? peer : fixture;
				const login = owner === 'live' ? peerCookie : cookie;
				expect((await r8Request(board, login, '/api/agents/close', { session })).ok).toBe(true);
				expect(calls('r')).toHaveLength(0);
			}
			if (state === 'missing' || state === 'wake before plan') {
				const board = owner === 'live' ? peer : fixture;
				const login = owner === 'live' ? peerCookie : cookie;
				expect((await r8Request(board, login, '/api/wake/abandon', { controllerId: session, wakeId: id })).ok).toBe(true);
				fixture.setHcom({ agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } } });
				expect(await wake('after explicit abandonment')).toMatchObject({ status: 200 });
				expect(calls('r')).toHaveLength(1);
			}
		} finally {
			additional?.kill();
			await peer.cleanup();
		}
	}, 45_000);
}

test.each([false, true])('R8 a board stops during pause (HCOM stop took effect = %s)', async (stopped) => {
	const old = await pausable();
	fixture.list([]);
	const peer = await r8Preview();
	const barrier = { ready: join(fixture.dir, session + '.stop-ready'), release: join(fixture.dir, session + '.stop-release') };
	try {
		const peerCookie = await peer.login();
		fixture.setHcom({ agents: [], stop: { barrier, ...(stopped ? {} : { stays: true }) } });
		const pause = linkAction('pause').catch(() => null);
		await until(() => existsSync(barrier.ready), 8_000, 'pause claimed before HCOM stop finishes');
		const active = await r8Request(peer, peerCookie, '/api/agents/close', { session });
		expect(active).toMatchObject({ ok: false, reason: expect.stringContaining('正在暫停通訊') });
		await fixture.stop();
		writeFileSync(barrier.release, '');
		await pause;
		if (stopped) await until(() => listed().length === 0, 5_000, 'stop took effect after the board exited');
		await fixture.start({ anyPort: true });
		cookie = await fixture.login();
		await fixture.refresh(cookie);
		const snapshot = await fixture.refresh(cookie);
		expect(snapshot.agents.find((agent) => agent.id === session)?.hcom).toBe(stopped ? 'paused' : 'linked');
		expect(old.exitCode).toBeNull();
		expect(calls('r')).toHaveLength(0);
		herdrChanges({ endOnClose: { [pane]: old.pid } });
		expect((await r8Request(peer, peerCookie, '/api/agents/close', { session })).ok).toBe(true);
		expect(calls('r')).toHaveLength(0);
	} finally {
		writeFileSync(barrier.release, '');
		await peer.cleanup();
	}
}, 30_000);

test.each([false, true])('R8 restart interrupted during native exit (pause = %p) can be resumed exactly once', async (paused) => {
	fixture.list([]);
	const old = await pausable('idle', { exitDelayMs: 1_500 });
	const place = { pane_id: pane, tab_id: `${pane}-t`, workspace_id: 'wA', cwd: homeProject };
	herdrChanges({ agents: [{ ...place, agent: 'agy', agent_status: 'idle' }], panes: [place] });
	if (paused) expect(await linkAction('pause')).toMatchObject({ ok: true });
	else writeFileSync(join(fixture.dir, 'hcom-added.json'), '[]');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	await fixture.refresh(cookie);
	herdrChanges({ exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
	const restart = linkAction('relink').catch(() => null);
	await until(() => prompts().some((call) => call[3] === '/exit'), 8_000, 'restart has sent the exit');
	await fixture.stop();
	await restart;
	await old.exited;
	herdrChanges({ agents: [], processes: {} });
	await fixture.start({ anyPort: true });
	cookie = await fixture.login();
	expect(calls('r')).toHaveLength(0);
	expect((await fixture.refresh(cookie)).closed.agents.some((row) => row.id === session)).toBe(true);
	fixture.setHcom({ agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-back' } } });
	expect(await r8Request(fixture, cookie, '/api/agents/closed/resume', { session, text: '' })).toMatchObject({ ok: true });
	expect(calls('r')).toHaveLength(1);
}, 35_000);

test.each(['before-write', 'legacy before-write', 'after-stop-start', 'legacy after-stop-start', 'after-retry-and-reconnect'])('R11 interrupted pause recovery: %s', async (when) => {
	fixture.list([]);
	const old = await pausable();
	const dir = join(fixture.dir, 'hcom-paused', 'agy-input');
	const dormant = join(fixture.dir, 'hcom-paused', 'agy-pause', session + '.json');
	const barrier = { ready: join(fixture.dir, session + '.stop-ready'), release: join(fixture.dir, session + '.stop-release') };
	const early = when.endsWith('before-write');
	const repeat = when === 'after-retry-and-reconnect';
	if (repeat) {
		const lead = fixture.bound('proj', 'lead', { client: 'agy', session_id: session, session_status: 'inactive', herdr_pane: pane, workspace: homeProject });
		fixture.list([lead]);
		fixture.report(session, { tag: 'DONE', summary: 'existing', hcom_name: 'lead', client: 'agy', workspace: homeProject });
	}
	fixture.setHcom(early ? { agents: [], listDelayMs: 240 } : { agents: [], stop: { barrier } });
	let peer: Fixture | undefined;
	try {
		const request = linkAction('pause').catch(() => null);
		await until(() => early ? existsSync(dir) && readdirSync(dir).some((name) => name.startsWith(session) && name.includes('-pause-'))
			: existsSync(barrier.ready), 15_000, 'pause has reserved or dispatched');
		await fixture.stop();
		await request;
		if (when.startsWith('legacy')) {
			const claim = join(dir, readdirSync(dir).find((name) => name.startsWith(session) && name.includes('-pause-'))!);
			const { stage, ...legacy } = JSON.parse(readFileSync(claim, 'utf8'));
			writeFileSync(claim, JSON.stringify(legacy));
			rmSync(dormant, { force: true });
		}
		expect(calls('stop')).toHaveLength(early ? 0 : 1);
		if (early) fixture.setHcom({ agents: [] });
		await fixture.start({ anyPort: true });
		cookie = await fixture.login();
		for (let read = 0; read < 3; read++) {
			expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)?.hcom).toBe('linked');
		}
		expect(existsSync(pauseFile())).toBe(false);
		if (early) {
			expect(await linkAction('pause')).toMatchObject({ ok: true });
			expect(calls('stop')).toHaveLength(1);
			return;
		}

		peer = await r8Preview();
		const peerCookie = await peer.login();
		expect((await peer.refresh(peerCookie)).agents.find((agent) => agent.id === session)?.hcom).toBe('linked');
		const back = { name: 'lead', session_id: session, status: 'listening', tool: 'antigravity', launch_context: { pane_id: pane } };
		herdrChanges({ reconnect: { [pane]: back } });
		if (repeat) {
			expect(await r8Request(peer, peerCookie, '/api/wake', { controllerId: session, text: 'fixture wake while linked' })).toMatchObject({ ok: true });
			expect(await linkAction('relink')).toMatchObject({ ok: false, reason: expect.stringContaining('暫停通訊後') });
			// B completes and the same native process reconnects under exactly the same name.
			fixture.setHcom({ agents: [] });
			expect(await r8Request(peer, peerCookie, '/api/agents/pause', { session })).toMatchObject({ ok: true });
			expect(await linkAction('unpause')).toMatchObject({ ok: true });
			expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)?.hcom).toBe('linked');
			expect((await peer.refresh(peerCookie)).agents.find((agent) => agent.id === session)?.hcom).toBe('linked');
			expect(existsSync(dormant)).toBe(true);
			fixture.setHcom({ agents: [], stop: { exit: 1 } });
			expect(await linkAction('pause')).toMatchObject({ ok: false });
			expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)?.hcom).toBe('linked');
		}
		writeFileSync(barrier.release, '');
		await until(() => listed().length === 0, 5_000, 'stop A finally disconnected the link');
		for (const [board, login] of [[fixture, cookie], [peer, peerCookie]] as const) {
			expect((await board.refresh(login)).agents.find((agent) => agent.id === session)?.hcom).toBe('paused');
		}
		expect(await r8Request(peer, peerCookie, '/api/agents/unpause', { session })).toMatchObject({ ok: true });
		expect(old.exitCode).toBeNull();
		expect(calls('r')).toHaveLength(0);
		expect(prompts()).toHaveLength(repeat ? 2 : 1);
		expect(existsSync(pauseFile())).toBe(false);
		if (repeat) {
			expect(await r8Request(peer, peerCookie, '/api/agents/close', { session })).toMatchObject({ ok: true });
			// Fake HCOM closes the pane without ending the child. The fallback must outlive that result.
			expect(existsSync(dormant)).toBe(true);
			old.kill();
			await old.exited;
			await fixture.refresh(cookie);
			expect(existsSync(dormant)).toBe(false);
		}
	} finally {
		writeFileSync(barrier.release, '');
		await peer?.cleanup();
	}
}, 45_000);

test.each(['claude', 'codex'])('R11 refuses a peer wake ID for %s without agy evidence', async (client) => {
	const id = randomUUID();
	const wake = { kind: 'wake', id, time: new Date(Date.now() - 10_000).toISOString(), controllerId: session, client, hcomName: 'lead', route: 'resume', outcome: 'pending', text: '', pane: null, extraArgs: [] };
	const peerLog = join(peerDir, 'sent-log.jsonl');
	appendFileSync(peerLog, JSON.stringify(wake) + '\n');
	expect(await r8Request(fixture, cookie, '/api/wake/abandon', { controllerId: session, wakeId: id })).toMatchObject({ ok: false });
	const peer = await r8Preview();
	try {
		expect(await r8Request(peer, await peer.login(), '/api/wake/abandon', { controllerId: session, wakeId: id })).toMatchObject({ ok: true });
	} finally {
		await peer.cleanup();
	}
}, 25_000);

test.each(['unpause', 'exit'] as const)('R11 interruption before a reserved %s sends input', async (operation) => {
	const old = await pausable();
	fixture.list([]);
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({ kind: 'user', time: new Date().toISOString(), text: 'existing' }) + '\n');
	const claims = join(fixture.dir, 'hcom-paused', 'agy-input');
	const action = operation === 'exit' ? 'relink' : 'unpause';
	fixture.setHcom({ agents: [], listDelayMs: 240 });
	const request = linkAction(action).catch(() => null);
	await until(() => readdirSync(claims).some((name) => name.startsWith(session) && name.includes(`-${operation}-`)), 15_000, 'reserved input');
	await fixture.stop();
	await request;
	expect(existsSync(join(fixture.dir, 'herdr-calls.jsonl')) ? prompts() : []).toHaveLength(0);
	expect(calls('r')).toHaveLength(0);
	fixture.setHcom({ agents: [] });
	await fixture.start({ anyPort: true });
	cookie = await fixture.login();
	const peer = await r8Preview();
	try {
		const peerCookie = await peer.login();
		const back = { name: 'lead', session_id: session, status: 'listening', tool: 'antigravity', launch_context: { pane_id: pane } };
		herdrChanges({ reconnect: { [pane]: back } });
		expect(await r8Request(peer, peerCookie, '/api/agents/unpause', { session })).toMatchObject({ ok: true });
		expect(prompts()).toHaveLength(1);
		expect(old.exitCode).toBeNull();
		expect(calls('r')).toHaveLength(0);
	} finally {
		await peer.cleanup();
	}
}, 35_000);

test.each(['sending', undefined])('R11 a dead claim with stage %p never replays input and still permits Close', async (stage) => {
	const old = await pausable();
	fixture.list([]);
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	const saved = JSON.parse(readFileSync(pauseFile(), 'utf8'));
	const { pid, ticks } = saved.agy_process;
	const claims = join(fixture.dir, 'hcom-paused', 'agy-input');
	const claim = join(claims, `${session}-${pid}-${ticks}-unpause-${Date.parse(saved.paused_at)}`);
	writeFileSync(claim, JSON.stringify({ id: randomUUID(), owner: { pid: old.pid, ticks: ticks + 1 }, run: { pid, ticks }, stage, unknownAt: null }));
	expect(await linkAction('unpause')).toMatchObject({ ok: false });
	expect(await linkAction('relink')).toMatchObject({ ok: false });
	expect(existsSync(join(fixture.dir, 'herdr-calls.jsonl')) ? prompts() : []).toHaveLength(0);
	herdrChanges({ endOnClose: { [pane]: old.pid } });
	expect(await r8Request(fixture, cookie, '/api/agents/close', { session })).toMatchObject({ ok: true });
	expect(calls('r')).toHaveLength(0);
});

test('1098 Wake carries the chosen agy model and effort before sending the original message once', async () => {
	await closed([], { mode: 'plan' }, undefined, homeProject);
	fixture.setHcom({
		agents: [{ name: 'other-client', tool: 'codex', session_id: session, status: 'listening' }],
		agyClient: {},
		resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: pane } }
	});
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	const wake = await r8Request(fixture, cookie, '/api/wake', {
		controllerId: session, text: '繼續這段對話', model: 'gemini-4-hydrogen', effort: 'low'
	});
	expect(wake).toMatchObject({ ok: true });
	expect(given()).toEqual([['--mode', 'plan', '--model', 'gemini-4-hydrogen', '--effort', 'low']]);
	expect(typed()).toEqual(['繼續這段對話']);
	expect(calls('stop')).toEqual([]);
});


const agyChoice = { model: 'gemini-4-hydrogen', effort: 'low' };

async function switchableAgy(says: object = {}, args: string[] = []) {
	await closed(['--mode', 'plan', '--model', 'gemini-4-neon', '--effort', 'high'], { mode: 'plan' }, undefined, homeProject);
	const old = await pausable('idle', says, homeProject, args);
	const newPane = `wA:p-switch-${panes}`;
	fixture.setHcom({ agents: [], mustBeGone: [old.pid], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: newPane } } });
	herdrChanges({ screens: { [pane]: [agyScreen()], [newPane]: [agyScreen()] }, exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
	return old;
}

const agentSwitch = (choice: { model: string | null; effort: string | null } = agyChoice) =>
	r8Request(fixture, cookie, '/api/agents/model', { session, ...choice });

test('a lost agy switch answer can be retrieved by its request, and repeating the request does not restart again', async () => {
	await switchableAgy({ exitDelayMs: 1_500 });
	const requestId = randomUUID();
	const url = (id: string) => `/api/agents/model?${new URLSearchParams({ session, requestId: id })}`;
	const status = async (id: string) => (await fixture.fetch(url(id), { cookie })).json();
	const switchOnce = () => r8Request(fixture, cookie, '/api/agents/model', { session, ...agyChoice, requestId });
	const running = switchOnce();
	await untilTold(async () => (await status(requestId)).state === 'pending', 8_000, 'the exact request to be pending');
	expect(await status(randomUUID())).toEqual({ state: 'missing' });
	const completed = await running;
	expect(completed).toMatchObject({ ok: true, entry: { state: 'done' }, operationId: expect.any(String) });
	expect(await status(requestId)).toMatchObject({ state: 'finished', answer: { ok: true, entry: { id: completed.entry.id, state: 'done' } } });
	const launches = calls('r').length;
	expect(launches).toBe(1);
	await fixture.stop();
	await fixture.start();
	cookie = await fixture.login();
	expect(await status(requestId)).toMatchObject({ state: 'finished', answer: { ok: true, entry: { id: completed.entry.id } } });
	expect(await switchOnce()).toMatchObject({ ok: true, entry: { id: completed.entry.id } });
	expect(calls('r')).toHaveLength(launches);
}, 35_000);

function standaloneAgy(args: string[], open?: string) {
	const code = (open ? `require('node:fs').openSync(${JSON.stringify(open)}, 'a');` : '') + 'setInterval(() => {}, 1000);';
	const client = Bun.spawn([NODE, '-e', code, '--', ...args], { argv0: 'agy' });
	symlinkSync(`/proc/${client.pid}`, join(fixture.dir, 'processes', String(client.pid)));
	return client;
}

test('1126 an unrelated fresh agy does not block a model switch', async () => {
	const old = await switchableAgy();
	const fresh = standaloneAgy([SKIP]);
	try {
		expect(await agentSwitch()).toMatchObject({ ok: true, entry: { state: 'done' } });
		await old.exited;
		expect(prompts().filter((call) => call[3] === '/exit')).toEqual([['agent', 'prompt', pane, '/exit']]);
		expect(fresh.exitCode).toBeNull();
		expect(calls('r')).toHaveLength(1);
	} finally {
		fresh.kill();
	}
}, 25_000);

test.each(['--continue', '--resume=', '--conversation=', '-r='])('1126 switch leaves the original agy running when another may hold its conversation (%s)', async (selector) => {
	const old = await switchableAgy();
	const other = standaloneAgy([selector.endsWith('=') ? selector + session : selector]);
	try {
		expect(await agentSwitch()).toMatchObject({ ok: false, reason: expect.stringContaining('可能就是它') });
		expect(old.exitCode).toBeNull();
		expect(prompts()).toEqual([]);
		expect(calls('r')).toEqual([]);
	} finally {
		other.kill();
	}
}, 25_000);

test.each(['another agy', 'a draft'])('1126 refuses before exit when %s appears during the replay read', async (change) => {
	const old = await switchableAgy();
	const release = join(peerDir, session + '-replay-release');
	rmSync(crashMark('reached'), { force: true });
	writeFileSync(crashMark('armed'), JSON.stringify({ boundary: 'replay read', release }));
	const switching = agentSwitch();
	let other: ReturnType<typeof Bun.spawn> | undefined;
	try {
		try {
			await until(() => existsSync(crashMark('reached')), 14_000, 'the replay read');
			if (change === 'another agy') other = standaloneAgy(['--continue']);
			else herdrChanges({ screens: { [pane]: [agyScreen('keep this new draft')] } });
		} finally {
			rmSync(crashMark('armed'), { force: true });
			writeFileSync(release, '');
		}
		expect(await switching).toMatchObject({ ok: false, reason: expect.stringContaining(change === 'another agy' ? '可能就是它' : '還沒送出的文字') });
		expect(prompts()).toEqual([]);
		expect(calls('r')).toEqual([]);
		expect(old.exitCode).toBeNull();
		expect(old.signalCode).toBeNull();
	} finally {
		other?.kill();
	}
}, 35_000);

test.each(['presence', 'conversations'])('1126 switch refuses before exit when another agy has a %s file for the same conversation', async (folder) => {
	const old = await switchableAgy();
	const dir = join(fixture.dir, folder);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, session + (folder === 'presence' ? '.lock' : '.db'));
	const other = standaloneAgy([], path);
	try {
		const fdDir = `/proc/${other.pid}/fd`;
		await until(() => readdirSync(fdDir).some((fd) => {
			try { return readlinkSync(join(fdDir, fd)) === path; } catch { return false; }
		}), 3_000, 'the other agy opened its conversation file');
		expect(await agentSwitch()).toMatchObject({ ok: false });
		expect(old.exitCode).toBeNull();
		expect(prompts()).toEqual([]);
		expect(calls('r')).toEqual([]);
	} finally {
		other.kill();
	}
}, 25_000);

test('1098 Agent switches the same agy conversation after one verified exit', async () => {
	const old = await switchableAgy();
	const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	herdrChanges({ screens: { ...herdr.screens, [pane]: [agyScreen('留著草稿')] } });
	expect(await agentSwitch()).toMatchObject({ ok: false, reason: expect.stringContaining('還沒送出的文字') });
	expect(old.exitCode).toBeNull();
	herdrChanges({ screens: herdr.screens });
	const results = await Promise.all([agentSwitch(), agentSwitch()]);
	for (const result of results) expect(result).toMatchObject({ ok: true, entry: { state: 'done', controllerId: session, id: results[0].entry.id } });
	expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(1);
	expect(given()).toEqual([['--model', 'gemini-4-hydrogen', '--effort', 'low']]);
	expect(typed()).toEqual([]);
}, 25_000);

test('1126 suggestion: a wrapped suggestion permits switch but identical and partially accepted drafts do not', async () => {
	await switchableAgy();
	const first = 'Can you show an example of that?';
	const second = '  Use the smallest useful example.';
	const suggestion = `${first}\n${second}`;
	const partial = first.slice(0, 3) + grey(first.slice(3) + '\n' + second);
	const inverse = `\x1b[7;38;5;8m${first[0]}\x1b[0m` + grey(suggestion.slice(1));
	for (const styled of [suggestion, partial, inverse, grey(first), `\x1b[32m${suggestion}\x1b[0m`]) {
		herdrChanges(agyInputScreens(pane, suggestion, styled));
		expect(await agentSwitch()).toMatchObject({ ok: false, reason: expect.stringContaining('還沒送出的文字') });
		expect(prompts()).toEqual([]);
		expect(calls('r')).toEqual([]);
	}
	const { screens } = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	herdrChanges({ ...agyInputScreens(pane, suggestion, grey(suggestion)), screens: { ...screens, [pane]: [agyScreen(suggestion)] } });
	expect(await agentSwitch()).toMatchObject({ ok: true, entry: { state: 'done' } });
	expect(prompts().filter((call) => call[3] === '/exit')).toEqual([['agent', 'prompt', pane, '/exit']]);
	expect(calls('r')).toHaveLength(1);
}, 30_000);

test('1098 controller info accepts the same choice as the Agent route', async () => {
	await switchableAgy();
	expect(await r8Request(fixture, cookie, '/api/model', { controllerId: session, ...agyChoice })).toMatchObject({
		ok: true, entry: { state: 'done', controllerId: session, to: agyChoice }
	});
	expect(calls('stop')).toEqual([['stop', 'lead']]);
	expect(calls('r')).toHaveLength(1);
}, 25_000);

test.each(['continue', 'abandon'])('1098/1126 interrupted native exit can %s without replaying the exit', async (action) => {
	const old = await switchableAgy({ exitDelayMs: 1_500 });
	const switching = agentSwitch().catch(() => null);
	await until(() => prompts().some((call) => call[3] === '/exit'), 8_000, 'switch has sent exit');
	await fixture.stop('SIGKILL');
	await switching;
	await old.exited;
	herdrChanges({ agents: [], processes: {} });
	await fixture.start({ anyPort: true });
	cookie = await fixture.login();
	const snapshot = await fixture.refresh(cookie);
	expect(snapshot.agents.find((agent) => agent.id === session)?.switch?.state).toBe('stop-unknown');
	if (action === 'continue') {
		held = standaloneAgy([SKIP]);
		expect(await agentSwitch({ model: null, effort: null })).toMatchObject({ ok: true, entry: { state: 'done', to: agyChoice } });
		expect(calls('r')).toHaveLength(1);
	} else {
		expect(await r8Request(fixture, cookie, '/api/agents/model/abandon', { session })).toMatchObject({ ok: true });
		expect((await fixture.refresh(cookie)).closed.agents.some((agent) => agent.id === session)).toBe(true);
		expect(calls('r')).toHaveLength(0);
	}
	expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(1);
}, 35_000);

test('1098 disconnect can be continued for the recorded agy after clearing its draft', async () => {
	const old = await switchableAgy();
	const file = join(fixture.dir, 'hcom.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	writeFileSync(file, JSON.stringify({ ...plan, stop: { herdrScreen: { [pane]: [agyScreen('保留原稿')] } } }));
	expect(await agentSwitch()).toMatchObject({ ok: false, entry: { state: 'agy-disconnected' }, reason: expect.stringContaining('還沒送出的文字') });
	expect(old.exitCode).toBeNull();
	expect(calls('stop')).toHaveLength(1);
	expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(0);
	const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	herdrChanges({
		agents: [{ agent: 'codex', agent_session: { value: session }, agent_status: 'idle', cwd: '/', pane_id: 'wA:p-other-client', tab_id: 'wA:t-other-client', workspace_id: 'wA' }, ...herdr.agents],
		screens: { [pane]: [agyScreen()] }
	});
	const disconnected = JSON.parse(readFileSync(file, 'utf8'));
	writeFileSync(file, JSON.stringify({
		...disconnected,
		agents: [{ name: 'other-client', tool: 'codex', session_id: session, status: 'listening', launch_context: { pane_id: 'wA:p-other-client' } }, ...disconnected.agents]
	}));
	expect(await agentSwitch({ model: null, effort: null })).toMatchObject({ ok: true, entry: { state: 'done', to: agyChoice } });
	expect(calls('stop')).toHaveLength(1);
	expect(calls('r')).toHaveLength(1);
	expect(prompts().filter((call) => call[3] === '/exit')).toEqual([['agent', 'prompt', pane, '/exit']]);
}, 25_000);

test.each(['late arrival', 'give up'])('1098 an uncertain launch stays unique across both boards: %s', async (recovery) => {
	await switchableAgy();
	fixture.setHcom({ agents: [], exit: 2 });
	const preview = await r8Preview();
	let late: ReturnType<typeof Bun.spawn> | undefined;
	try {
		const previewCookie = await preview.login();
		expect(await agentSwitch()).toMatchObject({ ok: false, entry: { state: 'resuming' } });
		const sharedFile = join(fixture.dir, 'board-state', 'sent-log.jsonl');
		const before = readFileSync(sharedFile);
		await preview.refresh(previewCookie);
		expect(readFileSync(sharedFile).equals(before)).toBe(true);
		expect(await r8Request(preview, previewCookie, '/api/wake', { controllerId: session, text: '不要重送', ...agyChoice })).toMatchObject({ ok: false });
		expect(await agentSwitch({ model: null, effort: null })).toMatchObject({ ok: false, reason: expect.stringContaining('結果不明') });
		expect(calls('r')).toHaveLength(1);
		if (recovery === 'late arrival') {
			late = await lateAgy(fixture, { session, pane: 'wA:p-late-1098', name: 'lead', cwd: homeProject, args: ['--mode', 'plan', '--model', 'gemini-4-hydrogen', '--effort', 'low'] });
			expect(await agentSwitch({ model: null, effort: null })).toMatchObject({ ok: true, entry: { state: 'done', to: agyChoice } });
		} else {
			expect(await r8Request(fixture, cookie, '/api/agents/model/abandon', { session })).toMatchObject({ ok: true, entry: { state: 'abandoned' } });
			expect((await fixture.refresh(cookie)).closed.agents.some((agent) => agent.id === session)).toBe(true);
		}
		expect(calls('r')).toHaveLength(1);
		expect(typed()).toEqual([]);
	} finally {
		late?.kill();
		await preview.cleanup();
	}
}, 40_000);

test('1098 Wake retains the message when the resumed terminal has a draft', async () => {
	await closed([], { mode: 'plan' }, undefined, homeProject);
	herdrChanges({ screens: { [pane]: [agyScreen('原本的草稿')] } });
	const result = await r8Request(fixture, cookie, '/api/wake', { controllerId: session, text: '保留這句', ...agyChoice });
	expect(result).toMatchObject({ ok: false, entry: { text: '保留這句' }, reason: expect.stringContaining('訊息沒有送出') });
	expect(typed()).toEqual([]);
	expect(calls('r')).toHaveLength(1);
});

test('1098 refuses to pause or exit a client after its guard is removed', async () => {
	await closed([SKIP, '--mode', 'plan'], { mode: 'plan', skip: true }, undefined, homeProject);
	held = await lateAgy(fixture, { session, pane, name: 'lead', args: [SKIP, '--mode', 'plan'], cwd: homeProject });
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	guardAgy(home, false);
	expect(await agentSwitch()).toMatchObject({ ok: false, reason: AGY_UNGUARDED_RESUME_REASON });
	expect(held.exitCode).toBeNull();
	expect(calls('stop')).toEqual([]);
	expect(calls('r')).toEqual([]);
});

const skipApprovals = () => r8Request(fixture, cookie, '/api/agents/permission', { session, client: 'agy', mode: 'skip-approvals' });

test('an agy that asks is restarted once with its approvals off, its mode and model kept', async () => {
	const old = await switchableAgy();
	await fixture.refresh(cookie);
	expect(await agyPermission()).toMatchObject({ skip: false, modes: expect.arrayContaining([expect.objectContaining({ id: 'skip-approvals', reason: null, restart: expect.any(String) })]) });
	const results = await Promise.all([skipApprovals(), skipApprovals()]);
	for (const result of results) expect(result).toMatchObject({ ok: true });
	expect(results[0]).toMatchObject({ entry: { state: 'done', to: { model: null, effort: null, permission: 'skip-approvals' } } });
	expect(existsSync(`/proc/${old.pid}`)).toBe(false);
	expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(1);
	expect(given()).toEqual([[SKIP]]);
	expect(typed()).toEqual([]);
	const said = JSON.parse(readFileSync(join(fixture.dir, 'usage', session + '.json'), 'utf8')).agy;
	expect(said).toMatchObject({ mode: 'plan', skip: true, sandbox: false, settings: false });
	await fixture.refresh(cookie);
	const after = await agyPermission();
	expect(after).toMatchObject({ skip: true });
	// Still listed, with no restart to offer.
	expect(after.modes.at(-1)).toEqual({ id: 'skip-approvals', label: 'bypass permissions', reason: null });
}, 25_000);

test('approvals stay on, and the agy open, over a draft or without host-guard', async () => {
	const old = await switchableAgy();
	const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	herdrChanges({ screens: { ...herdr.screens, [pane]: [agyScreen('留著草稿')] } });
	expect(await skipApprovals()).toMatchObject({ ok: false, reason: expect.stringContaining('還沒送出的文字') });
	herdrChanges({ screens: herdr.screens });
	guardAgy(home, false);
	await fixture.refresh(cookie);
	expect((await agyPermission()).modes.at(-1)).toMatchObject({ id: 'skip-approvals', reason: expect.stringContaining('host-guard') });
	expect(await skipApprovals()).toMatchObject({ ok: false, reason: expect.stringContaining('host-guard') });
	expect(old.exitCode).toBeNull();
	expect(prompts().filter((call) => call[3] === '/exit')).toEqual([]);
	expect(calls('stop')).toEqual([]);
	expect(calls('r')).toEqual([]);
}, 25_000);

test('a replacement that still asks is closed again, not taken as switched', async () => {
	await switchableAgy();
	const hcom = JSON.parse(readFileSync(join(fixture.dir, 'hcom.json'), 'utf8'));
	fixture.setHcom({ ...hcom, agyClient: { skip: false } });
	expect(await skipApprovals()).toMatchObject({ ok: false, reason: expect.stringContaining('不會跳過權限確認') });
}, 25_000);

for (const boundary of ['switch reserved', 'exit verified', 'after dispatch']) {
	test(`turning approvals off cut short at ${boundary} is continued with them off`, async () => {
		await switchableAgy();
		await crashAt(boundary, skipApprovals);
		expect(await agentSwitch({ model: null, effort: null })).toMatchObject({ ok: true, entry: { state: 'done' } });
		expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(1);
		expect(given()).toEqual([[SKIP]]);
		expect(JSON.parse(readFileSync(join(fixture.dir, 'usage', session + '.json'), 'utf8')).agy).toMatchObject({ mode: 'plan', skip: true });
	}, 55_000);
}

const crashMark = (name: string) => join(peerDir, `crash-${name}.json`);

async function crashAt(boundary: string, begin: () => Promise<unknown>): Promise<void> {
	rmSync(crashMark('reached'), { force: true });
	writeFileSync(crashMark('armed'), JSON.stringify({ boundary }));
	const pending = begin().catch(() => null);
	try {
		const reached = await until(() => existsSync(crashMark('reached')) && JSON.parse(readFileSync(crashMark('reached'), 'utf8')), 15_000, boundary);
		expect(reached.boundary).toBe(boundary);
		expect(existsSync(`/proc/${reached.pid}`)).toBe(true);
	} finally {
		await fixture.stop('SIGKILL');
		rmSync(crashMark('armed'), { force: true });
		await pending;
	}
	await fixture.start({ anyPort: true });
	cookie = await fixture.login();
}

const switchRecoveryCases = [
	{ boundary: 'switch reserved', exit: false, launch: false, canContinue: true },
	{ boundary: 'before exit sending', exit: false, launch: false, canContinue: true },
	{ boundary: 'after exit sending', exit: false, launch: false, canContinue: false },
	{ boundary: 'exit requested', exit: false, launch: false, canContinue: true },
	{ boundary: 'after exit dispatch', exit: true, launch: false, canContinue: true },
	{ boundary: 'exit verified', exit: true, launch: false, canContinue: true },
	{ boundary: 'before launch reservation', exit: true, launch: false, canContinue: true },
	{ boundary: 'launch reserved', exit: true, launch: false, canContinue: true },
	{ boundary: 'before dispatch', exit: true, launch: false, canContinue: false },
	{ boundary: 'after dispatch', exit: true, launch: true, canContinue: true },
	{ boundary: 'arrival before confirmation', exit: true, launch: true, canContinue: true }
] as const;

for (const point of switchRecoveryCases) {
	test.each(['continue', 'abandon'])('1098 crash at ' + point.boundary + ' then %s', async (action) => {
		const old = await switchableAgy();
		await crashAt(point.boundary, agentSwitch);
		if (point.exit) await until(() => !existsSync(`/proc/${old.pid}`), 6_000, 'original process exited');
		if (point.launch) await until(() => readFileSync(join(fixture.dir, 'usage', session + '.json'), 'utf8').includes('"pid"') &&
			JSON.parse(readFileSync(join(fixture.dir, 'usage', session + '.json'), 'utf8')).agy.pid !== old.pid, 6_000, 'replacement records its permission mode');
		const initialExits = point.exit ? 1 : 0;
		expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(initialExits);
		expect(calls('r')).toHaveLength(point.launch ? 1 : 0);
		expect(existsSync(`/proc/${old.pid}`)).toBe(!point.exit);
		const peer = await r8Preview();
		try {
			const peerCookie = await peer.login();
			const body = { session, model: null, effort: null };
			const route = action === 'continue' ? '/api/agents/model' : '/api/agents/model/abandon';
			const shared = join(fixture.dir, 'board-state', 'sent-log.jsonl');
			const before = readFileSync(shared);
			await peer.refresh(peerCookie);
			expect(readFileSync(shared).equals(before)).toBe(true);
			const peerLog = join(peerDir, 'sent-log.jsonl');
			const localLog = () => existsSync(peerLog) ? readFileSync(peerLog, 'utf8') : '';
			const peerBefore = localLog();
			const ownerOnly = { ok: false, reason: expect.stringContaining('回到開始這次切換的看板') };
			expect(await r8Request(peer, peerCookie, route, body)).toMatchObject(ownerOnly);
			if (action === 'continue') {
				expect(await r8Request(peer, peerCookie, '/api/model', { controllerId: session, model: null, effort: null })).toMatchObject(ownerOnly);
			}
			expect(localLog()).toBe(peerBefore);
			expect(readFileSync(shared).equals(before)).toBe(true);
			expect(calls('stop')).toHaveLength(point.boundary === 'switch reserved' ? 0 : 1);
			expect(calls('r')).toHaveLength(point.launch ? 1 : 0);
			if (action === 'continue') {
				const outcome = await agentSwitch({ model: null, effort: null });
				expect(outcome).toMatchObject({ ok: point.canContinue });
				if (point.canContinue) expect(outcome).toMatchObject({ entry: { state: 'done', to: agyChoice } });
			}
			if (action === 'abandon' || !point.canContinue) {
				expect(await r8Request(fixture, cookie, '/api/agents/model/abandon', body)).toMatchObject({ ok: true });
				const snapshot = await fixture.refresh(cookie);
				if (point.launch) expect(snapshot.agents.find((agent) => agent.id === session)?.hcom).toBe('linked');
				else if (point.exit) expect(snapshot.closed.agents.some((agent) => agent.id === session)).toBe(true);
				else expect(snapshot.agents.find((agent) => agent.id === session)?.switch ?? null).toBeNull();
				if (point.boundary === 'after exit sending') {
					herdrChanges({ endOnClose: { [pane]: old.pid } });
					expect(await r8Request(fixture, cookie, '/api/agents/close', { session })).toMatchObject({ ok: true });
					await until(() => !existsSync(`/proc/${old.pid}`), 6_000, 'explicit Close ends the original process');
				}
			}
			const continued = action === 'continue' && point.canContinue;
			expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(continued ? 1 : initialExits);
			expect(calls('r')).toHaveLength(continued || point.launch ? 1 : 0);
			expect(typed()).toEqual([]);
			const check = JSON.parse(readFileSync(join(fixture.dir, 'usage', session + '.json'), 'utf8')).agy;
			expect(check).toMatchObject({ mode: 'plan', skip: false, sandbox: false, settings: false });
			const live = readdirSync(join(fixture.dir, 'processes')).filter((id) => existsSync(`/proc/${id}`));
			expect(live.length).toBeLessThanOrEqual(1);
		} finally {
			await peer.cleanup();
		}
	}, 55_000);
}

for (const boundary of ['before first message sending', 'before first message', 'during first message']) {
	test.each(['live', 'preview'])('1098 crash at ' + boundary + ' and reconcile Wake from %s', async (side) => {
		await closed(['--mode', 'plan'], { mode: 'plan' }, undefined, homeProject);
		herdrChanges({ screens: { [pane]: [agyScreen()] } });
		const text = '只處理一次的第一則訊息';
		const request = { controllerId: session, text, ...agyChoice };
		await crashAt(boundary, () => r8Request(fixture, cookie, '/api/wake', request));
		const wake = jsonLines(join(fixture.dir, 'board-state', 'sent-log.jsonl')).find((line) => line.kind === 'wake' && line.controllerId === session);
		expect(wake).toMatchObject({ text, choice: agyChoice });
		if (boundary === 'during first message') await until(() => typed().length === 1, 5_000, 'first message command completes');
		const before = typed();
		expect(before).toEqual(boundary === 'during first message' ? [text] : []);
		const peer = await r8Preview();
		try {
			const login = await peer.login();
			const board = side === 'preview' ? peer : fixture;
			const selected = side === 'preview' ? login : cookie;
			expect(await r8Request(board, selected, '/api/wake', request)).toMatchObject({ ok: false });
			const abandon = await r8Request(board, selected, '/api/wake/abandon', { controllerId: session, wakeId: wake.id });
			expect(abandon).toMatchObject({ ok: false, reason: expect.stringContaining('已經結案') });
			expect(typed()).toEqual(before);
			if (boundary === 'before first message sending') {
				expect(await r8Request(fixture, cookie, '/api/messages', { controllerId: session, text })).toMatchObject({ ok: true });
				expect(typed()).toEqual([text]);
			}
			expect(calls('r')).toHaveLength(1);
			expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(0);
			const check = JSON.parse(readFileSync(join(fixture.dir, 'usage', session + '.json'), 'utf8')).agy;
			expect(check).toMatchObject({ mode: 'plan', skip: false, sandbox: false, settings: false });
			expect(readdirSync(join(fixture.dir, 'processes')).filter((id) => existsSync(`/proc/${id}`))).toHaveLength(1);
		} finally {
			await peer.cleanup();
		}
	}, 50_000);
}

test('1098 a definite exit rejection allows communication again after giving up', async () => {
	const old = await switchableAgy();
	herdrChanges({ fail: { 'agent prompt': { exit: 1, stderr: JSON.stringify({ error: { code: 'agent_blocked', message: 'needs approval' } }) } } });
	expect(await agentSwitch()).toMatchObject({ ok: false });
	expect(await r8Request(fixture, cookie, '/api/agents/model/abandon', { session })).toMatchObject({ ok: true });
	herdrChanges({ fail: {}, reconnect: { [pane]: { name: 'lead', session_id: session, status: 'listening', tool: 'antigravity', launch_context: { pane_id: pane } } } });
	expect(await linkAction('unpause')).toMatchObject({ ok: true });
	expect(old.exitCode).toBeNull();
	expect(calls('r')).toHaveLength(0);
}, 30_000);

test('1098 an effort-only switch checks the original model when a replacement comes late', async () => {
	await closed(['--mode', 'plan', '--model', 'gemini-4-neon', '--effort', 'high'], { mode: 'plan' }, undefined, homeProject);
	const old = held = await lateAgy(fixture, { session, pane, name: 'lead', cwd: homeProject, args: ['--mode', 'plan', '--model', 'gemini-4-neon', '--effort', 'high'], says: { staysUnlinked: true } });
	herdrChanges({ screens: { [pane]: [agyScreen()] }, exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
	fixture.setHcom({ agents: [], exit: 2 });
	expect(await agentSwitch({ model: null, effort: 'low' })).toMatchObject({ ok: false });
	expect(given()).toEqual([['--model=gemini-4-neon', '--effort=high', '--effort', 'low']]);
	held = await lateAgy(fixture, { session, pane: 'wA:p-late-other-model', name: 'lead', cwd: homeProject, args: ['--mode', 'plan', '--model', 'gemini-4-carbon', '--effort', 'low'] });
	expect(await agentSwitch({ model: null, effort: null })).toMatchObject({ ok: false, reason: expect.stringContaining('模型') });
	expect(calls('r')).toHaveLength(1);
}, 30_000);

test('1098 HCOM going active at the pause reservation prevents stop and exit', async () => {
	const old = await switchableAgy();
	const release = join(peerDir, session + '-pause-release');
	rmSync(crashMark('reached'), { force: true });
	writeFileSync(crashMark('armed'), JSON.stringify({ boundary: 'pause reserved', release }));
	const pending = agentSwitch();
	try {
		await until(() => existsSync(crashMark('reached')), 12_000, 'pause reserved');
		const file = join(fixture.dir, 'hcom-added.json');
		const records = listed() as { status: string }[];
		records[0].status = 'active';
		writeFileSync(file, JSON.stringify(records));
	} finally {
		rmSync(crashMark('armed'), { force: true });
		writeFileSync(release, '');
	}
	expect(await pending).toMatchObject({ ok: false, reason: expect.stringContaining('等這回合結束') });
	expect(old.exitCode).toBeNull();
	expect(calls('stop')).toHaveLength(0);
	expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(0);
	expect(calls('r')).toHaveLength(0);
}, 30_000);

test('1098 chosen Wake does not inject when HCOM reports the replacement is active', async () => {
	await closed([], { mode: 'plan' }, undefined, homeProject);
	const file = join(fixture.dir, 'hcom.json');
	const plan = JSON.parse(readFileSync(file, 'utf8'));
	fixture.setHcom({ ...plan, resumed: { ...plan.resumed, status: 'active' } });
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	expect(await r8Request(fixture, cookie, '/api/wake', { controllerId: session, text: '保留這句', ...agyChoice })).toMatchObject({
		ok: false, entry: { text: '保留這句' }, reason: expect.stringContaining('訊息沒有送出')
	});
	expect(typed()).toEqual([]);
	expect(calls('r')).toHaveLength(1);
});

for (const route of ['agent', 'controller']) {
	test.each(['model', 'effort'])('1098 saved HCOM %s is required on late ' + route + ' Continue', async (inherited) => {
		await switchableAgy();
		fixture.setHcom({ agents: [], exit: 2 });
		const change = (choice: { model: string | null; effort: string | null }) => route === 'agent'
			? agentSwitch(choice)
			: r8Request(fixture, cookie, '/api/model', { controllerId: session, ...choice });
		const modelOnly = inherited === 'effort';
		const choice = { model: modelOnly ? 'gemini-4-hydrogen' : null, effort: modelOnly ? null : 'low' };
		expect(await change(choice)).toMatchObject({ ok: false });
		expect(given()).toEqual([modelOnly ? ['--model', 'gemini-4-hydrogen'] : ['--effort', 'low']]);
		const pair = { model: choice.model ?? 'gemini-4-neon', effort: choice.effort ?? 'high' };
		const sent = jsonLines(join(fixture.dir, 'board-state', 'sent-log.jsonl'));
		expect(sent).toContainEqual(expect.objectContaining({ kind: 'agy-launch-mark', by: 'dispatching', pair }));
		const wrong = { model: modelOnly ? pair.model : 'gemini-4-carbon', effort: modelOnly ? 'low' : pair.effort };
		held = await lateAgy(fixture, { session, pane: 'wA:p-late-hcom-pair', name: 'lead', cwd: homeProject, args: ['--mode', 'plan', '--model', wrong.model, '--effort', wrong.effort] });
		expect(await change({ model: null, effort: null })).toMatchObject({ ok: false, reason: expect.stringContaining('模型') });
		expect(calls('r')).toHaveLength(1);
	}, 35_000);
}

const occupiedAgy = [
	['draft', '還沒送出的文字'], ['working', '正在工作'], ['blocked', '需要你到終端機確認']
] as const;

for (const route of ['Wake', 'closed resume']) {
	test.each(occupiedAgy)(`1098 ${route} keeps the message when the final HCOM read overlaps %s`, async (status, reason) => {
		if (route === 'Wake') await closed([], { mode: 'plan' }, undefined, homeProject);
		else {
			const closedIds = await closedOrdinaryAgy();
			expect(closedIds.filter((id) => id === session)).toEqual([session]);
			agySaid(fixture.dir, session, { mode: 'plan' });
		}
		herdrChanges({ screens: { [pane]: [agyScreen()] } });
		const plan = JSON.parse(readFileSync(join(fixture.dir, 'hcom.json'), 'utf8'));
		fixture.setHcom({ ...plan, listDelayMs: 300 });
		const reads = () => jsonLines(join(fixture.dir, 'external-calls.jsonl')).filter((args) =>
			args[1] === 'pane' && args[2] === 'read' && args[3] === pane && args.includes('detection')).length;
		const listReads = () => jsonLines(join(fixture.dir, 'hcom-list-calls.jsonl')).length;
		const initialReads = reads();
		const text = '先保留這則訊息';
		const request = route === 'Wake'
			? r8Request(fixture, cookie, '/api/wake', { controllerId: session, text, ...agyChoice })
			: r8Request(fixture, cookie, '/api/agents/closed/resume', { session, text, ...agyChoice });
		await until(() => reads() > initialReads, 17_000, 'initial agy input read');
		const afterScreen = listReads();
		await until(() => listReads() > afterScreen, 5_000, 'next HCOM list');
		if (status === 'draft') herdrChanges({ screens: { [pane]: [agyScreen('剛輸入的草稿')] } });
		else {
			const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
			herdrChanges({ agents: herdr.agents.map((agent: object) => ({ ...agent, agent_status: status })) });
		}
		expect(await request).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
		const sent = jsonLines(join(fixture.dir, 'board-state', 'sent-log.jsonl'));
		expect(sent).toContainEqual(expect.objectContaining({ kind: 'wake', controllerId: session, text }));
		expect(typed()).toEqual([]);
		expect(calls('r')).toHaveLength(1);
	}, 45_000);
}

test.each(['holds', 'changed'])('1098 chosen Wake rechecks before Enter when the literal option prefix %s', async (prefix) => {
	await closed([], { mode: 'plan' }, undefined, homeProject);
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	writeFileSync(join(fixture.dir, 'inject.json'), JSON.stringify({ lead: { sleepMs: 800 } }));
	const request = r8Request(fixture, cookie, '/api/wake', { controllerId: session, text: '--help', ...agyChoice });
	await until(() => typed().length === 1, 17_000, 'HCOM typed the first character without Enter');
	const same = prefix === 'holds';
	herdrChanges({ screens: { [pane]: [agyScreen(same ? '-' : '-another draft')] } });
	const result = await request;
	expect(result).toMatchObject(same ? { ok: true } : { ok: false, entry: { text: '--help' }, reason: expect.stringContaining('還沒送出的文字') });
	expect(typed()).toEqual(same ? ['-', '-help'] : ['-']);
	expect(calls('r')).toHaveLength(1);
}, 35_000);

const planHint = 'Plan mode: research & plan only (shift+tab to cycle)';

/** Same prompt and text in both captures; Herdr's ANSI read marks only the untouched hint with colour 8. */
function agyPlanInput(id: string, styled = true) {
	const ansiInput = `\u001b[0m\u001b[38;5;12m>\u001b[0m ${styled ? `\u001b[0m\u001b[38;5;8m${planHint}\u001b[0m` : planHint}`;
	return { screens: { [id]: [agyScreen(planHint)] }, recent: { [id]: agyScreen(planHint).replace(`> ${planHint}`, ansiInput) } };
}

function agyStartingWithUnknownStatus() {
	const herdrAgent = { pane_id: pane, tab_id: `${pane}-tab`, workspace_id: 'wA', cwd: homeProject, agent: 'agy', agent_status: 'unknown' };
	const plan = JSON.parse(readFileSync(join(fixture.dir, 'hcom.json'), 'utf8'));
	fixture.setHcom({ ...plan, resumedHerdr: herdrAgent });
	herdrChanges(agyPlanInput(pane));
	return herdrAgent;
}

const startupRoutes = ['Wake', 'closed ordinary agent', 'closed controller'] as const;
type StartupRoute = (typeof startupRoutes)[number];

async function setupStartupRoute(route: StartupRoute) {
	if (route === 'closed ordinary agent') expect((await closedOrdinaryAgy()).filter((id) => id === session)).toEqual([session]);
	else {
		await closed([], { mode: 'plan' }, undefined, homeProject);
		if (route === 'closed controller') expect((await seeAgyThenGone()).find((row) => row.id === session)).toMatchObject({ controller: true });
	}
}

function sendStartupMessage(route: StartupRoute, text: string) {
	return route === 'Wake'
		? r8Request(fixture, cookie, '/api/wake', { controllerId: session, text, ...agyChoice })
		: r8Request(fixture, cookie, '/api/agents/closed/resume', { session, text, ...agyChoice });
}

test.each(startupRoutes)('1126 %s resumes while an unrelated fresh agy stays open', async (route) => {
	await setupStartupRoute(route);
	if (route === 'closed ordinary agent') agySaid(fixture.dir, session, { mode: 'plan' });
	held = standaloneAgy([SKIP]);
	const text = '請接回這段對話';
	expect(await sendStartupMessage(route, text)).toMatchObject({ ok: true });
	expect(calls('r')).toHaveLength(1);
	expect(typed()).toEqual([text]);
	expect(held.exitCode).toBeNull();
}, 25_000);

async function resumedAgyPid(): Promise<number> {
	const file = join(fixture.dir, 'herdr.json');
	return until(() => {
		if (!existsSync(join(fixture.dir, 'hcom-added.json'))) return null;
		if (!listed().some((row) => (row as { status: string }).status === 'listening')) return null;
		return JSON.parse(readFileSync(file, 'utf8')).processes?.[pane]?.foreground_processes?.[0]?.pid as number | undefined;
	}, 6_000, 'the new agy process and its HCOM registration');
}

test.each(startupRoutes)('1098 %s waits when Herdr is unknown after HCOM starts listening', async (route) => {
	await setupStartupRoute(route);
	agySaid(fixture.dir, session, { mode: 'plan' });
	const herdrAgent = agyStartingWithUnknownStatus();
	const text = '等輸入框準備好再送';
	const sending = sendStartupMessage(route, text);
	await resumedAgyPid();
	await Bun.sleep(1_500);
	expect(typed()).toEqual([]);
	herdrChanges({ agents: [{ ...herdrAgent, agent_status: 'idle' }], ...agyPlanInput(pane) });
	expect(await sending).toMatchObject({ ok: true });
	expect(typed()).toEqual([text]);
	expect(calls('r')).toHaveLength(1);
}, 20_000);

// Row 43 saw both orders: the footer arrived before idle in trace 1 and after idle in trace 2.
for (const first of ['footer', 'idle']) {
	test.each(startupRoutes)(`1098 %s waits for the complete startup when ${first} arrives first`, async (route) => {
		await setupStartupRoute(route);
		agySaid(fixture.dir, session, { pid: process.pid, mode: 'plan' });
		const herdrAgent = agyStartingWithUnknownStatus();
		const plan = JSON.parse(readFileSync(join(fixture.dir, 'hcom.json'), 'utf8'));
		fixture.setHcom({ ...plan, agyClient: { silent: true } });
		const complete = agyPlanInput(pane);
		const withoutFooter = (screen: string) => screen.slice(0, screen.lastIndexOf('\n'));
		const drawing = { screens: { [pane]: [withoutFooter(complete.screens[pane][0])] }, recent: { [pane]: withoutFooter(complete.recent[pane]) } };
		herdrChanges(drawing);
		const text = '等畫面和新程序都準備好';
		const sending = sendStartupMessage(route, text);
		const pid = await resumedAgyPid();
		await Bun.sleep(500);
		expect(typed()).toEqual([]);
		agySaid(fixture.dir, session, { pid, mode: 'plan' });
		if (first === 'footer') herdrChanges(complete);
		else herdrChanges({ agents: [{ ...herdrAgent, agent_status: 'idle' }] });
		await Bun.sleep(1_150);
		expect(typed()).toEqual([]);
		herdrChanges({ agents: [{ ...herdrAgent, agent_status: 'idle' }], ...complete });
		expect(await sending).toMatchObject({ ok: true });
		expect(typed()).toEqual([text]);
		expect(calls('r')).toHaveLength(1);
	}, 20_000);
}

test('1098 a first message refuses an initial approval even when it clears', async () => {
	await setupStartupRoute('Wake');
	const herdrAgent = agyStartingWithUnknownStatus();
	const plan = JSON.parse(readFileSync(join(fixture.dir, 'hcom.json'), 'utf8'));
	fixture.setHcom({ ...plan, resumedHerdr: { ...herdrAgent, agent_status: 'blocked' } });
	const text = '需要確認時先保留';
	const sending = sendStartupMessage('Wake', text);
	await resumedAgyPid();
	await Bun.sleep(1_100);
	herdrChanges({ agents: [{ ...herdrAgent, agent_status: 'idle' }] });
	expect(await sending).toMatchObject({ ok: false, entry: { text }, reason: expect.stringContaining('需要你到終端機確認') });
	expect(typed()).toEqual([]);
}, 20_000);

test('1098 a slow startup read cannot send after the readiness deadline', async () => {
	await setupStartupRoute('Wake');
	const herdrAgent = agyStartingWithUnknownStatus();
	const plan = JSON.parse(readFileSync(join(fixture.dir, 'hcom.json'), 'utf8'));
	const text = '期限過後不會送出';
	const sending = sendStartupMessage('Wake', text);
	await resumedAgyPid();
	fixture.setHcom({ ...plan, listDelayMs: 1_450 });
	await Bun.sleep(4_450);
	herdrChanges({ agents: [{ ...herdrAgent, agent_status: 'idle' }] });
	expect(await sending).toMatchObject({ ok: false, entry: { text } });
	await Bun.sleep(700);
	expect(typed()).toEqual([]);
	expect(calls('r')).toHaveLength(1);
}, 25_000);

test('1098 an untouched plan hint allows pause and native restart', async () => {
	const old = await switchableAgy();
	herdrChanges(agyPlanInput(pane));
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	expect(old.exitCode).toBeNull();
	expect(await linkAction('relink')).toMatchObject({ ok: true });
	expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(1);
	expect(calls('r')).toHaveLength(1);
}, 25_000);

for (const route of ['Agent', 'controller']) {
	test(`1098 ${route} switch distinguishes the plan hint from an identical draft`, async () => {
		await switchableAgy();
		const change = () => route === 'Agent' ? agentSwitch() : r8Request(fixture, cookie, '/api/model', { controllerId: session, ...agyChoice });
		herdrChanges(agyPlanInput(pane, false));
		expect(await change()).toMatchObject({ ok: false, reason: expect.stringContaining('還沒送出的文字') });
		expect(calls('stop')).toHaveLength(0);
		expect(prompts()).toHaveLength(0);
		herdrChanges(agyPlanInput(pane));
		expect(await change()).toMatchObject({ ok: true, entry: { state: 'done' } });
		expect(calls('stop')).toHaveLength(1);
		expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(1);
		expect(calls('r')).toHaveLength(1);
	}, 25_000);
}

test('1098 Wake gives up at the existing deadline when Herdr stays unknown', async () => {
	await closed([], { mode: 'plan' }, undefined, homeProject);
	agyStartingWithUnknownStatus();
	const text = '仍然沒有送出的文字';
	const start = Date.now();
	const result = await r8Request(fixture, cookie, '/api/wake', { controllerId: session, text, ...agyChoice });
	expect(Date.now() - start).toBeGreaterThanOrEqual(4_000);
	expect(result).toMatchObject({ ok: false, entry: { text }, reason: expect.stringContaining('無法判斷它有沒有在工作') });
	expect(typed()).toEqual([]);
	expect(calls('r')).toHaveLength(1);
}, 20_000);

test('1098 a closed resume keeps the message when the plan hint words were typed as a draft', async () => {
	expect((await closedOrdinaryAgy()).filter((id) => id === session)).toEqual([session]);
	agySaid(fixture.dir, session, { mode: 'plan' });
	herdrChanges(agyPlanInput(pane, false));
	const text = '請保留這則訊息';
	expect(await r8Request(fixture, cookie, '/api/agents/closed/resume', { session, text, ...agyChoice }))
		.toMatchObject({ ok: false, reason: expect.stringContaining('還沒送出的文字') });
	expect(jsonLines(join(fixture.dir, 'board-state', 'sent-log.jsonl')))
		.toContainEqual(expect.objectContaining({ kind: 'wake', controllerId: session, text }));
	expect(typed()).toEqual([]);
	expect(calls('r')).toHaveLength(1);
}, 20_000);

test('1126 suggestion: Wake submits just the requested first message over a suggestion', async () => {
	await setupStartupRoute('Wake');
	const suggestion = 'Could you explain the next step?';
	herdrChanges(agyInputScreens(pane, suggestion, grey(suggestion)));
	const message = 'Show only the final result.';
	expect(await sendStartupMessage('Wake', message)).toMatchObject({ ok: true });
	expect(typed()).toEqual([message]);
	expect(calls('r')).toHaveLength(1);
}, 20_000);

const permissionPath = '/api/agents/permission';
const agyPermission = async () => (await fixture.fetch(`${permissionPath}?session=${session}&client=agy`, { cookie })).json();
const pickAgyMode = async (mode = 'accept-edits', board = fixture, auth = cookie) => {
	const response = await board.fetch(permissionPath, {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, mode, client: 'agy' }), cookie: auth
	});
	return { status: response.status, ...(await response.json()) };
};
const modeKeys = () => {
	const file = join(fixture.dir, 'herdr-calls.jsonl');
	return existsSync(file) ? jsonLines(file).filter((args: string[]) => args[0] === 'agent' && args[1] === 'send-keys') : [];
};
async function modeFixture(input = '', status = 'idle', staysUnlinked = false) {
	const agy = await lateAgy(fixture, { session, pane, name: 'lead', args: [], status, says: { staysUnlinked } });
	held = agy;
	herdrChanges({ screens: { [pane]: [agyScreen(input)] } });
	agySaid(fixture.dir, session, { pid: agy.pid, mode: 'request-review' });
	await fixture.refresh(cookie);
	return agy.pid;
}

test('agy permission preview shows the recorder mode and skip independently without keys', async () => {
	await modeFixture();
	expect(await agyPermission()).toMatchObject({
		client: 'agy', current: 'request-review', skip: false, terminal: 'clear',
		modes: [
			{ id: 'request-review' }, { id: 'auto' }, { id: 'skip-approvals' }
		]
	});
	expect(modeKeys()).toEqual([]);
});

test('agy mode switch confirms each step with the recorder, even when the screen does not name the mode', async () => {
	const pid = await modeFixture();
	const switched = pickAgyMode('auto');
	await until(() => modeKeys().length === 1, 8_000, 'first Shift+Tab');
	agySaid(fixture.dir, session, { pid, mode: 'accept-edits' });
	await until(() => modeKeys().length === 2, 8_000, 'second Shift+Tab');
	agySaid(fixture.dir, session, { pid, mode: 'auto' });
	expect(await switched).toMatchObject({ status: 200, ok: true, entry: { permission: { presses: 2, mode: 'auto', outcome: 'reached' } } });
	expect(await agyPermission()).toMatchObject({ current: 'auto', skip: false });
	const again = await pickAgyMode('auto');
	expect(again).toMatchObject({ status: 200, entry: { permission: { presses: 0, outcome: 'already' } } });
	expect(modeKeys()).toHaveLength(2);
}, 25_000);

for (const [title, mode] of [['unreadable', null], ['unexpected', 'plan'], ['late', 'request-review']] as const) {
	test(`agy stops after one key when its recorder is ${title}`, async () => {
		const pid = await modeFixture();
		const switched = pickAgyMode('auto');
		await until(() => modeKeys().length === 1, 8_000, 'first Shift+Tab');
		agySaid(fixture.dir, session, { pid, mode });
		expect(await switched).toMatchObject({ ok: false, reason: expect.any(String) });
		expect(modeKeys()).toHaveLength(1);
		if (title !== 'unexpected') {
			expect(await pickAgyMode()).toMatchObject({ ok: false });
			expect(modeKeys()).toHaveLength(1);
		}
	}, 20_000);
}

for (const [title, input, status] of [['draft', 'keep me', 'idle'], ['busy', '', 'working'], ['dialog', '', 'blocked'], ['unknown', '', 'unknown']]) {
	test(`agy refuses a permission switch at a ${title} without sending a key`, async () => {
		await modeFixture(input, status);
		expect(await pickAgyMode()).toMatchObject({ ok: false, reason: expect.any(String) });
		expect(modeKeys()).toEqual([]);
	});
}

const agyDialog = [
	'─'.repeat(45), 'Requesting permission for:', '   /usr/bin/printf LAT_APPROVAL_PROBE',
	'Run this command?', '> 1. Yes, run command', '  2. Yes, and always allow in this conversation',
	'  3. Yes, and always allow', '  4. No, cancel',
	'  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command', 'esc to cancel   Gemini Helium · low · ⚑ 1 needs you'
].join('\n');

test('agy permission preview shows a fresh dialog mark and clears it when the dialog closes', async () => {
	await modeFixture();
	herdrChanges({ screens: { [pane]: [agyDialog] } });
	expect(await agyPermission()).toMatchObject({ terminal: 'waiting' });
	const file = join(fixture.dir, 'herdr.json');
	const { agents } = JSON.parse(readFileSync(file, 'utf8'));
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	expect(await agyPermission()).toMatchObject({ terminal: 'clear' });
	herdrChanges({ agents: agents.map((agent: object) => ({ ...agent, agent_status: 'unknown' })), screens: { [pane]: ['partial repaint'] } });
	expect(await agyPermission()).toMatchObject({ terminal: 'unknown' });
});

test('agy permission preview reads a clipped composer and keeps a subsequent quota menu unknown', async () => {
	await modeFixture('', 'done');
	const footer = 'Gemini Neon M · ~/LoopAgentTeams · Ctx 15W · 5';
	const rule = '─'.repeat(46);
	herdrChanges({ screens: { [pane]: [[rule, '>', rule, footer].join('\n')] } });
	expect(await agyPermission()).toMatchObject({ terminal: 'clear' });
	herdrChanges({ screens: { [pane]: [[
		'Quota limit reached  (Google AI Pro)', '', '> Upgrade to AI Ultra', '  Add AI credits', '  Switch model',
		'  Not now', '  Wait until quota resets 8:00 PM', '', 'Keyboard: ↑/↓ Navigate  enter Select  esc Close', '', footer
	].join('\n')] } });
	expect(await agyPermission()).toMatchObject({ terminal: 'unknown' });
	expect(modeKeys()).toEqual([]);
});

test('agy treats a grey mode hint as empty but refuses the same words typed as a draft', async () => {
	const pid = await modeFixture();
	const hint = 'Accept-edits mode: file edits auto-approved (shift+tab to cycle)';
	agySaid(fixture.dir, session, { pid, mode: 'accept-edits' });
	herdrChanges({ screens: { [pane]: [agyScreen(hint)] }, recent: { [pane]: agyScreen(hint) } });
	expect(await pickAgyMode('auto')).toMatchObject({ ok: false, reason: expect.stringContaining('還沒送出的文字') });
	expect(modeKeys()).toEqual([]);
	herdrChanges({ recent: { [pane]: agyScreen(`\x1b[38;5;8m${hint}\x1b[0m`) } });
	const switched = pickAgyMode('auto');
	await until(() => modeKeys().length === 1, 8_000, 'press at the untouched hint');
	agySaid(fixture.dir, session, { pid, mode: 'auto' });
	expect(await switched).toMatchObject({ ok: true });
}, 20_000);

test('1126 suggestion: a grey next sentence permits a permission change', async () => {
	const pid = await modeFixture();
	agySaid(fixture.dir, session, { pid, mode: 'accept-edits' });
	const suggestion = 'Please show the commands I need.';
	herdrChanges(agyInputScreens(pane, suggestion, grey(suggestion)));
	const switched = pickAgyMode('auto');
	const pressed = await Promise.race([
		switched.then(() => false), until(() => modeKeys().length === 1, 8_000, 'press at the untouched suggestion').then(() => true)
	]);
	expect(pressed).toBe(true);
	agySaid(fixture.dir, session, { pid, mode: 'auto' });
	expect(await switched).toMatchObject({ ok: true });
}, 20_000);

test('an agy and a Claude with the same session ID both offer auto on their own permission routes', async () => {
	const pid = await modeFixture();
	const { agents, screens } = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
	const claude = { ...agents[0], agent: 'claude', agent_session: { value: session }, pane_id: 'wA:p-claude' };
	herdrChanges({ agents: [claude, ...agents], screens: { ...screens, [claude.pane_id]: ['unreadable Claude'] } });
	await fixture.refresh(cookie);
	expect(await agyPermission()).toMatchObject({ client: 'agy', current: 'request-review' });
	expect((await fixture.fetch(`${permissionPath}?session=${session}`, { cookie })).status).toBe(404);
	expect(await r8Request(fixture, cookie, permissionPath, { session, mode: 'auto' })).toMatchObject({ ok: false });
	expect(modeKeys()).toEqual([]);
	const switched = pickAgyMode('auto');
	await until(() => modeKeys().length === 1, 8_000, 'key in the agy pane');
	agySaid(fixture.dir, session, { pid, mode: 'accept-edits' });
	await until(() => modeKeys().length === 2, 8_000, 'second key in the agy pane');
	agySaid(fixture.dir, session, { pid, mode: 'auto' });
	expect(await switched).toMatchObject({ ok: true });
	expect(modeKeys()).toEqual(Array(2).fill(['agent', 'send-keys', pane, 'shift+tab']));
}, 25_000);

for (const [title, screen] of [['draft', agyScreen('keep this draft')], ['dialog', agyDialog], ['unreadable frame', 'drawing']]) {
	test(`agy rechecks for a ${title} before a second mode press`, async () => {
		const pid = await modeFixture();
		const switched = pickAgyMode('auto');
		await until(() => modeKeys().length === 1, 8_000, 'initial key');
		herdrChanges({ screens: { [pane]: [screen] } });
		agySaid(fixture.dir, session, { pid, mode: 'accept-edits' });
		expect(await switched).toMatchObject({ ok: false, entry: { permission: { mode: 'accept-edits', presses: 1 } } });
		expect(modeKeys()).toHaveLength(1);
	}, 20_000);
}

test('the preview board cannot press or pause while the live board is confirming an agy key', async () => {
	const pid = await modeFixture();
	const barrier = { ready: join(fixture.dir, session + '-key-ready'), release: join(fixture.dir, session + '-key-release') };
	herdrChanges({ barriers: { 'agent send-keys': barrier } });
	const peer = await r8Preview();
	try {
		const peerCookie = await peer.login();
		await peer.refresh(peerCookie);
		const switched = pickAgyMode();
		await until(() => existsSync(barrier.ready), 8_000, 'first key reached Herdr');
		const [competing, pause] = await Promise.all([
			pickAgyMode('auto', peer, peerCookie),
			r8Request(peer, peerCookie, '/api/agents/pause', { session })
		]);
		expect(competing).toMatchObject({ ok: false });
		expect(pause).toMatchObject({ ok: false });
		agySaid(fixture.dir, session, { pid, mode: 'accept-edits' });
		writeFileSync(barrier.release, '');
		expect(await switched).toMatchObject({ ok: true });
		expect(modeKeys()).toHaveLength(1);
		expect(calls('stop')).toEqual([]);
	} finally {
		writeFileSync(barrier.release, '');
		await peer.cleanup();
	}
}, 25_000);

test('an agy that closed after the key cannot be pressed a second time', async () => {
	await modeFixture();
	const switched = pickAgyMode('auto');
	await until(() => modeKeys().length === 1, 8_000, 'key dispatched');
	held?.kill();
	await held?.exited;
	expect(await switched).toMatchObject({ ok: false, entry: { permission: { presses: 1 } } });
	expect(modeKeys()).toHaveLength(1);
}, 20_000);

for (const stage of ['permission reserved', 'permission before press', 'permission confirmed'] as const) {
	test(`agy mode claim recovers after the board exits at ${stage}`, async () => {
		const pid = await modeFixture();
		const armed = join(peerDir, 'crash-armed.json');
		const reached = join(peerDir, 'crash-reached.json');
		rmSync(reached, { force: true });
		writeFileSync(armed, JSON.stringify({ boundary: stage }));
		const initial = pickAgyMode('auto').catch(() => null);
		let stopped = false;
		try {
			if (stage === 'permission confirmed') {
				await until(() => modeKeys().length === 1, 8000, 'first key before confirmation');
				agySaid(fixture.dir, session, { pid, mode: 'accept-edits' });
			}
			await until(() => existsSync(reached), 8000, stage);
			await fixture.stop();
			stopped = true;
			await initial;
			await fixture.start();
			stopped = false;
			if (stage === 'permission before press') {
				expect(await pickAgyMode()).toMatchObject({ ok: false, reason: expect.stringContaining('結果不明') });
				expect(modeKeys()).toEqual([]);
				return;
			}
			const next = pickAgyMode(stage === 'permission confirmed' ? 'accept-edits' : 'request-review');
			expect(await next).toMatchObject({ ok: true, entry: { permission: { outcome: 'already', presses: 0 } } });
			expect(modeKeys()).toHaveLength(stage === 'permission confirmed' ? 1 : 0);
		} finally {
			rmSync(armed, { force: true });
			rmSync(reached, { force: true });
			if (stopped) await fixture.start();
		}
	}, 25000);
}

test('a late agy status record after board restart settles the expected step without replay', async () => {
	const pid = await modeFixture();
	const initial = pickAgyMode('auto').catch(() => null);
	await until(() => modeKeys().length === 1, 8000, 'key dispatched');
	await fixture.stop();
	await initial;
	await fixture.start();
	agySaid(fixture.dir, session, { pid, mode: 'accept-edits' });
	expect(await agyPermission()).toMatchObject({ current: null, lastSwitch: expect.stringContaining('尚未確認') });
	expect(await agyPermission()).toMatchObject({ current: null, lastSwitch: expect.stringContaining('尚未確認') });
	expect(await pickAgyMode()).toMatchObject({ ok: false, reason: expect.stringContaining('已確認上次按鍵') });
	expect(await pickAgyMode()).toMatchObject({ ok: true, entry: { permission: { outcome: 'already', presses: 0 } } });
	expect(modeKeys()).toHaveLength(1);
}, 25000);

test('the agy roster clears a dialog on a newer light poll even if an older full read finishes later', async () => {
	await modeFixture();
	herdrChanges({ screens: { [pane]: [agyDialog] } });
	const terminal = (snapshot: Awaited<ReturnType<Fixture['refresh']>> | undefined) =>
		snapshot?.agents.find((agent) => agent.id === session)?.agyTerminal;
	expect(terminal(await fixture.refresh(cookie))).toBe('waiting');
	const stream = fixture.watch(cookie);
	const barrier = { ready: join(fixture.dir, session + '-read-ready'), release: join(fixture.dir, session + '-read-release') };
	herdrChanges({ barriers: { 'pane read': barrier } });
	const older = fixture.refresh(cookie);
	try {
		await until(() => existsSync(barrier.ready), 6000, 'older terminal read waiting');
		herdrChanges({ barriers: {}, screens: { [pane]: [agyScreen()] } });
		await until(() => terminal(stream.latest()) === 'clear', 10000, 'next light terminal poll clears waiting');
	} finally {
		writeFileSync(barrier.release, '');
		await older;
	}
	expect(terminal(stream.latest())).toBe('clear');
	stream.close();
}, 25000);

test('R1 an unconfirmed key bars Wake after the agy exits despite an older valid mode', async () => {
	await closed([], { mode: 'auto' }, undefined, homeProject);
	const pid = await modeFixture();
	agySaid(fixture.dir, session, { pid, mode: 'auto' });
	const operation = pickAgyMode('plan');
	await until(() => modeKeys().length === 1, 8000, 'one key before the missed record');
	herdrChanges({ screens: { [pane]: [agyScreen(planHint)] } });
	expect(await operation).toMatchObject({ ok: false });
	const preview = await agyPermission();
	held?.kill();
	await held?.exited;
	writeFileSync(join(fixture.dir, 'hcom-added.json'), '[]');
	herdrChanges({ agents: [], panes: [], tabs: [], processes: {}, screens: {} });
	back();
	await fixture.refresh(cookie);
	expect(await wake('Do not deliver')).toMatchObject({ status: 409, reason: expect.stringContaining(`agy --conversation ${session}`) });
	expect(given()).toEqual([]);
	expect(typed()).toEqual([]);
	expect(preview).toMatchObject({ current: null, lastSwitch: expect.stringContaining('auto mode') });

	// A new manual launch of the same conversation establishes its own permission record.
	pane = 'wA:p-manual-r1';
	const fresh = await modeFixture('', 'idle', true);
	expect(fresh).not.toBe(pid);
	expect(await agyPermission()).toMatchObject({ current: null, lastSwitch: expect.stringContaining('尚未確認') });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	expect(await agyPermission()).toMatchObject({ current: 'request-review' });
}, 25000);

test('R1 fresh linked work prevents a key even when Herdr still shows an idle box', async () => {
	await modeFixture();
	const path = join(fixture.dir, 'hcom-added.json');
	const agents = JSON.parse(readFileSync(path, 'utf8'));
	writeFileSync(path, JSON.stringify(agents.map((agent: object) => ({ ...agent, status: 'active' }))));
	expect(await pickAgyMode()).toMatchObject({ ok: false, reason: expect.stringContaining('尚未閒置') });
	expect(modeKeys()).toEqual([]);
}, 15000);

test('R1 a wrapped approval remains visible and a newer input clears retained approval text', async () => {
	await modeFixture();
	const wrapped = agyDialog.replace('LAT_APPROVAL_PROBE', Array(12).fill('wrapped command argument').join('\n'));
	herdrChanges({ screens: { [pane]: [wrapped] } });
	expect((await fixture.refresh(cookie)).agents.find((agent) => agent.id === session)?.agyTerminal).toBe('waiting');
	expect(await agyPermission()).toMatchObject({ terminal: 'waiting' });
	herdrChanges({ screens: { [pane]: [agyDialog + '\n' + agyScreen()] } });
	expect(await agyPermission()).toMatchObject({ terminal: 'clear' });
}, 15000);

test('R1 a stable post-press unexpected mode stops switching and releases other controls', async () => {
	const pid = await modeFixture();
	const operation = pickAgyMode('auto');
	await until(() => modeKeys().length === 1, 8000, 'one key');
	const second = (Math.floor(Date.now() / 1000) + 1) * 1000;
	await until(() => Date.now() >= second, 2000, 'a recorder second after dispatch');
	agySaid(fixture.dir, session, { pid, mode: 'plan' });
	expect(await operation).toMatchObject({ ok: false, entry: { permission: { mode: 'plan', presses: 1 } } });
	expect(await pickAgyMode('plan')).toMatchObject({ ok: true, entry: { permission: { outcome: 'already' } } });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	expect(modeKeys()).toHaveLength(1);
}, 20000);


test('R1 repeating the old mode in a newer recorder entry does not settle an unknown press', async () => {
	const pid = await modeFixture();
	const operation = pickAgyMode('auto');
	await until(() => modeKeys().length === 1, 8000, 'one key');
	const second = (Math.floor(Date.now() / 1000) + 1) * 1000;
	await until(() => Date.now() >= second, 2000, 'a recorder second after dispatch');
	agySaid(fixture.dir, session, { pid, mode: 'request-review' });
	expect(await operation).toMatchObject({ ok: false });
	expect(await agyPermission()).toMatchObject({ current: null, lastSwitch: expect.stringContaining('default mode') });
	expect(await linkAction('pause')).toMatchObject({ ok: false, reason: expect.stringContaining('上次切換') });
	expect(modeKeys()).toHaveLength(1);
}, 20000);

test('R1 a new choice reconciles a post-timeout unexpected mode without another key', async () => {
	const pid = await modeFixture();
	const operation = pickAgyMode('auto');
	await until(() => modeKeys().length === 1, 8000, 'one key');
	expect(await operation).toMatchObject({ ok: false });
	agySaid(fixture.dir, session, { pid, mode: 'plan' });
	expect(await pickAgyMode('plan')).toMatchObject({ ok: false, reason: expect.stringContaining('其他模式') });
	expect(await linkAction('pause')).toMatchObject({ ok: true });
	expect(modeKeys()).toHaveLength(1);
}, 20000);

test('R1 a linked agy with established HCOM lag can still switch at its empty prompt', async () => {
	const pid = await modeFixture();
	const path = join(fixture.dir, 'hcom-added.json');
	const agents = JSON.parse(readFileSync(path, 'utf8'));
	writeFileSync(path, JSON.stringify(agents.map((agent: object) => ({ ...agent, status: 'active' }))));
	await untilTold(async () => (await fixture.refresh(cookie)).agents.some((agent) =>
		agent.id === session && agent.status === 'idle' && agent.statusSource === 'hcom'), 6000, 'the roster confirms HCOM lag');
	const operation = pickAgyMode();
	await until(() => modeKeys().length === 1, 8000, 'a key in the idle prompt');
	agySaid(fixture.dir, session, { pid, mode: 'accept-edits' });
	expect(await operation).toMatchObject({ ok: true });
}, 20000);

for (const action of ['pause', 'restart', 'model switch'] as const) {
	test(`R2 a late different mode can be reconciled directly by ${action}`, async () => {
		const old = await switchableAgy();
		if (action === 'restart') expect(await linkAction('pause')).toMatchObject({ ok: true });
		agySaid(fixture.dir, session, { pid: old.pid, mode: 'request-review' });
		const operation = pickAgyMode('auto');
		await until(() => modeKeys().length === 1, 8000, 'one uncertain key');
		expect(await operation).toMatchObject({ ok: false });
		agySaid(fixture.dir, session, { pid: old.pid, mode: 'plan' });
		expect(await agyPermission()).toMatchObject({ current: null, lastSwitch: expect.stringContaining('plan mode') });

		const direct = action === 'model switch' ? await agentSwitch() : await linkAction(action === 'restart' ? 'relink' : 'pause');
		expect(direct).toMatchObject({ ok: true });
		expect(modeKeys()).toHaveLength(1);
		if (action !== 'pause') {
			expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(1);
			expect(calls('r')).toHaveLength(1);
		}
	}, 30000);
}

for (const mode of ['request-review', null]) {
	test(`R2 direct Pause leaves a late ${mode ?? 'unreadable'} record unresolved`, async () => {
		const pid = await modeFixture();
		const operation = pickAgyMode('auto');
		await until(() => modeKeys().length === 1, 8000, 'one uncertain key');
		expect(await operation).toMatchObject({ ok: false });
		agySaid(fixture.dir, session, { pid, mode });
		expect(await linkAction('pause')).toMatchObject({ ok: false, reason: expect.stringContaining('上次切換') });
		expect(await agyPermission()).toMatchObject({ current: null, lastSwitch: expect.any(String) });
		expect(modeKeys()).toHaveLength(1);
		expect(calls('stop')).toEqual([]);
	}, 20000);
}

for (const controller of [false, true]) {
	test(`merge voice tools follow terminal approval for an agy ${controller ? 'controller' : 'agent'}`, async () => {
		if (controller) await closed([], { mode: 'request-review' });
		await modeFixture();
		const other = fixture.bound('other', 'other', { questions: [question({ title: '保留這一題' })] });
		fixture.list([...fixture.listed(), other]);
		fixture.setHcom({ agents: [{ name: other.hcom_name, tool: 'claude', session_id: other.session_id, status: 'listening' }] });
		mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
		writeFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({
			kind: 'user', text: '讀取狀態', time: new Date().toISOString()
		}) + '\n');
		const context: VoiceToolContext = {
			listed: () => {},
			signal: new AbortController().signal,
			async board(method, path) {
				const response = await fixture.fetch(path, { method, cookie });
				return { status: response.status, body: await response.json() };
			}
		};
		const statusTool = VOICE_TOOLS.find((tool) => tool.name === 'board_status') as VoiceReadTool;
		const progressTool = VOICE_TOOLS.find((tool) => tool.name === 'read_progress') as VoiceReadTool;
		const states = [
			[agyDialog, '等你到終端機確認'],
			['partial repaint', '無法判斷終端機狀態'],
			[agyScreen(), controller ? '已交付' : '閒置']
		];
		for (const [screen, label] of states) {
			herdrChanges({ screens: { [pane]: [screen] } });
			await fixture.refresh(cookie);
			const status = await statusTool.run({}, context);
			const progress = await progressTool.run({ target: session }, context);
			expect(status).toMatchObject({ ok: true, data: {
				waiting_question_count: 1, waiting_questions: [expect.objectContaining({ title: '保留這一題' })],
				[controller ? 'controllers' : 'agents']: expect.arrayContaining([expect.objectContaining({
					id: session, status: label, ...(controller && { waiting_questions: 0 })
				})])
			} });
			expect(status.ok && status.data).not.toHaveProperty('agent_prompts_waiting');
			expect(progress).toMatchObject({ ok: true, data: { status: label } });
		}
	}, 30000);
}

/** An already approved event and saved park, restored by the board's normal startup. */
async function parkedEvent(extra: object | null = {}) {
	await closed([], {});
	await fixture.stop();
	const root = join(fixture.serverEnv().LAT_BOARD_STATE_DIR, 'automation');
	const proposalId = randomUUID().replaceAll('-', '').slice(0, 12);
	const id = `proposal-${proposalId}`;
	const folder = homeProject;
	const at = new Date().toISOString();
	mkdirSync(join(root, 'away'), { recursive: true });
	writeFileSync(join(root, id + '.json'), JSON.stringify({
		id, name: '等檔案', trigger: 'event', createdAt: at, updatedAt: at,
		event: { event: { type: 'file', path: join(folder, id + '.ready') }, deadlineMinutes: 1440, repeat: false, handoff: 'resume' },
		source: { kind: 'proposal', proposalId, proposer: { name: 'lead', client: 'agy', sessionId: session, role: 'controller', folder }, proposedAt: at, approvedAt: at, deviceId: 'phone', passkeyId: 'test-passkey' }
	}));
	if (extra) writeFileSync(join(root, 'away', id + '.json'), JSON.stringify({
		version: 1, taskId: id, sessionId: session, hcomName: 'lead', client: 'agy',
		pane: 'wA:p-old', workspace: 'wA', pausedAt: at, ...extra
	}));
	await fixture.start();
	cookie = await fixture.login();
	return id;
}

async function triggerEvent(id: string) {
	const response = await fixture.fetch(`/api/automation/${id}/trigger`, { method: 'POST', headers: { 'content-type': 'application/json' }, cookie });
	expect(response.status).toBe(202);
}

async function eventOutcome(id: string) {
	return eventually(async () => {
		const snapshot = await (await fixture.fetch('/api/automation', { cookie })).json();
		const handoff: { status: string; reason?: string } | undefined = snapshot.tasks.find((entry: { task: { id: string } }) => entry.task.id === id)?.runs[0]?.handoff;
		return handoff && handoff.status !== 'handing' ? handoff : undefined;
	}, 'the event handoff to settle', 15_000);
}

test('the parked agy receives its owning event on the original conversation once', async () => {
	const id = await parkedEvent();
	expect((await wake()).status).toBe(409);
	writeFileSync(join(homeProject, id + '.ready'), 'first event');
	expect(await eventOutcome(id)).toMatchObject({ status: 'handed' });
	expect(calls('r')).toHaveLength(1);
	expect(calls('r')[0][1]).toBe(session);
	expect(typed()).toEqual([expect.stringContaining(id)]);
	expect(existsSync(join(fixture.serverEnv().LAT_HCOM_PAUSED_DIR, session + '.json'))).toBe(false);
}, 30_000);

test('an agy event that is lost when the client exits keeps its park and can be retried', async () => {
	const id = await parkedEvent();
	fixture.setHcom({
		agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: pane } },
		prompt: { lost: true, afterMs: 800 }
	});
	await triggerEvent(id);
	expect(await eventOutcome(id)).toMatchObject({ status: 'failed' });
	expect(calls('r')).toHaveLength(1);
	expect(typed()).toHaveLength(1);
	expect(existsSync(join(fixture.serverEnv().LAT_HCOM_PAUSED_DIR, session + '.json'))).toBe(true);
}, 30_000);

test('a manual retry after restart reconciles its own late transcript entry without resending', async () => {
	const id = await parkedEvent();
	fixture.setHcom({
		agents: [], agyClient: {}, resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: pane } },
		prompt: { silent: true }
	});
	writeFileSync(join(fixture.dir, 'inject.json'), JSON.stringify({ lead: { sleepMs: 2_000 } }));
	await triggerEvent(id);
	expect(await eventOutcome(id)).toMatchObject({ status: 'unknown' });
	expect(existsSync(join(fixture.serverEnv().LAT_HCOM_PAUSED_DIR, session + '.json'))).toBe(true);
	expect(typed()).toHaveLength(1);
	appendFileSync(join(fixture.dir, 'transcripts', session + '.jsonl'), JSON.stringify({
		kind: 'user', time: new Date().toISOString(), text: '/plan ' + typed()[0]
	}) + '\n');
	await fixture.stop();
	await fixture.start();
	cookie = await fixture.login();
	writeFileSync(join(fixture.dir, 'inject.json'), '{}');
	const retry = await fixture.fetch(`/api/automation/${id}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, cookie });
	expect(retry.status).toBe(202);
	expect(await eventOutcome(id)).toMatchObject({ status: 'handed' });
	expect(calls('r')).toHaveLength(1);
	expect(typed()).toHaveLength(1);
	expect(existsSync(join(fixture.serverEnv().LAT_HCOM_PAUSED_DIR, session + '.json'))).toBe(false);
}, 35_000);

test('an event cannot resume a parked agy while its closing process is still alive', async () => {
	held = Bun.spawn(['sleep', '30'], { stdio: ['ignore', 'ignore', 'ignore'] });
	const pid = held.pid;
	const ticks = Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[19]);
	const id = await parkedEvent({ agyProcess: { pid, ticks }, closeDispatched: true });
	await triggerEvent(id);
	// The fixture's whole first-message resume fits within this window. It must stay
	// blocked even though neither fake roster lists the closing process.
	await Bun.sleep(2_000);
	expect(calls('r')).toHaveLength(0);
	held.kill();
	await held.exited;
	expect(await eventOutcome(id)).toMatchObject({ status: 'handed' });
	expect(calls('r')).toHaveLength(1);
}, 30_000);

test('an agy event before park reaches the verified live original conversation', async () => {
	const id = await parkedEvent(null);
	held = await lateAgy(fixture, { session, pane, name: 'lead', args: ['--mode', 'plan'], cwd: homeProject });
	herdrChanges({ screens: { [pane]: [agyScreen()] } });
	await triggerEvent(id);
	expect(await eventOutcome(id)).toMatchObject({ status: 'handed' });
	expect(calls('r')).toEqual([]);
	expect(typed()).toEqual([expect.stringContaining(id)]);
}, 30_000);

test('unreadable agy permission evidence prevents event resume and preserves the park', async () => {
	const id = await parkedEvent();
	writeFileSync(join(fixture.dir, 'usage', session + '.json'), 'invalid');
	await triggerEvent(id);
	expect(await eventOutcome(id)).toMatchObject({ status: 'failed', reason: expect.stringContaining('權限模式') });
	expect(calls('r')).toEqual([]);
	expect(typed()).toEqual([]);
	expect(existsSync(join(fixture.serverEnv().LAT_HCOM_PAUSED_DIR, session + '.json'))).toBe(true);
}, 30_000);

test('an online handoff timeout notice asks the user to verify delivery before retry', () => {
	expect(eventNoticeText('handoff-unknown')).toMatch(/確認.*再重試/);
});

test('agy switch aliases accepted from both pages survive a board restart', async () => {
	await switchableAgy({ exitDelayMs: 2_000 });
	const first = randomUUID();
	const second = randomUUID();
	const read = async (path: string, identity: object, requestId?: string) => {
		const query = new URLSearchParams({ ...identity, ...(requestId ? { requestId } : { recovery: '1' }) });
		const response = await fixture.fetch(path + '?' + query, { cookie });
		expect(response.status).toBe(200);
		return response.json();
	};
	const one = r8Request(fixture, cookie, '/api/agents/model', { session, ...agyChoice, requestId: first });
	await untilTold(async () => (await read('/api/model', { controller: session }, first)).state === 'pending', 8_000, 'controller sees the agent press');
	const two = r8Request(fixture, cookie, '/api/model', { controllerId: session, ...agyChoice, requestId: second });
	await untilTold(async () => (await read('/api/agents/model', { session }, second)).state === 'pending', 8_000, 'agent sees the controller press');
	expect(await read('/api/model', { controller: session })).toMatchObject({ state: 'pending' });
	const [a, b] = await Promise.all([one, two]);
	expect(a).toMatchObject({ ok: true, entry: { state: 'done' } });
	expect(b).toMatchObject({ ok: true, operationId: a.operationId, entry: { id: a.entry.id } });
	expect(calls('r')).toHaveLength(1);

	await fixture.stop();
	await fixture.start();
	cookie = await fixture.login();
	const completed = { state: 'finished', answer: { ok: true, operationId: a.operationId, entry: { id: a.entry.id, state: 'done' } } };
	expect(await read('/api/model', { controller: session }, first)).toMatchObject(completed);
	expect(await read('/api/agents/model', { session }, second)).toMatchObject(completed);
	expect(await read('/api/model', { controller: session })).toMatchObject(completed);
	expect(await r8Request(fixture, cookie, '/api/agents/model', { session, ...agyChoice, requestId: second })).toMatchObject(completed.answer);
	expect(await r8Request(fixture, cookie, '/api/agents/model', { session, ...agyChoice, effort: 'high', requestId: second })).toMatchObject({ ok: false });
	expect(calls('r')).toHaveLength(1);
}, 35_000);


for (const [name, footer, carriedEffort, applied] of [
	['same setting', 'Gemini Hydrogen M', null, true],
	['terminal effort changed', 'Gemini Hydrogen L', null, false],
	['terminal model changed', 'Gemini Neon M', null, false],
	['model-only pick carries the high effort', 'Gemini Hydrogen M', 'high', false],
	['truncated footer', 'Gemini Hydrogen M…', null, false],
	['unknown model label', 'Gemini Mystery M', null, false]
] as const) {
	test(`agy same-setting check follows the pane (${name})`, async () => {
		const model = 'gemini-4-hydrogen';
		await switchableAgy({}, ['--model', model, '--effort', 'medium']);
		herdrChanges({ screens: { [pane]: [agyScreen().replace('Gemini Helium L', footer)] } });
		if (carriedEffort) writeFileSync(join(fixture.dir, 'transcripts', session + '.current.json'),
			JSON.stringify({ model: 'gemini-4-neon', effort: carriedEffort, time: new Date(Date.now() - 60_000).toISOString() }));
		const choice = { model, effort: carriedEffort === null ? 'medium' : null };
		const answer = await r8Request(fixture, cookie, '/api/agents/model', { session, ...choice, requestId: randomUUID() });
		expect(calls('r')).toHaveLength(applied ? 0 : 1);
		expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(applied ? 0 : 1);
		expect(answer).toMatchObject(applied ? { ok: true, reason: '已是這個設定', alreadySet: choice }
			: { ok: true, entry: { state: 'done' } });
	}, 35_000);
}

for (const [scenario, folder] of [
	['default model', '/tmp'],
	['shortened folder', '~/…/project'],
	['literal folder dots', '~/proj...old'],
	['one-frame repaint', '/tmp']
] as const) {
	test(`agy avoids a redundant restart with ${scenario}`, async () => {
		const model = scenario === 'default model' ? null : 'gemini-4-hydrogen';
		const effort = 'medium';
		await switchableAgy({}, [...(model ? ['--model', model] : []), '--effort', effort]);
		if (!model) {
			const events = join(fixture.dir, 'hcom-events.jsonl');
			const rows = jsonLines(events);
			for (const row of rows) if (row.data?.snapshot) row.data.snapshot.launch_args = JSON.stringify(['--mode', 'plan', '--effort', effort]);
			writeFileSync(events, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
		}
		const screen = agyScreen().replace('Gemini Helium L', 'Gemini Hydrogen M').replace('/tmp', folder);
		herdrChanges({ screens: { [pane]: [screen] }, ...(scenario === 'one-frame repaint' && {
			// The comparison read follows the two idle checks, each of which twice reads the pane.
			detectionRepaint: { pane, after: 5, frame: screen.slice(0, screen.lastIndexOf('\n')) }
		}) });
		const choice = { model, effort };
		const answer = await r8Request(fixture, cookie, '/api/agents/model', { session, ...choice, requestId: randomUUID() });
		expect(calls('r')).toHaveLength(0);
		expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(0);
		expect(answer).toMatchObject({ ok: true, alreadySet: choice });
	}, 25_000);
}

const observedAgyFamilies = [...DEFAULT_MODEL_OPTIONS.agy.models, 'gemini-helium'];

test('agy pane matching needs a complete footer and compares exact known labels', () => {
	const names = [
		['Gemini Hydrogen', 'gemini-4-hydrogen'], ['Gemini Neon', 'gemini-4-neon'],
		['Gemini Carbon', 'gemini-4-carbon'], ['Gemini Helium', 'gemini-helium'],
		['Claude Opus 5.5', 'claude-opus-5-5'], ['Claude Sonnet 5.5', 'claude-sonnet-5-5']
	];
	for (const [label, model] of names) {
		const screen = agyScreen().replace('Gemini Helium L', label + ' M');
		expect(agyPaneSettingsMatch({}, screen, { model, effort: 'medium' }, observedAgyFamilies)).toBe(true);
		expect(agyPaneSettingsMatch({}, screen, { model, effort: 'low' }, observedAgyFamilies)).toBe(false);
	}
	const expected = { model: 'gemini-helium', effort: 'low' };
	expect(agyPaneSettingsMatch({}, agyBackgroundScreen(), expected, observedAgyFamilies)).toBe(true);
	for (const screen of [
		'agy said Gemini Helium L · /tmp · 5h 100% · 7d 26%',
		agyScreen() + '\nSelect model',
		agyScreen().replace('L · /tmp', 'L\n · /tmp'),
		agyScreen().replace('Helium', 'Heli…'),
		agyScreen().replace('Helium', 'Mystery'),
		agyScreen().replace('Gemini Helium', 'constructor')
	]) {
		expect(agyPaneSettingsMatch({}, screen, expected, observedAgyFamilies)).toBe(false);
		expect(agyPaneSettingsMatch({}, screen, { model: null, effort: 'low' }, observedAgyFamilies)).toBe(false);
	}
});

test('agy compares only known launch fields for every folder spelling', () => {
	const folders = ['my project', '工作·專案', '工作 · 專案', '~/parent/child', 'proj...old', '~/…/project', '工作專案', 'Gemini Neon H', ''];
	const models = [[null, true], ['gemini-helium', true], ['gemini-4-neon', false]] as const;
	const efforts = [[null, true], ['low', true], ['medium', false]] as const;
	for (const folder of folders) {
		const screen = agyScreen().replace('/tmp', () => folder);
		for (const [model, modelMatches] of models) {
			for (const [effort, effortMatches] of efforts) {
				expect({ folder, model, effort, matches: agyPaneSettingsMatch({}, screen, { model, effort }, observedAgyFamilies) })
					.toEqual({ folder, model, effort, matches: modelMatches && effortMatches });
			}
		}
	}
	for (const prefix of ['Gemini Unknown L', 'Gemini Helium Z', 'Gemini Heli… L']) {
		const screen = agyScreen().replace('Gemini Helium L', prefix).replace('/tmp', 'Gemini Helium L');
		expect(agyPaneSettingsMatch({}, screen, { model: null, effort: null }, observedAgyFamilies)).toBe(false);
	}
});


for (const action of ['abandon', 'continue']) {
	test(`latest agy recovery follows ${action} and keeps the exact failed press`, async () => {
		await switchableAgy();
		const file = join(fixture.dir, 'hcom.json');
		const plan = JSON.parse(readFileSync(file, 'utf8'));
		writeFileSync(file, JSON.stringify({ ...plan, stop: { herdrScreen: { [pane]: [agyScreen('draft')] } } }));
		const requestId = randomUUID();
		const endpoint = '/api/agents/model';
		const first = await r8Request(fixture, cookie, endpoint, { session, ...agyChoice, requestId });
		expect(first.ok).toBe(false);
		herdrChanges({ screens: { [pane]: [agyScreen()] } });
		const second = action === 'abandon'
			? await r8Request(fixture, cookie, endpoint + '/abandon', { session })
			: await r8Request(fixture, cookie, endpoint, { session, model: null, effort: null });
		expect(second.ok).toBe(true);
		const latest = await (await fixture.fetch(`${endpoint}?session=${session}&recovery=1`, { cookie })).json();
		const exact = await (await fixture.fetch(`${endpoint}?session=${session}&requestId=${requestId}`, { cookie })).json();
		expect(latest).toMatchObject({ state: 'finished', answer: { entry: { state: second.entry.state } } });
		expect(exact).toMatchObject({ state: 'finished', answer: { ok: false, reason: first.reason, entry: { state: first.entry.state } } });
	}, 30_000);
}

test('agy late continuation recognizes a matching live footer on the next press', async () => {
	await switchableAgy();
	fixture.setHcom({ agents: [], exit: 2 });
	const act = (choice: object) => r8Request(fixture, cookie, '/api/agents/model', { session, ...choice, requestId: randomUUID() });
	expect(await act(agyChoice)).toMatchObject({ ok: false, entry: { state: 'resuming' } });
	const latePane = 'wA:p-late-1098';
	const late = await lateAgy(fixture, { session, says: { staysUnlinked: true }, pane: latePane, name: 'lead',
		cwd: homeProject, args: ['--mode', 'plan', '--model', 'gemini-4-hydrogen', '--effort', 'low'] });
	try {
		expect(await act({ model: null, effort: null })).toMatchObject({ ok: true, entry: { state: 'done' } });
		const newPane = 'wA:p-late-retry';
		fixture.setHcom({ agents: [], mustBeGone: [late.pid], agyClient: {},
			resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: newPane } } });
		herdrChanges({ screens: { [latePane]: [agyScreen().replace('Gemini Helium L', 'Gemini Hydrogen L')], [newPane]: [agyScreen()] },
			exitOnPrompt: { [latePane]: { ends: late.pid, foreground: [] } } });
		expect(await act(agyChoice)).toMatchObject({ ok: true, reason: '已是這個設定', alreadySet: agyChoice });
		expect(calls('r')).toHaveLength(1);
	} finally {
		late.kill();
	}
}, 40_000);

for (const [scenario, effort, folder] of [
	['model only with no effort to carry', null, '~/project'],
	['middle dot in the folder', 'medium', '~/工作·專案'],
	['ordinary folder', 'medium', '~/project']
] as const) {
	test(`agy distinct presses keep the matching client (${scenario})`, async () => {
		const model = 'gemini-4-hydrogen';
		const choice = { model, effort };
		const launchArgs = ['--model', 'gemini-4-neon', ...(effort === null ? [] : ['--effort', 'low'])];
		const old = await switchableAgy({}, launchArgs);
		const events = join(fixture.dir, 'hcom-events.jsonl');
		const rows = jsonLines(events);
		for (const row of rows) if (row.data?.snapshot) row.data.snapshot.launch_args = JSON.stringify(['--mode', 'plan', ...launchArgs]);
		writeFileSync(events, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
		const firstPane = 'wA:p-first';
		const secondPane = 'wA:p-second';
		const footer = agyScreen().replace('Gemini Helium L', 'Gemini Hydrogen M').replace('/tmp', folder);
		fixture.setHcom({ agents: [], mustBeGone: [old.pid], agyClient: { staysUnlinked: true },
			resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: firstPane } } });
		herdrChanges({ screens: { [pane]: [agyScreen().replace('Helium', 'Neon')], [firstPane]: [footer] },
			exitOnPrompt: { [pane]: { ends: old.pid, foreground: [] } } });
		const press = () => r8Request(fixture, cookie, '/api/agents/model', { session, ...choice, requestId: randomUUID() });
		expect(await press()).toMatchObject({ ok: true, entry: { state: 'done' } });
		const herdr = JSON.parse(readFileSync(join(fixture.dir, 'herdr.json'), 'utf8'));
		const pid = herdr.processes[firstPane].foreground_processes[0].pid;
		fixture.setHcom({ agents: [], mustBeGone: [pid], agyClient: {},
			resumed: { name: 'lead', session_id: session, status: 'listening', launch_context: { pane_id: secondPane } } });
		herdrChanges({ screens: { [firstPane]: [footer], [secondPane]: [footer] },
			exitOnPrompt: { [firstPane]: { ends: pid, foreground: [] } } });
		expect(await press()).toMatchObject({ ok: true, alreadySet: choice });
		expect(calls('r')).toHaveLength(1);
		expect(prompts().filter((call) => call[3] === '/exit')).toHaveLength(1);
	}, 40_000);
}

test('after a board restart an orphaned agy press is recoverable without claiming it is running', async () => {
	const requestId = randomUUID();
	const operationId = randomUUID();
	const time = new Date().toISOString();
	const log = join(fixture.dir, 'board-state/sent-log.jsonl');
	writeFileSync(log, [
		{ kind: 'switch-request', id: requestId, session, operationId, choice: agyChoice, time },
		{ kind: 'switch', id: operationId, controllerId: session, client: 'agy', hcomName: 'lead', from: null, to: agyChoice,
			route: 'restart', state: 'resuming', pane, time, error: null }
	].map((line) => JSON.stringify(line)).join('\n') + '\n');
	const read = (query: string) => fixture.fetch('/api/agents/model?session=' + session + '&' + query, { cookie }).then((res) => res.json());
	expect(await read('recovery=1')).toEqual({ state: 'missing' });
	expect(await read('requestId=' + requestId)).toEqual({ state: 'missing' });
	appendFileSync(log, JSON.stringify({ kind: 'switch-step', switchId: operationId, state: 'done', time }) + '\n');
	for (const query of ['recovery=1', 'requestId=' + requestId]) {
		expect(await read(query)).toMatchObject({ state: 'finished', answer: { ok: true, entry: { state: 'done' } } });
	}
});

test('finished legacy agy recovery returns each of the switch’s request IDs once', async () => {
	const operationId = randomUUID();
	const original = randomUUID();
	const continued = randomUUID();
	const finished = randomUUID();
	const unrelated = randomUUID();
	const finishedAt = new Date().toISOString();
	const time = new Date(Date.parse(finishedAt) - 60_000).toISOString();
	const log = join(fixture.dir, 'board-state/sent-log.jsonl');
	const entry = { kind: 'switch', id: operationId, controllerId: session, requestId: original, client: 'agy', hcomName: 'lead',
		from: null, to: agyChoice, route: 'restart', state: 'resuming', pane, time, error: null };
	appendFileSync(log, [
		entry,
		{ kind: 'switch-step', switchId: operationId, requestId: continued, time },
		{ kind: 'switch-step', switchId: randomUUID(), requestId: unrelated, time },
		{ kind: 'switch-step', switchId: operationId, requestId: continued, time },
		{ kind: 'switch-step', switchId: operationId, requestId: finished, state: 'done', time: finishedAt }
	].map((line) => JSON.stringify(line)).join('\n') + '\n');
	for (const query of ['recovery=1', ...[original, continued, finished].map((id) => 'requestId=' + id)]) {
		const response = await fixture.fetch('/api/agents/model?session=' + session + '&' + query, { cookie });
		expect(response.status).toBe(200);
		const recovery = await response.json();
		expect(recovery).toMatchObject({ state: 'finished', time: finishedAt, answer: { ok: true, entry: { id: operationId, state: 'done' } } });
		expect(recovery.requestIds?.slice().sort()).toEqual([original, continued, finished].sort());
	}
});

test.each(['view only', 'step only', 'no ID'])('finished legacy agy recovery with %s', async (source) => {
	const id = randomUUID();
	const requestId = randomUUID();
	const finishedAt = new Date().toISOString();
	const time = new Date(Date.parse(finishedAt) - 60_000).toISOString();
	const entry = { kind: 'switch', id, controllerId: session, client: 'agy', hcomName: 'lead',
		from: null, to: agyChoice, route: 'restart', state: 'resuming', pane, time, error: null,
		...(source === 'view only' ? { requestId } : {}) };
	const done = { kind: 'switch-step', switchId: id, state: 'done', time: finishedAt,
		...(source === 'step only' ? { requestId } : {}) };
	appendFileSync(join(fixture.dir, 'board-state/sent-log.jsonl'), [entry, done].map((line) => JSON.stringify(line)).join('\n') + '\n');
	for (const query of ['recovery=1', 'requestId=' + requestId]) {
		const response = await fixture.fetch('/api/agents/model?session=' + session + '&' + query, { cookie });
		expect(response.status).toBe(200);
		const recovery = await response.json();
		if (source === 'no ID') {
			// An older record without a press ID is not evidence that a browser press completed.
			expect(recovery).toEqual({ state: 'missing' });
		} else {
			expect(recovery).toMatchObject({
				state: 'finished', time: finishedAt, requestIds: [requestId],
				answer: { ok: true, entry: { id, state: 'done' } }
			});
		}
	}
});

test('the original agy press can confirm its arrived client after the board dies before logging success', async () => {
	await switchableAgy();
	const requestId = randomUUID();
	const endpoint = '/api/agents/model';
	await crashAt('arrival before confirmation', () => r8Request(fixture, cookie, endpoint, { session, ...agyChoice, requestId }));
	const read = (query: string) => fixture.fetch(endpoint + '?session=' + session + '&' + query, { cookie }).then((res) => res.json());
	expect(await read('requestId=' + requestId)).toMatchObject({ state: 'finished', answer: { ok: true, entry: { state: 'done' } } });
	expect(await read('recovery=1')).toMatchObject({ state: 'finished', answer: { ok: true, entry: { state: 'done' } } });
	expect(calls('r')).toHaveLength(1);
}, 30_000);
