// The LINE agent pass (ouob-tw/LoopAgentTeams-work#1015, ADR 0018): a second pass beside the Morari
// one, with less authority. It is made, disabled and replaced on its own, opens only the routes its
// own list names, and no refusal names anything of the host.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { join, relative } from 'node:path';
import type { PassStatus } from '../../src/lib/board/morari-pass.ts';
import type { InboxItem } from '../../src/lib/board/types.ts';
import { LINE_PASS_REFUSALS, LINE_PASS_RULES } from '../../src/lib/server/line-pass-rules.ts';
import { LINE_PASS, PASS_HEADER } from '../../src/lib/server/morari-pass.ts';
import { PASS_REFUSALS, PASS_RULES } from '../../src/lib/server/pass-rules.ts';
import { PASSWORD, question, sleep, startFixture, type Fixture } from '../harness.ts';

const LOCK_SECONDS = 2;
const JSON_BODY = { headers: { 'content-type': 'application/json' }, body: '{}' };
let fixture: Fixture;
let cookie: string;

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_LOGIN_LOCK_SECONDS: String(LOCK_SECONDS) } });
	cookie = await fixture.login();
});
afterAll(() => fixture.cleanup());
// A whole login clears the wrong passes the test before sent, which count toward the lock.
beforeEach(async () => void (await fixture.login()));

const stateFile = (name: string) => join(fixture.dir, 'board-state', name);
const passFile = () => readFileSync(stateFile('line-agent-pass.json'), 'utf8');

async function make(path: '/api/line-agent-pass' | '/api/morari-pass' = '/api/line-agent-pass'): Promise<string> {
	const response = await fixture.fetch(path, { method: 'POST', ...JSON_BODY, cookie });
	expect(response.status).toBe(200);
	expect(response.headers.get('cache-control')).toBe('no-store');
	return ((await response.json()) as { pass: string }).pass;
}

const withLine = (pass: string, path: string, init: RequestInit = {}) =>
	fixture.fetch(path, { ...init, headers: { ...(init.headers as Record<string, string>), [LINE_PASS.header]: pass } });
const withMorari = (pass: string, path: string, init: RequestInit = {}) =>
	fixture.fetch(path, { ...init, headers: { ...(init.headers as Record<string, string>), [PASS_HEADER]: pass } });

const status = async (path = '/api/line-agent-pass'): Promise<PassStatus> => (await fixture.fetch(path, { cookie })).json();

/** Every route method and page in src/routes, as `METHOD /route/id`. */
function everyRoute(): string[] {
	const root = join(import.meta.dir, '../../src/routes');
	const found: string[] = [];
	for (const file of readdirSync(root, { recursive: true }) as string[]) {
		const id = '/' + relative(root, join(root, file)).replace(/\/?\+(server\.ts|page\.svelte)$/, '');
		if (file.endsWith('+page.svelte')) found.push(`GET ${id}`);
		if (!file.endsWith('+server.ts')) continue;
		const text = readFileSync(join(root, file), 'utf8');
		for (const [, method] of text.matchAll(/export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE)\b/g)) found.push(`${method} ${id}`);
	}
	return found.sort();
}

test('every route method and page is in the LINE agent pass list, and what it opens is exactly this', () => {
	expect(Object.keys(LINE_PASS_RULES).sort()).toEqual(everyRoute());
	const open = (rule: string) => Object.entries(LINE_PASS_RULES).filter(([, value]) => value === rule).map(([key]) => key).sort();
	expect(open('read')).toEqual(['GET /api/agents', 'GET /api/board', 'GET /api/launches', 'GET /api/line-agent/requests', 'GET /api/messages', 'GET /api/reports']);
	expect(open('act')).toEqual(['POST /api/agents/send', 'POST /api/answers', 'POST /api/launches', 'POST /api/messages', 'POST /api/wake']);
	// A read never changes anything, and an action is never a read.
	for (const [key, rule] of Object.entries(LINE_PASS_RULES)) expect([key, rule === 'read' ? key.startsWith('GET ') : rule === 'act' ? !key.startsWith('GET ') : true]).toEqual([key, true]);
});

