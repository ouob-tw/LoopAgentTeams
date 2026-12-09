// The Morari pass and the 額度 tab (ouob-tw/LoopAgentTeams-work#881): GET /api/quota gives the pass
// what the tab shows (accounts, redeemable reset credits, the keys a redeem names), the same as the
// stream; a redeem with it does what the tab's button does and is logged as the pass's. Fake CPA only.
import { afterEach, expect, test } from 'bun:test';
import { PASS_HEADER } from '../../src/lib/server/morari-pass.ts';
import type { PassStatus } from '../../src/lib/board/morari-pass.ts';
import { FAKE_CPA_KEY, FAKE_CPA_SECRETS, resetCredit, resetsBody, startFakeCpa, usageBody, type FakeCpa } from '../fake-cpa.ts';
import { startFixture, until, type Fixture } from '../harness.ts';

const DAY = 24 * 60 * 60_000;
const JSON_HEADERS = { 'content-type': 'application/json' };

let fixture: Fixture | undefined;
let cpa: FakeCpa | undefined;
afterEach(async () => {
	await fixture?.cleanup();
	fixture = undefined;
	await cpa?.close();
	cpa = undefined;
});

async function makePass(f: Fixture, cookie: string): Promise<string> {
	const made = await f.fetch('/api/morari-pass', { method: 'POST', headers: JSON_HEADERS, body: '{}', cookie });
	return ((await made.json()) as { pass: string }).pass;
}

test("the pass reads the quota with the keys, as the tab has them, and redeems one credit; the use is logged as the pass's", async () => {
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
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '30' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY } });
	const cookie = await fixture.login();
	const watch = fixture.watch(cookie);
	const streamed = await until(() => watch.quotas.findLast((reading) => reading.codex.ok && reading.codex.accounts[0]?.resets?.ok), 10_000, 'the credits read');
	const pass = await makePass(fixture, cookie);
	const withPass = (path: string, init: RequestInit = {}) => fixture!.fetch(path, { ...init, headers: { ...JSON_HEADERS, [PASS_HEADER]: pass } });
	const status = async (): Promise<PassStatus> => (await fixture!.fetch('/api/morari-pass', { cookie })).json();

	// No pass, no device: refused. The pass: the tab's own reading, no cookie set, nothing secret.
	expect((await fixture.fetch('/api/quota')).ok).toBe(false);
	const read = await withPass('/api/quota');
	expect(read.status).toBe(200);
	expect(read.headers.getSetCookie()).toEqual([]);
	const quota = await read.json();
	expect(quota).toEqual(streamed);
	expect((await status()).lastUse).toMatchObject({ action: '讀額度與可兌換的重置', result: 'ok', status: 200 });
	for (const secret of [...FAKE_CPA_SECRETS, 'credit-SECRET', 'idx-a']) expect(JSON.stringify(quota)).not.toContain(secret);
	const account = quota.codex.accounts[0];
	expect(account.resets).toMatchObject({ ok: true, count: 2 });
	const creditKey = account.resets.credits[0].key;

	// Redeem with the pass: as the tab does, the soonest credit goes; the pass log says so.
	expect(cpa.consumes()).toHaveLength(0);
	const bad = await withPass('/api/quota/redeem', { method: 'POST', body: JSON.stringify({ resetKey: 'idx-a', creditKey }) });
	expect(bad.status).toBe(400);
	expect(cpa.consumes()).toHaveLength(0);
	const redeemed = await withPass('/api/quota/redeem', { method: 'POST', body: JSON.stringify({ resetKey: account.resetKey, creditKey }) });
	expect([redeemed.status, await redeemed.json()]).toEqual([200, { code: 'reset' }]);
	expect(cpa.consumes().map((call) => (call.body as { credit_id: string }).credit_id)).toEqual(['credit-SECRET-soon']);
	expect((await status()).lastUse).toMatchObject({ action: '兌換額度', result: 'ok', status: 200 });
	// The count comes back to a read with the pass too.
	let after = await (await withPass('/api/quota')).json();
	for (let tries = 0; tries < 200 && after.codex.accounts[0].resets.count !== 1; tries++) {
		await new Promise((done) => setTimeout(done, 25));
		after = await (await withPass('/api/quota')).json();
	}
	expect(after.codex.accounts[0].resets.count).toBe(1);
	expect(after.codex.accounts[0].resets.credits).toHaveLength(1);
	expect(fixture.serverOutput()).not.toContain('credit-SECRET');
});

test('a board with no CPA gives the pass the same unreadable Codex group the tab shows, with no credits to redeem', async () => {
	fixture = await startFixture({});
	const cookie = await fixture.login();
	const pass = await makePass(fixture, cookie);
	const read = await fixture.fetch('/api/quota', { headers: { [PASS_HEADER]: pass } });
	expect(read.status).toBe(200);
	expect((await read.json()).codex).toEqual({ ok: false, reason: 'CPA 未設定' });
});
