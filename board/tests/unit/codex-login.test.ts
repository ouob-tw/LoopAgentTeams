// Logging a Codex account in to CPA from the 額度 tab (ouob-tw/LoopAgentTeams-work#1109), against a
// fake CPA that answers as v8.1.38's source does: the login aimed at its account, the pasted address
// read as text, one login at a time, a success only once CPA's list has it, each way it can end in
// fixed words, and nothing secret in a log. Never the real CPA, never OpenAI.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { LOGIN_REASONS, loginFailedText } from '../../src/lib/board/codex-login.ts';
import { createCodexLogin, LOGIN_KEPT_MS, LOGIN_WAIT_MS, openAiLoginAddress, readCallback } from '../../src/lib/server/codex-login.ts';
import { CPA_REASONS, createCodexQuotaReader } from '../../src/lib/server/quota.ts';
import { until } from '../harness.ts';
import { FAKE_CPA_KEY, FAKE_CPA_SECRETS, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';

const NOW = Date.parse('2026-12-26T08:00:00Z');
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const account = (authIndex: string, extra: Partial<FakeCpaAccount> = {}): FakeCpaAccount => ({
	authIndex,
	email: `${authIndex}@example.com`,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	requiresSignIn: false,
	usage: { body: usageBody('plus', { used: 10, seconds: 18_000, resetAt: NOW + 3_600_000 }) },
	...extra
});
const signedOut = (authIndex: string, extra: Partial<FakeCpaAccount> = {}) => account(authIndex, { status: 'error', unavailable: true, requiresSignIn: true, ...extra });

async function setup(accounts: FakeCpaAccount[], followMs?: number) {
	const fake = await startFakeCpa(accounts);
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-login-'));
	cleanups.push(() => fake.close(), () => rmSync(dir, { recursive: true, force: true }));
	const keyFile = join(dir, 'cpa-key');
	writeFileSync(keyFile, `${FAKE_CPA_KEY}\n`, { mode: 0o600 });
	const settings = { url: fake.url, keyFile };
	const clock = { now: NOW };
	fake.now = () => clock.now;
	const logs: string[] = [];
	const loggedIn: (string | null)[] = [];
	const read = createCodexQuotaReader(settings, { now: () => clock.now, log: () => {} });
	const login = createCodexLogin(settings, {
		now: () => clock.now,
		onLogin: (index) => loggedIn.push(index),
		log: (level, message, fields) => logs.push(JSON.stringify({ level, message, ...fields })),
		pollMs: 5,
		confirmMs: 300,
		followMs
	});
	const keyOf = async (email: string) => {
		const group = await read();
		return (group.ok ? group.accounts : []).find((each) => each.email === email)!.resetKey!;
	};
	const ended = () =>
		until(
			() => {
				const now = login.current();
				return now && (now.phase === 'done' || now.phase === 'failed') ? now : undefined;
			},
			3_000,
			'the login ended'
		);
	return { fake, login, clock, logs, loggedIn, read, keyOf, ended, keyFile };
}
const stateOf = (fake: FakeCpa) => [...fake.sessions.keys()].at(-1)!;
const landed = (state: string, code = 'code-SECRET') => `http://localhost:1455/auth/callback?code=${code}&scope=openid+email&state=${state}`;

test('a re-login is aimed at its account and keeps its weight, on/off and key; its usage is asked again at once', async () => {
	const { fake, login, logs, loggedIn, read, keyOf, ended } = await setup([signedOut('a', { weight: 40, disabled: true, status: 'disabled' }), account('b')]);
	const key = await keyOf('a@example.com');
	const asked = fake.usageCalls('a');
	fake.signsInAs = { email: 'a@example.com', plan: 'free' };

	const started = await login.start(key);
	expect(started.problem).toBeUndefined();
	expect(started.login).toMatchObject({ phase: 'waiting', target: { resetKey: key, email: 'a@example.com' }, expiresAt: NOW + LOGIN_WAIT_MS });
	expect(new URL(started.login!.url!).host).toBe('auth.openai.com');
	expect(fake.oauthCalls()[0]).toMatchObject({ on: 'auth-url', body: { provider: 'codex', name: 'codex-a.json', auth_index: 'a' } });

	const state = stateOf(fake);
	expect((await login.submit(started.login!.id, `  ${landed(state)}\n`)).login?.phase).toBe('checking');
	expect(await ended()).toMatchObject({ phase: 'done', result: { kind: 'renewed', email: 'a@example.com' } });
	// Only the code and the state go to CPA, not the address.
	expect(fake.oauthCalls().find((call) => call.on === 'callback')!.body).toEqual({ provider: 'codex', state, code: 'code-SECRET' });
	expect(loggedIn).toEqual(['a']);

	read.reread('a');
	const group = await read();
	const accounts = group.ok ? group.accounts : [];
	expect(accounts).toHaveLength(2);
	expect(accounts.find((each) => each.email === 'a@example.com')).toMatchObject({ weight: 40, state: { kind: 'disabled' }, resetKey: key });
	expect(accounts[0].signIn).toBeUndefined();
	expect(fake.usageCalls('a')).toBe(asked + 1);
	expect(logs.map((line) => JSON.parse(line)).map((line) => [line.step, line.result])).toEqual([['start', 'ok'], ['submit', 'ok'], ['end', 'ok']]);
	for (const secret of [...FAKE_CPA_SECRETS, 'a@example.com', state, 'code-SECRET', 'openai.com', 'localhost', '"a"']) expect(logs.join('\n')).not.toContain(secret);
});

test('a usage answer already on its way when the login ends does not stand in for the one after it', async () => {
	const { fake, read } = await setup([account('a', { usage: { status: 401, body: {} } })]);
	let open!: () => void;
	fake.apiCallGate = new Promise((resolve) => (open = resolve));
	const before = read();
	await until(() => fake.usageCalls('a') === 1 || undefined, 2_000, 'the usage asked');
	read.reread('a');
	open();
	await before;
	await read();
	expect(fake.usageCalls('a')).toBe(2);
});

test('a new login adds an account and names it; one CPA already has is updated, not doubled', async () => {
	const { fake, login, ended, loggedIn } = await setup([account('a')]);
	fake.signsInAs = { email: 'fresh@example.com' };
	const first = await login.start(null);
	expect(fake.oauthCalls()[0].body).toEqual({ provider: 'codex' });
	await login.submit(first.login!.id, landed(stateOf(fake)));
	expect((await ended()).result).toEqual({ kind: 'added', email: 'fresh@example.com' });
	expect(loggedIn).toEqual(['new-1']);

	fake.signsInAs = { email: 'a@example.com' };
	const second = await login.start(null);
	expect(second.login!.phase).toBe('waiting');
	await login.submit(second.login!.id, landed(stateOf(fake)));
	expect((await ended()).result).toEqual({ kind: 'updated', email: 'a@example.com' });
	expect(fake.accounts).toHaveLength(2);
});

test('another account signing in to an aimed login changes nothing', async () => {
	const { fake, login, keyOf, ended, loggedIn } = await setup([signedOut('a', { weight: 7 }), account('b')]);
	const before = structuredClone(fake.accounts);
	fake.signsInAs = { email: 'someone@example.com' };
	const started = await login.start(await keyOf('a@example.com'));
	await login.submit(started.login!.id, landed(stateOf(fake)));
	const over = await ended();
	expect(over).toMatchObject({ reason: LOGIN_REASONS.mismatch, mismatch: true });
	expect(loginFailedText(over)).toBe('這次登入的不是 a@example.com，a@example.com 沒有變動');
	expect(fake.accounts).toEqual(before);
	expect(loggedIn).toEqual(['a']);
});

test('a wrong address or one of another login is held back, nothing is sent, and the right one still works', async () => {
	const { fake, login, ended } = await setup([account('a')]);
	const other = await login.start(null);
	const otherState = stateOf(fake);
	await login.cancel(other.login!.id);
	const { login: view } = await login.start(null);
	for (const pasted of ['', 'hello', 'https://chatgpt.com/', view!.url!, 'http://localhost:1455/auth/callback', `https://evil.example/auth/callback?code=x&state=${stateOf(fake)}`]) {
		const held = await login.submit(view!.id, pasted);
		expect(held.problem).toBe(LOGIN_REASONS.wrongAddress);
		expect(held.login).toMatchObject({ id: view!.id, phase: 'waiting', url: view!.url });
	}
	expect((await login.submit(view!.id, landed(otherState))).problem).toBe(LOGIN_REASONS.otherLogin);
	expect(fake.oauthCalls().some((call) => call.on === 'callback')).toBe(false);
	fake.signsInAs = { email: 'a@example.com' };
	await login.submit(view!.id, landed(stateOf(fake)));
	expect((await ended()).phase).toBe('done');
});

test('one login at a time, also when two start at once; the next may start once it is cancelled', async () => {
	const { fake, login } = await setup([account('a')]);
	const answers = await Promise.all([login.start(null), login.start(null)]);
	expect(answers.map((answer) => answer.problem).filter(Boolean)).toEqual([LOGIN_REASONS.busy]);
	expect(fake.oauthCalls().filter((call) => call.on === 'auth-url')).toHaveLength(1);
	const { id } = login.current()!;
	const state = stateOf(fake);
	expect((await login.cancel(id)).login).toMatchObject({ phase: 'failed', reason: LOGIN_REASONS.cancelled });
	expect(fake.oauthCalls().at(-1)).toMatchObject({ on: 'session', method: 'DELETE', query: { state } });
	expect((await login.submit(id, landed(state))).problem).toBe(LOGIN_REASONS.over);
	expect((await login.start(null)).login!.phase).toBe('waiting');
	// The old page's button does not touch the new login.
	expect((await login.cancel(id)).problem).toBe(LOGIN_REASONS.over);
	expect(login.current()!.phase).toBe('waiting');
});

test('a login not finished in 5 minutes has expired, can be started again, and an ended one leaves the page', async () => {
	const { login, clock } = await setup([account('a')]);
	await login.start(null);
	clock.now += LOGIN_WAIT_MS;
	const over = login.current()!;
	expect(over).toMatchObject({ phase: 'failed', reason: LOGIN_REASONS.expired });
	expect(over.url).toBeUndefined();
	expect((await login.start(null)).login!.phase).toBe('waiting');
	await login.cancel(login.current()!.id);
	clock.now += LOGIN_KEPT_MS + 1;
	expect(login.current()).toBeNull();
	await login.start(null);
	const { id } = login.current()!;
	await login.cancel(id);
	expect((await login.cancel(id)).login).toBeNull();
});

test('OpenAI reporting an error ends the login at CPA too', async () => {
	const { fake, login } = await setup([account('a')]);
	const { login: view } = await login.start(null);
	const answer = await login.submit(view!.id, `http://localhost:1455/auth/callback?error=access_denied&state=${stateOf(fake)}`);
	expect(answer.login).toMatchObject({ phase: 'failed', reason: LOGIN_REASONS.denied });
	expect(fake.sessions.size).toBe(0);
});

describe('how CPA ends it', () => {
	for (const [error, reason] of [
		['Failed to exchange authorization code for tokens: raw status text SECRET', LOGIN_REASONS.exchange],
		['Timeout waiting for OAuth callback', LOGIN_REASONS.expired],
		['Failed to save authentication tokens', LOGIN_REASONS.failed]
	])
		test(error, async () => {
			const { fake, login, ended, logs } = await setup([account('a')]);
			fake.exchangeError = error;
			const { login: view } = await login.start(null);
			await login.submit(view!.id, landed(stateOf(fake)));
			const over = await ended();
			expect(over.reason).toBe(reason);
			expect(JSON.stringify([over, logs])).not.toContain('SECRET');
		});

	for (const [name, answer] of [
		['ok with no account', { status: 'ok' }],
		['ok for an account the list does not have', { status: 'ok', auth_id: 'codex-ghost.json', saved: true, adopted: true }],
		['ok for one the list says must sign in', { status: 'ok', auth_id: 'codex-a.json', saved: true, adopted: true }],
		['a login it does not know', { status: 'error', error: 'unknown or expired state' }]
	] as const)
		test(`${name} is no success`, async () => {
			const { fake, login, ended, loggedIn } = await setup([signedOut('a')]);
			const { login: view } = await login.start(null);
			fake.oauthAnswer = { on: 'status', status: 200, body: answer };
			fake.exchangeGate = new Promise(() => {});
			await login.submit(view!.id, landed(stateOf(fake)));
			expect((await ended()).reason).toBe(LOGIN_REASONS.unsure);
			// The tab is read again all the same: something may have been saved.
			expect(loggedIn).toEqual([null]);
		});
});

describe('the login address', () => {
	for (const address of [
		'http://auth.openai.com/oauth/authorize?state={state}',
		'https://auth.openai.com.evil.example/?state={state}',
		'https://evil.example/?state={state}',
		'https://auth.openai.com@evil.example/?state={state}',
		'https://user@auth.openai.com/?state={state}',
		'https://auth.openai.com:8443/?state={state}',
		'javascript:alert(1)//{state}',
		'https://auth.openai.com/oauth/authorize?state=another',
		''
	])
		test(`refuses ${address || 'an empty one'}, and CPA's login is ended`, async () => {
			const { fake, login } = await setup([account('a')]);
			fake.loginUrl = address;
			const answer = await login.start(null);
			expect(answer.login).toMatchObject({ phase: 'failed', reason: LOGIN_REASONS.badLoginAddress });
			expect(answer.login!.url).toBeUndefined();
			expect(fake.sessions.size).toBe(0);
		});
	test('takes OpenAI over https with this state', () => {
		expect(openAiLoginAddress('https://auth.openai.com/oauth/authorize?state=abc', 'abc')).toBe('https://auth.openai.com/oauth/authorize?state=abc');
	});
	test('a CPA that does not say it aimed the login is not used', async () => {
		const { fake, login, keyOf } = await setup([signedOut('a')]);
		const key = await keyOf('a@example.com');
		fake.oauthAnswer = { on: 'auth-url', status: 200, body: { status: 'ok', state: 'abc', url: 'https://auth.openai.com/oauth/authorize?state=abc' } };
		expect((await login.start(key)).login).toMatchObject({ phase: 'failed', reason: CPA_REASONS.garbled });
	});
});

test('the pasted address: only its code and state are taken', () => {
	expect(readCallback(landed('s-1', 'c'))).toEqual({ state: 's-1', code: 'c' });
	expect(readCallback('localhost:1455/auth/callback?code=c&state=s')).toEqual({ state: 's', code: 'c' });
	expect(readCallback('http://127.0.0.1:1455/auth/callback?code=c&state=s')).toEqual({ state: 's', code: 'c' });
	expect(readCallback('http://localhost:1455/auth/callback?error=access_denied&state=s')).toEqual({ state: 's', code: null });
	for (const bad of [
		'https://localhost:1455/auth/callback?code=c&state=s',
		'http://localhost/auth/callback?code=c&state=s',
		'http://localhost:1455/other?code=c&state=s',
		'http://localhost.evil.example:1455/auth/callback?code=c&state=s',
		'http://a:b@localhost:1455/auth/callback?code=c&state=s',
		'http://localhost:1455/auth/callback?code=c&code=d&state=s',
		'http://localhost:1455/auth/callback?code=c&state=s&state=t',
		'http://localhost:1455/auth/callback?code=c',
		'http://localhost:1455/auth/callback?state=s',
		'http://localhost:1455/auth/callback?code=c&state=../x',
		`http://localhost:1455/auth/callback?code=${'c'.repeat(9000)}&state=s`
	])
		expect(readCallback(bad)).toBeNull();
});

test('CPA out of reach or refusing the key says so, a refused key is not sent again, and it can be started again', async () => {
	const { fake, login, keyFile } = await setup([account('a')]);
	const { login: view } = await login.start(null);
	// Its answer lost: CPA is asked how it goes, and the login can be given up.
	fake.oauthAnswer = { on: 'callback', status: 502, body: 'raw status text SECRET' };
	const held = await login.submit(view!.id, landed(stateOf(fake)));
	expect(held.login).toMatchObject({ phase: 'checking', note: LOGIN_REASONS.unanswered });
	// The same address pasted again now arrives.
	fake.oauthAnswer = null;
	fake.exchangeGate = new Promise(() => {});
	const again = await login.submit(view!.id, landed(stateOf(fake)));
	expect(again.login!.phase).toBe('checking');
	expect(again.login!.again).toBeUndefined();
	await login.cancel(view!.id);
	const { login: next } = await login.start(null);
	fake.key = 'another';
	expect((await login.submit(next!.id, landed(stateOf(fake)))).login).toMatchObject({ phase: 'failed', reason: CPA_REASONS.rejected });
	const sent = fake.calls.length;
	expect((await login.start(null)).login).toMatchObject({ phase: 'failed', reason: CPA_REASONS.rejected });
	expect(fake.calls.length).toBe(sent);
	writeFileSync(keyFile, 'another\n');
	expect((await login.start(null)).login!.phase).toBe('waiting');
	await login.cancel(login.current()!.id);
	fake.remoteOff = true;
	expect((await login.start(null)).login!.reason).toBe(CPA_REASONS.remoteOff);

	const gone = createCodexLogin({ url: 'http://127.0.0.1:1', keyFile }, { now: () => NOW, onLogin: () => {}, log: () => {} });
	expect((await gone.start(null)).login!.reason).toBe(CPA_REASONS.unreachable);
});

test('a code that arrived although its answer was lost is followed at once, before CPA forgets the login', async () => {
	const { fake, login, clock, ended, loggedIn } = await setup([account('a')]);
	fake.signsInAs = { email: 'fresh@example.com' };
	const { login: view } = await login.start(null);
	const state = stateOf(fake);
	fake.oauthAnswer = { on: 'callback', status: 502, body: {} };
	await login.submit(view!.id, landed(state));
	fake.oauthAnswer = null;
	await fetch(`${fake.url}/v8/management/oauth/callback`, { method: 'POST', headers: { authorization: `Bearer ${FAKE_CPA_KEY}` }, body: JSON.stringify({ state, code: 'c' }) });
	// Nobody pastes again.
	await until(() => fake.sessions.get(state)?.authId ?? undefined, 2_000, 'saved');
	await Bun.sleep(100);
	clock.now += 61_000;
	expect((await ended()).result).toEqual({ kind: 'added', email: 'fresh@example.com' });
	expect(loggedIn).toEqual(['new-1']);
});

test('an account CPA no longer has cannot be logged in again', async () => {
	const { login } = await setup([account('a')]);
	expect((await login.start('0123456789abcdef')).login).toMatchObject({ phase: 'failed', reason: LOGIN_REASONS.gone });
});

test('a list that cannot be read at first keeps the account chosen for the retry', async () => {
	const { fake, login, keyOf } = await setup([signedOut('a')]);
	const key = await keyOf('a@example.com');
	fake.list = { status: 503, body: {} };
	const failed = (await login.start(key)).login!;
	expect(failed).toMatchObject({ phase: 'failed', target: { resetKey: key } });
	fake.list = null;
	await login.start(failed.target!.resetKey);
	expect(fake.oauthCalls()[0].body).toMatchObject({ auth_index: 'a' });
});

test('tokens saved but not adopted are no success, though the old row looks healthy', async () => {
	const { fake, login, keyOf, ended } = await setup([account('a')]);
	fake.signsInAs = { email: 'a@example.com' };
	fake.adopts = false;
	const { login: view } = await login.start(await keyOf('a@example.com'));
	await login.submit(view!.id, landed(stateOf(fake)));
	expect((await ended()).reason).toBe(LOGIN_REASONS.unsure);
});

test('a list that cannot be read after a success says why', async () => {
	const { fake, login, ended } = await setup([account('a')]);
	fake.signsInAs = { email: 'a@example.com' };
	const { login: view } = await login.start(null);
	fake.list = { status: 503, body: {} };
	await login.submit(view!.id, landed(stateOf(fake)));
	expect((await ended()).reason).toBe(CPA_REASONS.garbled);
});

for (const lost of [true, false])
	test(`a slow exchange keeps the one place until CPA has ended it (${lost ? 'its answer lost' : 'its answer in'})`, async () => {
		const { fake, login, clock, ended, loggedIn } = await setup([account('a')]);
		fake.signsInAs = { email: 'late@example.com' };
		let release!: () => void;
		fake.exchangeGate = new Promise((resolve) => (release = resolve));
		const { login: view } = await login.start(null);
		const state = stateOf(fake);
		if (lost) {
			fake.oauthAnswer = { on: 'callback', status: 502, body: {} };
			await login.submit(view!.id, landed(state));
			fake.oauthAnswer = null;
			await fetch(`${fake.url}/v8/management/oauth/callback`, { method: 'POST', headers: { authorization: `Bearer ${FAKE_CPA_KEY}` }, body: JSON.stringify({ state, code: 'c' }) });
		} else await login.submit(view!.id, landed(state));
		clock.now += LOGIN_WAIT_MS + 1;
		await Bun.sleep(400);
		expect(login.current()!.phase).toBe('checking');
		expect((await login.start(null)).problem).toBe(LOGIN_REASONS.busy);
		release();
		expect((await ended()).result).toEqual({ kind: 'added', email: 'late@example.com' });
		expect(loggedIn).toEqual(['new-1']);
	});

test('a lost code that never arrived expires once CPA says so', async () => {
	const { fake, login, clock, ended } = await setup([account('a')]);
	const { login: view } = await login.start(null);
	fake.oauthAnswer = { on: 'callback', status: 502, body: {} };
	await login.submit(view!.id, landed(stateOf(fake)));
	clock.now += LOGIN_WAIT_MS + 1;
	expect((await ended()).reason).toBe(LOGIN_REASONS.expired);
});

test('cancelling while CPA exchanges the code frees the place, and nothing is saved after', async () => {
	const { fake, login } = await setup([account('a')]);
	fake.signsInAs = { email: 'late@example.com' };
	let release!: () => void;
	fake.exchangeGate = new Promise((resolve) => (release = resolve));
	const { login: view } = await login.start(null);
	await login.submit(view!.id, landed(stateOf(fake)));
	expect((await login.cancel(view!.id)).login).toMatchObject({ phase: 'failed', reason: LOGIN_REASONS.cancelled });
	release();
	await Bun.sleep(30);
	expect(fake.accounts).toHaveLength(1);
	expect(login.current()!.reason).toBe(LOGIN_REASONS.cancelled);
});

test('a key refused while CPA exchanges the code is said, and a new key goes on with the login', async () => {
	const { fake, login, keyFile, ended } = await setup([account('a')]);
	fake.signsInAs = { email: 'late@example.com' };
	let release!: () => void;
	fake.exchangeGate = new Promise((resolve) => (release = resolve));
	const { login: view } = await login.start(null);
	await login.submit(view!.id, landed(stateOf(fake)));
	fake.key = 'another';
	await until(() => login.current()!.note === CPA_REASONS.rejected || undefined, 2_000, 'the refusal said');
	expect((await login.cancel(view!.id)).login!.phase).toBe('checking');
	writeFileSync(keyFile, 'another\n');
	release();
	expect((await ended()).phase).toBe('done');
});

test('CPA that never says how it ended lets go in the end, says what to do, and a late save is still read', async () => {
	const { fake, login, ended, loggedIn } = await setup([account('a')], 100);
	fake.signsInAs = { email: 'late@example.com' };
	let release!: () => void;
	fake.exchangeGate = new Promise((resolve) => (release = resolve));
	const { login: view } = await login.start(null);
	await login.submit(view!.id, landed(stateOf(fake)));
	expect((await ended()).reason).toBe(LOGIN_REASONS.stuck);
	release();
	await until(() => loggedIn.includes('new-1') || undefined, 2_000, 'the late save read');
});

test('a late save is still read after the key was changed meanwhile', async () => {
	const { fake, login, ended, loggedIn, keyFile } = await setup([account('a')], 100);
	fake.signsInAs = { email: 'late@example.com' };
	let release!: () => void;
	fake.exchangeGate = new Promise((resolve) => (release = resolve));
	const { login: view } = await login.start(null);
	await login.submit(view!.id, landed(stateOf(fake)));
	fake.key = 'another';
	expect((await ended()).reason).toBe(LOGIN_REASONS.stuck);
	writeFileSync(keyFile, 'another\n');
	expect((await login.start(null)).login!.phase).toBe('waiting');
	release();
	await until(() => loggedIn.includes('new-1') || undefined, 2_000, 'the late save read');
});

for (const again of [true, false])
	test(`a login CPA has already forgotten is not credited with what its list shows (${again ? 'again' : 'new'})`, async () => {
		const { fake, login, keyOf, ended, loggedIn } = await setup([signedOut('a'), account('b')]);
		const { login: view } = await login.start(again ? await keyOf('a@example.com') : null);
		const state = stateOf(fake);
		fake.oauthAnswer = { on: 'callback', status: 502, body: {} };
		// Forgotten before CPA could be asked, and an earlier login saved late meanwhile.
		fake.sessions.delete(state);
		if (again) Object.assign(fake.accounts[0], account('a'));
		else fake.accounts.push(account('c'));
		await login.submit(view!.id, landed(state));
		expect(await ended()).toMatchObject({ phase: 'failed', reason: LOGIN_REASONS.unsure });
		// What changed is read again all the same.
		expect(loggedIn).toEqual([again ? 'a' : null]);
	});

test('a second paste CPA refuses does not let go of the first, which had arrived', async () => {
	const { fake, login, ended, loggedIn } = await setup([account('a')]);
	fake.signsInAs = { email: 'first@example.com' };
	let release!: () => void;
	fake.exchangeGate = new Promise((resolve) => (release = resolve));
	const { login: view } = await login.start(null);
	const state = stateOf(fake);
	fake.oauthAnswer = { on: 'callback', status: 502, body: {} };
	await login.submit(view!.id, landed(state));
	fake.oauthAnswer = null;
	await fetch(`${fake.url}/v8/management/oauth/callback`, { method: 'POST', headers: { authorization: `Bearer ${FAKE_CPA_KEY}` }, body: JSON.stringify({ state, code: 'c' }) });
	fake.oauthAnswer = { on: 'callback', status: 400, body: {} };
	expect(await login.submit(view!.id, landed(state))).toMatchObject({ problem: LOGIN_REASONS.failed, login: { phase: 'checking', again: true } });
	expect((await login.start(null)).problem).toBe(LOGIN_REASONS.busy);
	fake.oauthAnswer = null;
	release();
	expect((await ended()).result).toEqual({ kind: 'added', email: 'first@example.com' });
	expect(loggedIn).toEqual(['new-1']);
});

test('an address whose code is only spaces is no login address', () => {
	expect(readCallback('http://localhost:1455/auth/callback?code=%20%20&state=abc')).toBeNull();
});
