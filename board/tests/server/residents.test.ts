// 常駐 Agent (#1012) on the built board: registration by the host command only, the checks and what
// they keep of a status, pause／resume／restart and their record, and who may do which.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { connectBoard } from '../../src/lib/board/client.ts';
import { residentState, type ResidentsSnapshot, type ResidentView } from '../../src/lib/board/residents.ts';
import { morariPass, sleep, until, type Fixture } from '../harness.ts';
import { residentBoard, status } from '../resident-fixture.ts';

let f: Awaited<ReturnType<typeof residentBoard>>;
let board: Fixture;
let cookie: string;

beforeAll(async () => {
	// The interval keeps data fresh for 1 s; nothing is checked on the clock without a page.
	f = await residentBoard({ LAT_BOARD_RESIDENTS_SECONDS: '1' });
	board = f.board;
	cookie = await board.login();
});
afterAll(() => f.stop());

const read = async (): Promise<ResidentsSnapshot> => (await board.fetch('/api/residents', { cookie })).json();
const one = async (id: string): Promise<ResidentView> => (await read()).residents.find((view) => view.id === id)!;
const kind = (view: ResidentView) => residentState(view).kind;
const act = (id: string, action: string, as: string = cookie) => board.fetch(`/api/residents/${id}/${action}`, { method: 'POST', cookie: as, headers: { 'content-type': 'application/json' } });
const stale = () => sleep(1100);
const records = () =>
	readFileSync(f.stateFile('resident-actions.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));

test('nothing registered is an empty list; the host command checks before it writes, and no route registers', async () => {
	expect((await read()).residents).toEqual([]);
	const add = async (change: Record<string, unknown>) => {
		f.write('bad.json', { ...f.registration('bad', 'Bad'), ...change });
		return f.cli('add', join(f.dir, 'bad.json'));
	};
	f.service('bad.service', 'active');
	for (const change of [{ service: 'bad.timer' }, { service: 'missing.service' }, { statusCommand: ['/nowhere/status'] }, { pauseCommand: 'pause' }, { resumeCommand: ['resume'] }, { id: '../x' }])
		expect((await add(change)).code).not.toBe(0);
	expect((await read()).residents).toEqual([]);
	expect((await board.fetch('/api/residents', { method: 'POST', cookie, headers: { 'content-type': 'application/json' } })).status).toBe(405);
});

test('a second agent of the format shows without any board change; only known fields leave the board', async () => {
	await f.register(
		'line',
		'LINE 小號',
		status({
			needsYou: { drafts: [1, 2], gaveUp: 0 },
			secretText: '暗號內容',
			connections: [{ name: 'LINE 連線', ok: true, since: null, chatId: '暗號ID' }],
			recent: [{ at: '2026-11-28T00:57:00Z', result: 'failed', draft: null, ms: null, failure: '暗號路徑 /x', name: '暗號名' }]
		})
	);
	await f.register('other', '另一個 Agent', status({ model: null, waiting: null }));
	const body = await (await board.fetch('/api/residents', { cookie })).text();
	expect(body).not.toContain('暗號');
	const views = (JSON.parse(body) as ResidentsSnapshot).residents;
	expect(views.map((view) => [view.name, kind(view)])).toEqual([['LINE 小號', 'needs'], ['另一個 Agent', 'idle']]);
	expect(views[1].status).toMatchObject({ model: null, waiting: null });
	expect(board.serverOutput()).not.toContain('暗號');
});

test('the first state that holds is shown: down, unreadable, paused, blocked, working, needs you, idle', async () => {
	const needs = { needsYou: { drafts: [3], gaveUp: 1 } };
	const cases: [Record<string, unknown>, string][] = [
		[{ ...needs, connections: [{ name: 'LINE 連線', ok: false, since: '2026-11-28T00:00:00Z' }], paused: true }, 'down'],
		[{ ...needs, paused: true, activity: 'blocked', reason: 'quota', retryAt: '2026-11-28T09:55:00Z' }, 'paused'],
		[{ ...needs, activity: 'blocked', reason: 'login', retryAt: '2026-11-28T09:55:00Z' }, 'blocked'],
		[{ ...needs, activity: 'working' }, 'working'],
		[needs, 'needs'],
		[{}, 'idle']
	];
	for (const [reported, expected] of cases) {
		f.write('line.json', status(reported));
		await stale();
		expect(kind(await one('line'))).toBe(expected as never);
	}
	f.service('line.service', 'failed');
	await stale();
	expect(kind(await one('line'))).toBe('down');
	f.service('line.service', 'active');
}, 30_000);

test('a status that fails, is too large, is malformed or takes over 5 s reads as unreadable, keeping the last one', async () => {
	await stale();
	const good = await one('line');
	for (const [plan, reason] of [
		[{ fail: '暗號' }, '狀態指令執行失敗'],
		[{ bytes: 70_000 }, '回報超過 64 KB'],
		[{ print: 'not json' }, '回報的格式不符'],
		[{ print: JSON.stringify(status({ version: 2 })) }, '回報的版本不是 1'],
		[{ print: JSON.stringify(status({ activity: 'sleeping' })) }, '回報的格式不符'],
		[{ print: JSON.stringify(status({ activity: 'blocked', reason: 'login' })) }, '回報的格式不符'],
		[{ sleepMs: 8000 }, '狀態指令超過 5 秒沒回應']
	] as const) {
		f.write('line.plan', { status: plan });
		await stale();
		const view = await one('line');
		expect([view.readError, kind(view)]).toEqual([reason, 'unreadable']);
		expect(view.statusAt).toBe(good.statusAt);
		expect(view.status).toEqual(good.status);
	}
	f.write('line.plan', {});
}, 40_000);

test('every connection and every draft counts, however many are reported', async () => {
	const connections = Array.from({ length: 9 }, (_, index) => ({ name: `連線 ${index + 1}`, ok: index < 8, since: null }));
	f.write('line.json', status({ connections, needsYou: { drafts: Array.from({ length: 101 }, (_, index) => index + 1), gaveUp: 0 } }));
	await stale();
	const view = await one('line');
	expect(residentState(view).label).toBe('異常：連線 9中斷');
	expect(view.status!.needsYou.drafts.length).toBe(101);
	f.write('line.json', status());
});

test('the host command refuses a registration too large to read back', async () => {
	f.write('big.json', { ...f.registration('big', 'Big'), statusCommand: [...f.registration('big', 'Big').statusCommand, 'x'.repeat(17_000)] });
	f.service('big.service', 'active');
	expect((await f.cli('add', join(f.dir, 'big.json'))).code).not.toBe(0);
	expect((await read()).residents.map((view) => view.id)).not.toContain('big');
});

test('a broken registration file is its own error card and leaves the others', async () => {
	await stale();
	writeFileSync(f.stateFile('residents/torn.json'), '{', { mode: 0o600 });
	writeFileSync(f.stateFile('residents/open.json'), JSON.stringify(f.registration('open', 'x')));
	chmodSync(f.stateFile('residents/open.json'), 0o644);
	const views = (await read()).residents;
	expect(views.map((view) => [view.id, kind(view)])).toEqual([['line', 'idle'], ['open', 'broken'], ['other', 'idle'], ['torn', 'broken']]);
	expect((await f.cli('remove', 'torn')).code).toBe(0);
	expect((await f.cli('remove', 'open')).code).toBe(0);
	expect((await f.cli('remove', 'open')).code).toBe(1);
});

test('pause, resume and restart answer from a check made after them, one at a time, and are recorded', async () => {
	await stale();
	// A check is under way, having read "not paused", when the pause comes.
	f.write('line.plan', { status: { sleepMs: 700 } });
	const slow = read();
	await sleep(250);
	const paused = await act('line', 'pause');
	expect(paused.status).toBe(200);
	expect(((await paused.json()) as ResidentsSnapshot).residents.find((view) => view.id === 'line')!.status!.paused).toBe(true);
	await slow;

	f.write('line.plan', { resume: { sleepMs: 500 } });
	const [first, second] = await Promise.all([act('line', 'resume'), sleep(150).then(() => act('line', 'restart'))]);
	expect([first.status, second.status]).toEqual([200, 409]);

	f.write('line.plan', { pause: { ignore: true } });
	const ignored = await act('line', 'pause');
	expect([ignored.status, (await ignored.json()).message]).toEqual([502, '暫停失敗：重新檢查後仍沒有暫停']);
	f.write('line.plan', { pause: { fail: '暗號' } });
	expect((await (await act('line', 'pause')).json()).message).toBe('暫停失敗：指令執行失敗');

	// The request is saved, but the command says it failed.
	f.write('line.plan', { pause: { exit: 3 } });
	const failed = await act('line', 'pause');
	expect([failed.status, (await failed.json()).message]).toEqual([502, '暫停失敗：指令執行失敗']);

	f.write('line.plan', {});
	f.service('line.service', 'inactive');
	const before = f.calls().length;
	expect((await act('line', 'restart')).status).toBe(200);
	expect(f.calls().slice(before).filter((line) => line.startsWith('restart'))).toEqual(['restart line.service']);
	f.write('restart.plan', { fail: true });
	expect((await act('line', 'restart')).status).toBe(502);
	f.write('restart.plan', {});
	expect((await act('nobody', 'pause')).status).toBe(404);

	expect(records().map((entry) => [entry.action, entry.ok])).toEqual([['暫停', true], ['恢復', true], ['暫停', false], ['暫停', false], ['暫停', false], ['啟動', true], ['重新啟動', false]]);
	expect(records()[0].source).toContain('test-device');
	expect(JSON.stringify(records())).not.toContain('暗號');
}, 30_000);

test('no login reads or acts; a test login reads and cannot act; the Morari pass does both and is named', async () => {
	expect((await board.fetch('/api/residents')).status).toBe(401);
	expect((await act('line', 'pause', '')).status).toBe(401);

	const issued = await board.cli('test-login', '--url', board.url, '--label', 'qa');
	const code = issued.stdout.match(/\/login\/test#(\S+)/)![1];
	const redeemed = await board.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
	const testing = redeemed.headers.getSetCookie()[0].split(';')[0];
	expect((await board.fetch('/api/residents', { cookie: testing })).status).toBe(200);
	const pauses = () => f.calls().filter((line) => line.startsWith('pause')).length;
	const before = pauses();
	for (const action of ['pause', 'resume', 'restart']) expect((await act('line', action, testing)).status).toBe(403);
	expect(pauses()).toBe(before);

	const pass = await morariPass(board, cookie);
	expect((await pass.fetch('/api/residents')).status).toBe(200);
	expect((await pass.post('/api/residents/line/pause', {})).status).toBe(200);
	expect(records().at(-1).source).toBe('Morari 助理');
});

test('after a restart the first read checks at once; open pages share the checks, and without one there are none', async () => {
	await board.stop();
	await board.start();
	expect((await one('line')).status?.paused).toBe(true);

	const checks = () => f.calls().filter((line) => line === 'status line').length;
	await sleep(1500);
	const idle = checks();
	await sleep(1500);
	expect(checks()).toBe(idle);

	const heard: ResidentsSnapshot[][] = [[], []];
	const pages = heard.map((list) =>
		connectBoard({
			fetch: ((path: string, init?: RequestInit) => board.fetch(path, { ...init, cookie })) as typeof fetch,
			onSnapshot: () => {},
			onState: () => {},
			onUnpaired: () => {},
			onResidents: (snapshot) => list.push(snapshot)
		})
	);
	await until(() => checks() > idle, 5000, 'a check for the open pages');
	const from = checks();
	await sleep(3200);
	// About one an interval for both pages together, not one each.
	const made = checks() - from;
	for (const page of pages) page.close();
	expect(made).toBeGreaterThanOrEqual(2);
	expect(made).toBeLessThanOrEqual(4);
	expect(heard.every((list) => list.length > 0)).toBe(true);
}, 30_000);
