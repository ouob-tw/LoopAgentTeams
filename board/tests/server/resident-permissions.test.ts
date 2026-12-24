// The permissions a resident agent lists and changes (#1068) on the built board: what an answer has to
// be, that a switch is handed over once and as it was seen, and who may read or change them.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { morariPass, type Fixture } from '../harness.ts';
import { ABILITIES, residentBoard, subject } from '../resident-fixture.ts';

let f: Awaited<ReturnType<typeof residentBoard>>;
let board: Fixture;
let cookie: string;

const people = () => [subject('p1', '暗號小美', { on: ['quotation'], locked: { knowledge: '暗號原因' } }), subject('g1', '暗號群組', { kind: 'group', problem: '暗號問題' })];

beforeAll(async () => {
	f = await residentBoard({ LAT_BOARD_RESIDENTS_SECONDS: '1' });
	board = f.board;
	cookie = await board.login();
	await f.register('line', 'LINE 小號', undefined, undefined, people());
	await f.register('plain', '沒有權限');
});
afterAll(() => f.stop());

const uuid = () => crypto.randomUUID();
const get = (as: string = cookie, id = 'line') => board.fetch(`/api/residents/${id}/permissions`, { cookie: as });
const list = async () => (await get()).json();
const change = (overrides: Record<string, unknown> = {}) => ({ requestId: uuid(), ref: 'p1', ability: 'invoice', on: true, revision: 'p1-1', ...overrides });
const post = (body: unknown, as: string = cookie, id = 'line', headers: Record<string, string> = {}) =>
	board.fetch(`/api/residents/${id}/permissions`, { method: 'POST', ...(as && { cookie: as }), headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const handed = () => f.calls().filter((line) => line.startsWith('set-permission')).length;
const cell = (on: boolean, canChange = true, reason: string | null = null) => ({ on, canChange, reason });

test('the list is what the agent says at this moment, known fields only; one without the commands has none', async () => {
	f.permit('line', people().map((each) => ({ ...each, secret: '不該出現' })));
	const text = await (await get()).text();
	expect(text).not.toContain('不該出現');
	expect(JSON.parse(text)).toEqual({
		abilities: ABILITIES,
		subjects: [
			{ ref: 'p1', name: '暗號小美', tail: 'a1b2', kind: 'person', revision: 'p1-1', problem: null, abilities: { quotation: cell(true), invoice: cell(false), cases: cell(false), knowledge: cell(false, false, '暗號原因') } },
			{ ref: 'g1', name: '暗號群組', tail: 'a1b2', kind: 'group', revision: 'g1-1', problem: '暗號問題', abilities: { quotation: cell(false), invoice: cell(false), cases: cell(false), knowledge: cell(false) } }
		]
	});
	// Changed elsewhere: the very next read has it.
	f.permit('line', [subject('p1', '小美', { on: ['cases'] })]);
	expect((await list()).subjects[0].abilities.cases.on).toBe(true);
	f.permit('line', people());

	const { residents } = await (await board.fetch('/api/residents', { cookie })).json();
	expect(residents.map((view: { id: string; permissions: boolean }) => [view.id, view.permissions])).toEqual([['line', true], ['plain', false]]);
	for (const id of ['plain', 'nobody']) expect([(await get(cookie, id)).status, (await post(change(), cookie, id)).status]).toEqual([404, 404]);
});

test('either command alone gives no permissions, and a program that cannot run is not registered', async () => {
	const { setPermissionCommand, ...listsOnly } = f.registration('half', '一半', false, true);
	f.service('half.service', 'active');
	f.write('half.json', { version: 1 });
	f.write('add-half.json', listsOnly);
	expect((await f.cli('add', join(f.dir, 'add-half.json'))).code).toBe(0);
	const { residents } = await (await board.fetch('/api/residents', { cookie })).json();
	expect(residents.find((view: { id: string }) => view.id === 'half').permissions).toBe(false);
	expect((await get(cookie, 'half')).status).toBe(404);
	for (const wrong of [{ permissionsCommand: ['/nowhere/x'] }, { setPermissionCommand: ['/nowhere/x'] }]) {
		f.write('add-half.json', { ...listsOnly, setPermissionCommand, ...wrong });
		expect((await f.cli('add', join(f.dir, 'add-half.json'))).code).not.toBe(0);
	}
	await f.cli('remove', 'half');
});

test('a list that fails or does not follow the format is refused whole, in the board\'s own words', async () => {
	const [first] = people();
	const { invoice: _, ...fewer } = first.abilities;
	const wrong: [string, unknown[], unknown[]?][] = [
		['the same subject twice', [first, first]],
		['an ability missing', [{ ...first, abilities: fewer }]],
		['on is no yes or no', [{ ...first, abilities: { ...first.abilities, invoice: { on: 'yes', can_change: true, reason: null } } }]],
		['no revision', [{ ...first, revision: '' }]],
		['another kind', [{ ...first, kind: 'robot' }]],
		['the same ability twice', [first], [...ABILITIES, ABILITIES[0]]],
		['a key that is no key', [first], [{ key: '__proto__', label: 'x' }]]
	];
	for (const [name, subjects, abilities] of wrong) {
		f.permit('line', subjects, abilities);
		const answer = await get();
		expect([name, answer.status, await answer.json()]).toEqual([name, 502, { message: '回報的格式不符' }]);
	}
	f.permit('line', people());
	for (const [plan, message] of [
		[{ fail: '暗號 /home/x' }, '指令執行失敗'],
		[{ print: '{"version":2}' }, '回報的版本不是 1'],
		[{ print: 'x' }, '回報的格式不符'],
		[{ bytes: 1_100_000 }, '回報超過 1 MB'],
		[{ sleepMs: 8000 }, '超過 5 秒沒回應']
	] as const) {
		f.write('line.plan', { permissions: plan });
		expect(await (await get()).json()).toEqual({ message });
	}
	f.write('line.plan', {});
}, 30_000);

test('a switch is handed over on standard input as it was seen, and answered with the subject as it is now', async () => {
	f.permit('line', people());
	const body = change();
	const done = await (await post(body)).json();
	expect(done).toMatchObject({ result: 'changed', reason: null, subject: { ref: 'p1', revision: 'p1-1+', abilities: { invoice: cell(true) } } });
	expect(JSON.parse(f.calls().at(-1)!.replace('set-permission line ', ''))).toEqual({ version: 1, request_id: body.requestId, ref: 'p1', ability: 'invoice', on: true, revision: 'p1-1' });
	expect(await (await post(change({ revision: 'p1-1+' }))).json()).toMatchObject({ result: 'unchanged' });

	// Changed since it was seen: nothing is written, and the newest comes back.
	expect(await (await post(change({ on: false }))).json()).toMatchObject({ result: 'conflict', subject: { revision: 'p1-1+', abilities: { invoice: cell(true) } } });
	expect((await list()).subjects[0].abilities.invoice.on).toBe(true);
	expect(await (await post(change({ ability: 'knowledge', revision: 'p1-1+' }))).json()).toMatchObject({ result: 'refused', reason: '暗號原因' });
	expect(await (await post(change({ ref: 'gone' }))).json()).toEqual({ result: 'refused', reason: '找不到這個對象或項目', subject: null });
});

test('an answer that is missing, late or contradicts itself is not known, and tells nothing of stderr', async () => {
	const other = JSON.stringify({ version: 1, result: 'changed', reason: null, subject: subject('g1', '別人', { on: ['invoice'] }) });
	const opposite = JSON.stringify({ version: 1, result: 'changed', reason: null, subject: subject('p1', '小美') });
	for (const plan of [{ fail: '暗號 /home/x' }, { print: 'x' }, { print: '{"version":1,"result":"done"}' }, { print: other }, { print: opposite }, { sleepMs: 12_000 }]) {
		f.permit('line', people());
		f.write('line.plan', { 'set-permission': plan });
		const answer = await post(change());
		expect([plan, answer.status, await answer.json()]).toEqual([plan, 200, { result: 'unknown', reason: null, subject: null }]);
	}
	f.write('line.plan', {});
}, 30_000);

test('a request that is not whole never reaches the agent', async () => {
	const before = handed();
	const wrong = [null, [], {}, change({ requestId: 'x' }), change({ ref: '' }), change({ ref: 'x'.repeat(201) }), change({ ability: '../x' }), change({ ability: 5 }), change({ on: 'true' }), change({ on: undefined }), change({ revision: null })];
	for (const body of wrong) expect([body, (await post(body)).status]).toEqual([body, 400]);
	expect(handed()).toBe(before);
});

test('a guest gets nothing, a test login reads but does not change, and neither pass does either', async () => {
	f.permit('line', people());
	const before = handed();
	expect([(await get('')).status, (await post(change(), '')).status]).toEqual([401, 401]);
	expect([(await get('lat_board_device=made-up')).status, (await post(change(), 'lat_board_device=made-up')).status]).toEqual([401, 401]);

	const issued = await board.cli('test-login', '--url', board.url, '--label', 'qa');
	const code = issued.stdout.match(/\/login\/test#(\S+)/)![1];
	const redeemed = await board.fetch('/api/login/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
	const testing = redeemed.headers.getSetCookie()[0].split(';')[0];
	expect((await get(testing)).status).toBe(200);
	const refused = await post(change(), testing);
	expect([refused.status, (await refused.json()).error]).toEqual([403, 'test_device']);

	const line = (await (await board.fetch('/api/line-agent-pass', { method: 'POST', cookie, headers: { 'content-type': 'application/json' }, body: '{}' })).json()).pass;
	for (const headers of [{ 'x-morari-pass': (await morariPass(board, cookie)).pass }, { 'x-line-agent-pass': line }] as Record<string, string>[]) {
		expect((await board.fetch('/api/residents/line/permissions', { headers })).status).toBe(403);
		expect((await post(change(), '', 'line', headers)).status).toBe(403);
	}
	// Nor a form of another site, which a browser sends without asking first.
	expect((await post(change(), cookie, 'line', { origin: 'https://elsewhere.example', 'content-type': 'text/plain' })).status).toBe(403);
	// Nor another way of writing the request.
	for (const method of ['PUT', 'PATCH', 'DELETE']) expect([method, (await board.fetch('/api/residents/line/permissions', { method, cookie, headers: { 'content-type': 'application/json' }, body: JSON.stringify(change()) })).status]).toEqual([method, 405]);
	expect(handed()).toBe(before);
	expect((await list()).subjects[0].revision).toBe('p1-1');
});

test('each change is recorded without whose it was, and no name or reason is kept or logged', () => {
	const records = readFileSync(f.stateFile('resident-actions.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	expect(records[0]).toMatchObject({ resident: 'line', action: '開啟權限', ok: true, reason: null });
	expect(records.map((each) => each.reason)).toEqual(expect.arrayContaining(['狀態已不同', '沒有接受', '結果不明']));
	for (const name of readdirSync(join(board.dir, 'board-state'), { recursive: true, encoding: 'utf8' })) {
		try {
			expect([name, readFileSync(f.stateFile(name), 'utf8').includes('暗號')]).toEqual([name, false]);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EISDIR') throw error;
		}
	}
	expect(board.serverOutput()).not.toContain('暗號');
});
