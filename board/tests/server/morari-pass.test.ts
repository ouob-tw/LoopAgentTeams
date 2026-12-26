// The Morari pass (#872, ADR 0017): made, disabled and replaced in the logged-in settings, kept
// only as a hash; a request with it acts as no device and gets no cookie, reads the board, and is
// refused everything the pass rules do not open, before any route runs. A wrong one counts toward
// the login lock, and no refusal names anything of the host.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { join, relative } from 'node:path';
import type { InboxItem } from '../../src/lib/board/types.ts';
import type { PassStatus } from '../../src/lib/board/morari-pass.ts';
import { PASS_HEADER } from '../../src/lib/server/morari-pass.ts';
import { PASS_REFUSALS, PASS_RULES } from '../../src/lib/server/pass-rules.ts';
import { named, PASSWORD, question, sleep, startFixture, type Fixture } from '../harness.ts';

const LOCK_SECONDS = 2;
const JSON_BODY = { headers: { 'content-type': 'application/json' }, body: '{}' };
let fixture: Fixture;
let cookie: string;

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_LOGIN_LOCK_SECONDS: String(LOCK_SECONDS) } });
	cookie = await fixture.login();
});
afterAll(() => fixture.cleanup());

const stateFile = (name: string) => join(fixture.dir, 'board-state', name);
const passFile = () => readFileSync(stateFile('morari-pass.json'), 'utf8');
const devicesFile = () => readFileSync(stateFile('devices.json'), 'utf8');

async function makePass(): Promise<string> {
	const response = await fixture.fetch('/api/morari-pass', { method: 'POST', ...JSON_BODY, cookie });
	expect(response.status).toBe(200);
	return ((await response.json()) as { pass: string }).pass;
}

const withPass = (pass: string, path: string, init: RequestInit = {}) =>
	fixture.fetch(path, { ...init, headers: { ...(init.headers as Record<string, string>), [PASS_HEADER]: pass } });

const status = async (): Promise<PassStatus> => (await fixture.fetch('/api/morari-pass', { cookie })).json();

/** Every route method and page in src/routes, as `METHOD /route/id`. */
function everyRoute(): string[] {
	const root = join(import.meta.dir, '../../src/routes');
	const found: string[] = [];
	for (const file of readdirSync(root, { recursive: true }) as string[]) {
		const id = '/' + relative(root, join(root, file)).replace(/\/?\+(server\.ts|page\.svelte)$/, '');
		if (file.endsWith('+page.svelte')) found.push(`GET ${id}`);
		// A page's form action would change state without a +server.ts.
		if (file.endsWith('+page.server.ts')) expect([file, /export const actions\b/.test(readFileSync(join(root, file), 'utf8'))]).toEqual([file, false]);
		if (!file.endsWith('+server.ts')) continue;
		const text = readFileSync(join(root, file), 'utf8');
		for (const [, method] of text.matchAll(/export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE)\b/g)) found.push(`${method} ${id}`);
	}
	return found.sort();
}

test('every route method and page is in the pass rules, and nothing else is, each named without its address', () => {
	expect(Object.keys(PASS_RULES).sort()).toEqual(everyRoute());
	const unnamed = Object.entries(PASS_RULES).filter(([, [, name]]) => !name.trim() || /[/[\]]|api/.test(name));
	expect(unnamed).toEqual([]);
});

test('the settings make a pass shown once; the board keeps only its hash', async () => {
	expect(await status()).toEqual({ state: 'none', createdAt: null, disabledAt: null, lastUse: null });
	const pass = await makePass();
	expect(pass).toMatch(/^lat_pass_[\w-]{43}$/);
	const read = await status();
	expect(read).toMatchObject({ state: 'active', disabledAt: null, lastUse: null });
	expect(JSON.stringify(read)).not.toContain(pass);
	expect(passFile()).not.toContain(pass);
	expect(passFile()).toContain(new Bun.CryptoHasher('sha256').update(pass).digest('hex'));
});

