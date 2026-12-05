// The Codex accounts' reset credits (重置次數) and their redeem, against a fake CPA on a local port
// (ouob-tw/LoopAgentTeams-work#822): read with each account's usage and no more often, soonest to
// expire first, fixed words when they cannot be read; a redeem sends the soonest credit with a new
// request ID, one at a time per account, logs its result alone and has the account read again.
// Never the real CPA.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { expiryText, RESET_REASONS, redeemText, type QuotaAccount, type QuotaGroup } from '../../src/lib/board/quota.ts';
import { CODEX_USAGE_INTERVAL_MS, CPA_REASONS, createCodexQuotaReader, parseResetCredits } from '../../src/lib/server/quota.ts';
import { FAKE_CPA_KEY, FAKE_CPA_SECRETS, resetCredit, resetsBody, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';

const NOW = Date.parse('2026-12-05T08:00:00Z');
const DAY = 24 * 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const dirs: string[] = [];
const fakes: FakeCpa[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	for (const fake of fakes.splice(0)) await fake.close();
});

async function cpa(accounts: FakeCpaAccount[]): Promise<FakeCpa> {
	const fake = await startFakeCpa(accounts);
	fakes.push(fake);
	return fake;
}

function reader(fake: FakeCpa) {
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-resets-'));
	dirs.push(dir);
	const keyFile = join(dir, 'cpa-key');
	writeFileSync(keyFile, `${FAKE_CPA_KEY}\n`, { mode: 0o600 });
	const clock = { now: NOW };
	const logs: { level: string; message: string; fields: Record<string, unknown> }[] = [];
	let redeemed = 0;
	const read = createCodexQuotaReader(
		{ url: fake.url, keyFile },
		{ now: () => clock.now, log: (level, message, fields) => logs.push({ level, message, fields }), onRedeem: () => redeemed++ }
	);
	return { read, clock, logs, redeemed: () => redeemed };
}

const plus = usageBody('plus', { used: 60, seconds: 18_000, resetAt: NOW + 3_600_000 }, { used: 90, seconds: 604_800, resetAt: NOW + 3 * DAY });
const account = (authIndex: string, credits: ReturnType<typeof resetCredit>[] | null, extra: Partial<FakeCpaAccount> = {}): FakeCpaAccount => ({
	authIndex,
	email: `${authIndex}@example.com`,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	usage: { body: plus },
	...(credits ? { resets: { body: resetsBody(credits) } } : {}),
	...extra
});
const accounts = (group: QuotaGroup): QuotaAccount[] => (group.ok ? group.accounts : []);

test('credits: count as ChatGPT gives it, the available ones soonest first, names cut, no ID; others left out', () => {
	const later = resetCredit('id-later', NOW + 20 * DAY);
	const sooner = resetCredit('id-sooner', NOW + 7 * DAY, '  Full   reset\n(Weekly + 5 hr)  ');
	const noEnd = resetCredit('id-none', null, 'x'.repeat(100));
	const used = resetCredit('id-used', NOW + DAY, 'Used', 'redeemed');
	const parsed = parseResetCredits(resetsBody([later, noEnd, used, sooner]));
	expect(parsed?.count).toBe(3);
	expect(parsed?.credits.map((credit) => credit.id)).toEqual(['id-sooner', 'id-later', 'id-none']);
	expect(parsed?.credits[0].title).toBe('Full reset (Weekly + 5 hr)');
	expect(parsed?.credits[2].title).toHaveLength(60);
	expect(parsed?.credits[2].title?.endsWith('…')).toBe(true);
	expect(parsed?.credits[0].expiresAt).toBe(Date.parse(new Date(NOW + 7 * DAY).toISOString()));
	// Not an answer: no list, no count or a bad one, an available credit without an ID or with a bad end.
	for (const body of [null, 'x', { credits: [] }, { available_count: 1 }, { available_count: -1, credits: [] }, { available_count: 1.5, credits: [] }, { available_count: 1, credits: [{ status: 'available' }] }, { available_count: 1, credits: [{ id: 'a', status: 'available', expires_at: 'soon' }] }, { available_count: 1, credits: ['x'] }])
		expect(parseResetCredits(body)).toBeNull();
});