test('the settings make a LINE agent pass shown once, kept as a hash, apart from the Morari pass', async () => {
	expect(await status()).toEqual({ state: 'none', createdAt: null, disabledAt: null, lastUse: null });
	const morari = await make('/api/morari-pass');
	expect(await status()).toMatchObject({ state: 'none' });
	const line = await make();
	expect(line).toMatch(/^lat_line_[\w-]{43}$/);
	expect(passFile()).not.toContain(line);
	expect(passFile()).toContain(new Bun.CryptoHasher('sha256').update(line).digest('hex'));
	expect(JSON.stringify(await status())).not.toContain(line);

	// Each pass works in its own header only.
	expect((await withLine(line, '/api/board')).status).toBe(200);
	expect((await withMorari(morari, '/api/board')).status).toBe(200);
	expect((await withLine(morari, '/api/board')).status).toBe(401);
	expect((await withMorari(line, '/api/board')).status).toBe(401);
	// Both at once is neither.
	const both = await fixture.fetch('/api/board', { headers: { [LINE_PASS.header]: line, [PASS_HEADER]: morari } });
	expect([both.status, await both.json()]).toEqual([401, { error: 'pass_invalid', reason: LINE_PASS_REFUSALS.invalid }]);
	// A cookie sent along is not looked at.
	expect((await fixture.fetch('/api/board', { cookie, headers: { [LINE_PASS.header]: 'lat_line_wrong' } })).status).toBe(401);
	expect(fixture.serverOutput()).not.toContain(line);
});

test('disabling or replacing one pass ends it at once and leaves the other as it was', async () => {
	const morari = await make('/api/morari-pass');
	const first = await make();
	expect((await withLine(first, '/api/board')).status).toBe(200);
	const morariBefore = await status('/api/morari-pass');

	const second = await make();
	const old = await withLine(first, '/api/board');
	expect([old.status, await old.json()]).toEqual([401, { error: 'pass_invalid', reason: LINE_PASS_REFUSALS.invalid }]);
	expect((await withLine(second, '/api/board')).status).toBe(200);
	expect((await withMorari(morari, '/api/board')).status).toBe(200);

	const disabled = await fixture.fetch('/api/line-agent-pass', { method: 'DELETE', ...JSON_BODY, cookie });
	expect(await disabled.json()).toMatchObject({ state: 'disabled', lastUse: { action: '讀看板狀態', result: 'ok', status: 200 } });
	const after = await withLine(second, '/api/board');
	expect([after.status, await after.json()]).toEqual([401, { error: 'pass_invalid', reason: LINE_PASS_REFUSALS.invalid }]);
	// The Morari pass still works and was not touched, but for its own last use.
	expect((await withMorari(morari, '/api/board')).status).toBe(200);
	expect(await status('/api/morari-pass')).toMatchObject({ state: 'active', createdAt: morariBefore.createdAt, disabledAt: null });

	// And the other way round.
	const line = await make();
	await fixture.fetch('/api/morari-pass', { method: 'DELETE', ...JSON_BODY, cookie });
	expect((await withMorari(morari, '/api/board')).status).toBe(401);
	expect((await withLine(line, '/api/board')).status).toBe(200);
	expect(await status()).toMatchObject({ state: 'active', disabledAt: null });
});