test('the pass reads controllers, agents, questions, reports and the work ledger; no device, no cookie', async () => {
	const luna = fixture.bound('alpha', 'luna');
	fixture.report(luna.session_id, { tag: 'DONE', summary: '交付完成', hcom_name: 'luna', workspace: luna.workspace });
	const asked = question({ id: 'MORARI-1', title: '要合併嗎', asked_at: new Date().toISOString() });
	fixture.setHelper({
		output: { controllers: [{ ...luna, questions: [asked] }] },
		ledgers: { [luna.session_id]: { status: 'ok', ledger: { updated_at: '2026-12-09T10:00:00Z', items: [{ id: 1, ticket: '#872', stage_label: '實作', status_label: '進行中', agent: 'a', estimate: null, deadline: '2026-12-09T12:00:00Z', late_minutes: {}, history: [] }], tickets: [] } } },
		rounds: { [luna.session_id]: { current: { round: 1, started_at: '2026-12-09T08:00:00Z' }, earlier: [] } }
	});
	await Bun.write(luna.questions_path, '## MORARI-1\n');
	await fixture.refresh(cookie);
	const pass = await makePass();
	const devices = devicesFile();

	const board = await withPass(pass, '/api/board');
	expect(board.status).toBe(200);
	expect(board.headers.getSetCookie()).toEqual([]);
	const snapshot = await board.json();
	expect(named(snapshot, 'luna')!.ledger).toMatchObject({ state: 'ok', items: [{ ticket: '#872' }] });
	const inbox = snapshot.inbox as InboxItem[];
	expect(inbox.filter((item) => item.kind === 'question').map((item) => item.title)).toEqual(['要合併嗎']);
	expect(inbox.filter((item) => item.kind === 'report').map((item) => item.title)).toEqual(['交付完成']);

	const agents = await withPass(pass, '/api/agents');
	expect(agents.status).toBe(200);
	expect(agents.headers.getSetCookie()).toEqual([]);
	const rounds = await withPass(pass, `/api/ledger/rounds?controller=${luna.session_id}`);
	expect(rounds.status).toBe(200);
	expect((await rounds.json()).rounds.current).toEqual({ round: 1, startedAt: '2026-12-09T08:00:00Z' });

	// The last use: what it did in a few words, not the address asked for.
	expect((await status()).lastUse).toMatchObject({ action: '讀任務總表', result: 'ok', status: 200 });
	expect(devicesFile()).toBe(devices);
	// A cookie sent along is not looked at: the pass alone decides.
	expect((await fixture.fetch('/api/board', { cookie, headers: { [PASS_HEADER]: 'lat_pass_wrong' } })).status).toBe(401);
	expect(fixture.serverOutput()).not.toContain(pass);
});