test('each account shows its credits soonest first on Taiwan\'s clock, with nothing of ChatGPT\'s but the name', async () => {
	const fake = await cpa([
		account('a1', [resetCredit('id-SECRET-late', Date.parse('2026-12-26T06:31:08Z')), resetCredit('id-SECRET-soon', Date.parse('2026-12-12T22:00:59Z'))]),
		account('b2', [])
	]);
	const { read } = reader(fake);
	const group = await read();
	const [one, two] = accounts(group);
	expect(one.resets).toEqual({
		ok: true,
		count: 2,
		credits: [
			{ title: 'Full reset (Weekly + 5 hr)', expiresAt: Date.parse('2026-12-12T22:00:59Z') },
			{ title: 'Full reset (Weekly + 5 hr)', expiresAt: Date.parse('2026-12-26T06:31:08Z') }
		],
		observedAt: NOW
	});
	expect(two.resets).toEqual({ ok: true, count: 0, credits: [], observedAt: NOW });
	expect(one.resetKey).not.toBe(two.resetKey);
	// 22:00 UTC on the 12th is 06:00 on the 13th in Taiwan.
	expect(expiryText(one.resets!.ok ? one.resets!.credits[0].expiresAt : null, NOW)).toBe('12/13 06:00 到期');
	expect(expiryText(Date.parse('2027-01-02T00:00:00Z'), NOW)).toBe('2027/1/2 08:00 到期');
	expect(expiryText(null, NOW)).toBe('沒有到期日');
	const page = JSON.stringify(group);
	for (const secret of [...FAKE_CPA_SECRETS, 'id-SECRET', '"a1"', '"b2"', 'codex_rate_limits']) expect(page).not.toContain(secret);
});

test('credits are asked with the usage, at most once per interval per account', async () => {
	const fake = await cpa([account('a1', [resetCredit('c1', NOW + DAY)])]);
	const { read, clock } = reader(fake);
	await read();
	await read();
	clock.now += CODEX_USAGE_INTERVAL_MS - 1;
	await read();
	expect(fake.resetListCalls('a1')).toBe(1);
	clock.now += 1;
	await read();
	expect(fake.resetListCalls('a1')).toBe(2);
	expect(fake.usageCalls('a1')).toBe(2);
});

test('credits that cannot be read: fixed words per cause, the usage and the other account as ever', async () => {
	const fake = await cpa([account('bad', null), account('ok', [resetCredit('c1', NOW + DAY)])]);
	const { read, clock } = reader(fake);
	const cases: [FakeCpaAccount['resets'], string][] = [
		[{ status: 500, body: 'upstream error text SECRET' }, RESET_REASONS.upstream],
		[{ status: 401, body: '{"detail":"Unauthorized"}' }, RESET_REASONS.upstream],
		[{ body: 'not json SECRET' }, RESET_REASONS.garbled],
		[{ body: { available_count: 'many' } }, RESET_REASONS.garbled]
	];
	for (const [resets, reason] of cases) {
		fake.accounts[0].resets = resets;
		clock.now += CODEX_USAGE_INTERVAL_MS;
		const group = await read();
		const [bad, ok] = accounts(group);
		expect(bad.resets).toEqual({ ok: false, reason });
		expect(bad.windows.length).toBe(2);
		expect(bad.unreadable).toBeUndefined();
		expect(ok.resets).toMatchObject({ ok: true, count: 1 });
		expect(JSON.stringify(group)).not.toContain('SECRET');
	}
	// CPA refusing the credit ask itself stops the group, as a usage ask's refusal does.
	fake.apiCallStatus = 403;
	clock.now += CODEX_USAGE_INTERVAL_MS;
	expect(await read()).toMatchObject({ ok: false, reason: CPA_REASONS.rejected });
});