test('the pass reads the board, agents, reports, launches and what was sent; each question comes with its class', async () => {
	const luna = fixture.bound('alpha', 'luna');
	fixture.report(luna.session_id, { tag: 'DONE', summary: '交付完成', hcom_name: 'luna', workspace: luna.workspace });
	const now = new Date().toISOString();
	fixture.list([
		{
			...luna,
			questions: [
				question({ id: 'PLAIN-1', title: '一般題', asked_at: now, consent_class: 'ordinary' }),
				question({ id: 'SPEND-1', title: '要花錢嗎', asked_at: now, consent_class: 'consent' }),
				question({ id: 'OLD-1', title: '沒有分類的題', asked_at: now })
			]
		}
	]);
	await fixture.refresh(cookie);
	const pass = await make();

	const board = await withLine(pass, '/api/board');
	expect(board.status).toBe(200);
	expect(board.headers.getSetCookie()).toEqual([]);
	const inbox = (await board.json()).inbox as InboxItem[];
	const classes = Object.fromEntries(inbox.flatMap((item) => (item.kind === 'question' ? [[item.question.id, item.question.consent_class]] : [])));
	// A helper that says nothing of a question's class leaves it unclassified.
	expect(classes).toMatchObject({ 'PLAIN-1': 'ordinary', 'SPEND-1': 'consent', 'OLD-1': 'unclassified' });

	for (const path of ['/api/agents', `/api/reports?controller=${luna.session_id}`, '/api/launches', `/api/messages?controller=${luna.session_id}`]) {
		const response = await withLine(pass, path);
		expect([path, response.status, response.headers.getSetCookie()]).toEqual([path, 200, []]);
	}
	expect((await status()).lastUse).toMatchObject({ action: '讀傳話紀錄', result: 'ok', status: 200 });
});

test('the pass is refused every route its list does not open, before the route runs', async () => {
	const pass = await make();
	const morari = await make('/api/morari-pass');
	const devices = readFileSync(stateFile('devices.json'), 'utf8');
	const answers = fixture.helperArgs('answer').length;
	const { createdAt } = await status();
	let refused = 0;
	for (const [key, rule] of Object.entries(LINE_PASS_RULES)) {
		if (rule !== 'no') continue;
		const [method, id] = key.split(' ');
		const path = id.replace(/\[(?:\.\.\.)?\w+\]/g, 'x');
		const response = await withLine(pass, path, method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: '{"id":1,"key":"k","answer":"A","requestId":"r-1","ownerConsent":true}' });
		expect([key, response.status, await response.json()]).toEqual([key, 403, { error: 'pass_refused', reason: LINE_PASS_REFUSALS.refused }]);
		expect([key, response.headers.getSetCookie()]).toEqual([key, []]);
		refused += 1;
	}
	expect(refused).toBeGreaterThan(130);
	// What the Morari pass may do that this one may not, by name.
	for (const key of [
		'GET /api/agents/transcript',
		'GET /api/transcript',
		'GET /api/uploads/file',
		'GET /api/agents/screen/events',
		'GET /api/pd',
		'GET /api/preauth',
		'GET /api/unattended/settings',
		'POST /api/agents/close',
		'POST /api/agents/interrupt',
		'POST /api/agents/keys',
		'POST /api/agents/steer',
		'POST /api/agents/model',
		'POST /api/model',
		'PUT /api/preauth',
		'POST /api/unattended',
		'PUT /api/unattended/settings',
		'POST /api/automation',
		'POST /api/folder-trust',
		'POST /api/ask-user',
		'POST /api/answers/notify',
		'GET /api/line-agent-pass',
		'POST /api/line-agent-pass',
		'DELETE /api/line-agent-pass',
		'DELETE /api/morari-pass'
	])
		expect([key, LINE_PASS_RULES[key]]).toEqual([key, 'no']);
	const nowhere = await withLine(pass, '/api/nothing-here', { method: 'POST', ...JSON_BODY });
	expect([nowhere.status, await nowhere.json()]).toEqual([403, { error: 'pass_refused', reason: LINE_PASS_REFUSALS.refused }]);

	expect(fixture.helperArgs('answer').length).toBe(answers);
	expect(readFileSync(stateFile('devices.json'), 'utf8')).toBe(devices);
	expect(await status()).toMatchObject({ state: 'active', createdAt, lastUse: { action: '不在清單的請求', result: 'refused', status: 403 } });
	// The Morari pass is refused the LINE agent pass's own settings, as it is its own.
	for (const method of ['GET', 'POST', 'DELETE']) {
		expect([method, PASS_RULES[`${method} /api/line-agent-pass`]?.[0]]).toEqual([method, 'login']);
		const response = await withMorari(morari, '/api/line-agent-pass', method === 'GET' ? {} : { method, ...JSON_BODY });
		expect([method, response.status, await response.json()]).toEqual([method, 403, { error: 'pass_refused', reason: PASS_REFUSALS.login }]);
	}
	expect(await status()).toMatchObject({ state: 'active', createdAt });
});