test('the pass reads each controller\'s recent reports of every kind, DECIDE included; the inbox still lists only DONE and HELP (#882)', async () => {
	const sol = fixture.bound('beta', 'sol');
	const now = Date.now();
	const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
	const seeded = { hcom_name: 'sol', workspace: sol.workspace };
	fixture.report(sol.session_id, { ...seeded, tag: 'DONE', summary: '第一輪交付', time: at(40) });
	fixture.report(sol.session_id, { ...seeded, tag: 'DECIDE', summary: '要選 A 還是 B', time: at(30) });
	fixture.report(sol.session_id, { ...seeded, tag: '', summary: '', time: at(25) });
	fixture.report(sol.session_id, { ...seeded, tag: 'NO REPLY', summary: '進度：測試中', time: at(20) });
	fixture.report(sol.session_id, { ...seeded, tag: 'HELP', summary: '卡在登入', time: at(10) });
	fixture.setHelper({ output: { controllers: [{ ...sol, questions: [] }] } });
	await fixture.refresh(cookie);
	const pass = await makePass();

	const response = await withPass(pass, `/api/reports?controller=${sol.session_id}`);
	expect(response.status).toBe(200);
	expect(response.headers.getSetCookie()).toEqual([]);
	const own = { controllerId: sol.session_id, hcomName: 'sol', project: 'beta' };
	expect((await response.json()).reports).toEqual([
		{ ...own, tag: 'HELP', time: at(10), summary: '卡在登入' },
		{ ...own, tag: 'NO REPLY', time: at(20), summary: '進度：測試中' },
		{ ...own, tag: 'DECIDE', time: at(30), summary: '要選 A 還是 B' },
		{ ...own, tag: 'DONE', time: at(40), summary: '第一輪交付' }
	]);
	expect((await status()).lastUse).toMatchObject({ action: '讀主控最近回報', result: 'ok', status: 200 });
	// Without a controller, every controller's; the logged-in inbox is as before: DONE and HELP only.
	const all = (await (await withPass(pass, '/api/reports')).json()).reports as { hcomName: string; tag: string }[];
	expect(all.filter((item) => item.hcomName === 'sol').map((item) => item.tag)).toEqual(['HELP', 'NO REPLY', 'DECIDE', 'DONE']);
	const inbox = (await (await fixture.fetch('/api/board', { cookie })).json()).inbox as InboxItem[];
	expect(inbox.filter((item) => item.kind === 'report' && item.controllerId === sol.session_id).map((item) => item.title).sort()).toEqual(['卡在登入', '第一輪交付']);
	// A guest gets nothing.
	expect((await fixture.fetch('/api/reports')).status).toBe(401);
});

test('the pass is refused every route not open to it, with why, before the route runs', async () => {
	const pass = await makePass();
	const devices = devicesFile();
	const { createdAt } = await status();
	const answers = fixture.helperArgs('answer').length;
	const refused: string[] = [];
	for (const [key, [rule]] of Object.entries(PASS_RULES)) {
		if (rule === 'pass') continue;
		const [method, id] = key.split(' ');
		const path = id.replace(/\[(?:\.\.\.)?\w+\]/g, 'x');
		const response = await withPass(pass, path, method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: '{"id":1,"key":"k","answer":"A"}' });
		expect([key, response.status, await response.json()]).toEqual([key, 403, { error: 'pass_refused', reason: PASS_REFUSALS[rule] }]);
		expect([key, response.headers.getSetCookie()]).toEqual([key, []]);
		refused.push(key);
	}
	expect(refused.length).toBeGreaterThan(35);
	// An address no route answers is not listed.
	expect(await (await withPass(pass, '/api/nothing-here', { method: 'POST', ...JSON_BODY })).json()).toEqual({ error: 'pass_refused', reason: PASS_REFUSALS.unlisted });

	// Nothing changed: no answer, no device, the same pass.
	expect(fixture.helperArgs('answer').length).toBe(answers);
	expect(devicesFile()).toBe(devices);
	expect(await status()).toMatchObject({ state: 'active', createdAt, lastUse: { action: '不在清單的請求', result: 'refused', status: 403 } });
	expect((await withPass(pass, '/api/board')).status).toBe(200);
});

test('the agent actions (#874) are open: each reaches its route, which answers a body not its own as for a device', async () => {
	const pass = await makePass();
	const opened = ['/api/agents', '/api/launches', '/api/messages', '/api/model', '/api/wake', '/api/delegated/seen'];
	// The user's own word that an agy came back right (#1096) is not the pass's to give.
	const users = 'POST /api/agents/agy-confirm';
	expect((await withPass(pass, users.slice(5), { method: 'POST', ...JSON_BODY })).status).toBe(403);
	const actions = Object.entries(PASS_RULES).filter(([key]) => key !== users && key.startsWith('POST ') && opened.some((path) => `${key.slice(5)}/`.startsWith(`${path}/`)));
	expect(actions.length).toBe(22);
	for (const [key, [rule]] of actions) {
		expect([key, rule]).toEqual([key, 'pass']);
		const path = key.slice(5);
		const theirs = await withPass(pass, path, { method: 'POST', ...JSON_BODY });
		const own = await fixture.fetch(path, { method: 'POST', ...JSON_BODY, cookie });
		expect([key, theirs.status, await theirs.json()]).toEqual([key, own.status, await own.json()]);
		expect([key, theirs.status]).toEqual([key, 400]);
	}
});