test('a redeem sends the soonest credit with a new request ID, logs only its result, and the account is read again at once', async () => {
	const fake = await cpa([account('a1', [resetCredit('id-late', NOW + 20 * DAY), resetCredit('id-soon', NOW + 2 * DAY)]), account('b2', [resetCredit('id-b', NOW + DAY)])]);
	const { read, logs, redeemed } = reader(fake);
	const [one] = accounts(await read());
	expect(await read.redeem(one.resetKey!)).toEqual({ code: 'reset' });
	const [sent] = fake.consumes();
	expect(sent.authIndex).toBe('a1');
	expect(sent.header).toMatchObject({ Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json', 'Chatgpt-Account-Id': 'acct-SECRET-id' });
	expect(sent.body).toEqual({ redeem_request_id: expect.stringMatching(UUID), credit_id: 'id-soon' });
	expect(redeemed()).toBe(1);
	expect(logs).toEqual([{ level: 'INFO', message: 'codex_reset_redeem', fields: { result: 'reset', sent: true, upstream_status: 200 } }]);
	// Read again at the next read, before the interval: one credit left, the next soonest; the other account not asked again.
	const [after, other] = accounts(await read());
	expect(fake.resetListCalls('a1')).toBe(2);
	expect(fake.usageCalls('a1')).toBe(2);
	expect(fake.resetListCalls('b2')).toBe(1);
	expect(after.resets).toMatchObject({ ok: true, count: 1, credits: [{ expiresAt: expect.any(Number) }] });
	expect(other.resets).toMatchObject({ count: 1 });
	// A second redeem takes the remaining credit, with a request ID of its own.
	expect(await read.redeem(after.resetKey!)).toEqual({ code: 'reset' });
	const [first, second] = fake.consumes();
	expect((second.body as { credit_id: string }).credit_id).toBe('id-late');
	expect((second.body as { redeem_request_id: string }).redeem_request_id).not.toBe((first.body as { redeem_request_id: string }).redeem_request_id);
});

test('ChatGPT\'s four answers and each failure come back in their own words; nothing secret logged', async () => {
	const fake = await cpa([account('a1', [resetCredit('id-SECRET-1', NOW + DAY)])]);
	const { read, logs, clock } = reader(fake);
	const key = accounts(await read())[0].resetKey!;
	const answers: [FakeCpaAccount['consume'], object, string][] = [
		[{ body: { code: 'reset', windows_reset: 2 } }, { code: 'reset' }, '已重置，5 小時與每週額度歸零'],
		[{ body: { code: 'nothing_to_reset', windows_reset: 0 } }, { code: 'nothing_to_reset' }, '額度本來就沒用，不需重置；次數沒有用掉'],
		[{ body: { code: 'no_credit', windows_reset: 0 } }, { code: 'no_credit' }, '沒有可用的重置次數'],
		[{ body: { code: 'already_redeemed', windows_reset: 0 } }, { code: 'already_redeemed' }, '這一次已經兌換過了'],
		[{ status: 500, body: 'upstream text SECRET' }, { code: 'failed', reason: RESET_REASONS.upstream }, '兌換失敗：ChatGPT 回錯'],
		[{ body: { code: 'Reset' } }, { code: 'failed', reason: RESET_REASONS.garbled }, '兌換失敗：ChatGPT 回應看不懂'],
		[{ body: 'not json' }, { code: 'failed', reason: RESET_REASONS.garbled }, '兌換失敗：ChatGPT 回應看不懂']
	];
	for (const [consume, result, words] of answers) {
		fake.accounts[0].consume = consume;
		const got = await read.redeem(key);
		expect(got).toEqual(result as never);
		expect(redeemText(got)).toBe(words);
		// The account read again keeps its credit (the fake's answer above did not use it).
		clock.now += 1;
		await read();
	}
	fake.apiCallStatus = 403;
	expect(await read.redeem(key)).toEqual({ code: 'failed', reason: CPA_REASONS.rejected });
	fake.apiCallStatus = null;
	await fake.close();
	fakes.splice(fakes.indexOf(fake), 1);
	expect(await read.redeem(key)).toEqual({ code: 'failed', reason: CPA_REASONS.unreachable });
	const logged = JSON.stringify(logs);
	expect(logs.every((line) => line.message === 'codex_reset_redeem' && Object.keys(line.fields).every((field) => ['result', 'sent', 'upstream_status'].includes(field)))).toBe(true);
	for (const secret of [...FAKE_CPA_SECRETS, 'SECRET', 'a1', 'example.com']) expect(logged).not.toContain(secret);
});

test('one redeem at a time per account; another account is not held up; an unknown key or no credit sends nothing', async () => {
	const fake = await cpa([account('a1', [resetCredit('c1', NOW + DAY), resetCredit('c2', NOW + 2 * DAY)]), account('b2', [resetCredit('c3', NOW + DAY)]), account('none', [])]);
	const { read } = reader(fake);
	const [one, two, none] = accounts(await read());
	let open!: () => void;
	fake.consumeGate = new Promise((resolve) => (open = resolve));
	const first = read.redeem(one.resetKey!);
	const again = await read.redeem(one.resetKey!);
	expect(again).toEqual({ code: 'busy' });
	const other = read.redeem(two.resetKey!);
	open();
	expect(await first).toEqual({ code: 'reset' });
	expect(await other).toEqual({ code: 'reset' });
	expect(fake.consumes().map((call) => call.authIndex).sort()).toEqual(['a1', 'b2']);
	expect(await read.redeem('0123456789abcdef')).toEqual({ code: 'gone' });
	expect(await read.redeem(none.resetKey!)).toEqual({ code: 'no_credit' });
	expect(fake.consumes()).toHaveLength(2);
});
