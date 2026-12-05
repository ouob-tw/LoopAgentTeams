// Redeeming a Codex reset credit on the built board, against a fake CPA (ouob-tw/LoopAgentTeams-work#822):
// a device not logged in is refused and nothing is sent; a logged-in one redeems the soonest credit,
// the account's numbers come back over the event stream at once, and neither the page nor the
// server's output has a credit ID, CPA's index or a secret. Never the real CPA.
import { afterEach, expect, test } from 'bun:test';
import { FAKE_CPA_KEY, FAKE_CPA_SECRETS, resetCredit, resetsBody, startFakeCpa, usageBody, type FakeCpa } from '../fake-cpa.ts';
import { startFixture, until, type Fixture } from '../harness.ts';

const DAY = 24 * 60 * 60_000;

let fixture: Fixture | undefined;
let cpa: FakeCpa | undefined;
afterEach(async () => {
	await fixture?.cleanup();
	fixture = undefined;
	await cpa?.close();
	cpa = undefined;
});

test('only a logged-in device redeems; the soonest credit goes, the count comes back at once, nothing secret on the page or in the log', async () => {
	const now = Date.now();
	cpa = await startFakeCpa([
		{
			authIndex: 'idx-a',
			email: 'codex@example.com',
			plan: 'plus',
			status: 'active',
			disabled: false,
			unavailable: false,
			usage: { body: usageBody('plus', { used: 70, seconds: 18_000, resetAt: now + 3_600_000 }, { used: 95, seconds: 604_800, resetAt: now + 3 * DAY }) },
			resets: { body: resetsBody([resetCredit('credit-SECRET-late', now + 20 * DAY), resetCredit('credit-SECRET-soon', now + 5 * DAY)]) }
		}
	]);
	// Read every 30 seconds: the count after the redeem comes from the read it asks for, not the timer.
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '30' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY } });
	const cookie = await fixture.login();
	const watch = fixture.watch(cookie);
	const first = await until(() => watch.quotas.findLast((reading) => reading.codex.ok && reading.codex.accounts[0]?.resets?.ok), 10_000, 'the credits read');
	const account = first.codex.ok ? first.codex.accounts[0] : null;
	expect(account?.resets).toMatchObject({ ok: true, count: 2 });
	const resetKey = account!.resetKey!;
	const creditKey = account!.resets!.ok ? account!.resets!.credits[0].key : '';

	const post = (body: unknown, withCookie = true) =>
		fixture!.fetch('/api/quota/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(withCookie ? { cookie } : {}) });
	const refused = await post({ resetKey, creditKey }, false);
	expect(refused.ok).toBe(false);
	expect([401, 403, 303, 302]).toContain(refused.status);
	expect((await post({ resetKey: 'idx-a', creditKey })).status).toBe(400);
	expect((await post({ resetKey })).status).toBe(400);
	expect(cpa.consumes()).toHaveLength(0);

	const answer = await post({ resetKey, creditKey });
	expect(answer.status).toBe(200);
	expect(await answer.json()).toEqual({ code: 'reset' });
	expect(cpa.consumes().map((call) => (call.body as { credit_id: string }).credit_id)).toEqual(['credit-SECRET-soon']);
	const after = await until(() => watch.quotas.findLast((reading) => reading.codex.ok && reading.codex.accounts[0]?.resets?.ok && reading.codex.accounts[0].resets.count === 1), 5_000, 'the count read again');
	expect(after.codex.ok && after.codex.accounts[0].resets).toMatchObject({ count: 1, credits: [{ expiresAt: expect.any(Number) }] });

	const page = await (await fixture.fetch('/', { cookie })).text();
	for (const text of [JSON.stringify(watch.quotas), page, fixture.serverOutput()])
		for (const secret of [...FAKE_CPA_SECRETS, 'credit-SECRET', 'idx-a', cpa.url]) expect(text).not.toContain(secret);
	// The redeem's one log line: its time and result, no email.
	const lines = fixture.serverOutput().split('\n').filter((line) => line.includes('codex_reset_redeem'));
	expect(lines).toHaveLength(1);
	const line = JSON.parse(lines[0]);
	expect(line).toMatchObject({ level: 'INFO', logger: 'board.quota', message: 'codex_reset_redeem', result: 'reset' });
	// Besides the log's own fields (time, level, where, process, request), the result alone.
	expect(Object.keys(line).filter((field) => !['ts', 'level', 'logger', 'layer', 'message', 'pid', 'request_id'].includes(field))).toEqual(['result']);
	expect(fixture.serverOutput()).not.toContain('codex@example.com');
});