test('the settings and other actions (#880) are open: each answers a body not its own as for a device', async () => {
	const pass = await makePass();
	const settings = [
		'PUT /api/preauth',
		'POST /api/unattended',
		'PUT /api/unattended/settings',
		'POST /api/automation',
		'PUT /api/automation/[id]',
		'DELETE /api/automation/[id]',
		'POST /api/automation/[id]/pause',
		'POST /api/automation/[id]/run',
		'POST /api/automation/[id]/stop',
		'POST /api/automation/[id]/reply',
		'POST /api/automation/[id]/carried',
		'POST /api/automation/[id]/dismiss-missed',
		'POST /api/automation/[id]/trigger',
		'POST /api/automation/[id]/retry',
		'POST /api/alerts/[id]/dismiss',
		'POST /api/pd/deny',
		'POST /api/task-proposals/[id]/reject',
		'PUT /api/demo-share',
		'DELETE /api/demo-share/requests/[name]',
		'PUT /api/usage-style',
		'PUT /api/translate-mode',
		'POST /api/quota/redeem',
		'POST /api/quota/account',
		'POST /api/refresh',
		'POST /api/translate',
		'POST /api/uploads',
		'PUT /api/uploads/[id]',
		'POST /api/client-error'
	];
	for (const key of settings) {
		expect([key, PASS_RULES[key]?.[0]]).toEqual([key, 'pass']);
		const [method, id] = key.split(' ');
		const path = id.replace(/\[\w+\]/g, 'x');
		const init = { method, headers: { 'content-type': 'application/json' }, body: '{"name":"no such","id":"x","paused":"no"}' };
		const theirs = await withPass(pass, path, init);
		const own = await fixture.fetch(path, { ...init, cookie });
		// A refusal word for word; a success (a refresh) has its own time and revision.
		const answer = async (response: Response) => [response.status, response.status < 300 || (await response.text())];
		expect([key, ...(await answer(theirs))]).toEqual([key, ...(await answer(own))]);
		expect([key, theirs.status === 403]).toEqual([key, false]);
	}
	// What the board then keeps of a setting is the same whoever changed it.
	const style = await withPass(pass, '/api/usage-style', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"style":"compact"}' });
	expect([style.status, (await (await fixture.fetch('/api/usage-style', { cookie })).json()).style]).toEqual([200, 'compact']);
	const mode = await withPass(pass, '/api/translate-mode', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"mode":"manual"}' });
	expect([mode.status, (await (await fixture.fetch('/api/translate-mode', { cookie })).json()).mode]).toEqual([200, 'manual']);
	expect((await status()).lastUse).toMatchObject({ action: '改翻譯設定', result: 'ok' });
});

test('a page error the pass reports is logged as the pass\'s, with no device', async () => {
	const pass = await makePass();
	const before = fixture.serverOutput().length;
	const report = { kind: 'error', type: 'TypeError', message: 'x is undefined', url: '/', stack: '' };
	const sent = await withPass(pass, '/api/client-error', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) });
	expect(sent.status).toBe(204);
	const line = fixture
		.serverOutput()
		.slice(before)
		.split('\n')
		.flatMap((text) => (text.includes('"client_error"') ? [JSON.parse(text)] : []))[0];
	expect(line).toMatchObject({ message: 'client_error', via: 'morari' });
	expect(line.device_id).toBeUndefined();
});

test('the board page, preview and streams are reserved for devices', () => {
	const later = Object.entries(PASS_RULES).filter(([, [rule]]) => rule === 'later').map(([key]) => key);
	expect(later.sort()).toEqual(['GET /', 'GET /api/agents/screen/events', 'GET /api/agents/transcript/events', 'GET /api/events', 'GET /api/transcript/events', 'GET /demo-preview/[...path]']);
});

