// Changing a Codex account's weight and on/off on the built board, against a fake CPA
// (ouob-tw/LoopAgentTeams-work#926): a device not logged in is refused and CPA gets no change; a
// malformed body is refused before CPA; a logged-in one changes the weight and turns the account off
// and on again, each read back, and the new state comes over the event stream at once. Neither the
// page nor the server's output has CPA's index, the file name or a secret. Never the real CPA.
import { afterEach, expect, test } from 'bun:test';
import { FAKE_CPA_KEY, FAKE_CPA_SECRETS, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';
import { startFixture, until, type Fixture } from '../harness.ts';

let fixture: Fixture | undefined;
let cpa: FakeCpa | undefined;
afterEach(async () => {
	await fixture?.cleanup();
	fixture = undefined;
	await cpa?.close();
	cpa = undefined;
});

const account = (authIndex: string, email: string): FakeCpaAccount => ({
	authIndex,
	email,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	usage: { body: usageBody('plus', { used: 20, seconds: 18_000, resetAt: Date.now() + 3_600_000 }) }
});

test('only a logged-in device changes an account; each change is read back and shown at once', async () => {
	cpa = await startFakeCpa([account('idx-a', 'one@example.com'), account('idx-b', 'two@example.com')]);
	// Read every 30 seconds: what follows a change comes from the read it asks for, not the timer.
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '30' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY } });
	const cookie = await fixture.login();
	const watch = fixture.watch(cookie);
	const first = await until(() => watch.quotas.findLast((reading) => reading.codex.ok && reading.codex.accounts.length === 2), 10_000, 'the accounts read');
	const one = first.codex.ok ? first.codex.accounts.find((each) => each.email === 'one@example.com')! : null;
	expect(one?.weight).toBe(1);
	const resetKey = one!.resetKey!;

	const post = (body: unknown, withCookie = true) =>
		fixture!.fetch('/api/quota/account', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(withCookie ? { cookie } : {}) });
	// Refused before any route runs: CPA hears nothing at all, not even a list read.
	const heard = cpa.calls.length;
	for (const body of [{ resetKey, weight: 5 }, { resetKey, enabled: false }]) {
		const refused = await post(body, false);
		expect(refused.ok).toBe(false);
		expect([401, 403, 303, 302]).toContain(refused.status);
	}
	expect(cpa.calls.length).toBe(heard);
	for (const body of [
		{ resetKey: 'idx-a', weight: 5 },
		{ resetKey, weight: 0 },
		{ resetKey, weight: 1_000_001 },
		{ resetKey, weight: 2.5 },
		{ resetKey, weight: '5' },
		{ resetKey, enabled: 'no' },
		{ resetKey, weight: 5, enabled: true },
		{ resetKey }
	])
		expect((await post(body)).status).toBe(400);
	expect(cpa.patches()).toEqual([]);

	const weighed = await post({ resetKey, weight: 40 });
	expect(weighed.status).toBe(200);
	expect(await weighed.json()).toEqual({ code: 'ok', weight: 40, enabled: true });
	await until(() => watch.quotas.findLast((reading) => reading.codex.ok && reading.codex.accounts.find((each) => each.resetKey === resetKey)?.weight === 40), 5_000, 'the weight read again');

	expect(await (await post({ resetKey, enabled: false })).json()).toEqual({ code: 'ok', weight: 40, enabled: false });
	await until(() => watch.quotas.findLast((reading) => reading.codex.ok && reading.codex.accounts.find((each) => each.resetKey === resetKey)?.state?.kind === 'disabled'), 5_000, 'the account shown off');
	expect(await (await post({ resetKey, enabled: true })).json()).toEqual({ code: 'ok', weight: 40, enabled: true });
	expect(cpa.patches()).toEqual([
		{ kind: 'fields', body: { name: 'codex-idx-a.json', weight: 40 } },
		{ kind: 'status', body: { name: 'codex-idx-a.json', auth_index: 'idx-a', disabled: true } },
		{ kind: 'status', body: { name: 'codex-idx-a.json', auth_index: 'idx-a', disabled: false } }
	]);

	const page = await (await fixture.fetch('/', { cookie })).text();
	for (const text of [JSON.stringify(watch.quotas), page, fixture.serverOutput()])
		for (const secret of [...FAKE_CPA_SECRETS, 'idx-a', 'codex-idx-a.json', cpa.url]) expect(text).not.toContain(secret);
	const lines = fixture.serverOutput().split('\n').filter((line) => line.includes('cpa_account_change')).map((line) => JSON.parse(line));
	expect(lines.map((line) => [line.field, line.result])).toEqual([
		['weight', 'ok'],
		['enabled', 'ok'],
		['enabled', 'ok']
	]);
	expect(fixture.serverOutput()).not.toContain('one@example.com');
});