test('a guest with no pass, a wrong, disabled or unreadable one learns nothing of the host, on new and old routes alike', async () => {
	const pass = await make();
	await fixture.fetch('/api/line-agent-pass', { method: 'DELETE', ...JSON_BODY, cookie });
	const send = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId: 'x', text: 'hi', requestId: 'guest-1' }) };
	const paths: [string, RequestInit][] = [
		['/api/board', {}],
		['/api/line-agent/requests?id=guest-1', {}],
		['/api/line-agent-pass', {}],
		['/api/messages', send],
		['/api/launches', send],
		['/api/answers', send]
	];
	const answers: [string, Response][] = [];
	for (const [path, init] of paths) {
		await fixture.login();
		answers.push([`none ${path}`, await fixture.fetch(path, init)]);
		answers.push([`wrong ${path}`, await withLine('lat_line_wrong', path, init)]);
		answers.push([`disabled ${path}`, await withLine(pass, path, init)]);
	}
	// A pass file that cannot be read: the board cannot tell.
	const kept = passFile();
	writeFileSync(stateFile('line-agent-pass.json'), 'not json');
	for (const [path, init] of paths) answers.push([`unreadable ${path}`, await withLine(pass, path, init)]);
	writeFileSync(stateFile('line-agent-pass.json'), kept);

	const forbidden = [fixture.dir, tmpdir(), homedir(), userInfo().username, hostname(), '127.0.0.1', 'localhost', 'bun ', 'board ', 'line-agent-pass.json', 'hcom', 'herdr'];
	const seen = new Set<string>();
	for (const [what, response] of answers) {
		const body = await response.text();
		const text = body + JSON.stringify([...response.headers]);
		for (const word of forbidden) expect([what, text.includes(word) && word]).toEqual([what, false]);
		expect([what, response.headers.get('location'), response.headers.getSetCookie()]).toEqual([what, null, []]);
		seen.add(`${what.split(' ')[0]} ${response.status} ${body}`);
	}
	// One fixed answer for each case, whatever was asked for.
	expect([...seen].sort()).toEqual([
		`disabled 401 ${JSON.stringify({ error: 'pass_invalid', reason: LINE_PASS_REFUSALS.invalid })}`,
		`none 401 ${JSON.stringify({ error: 'unpaired' })}`,
		`unreadable 500 ${JSON.stringify({ error: 'pass_unreadable', reason: LINE_PASS_REFUSALS.unreadable })}`,
		`wrong 401 ${JSON.stringify({ error: 'pass_invalid', reason: LINE_PASS_REFUSALS.invalid })}`
	]);
});

// Last: it locks this test's source out.
test('wrong LINE agent passes count toward the login lock; locked out, every caller gets the same answer', async () => {
	const pass = await make();
	await fixture.login();
	for (let i = 0; i < 2; i++) expect((await fixture.tryLogin('wrong')).status).toBe(401);
	expect((await withLine(pass, '/api/board')).status).toBe(200);
	for (let i = 0; i < 2; i++) expect((await withLine('lat_line_wrong', '/api/board')).status).toBe(401);
	const fifth = await withLine('lat_line_wrong', '/api/board');
	expect([fifth.status, await fifth.json()]).toEqual([429, { error: 'locked', retryAfterSeconds: LOCK_SECONDS }]);
	// While locked, the right pass and the right password are refused too, with nothing more said.
	for (const path of ['/api/board', '/api/line-agent/requests?id=x', '/api/pd']) {
		const locked = await withLine(pass, path);
		expect([path, locked.status, await locked.json()]).toEqual([path, 429, { error: 'locked', retryAfterSeconds: LOCK_SECONDS }]);
	}
	expect((await fixture.tryLogin(PASSWORD)).status).toBe(429);
	await sleep(LOCK_SECONDS * 1000 + 200);
	expect((await withLine(pass, '/api/board')).status).toBe(200);
}, 20_000);