test('a disabled or replaced pass gets 401 on its next request, saying only that', async () => {
	const first = await makePass();
	expect((await withPass(first, '/api/board')).status).toBe(200);
	const second = await makePass();
	const old = await withPass(first, '/api/board');
	expect([old.status, await old.json()]).toEqual([401, { error: 'pass_invalid', reason: PASS_REFUSALS.invalid }]);
	expect((await withPass(second, '/api/board')).status).toBe(200);

	const disabled = await fixture.fetch('/api/morari-pass', { method: 'DELETE', ...JSON_BODY, cookie });
	expect(await disabled.json()).toMatchObject({ state: 'disabled', lastUse: { action: '讀看板狀態', result: 'ok' } });
	const after = await withPass(second, '/api/board');
	expect([after.status, await after.json()]).toEqual([401, { error: 'pass_invalid', reason: PASS_REFUSALS.invalid }]);
	// The settings still show when it was last used.
	expect((await status()).lastUse).toMatchObject({ action: '讀看板狀態', result: 'ok' });
});

test('no pass refusal names a host path, account, address or command', async () => {
	const pass = await makePass();
	const answers: Response[] = [
		await withPass('lat_pass_wrong', '/api/board'),
		await withPass(pass, '/api/passkeys'),
		await withPass(pass, '/api/events'),
		await withPass(pass, '/api/pd/approve', { method: 'POST', ...JSON_BODY }),
		await withPass(pass, '/login'),
		await withPass(pass, '/nothing')
	];
	// A pass file that cannot be read.
	const kept = passFile();
	writeFileSync(stateFile('morari-pass.json'), 'not json');
	answers.push(await withPass(pass, '/api/board'));
	writeFileSync(stateFile('morari-pass.json'), kept);
	const forbidden = [fixture.dir, tmpdir(), homedir(), userInfo().username, hostname(), '127.0.0.1', 'bun ', 'board ', 'morari-pass.json'];
	const errors: string[] = [];
	for (const response of answers) {
		const body = await response.text();
		errors.push(JSON.parse(body).error);
		const text = body + JSON.stringify([...response.headers]);
		for (const word of forbidden) expect([response.status, text.includes(word) && word]).toEqual([response.status, false]);
		expect(response.headers.get('location')).toBeNull();
	}
	expect(answers.map((response) => response.status)).toEqual([401, 403, 403, 403, 403, 403, 500]);
	expect(errors).toEqual(['pass_invalid', 'pass_refused', 'pass_refused', 'pass_refused', 'pass_refused', 'pass_refused', 'pass_unreadable']);
});

// Last: it locks this test's source out.
test('wrong passes count toward the login lock, with wrong passwords alike; a right one clears nothing', async () => {
	const pass = await makePass();
	// The wrong passes of the tests before still count; a whole login clears them.
	await fixture.login();
	for (let i = 0; i < 2; i++) expect((await fixture.tryLogin('wrong')).status).toBe(401);
	// A right pass between them neither counts nor clears the wrong passwords.
	expect((await withPass(pass, '/api/board')).status).toBe(200);
	for (let i = 0; i < 2; i++) expect((await withPass('lat_pass_wrong', '/api/board')).status).toBe(401);
	const fifth = await withPass('lat_pass_wrong', '/api/board');
	expect([fifth.status, await fifth.json()]).toEqual([429, { error: 'locked', retryAfterSeconds: LOCK_SECONDS }]);
	// While locked, the right pass and the right password are refused too.
	expect((await withPass(pass, '/api/board')).status).toBe(429);
	expect((await fixture.tryLogin(PASSWORD)).status).toBe(429);
	await sleep(LOCK_SECONDS * 1000 + 200);
	expect((await withPass(pass, '/api/board')).status).toBe(200);
}, 20_000);
