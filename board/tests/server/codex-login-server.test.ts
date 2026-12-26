// Logging a Codex account in on the built board, against a fake CPA (ouob-tw/LoopAgentTeams-work#1109):
// only a logged-in device gets to it, not the test device, the Morari or LINE pass, no login or
// another site; the login goes on after a page load, and the account shows logged in at once; no
// key, address, code, state or email in the server's output. Never the real CPA or OpenAI.
import { afterEach, expect, test } from 'bun:test';
import type { CodexLoginAnswer } from '../../src/lib/board/codex-login.ts';
import { LINE_PASS, PASS_HEADER } from '../../src/lib/server/morari-pass.ts';
import { FAKE_CPA_KEY, FAKE_CPA_SECRETS, startFakeCpa, usageBody, type FakeCpa } from '../fake-cpa.ts';
import { startFixture, until, type Fixture } from '../harness.ts';

let fixture: Fixture | undefined;
let cpa: FakeCpa | undefined;
afterEach(async () => {
	await fixture?.cleanup();
	await cpa?.close();
	fixture = cpa = undefined;
});

const PATH = '/api/quota/codex-login';
const JSON_TYPE = { 'content-type': 'application/json' };
type Init = Omit<RequestInit, 'headers'> & { cookie?: string; headers?: Record<string, string> };

test('a device logs an account in again; every other caller is refused before CPA hears of it', async () => {
	cpa = await startFakeCpa([
		{ authIndex: 'idx-a', email: 'one@example.com', plan: 'plus', status: 'error', disabled: false, unavailable: true, requiresSignIn: true, weight: 9, usage: { status: 401, body: {} } }
	]);
	cpa.signsInAs = { email: 'one@example.com' };
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '300' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY } });
	const f = fixture;
	const cookie = await f.login();
	const watch = f.watch(cookie);
	const row = (reading: (typeof watch.quotas)[number]) => (reading.codex.ok ? reading.codex.accounts[0] : undefined);
	const first = await until(() => watch.quotas.map(row).findLast(Boolean), 10_000, 'the account read');
	expect(first).toMatchObject({ signIn: true, state: { note: '需要重新登入' }, unreadable: true });
	const post = (body: unknown, init: Init = { cookie }) => f.fetch(PATH, { method: 'POST', body: JSON.stringify(body), ...init, headers: { ...JSON_TYPE, ...init.headers } });
	const start = { action: 'start', resetKey: first!.resetKey };

	const passFrom = async (path: string) => ((await (await f.fetch(path, { method: 'POST', headers: JSON_TYPE, body: '{}', cookie })).json()) as { pass: string }).pass;
	const pass = await passFrom('/api/morari-pass');
	const linePass = await passFrom('/api/line-agent-pass');
	expect(pass && linePass).toBeTruthy();
	const token = /login\/test#(\S+)/.exec((await f.cli('test-login', '--url', f.url, '--label', 'qa')).stdout)![1];
	const tested = await f.fetch('/api/login/test', { method: 'POST', headers: JSON_TYPE, body: JSON.stringify({ code: token }) });
	const testCookie = tested.headers.getSetCookie()[0]?.split(';')[0];
	expect(testCookie).toBeTruthy();
	const callers: [string, Init][] = [
		['no login', {}],
		['test device', { cookie: testCookie }],
		['Morari pass', { headers: { [PASS_HEADER]: pass } }],
		['LINE pass', { headers: { [LINE_PASS.header]: linePass } }]
	];
	for (const [who, init] of callers) {
		expect([who, [401, 403].includes((await post(start, init)).status)]).toEqual([who, true]);
		expect([who, [401, 403].includes((await f.fetch(PATH, init)).status)]).toEqual([who, true]);
	}
	for (const site of ['cross-site', 'same-site']) expect((await post(start, { cookie, headers: { 'sec-fetch-site': site } })).status).toBe(403);
	for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { origin: 'https://evil.example' }, { origin: 'null' }, { origin: f.url.replace('http:', 'https:') }] as Record<string, string>[]) {
		expect((await f.fetch(PATH, { cookie, headers })).status).toBe(403);
		expect((await post(start, { cookie, headers })).status).toBe(403);
	}
	expect((await f.fetch(PATH, { cookie, headers: { origin: f.url } })).status).toBe(200);
	for (const type of ['text/plain', 'application/x-www-form-urlencoded']) expect([403, 415]).toContain((await post(start, { cookie, headers: { 'content-type': type, origin: 'https://evil.example' } })).status);
	for (const body of [null, [], {}, { action: 'start' }, { action: 'start', resetKey: 'idx-a' }, { action: 'submit', id: 'x' }, { action: 'cancel' }, { ...start, more: 1 }, { action: 'submit', id: 'x', text: 'y'.repeat(9000) }])
		expect((await post(body)).status).toBe(400);
	expect(cpa.oauthCalls()).toEqual([]);

	const started = (await (await post(start)).json()) as CodexLoginAnswer;
	expect(started.login).toMatchObject({ phase: 'waiting', target: { email: 'one@example.com' } });
	// A page loaded again finds the same login.
	const now = async () => ((await (await f.fetch(PATH, { cookie })).json()) as CodexLoginAnswer).login!;
	expect(await now()).toEqual(started.login!);
	const state = [...cpa.sessions.keys()][0];
	cpa.accounts[0].usage = { body: usageBody('plus', { used: 20, seconds: 18_000, resetAt: Date.now() + 3_600_000 }) };
	await post({ action: 'submit', id: started.login!.id, text: `http://localhost:1455/auth/callback?code=code-SECRET&state=${state}` });
	for (let tries = 0; tries < 100 && (await now()).phase === 'checking'; tries++) await Bun.sleep(50);
	expect(await now()).toMatchObject({ phase: 'done', result: { kind: 'renewed', email: 'one@example.com' } });
	// Read again at once, not at the next 300 s: logged in, its usage back, the weight kept.
	const after = await until(() => watch.quotas.map(row).findLast((each) => each && !each.unreadable), 5_000, 'the account read again');
	expect(after).toMatchObject({ weight: 9, state: { kind: 'ready' }, resetKey: first!.resetKey });
	expect(after!.signIn).toBeUndefined();

	expect(f.serverOutput()).toContain('cpa_codex_login');
	for (const secret of [...FAKE_CPA_SECRETS, 'code-SECRET', state, 'one@example.com', 'auth.openai.com', 'idx-a']) expect(f.serverOutput()).not.toContain(secret);
	expect(JSON.stringify([started, watch.quotas])).not.toContain(FAKE_CPA_KEY);
}, 30_000);
