// The 額度 tab's Antigravity group and the kept reading `lat-quota` prints: agy is a fake command.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { QuotaSnapshot } from '../../src/lib/board/quota.ts';
import { AGY_REASONS, AGY_RETRY_MS, AGY_USAGE_INTERVAL_MS, createAgyQuotaReader, agyHasRecovered, agyRecoveryReset, limitingAgyWindows, parseAgyEmail, parseAgyUsage, readAgyRecoveryQuota } from '../../src/lib/server/agy-quota.ts';
import { observedAgyQuota } from '../fixtures/agy-quota-screen.ts';
import { FILE_STALE_MS, quotaFile, quotaJson, quotaText, readQuotaFile, writeQuotaFile } from '../../src/lib/server/quota-file.ts';

const NOW = Date.parse('2026-12-19T09:00:00Z');
const FIVE = '2026-12-19T11:13:01Z';
const WEEK = '2026-12-25T12:20:19Z';
const usage = (left = 0.9) => ({
	groups: [
		{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: WEEK }, { id: 'gemini-5h', window: '5h', remaining_fraction: left, reset_time: FIVE }] },
		{ name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1 }, { id: '3p-5h', window: '5h', remaining_fraction: 1 }] }
	]
});
const printed = (data: unknown) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data } });

let dir: string;
let ssh: string | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'lat-board-agy-quota-'));
	ssh = process.env.SSH_CONNECTION;
	// As the board's service runs: the fake agy then sees no login unless the reader asks for the file.
	delete process.env.SSH_CONNECTION;
});
afterEach(() => {
	if (ssh === undefined) delete process.env.SSH_CONNECTION;
	else process.env.SSH_CONNECTION = ssh;
	rmSync(dir, { recursive: true, force: true });
});
const plan = (value: object) => writeFileSync(join(dir, 'agy.json'), JSON.stringify(value));
const calls = () => readFileSync(join(dir, 'agy-calls.jsonl'), 'utf8').trim().split('\n').length;
function reader() {
	const clock = { now: NOW };
	return { clock, read: createAgyQuotaReader(['node', join(import.meta.dir, '../fake-agy-quota.mjs'), dir], { now: () => clock.now }) };
}

test('usage: each group\'s 5 小時 then 7 天 as percent used; a window never used has no reset', () => {
	expect(parseAgyUsage(printed(usage(0.75)))).toEqual([
		{ label: '5 小時', used: 25, resetsAt: Date.parse(FIVE) },
		{ label: '7 天', used: 25, resetsAt: Date.parse(WEEK) },
		{ label: 'Claude 5 小時', used: 0, resetsAt: null },
		{ label: 'Claude 7 天', used: 0, resetsAt: null }
	]);
});

test('usage: a left-out fraction is spent when the window has a reset, unknown without one; another shape is refused', () => {
	const one = (bucket: object) => parseAgyUsage(printed({ groups: [{ name: 'New models', buckets: [{ id: 'new-5h', window: '5h', ...bucket }] }] }));
	expect(one({ reset_time: FIVE })).toEqual([{ label: 'New models 5 小時', used: 100, resetsAt: Date.parse(FIVE) }]);
	expect(one({})).toEqual([{ label: 'New models 5 小時', used: null, resetsAt: null }]);
	expect(one({ remaining_fraction: 7 })?.[0].used).toBeNull();
	for (const text of ['', 'not json', '{}', printed({ groups: [] }), printed({ groups: [{ buckets: [{ id: 1 }] }] })]) expect(parseAgyUsage(text)).toBeNull();
});

test('recovery checks both UTC windows of the displayed model group in a fresh usage read', async () => {
	const command = ['node', join(import.meta.dir, '../fake-agy-quota.mjs'), dir];
	const data = usage(0);
	data.groups[0].buckets[0].remaining_fraction = 0;
	plan({ email: 'recovery@example.com', usage: data });
	const both = await readAgyRecoveryQuota(command);
	const depleted = limitingAgyWindows(both('Gemini Neon H')!);
	expect(agyRecoveryReset(depleted)).toBe(Date.parse(WEEK));
	expect(limitingAgyWindows(both('GPT H')!)).toEqual([]);
	data.groups[0].buckets[1].remaining_fraction = 1;
	plan({ email: 'recovery@example.com', usage: data });
	const weekly = (await readAgyRecoveryQuota(command))('Gemini Neon H')!;
	expect(agyRecoveryReset(limitingAgyWindows(weekly))).toBe(Date.parse(WEEK));
	expect(agyHasRecovered(depleted, weekly)).toBe(false);
	data.groups[0].buckets[0].remaining_fraction = 1;
	data.groups[0].buckets[1].remaining_fraction = 0;
	plan({ email: 'recovery@example.com', usage: data });
	const fiveHour = (await readAgyRecoveryQuota(command))('Gemini Neon H')!;
	expect(agyRecoveryReset(limitingAgyWindows(fiveHour))).toBe(Date.parse(FIVE));
	expect(agyHasRecovered(depleted, fiveHour)).toBe(false);
	data.groups[0].buckets.pop();
	plan({ email: 'recovery@example.com', usage: data });
	expect((await readAgyRecoveryQuota(command))('Gemini Neon H')).toBeNull();
	plan({ email: 'recovery@example.com', usageExit: 1 });
	expect((await readAgyRecoveryQuota(command))('Gemini Neon H')).toBeNull();
});

test('real sub-percent weekly quota needs a refill or a rolled window and usable quota in both buckets', async () => {
	const command = ['node', join(import.meta.dir, '../fake-agy-quota.mjs'), dir];
	const read = async (buckets: typeof observedAgyQuota.limited) => {
		plan({ email: 'recovery@example.com', usage: { groups: [{ buckets }] } });
		return (await readAgyRecoveryQuota(command))('Gemini Neon H')!;
	};
	const low = await read(observedAgyQuota.limited);
	const limits = limitingAgyWindows(low);
	expect(limits.map(({ window }) => window)).toEqual(['weekly']);
	expect(agyRecoveryReset(limits)).toBe(Date.parse('2027-01-01T12:20:19Z'));
	expect(agyHasRecovered(limits, low)).toBe(false);
	const weekly = low.find(({ window }) => window === 'weekly')!;
	const fiveHour = low.find(({ window }) => window === '5h')!;
	expect(agyHasRecovered(limits, [{ ...weekly, remaining: 0.02 }, fiveHour])).toBe(false);
	expect(agyHasRecovered(limits, [{ ...weekly, remaining: 0.05 }, fiveHour])).toBe(true);
	expect(agyHasRecovered(limits, [{ ...weekly, remaining: 0.02, resetsAt: weekly.resetsAt! + 60_000 }, fiveHour])).toBe(true);
	expect(agyHasRecovered(limits, [{ ...weekly, remaining: 0.02, resetsAt: weekly.resetsAt! + 60_000 }, { ...fiveHour, remaining: 0.009 }])).toBe(false);
	expect(agyHasRecovered(limits, await read(observedAgyQuota.refilled))).toBe(true);
});

test('the email of `agy login --status`', () => {
	expect(parseAgyEmail('Signed in as a.b+c@example.com (Google OAuth).\n')).toBe('a.b+c@example.com');
	expect(parseAgyEmail('Signed in as a@example.com.\n')).toBe('a@example.com');
	expect(parseAgyEmail('Signed in with an API key.\n')).toBeNull();
});

test('read without an SSH session, kept 5 minutes, asked again a minute after a failure with the last numbers marked', async () => {
	plan({ email: 'me@example.com', usage: usage() });
	const { clock, read } = reader();
	const first = await read();
	expect(first).toMatchObject({ ok: true, accounts: [{ email: 'me@example.com', current: true, observedAt: NOW }] });
	clock.now = NOW + AGY_USAGE_INTERVAL_MS - 1;
	expect(await read()).toEqual(first);
	expect(calls()).toBe(2);

	plan({ email: 'me@example.com', usageExit: 1 });
	clock.now = NOW + AGY_USAGE_INTERVAL_MS;
	const failed = await read();
	expect(failed).toMatchObject({ ok: true, accounts: [{ email: 'me@example.com', observedAt: NOW, unreadable: true }] });
	expect(failed.accounts?.[0].windows.length).toBe(4);
	expect(JSON.stringify(failed)).not.toContain('SECRET');

	plan({ email: 'me@example.com', usage: usage(0.5) });
	clock.now += AGY_RETRY_MS;
	const back = await read();
	expect(back.accounts?.[0]).toMatchObject({ observedAt: clock.now });
	expect(back.accounts?.[0].unreadable).toBeUndefined();
});

test('another account never shows the one before\'s numbers; signed out and no command say why', async () => {
	plan({ email: 'one@example.com', usage: usage() });
	const { clock, read } = reader();
	await read();
	plan({ email: 'two@example.com', usageExit: 1 });
	clock.now += AGY_USAGE_INTERVAL_MS;
	expect(await read()).toEqual({ ok: true, accounts: [{ email: 'two@example.com', current: true, plan: null, windows: [], observedAt: null, unreadable: true }] });
	plan({ email: null });
	clock.now += AGY_RETRY_MS;
	expect(await read()).toEqual({ ok: false, reason: AGY_REASONS.signedOut });
	expect(await createAgyQuotaReader(['/nonexistent/agy'], { now: () => NOW })()).toEqual({ ok: false, reason: AGY_REASONS.failed });
});

const snapshot = (): QuotaSnapshot => ({
	readAt: NOW,
	claude: { ok: false, reason: 'claude-swap 沒有回答（逾時）' },
	codex: {
		ok: true,
		accounts: [{
			email: 'c@example.com', current: false, plan: { label: 'Plus', source: 'live', observedAt: NOW }, state: { kind: 'cooling', note: '額度用完' }, observedAt: NOW,
			windows: [{ label: '5 小時', used: 100, resetsAt: NOW - 1 }, { label: '7 天', used: 81.5, resetsAt: Date.parse(WEEK) }],
			resetKey: 'KEY', resets: { ok: true, count: 1, credits: [{ key: 'CREDIT', title: null, expiresAt: null }] }
		}]
	},
	agy: { ok: true, accounts: [{ email: 'me@example.com', current: true, plan: null, observedAt: NOW, windows: parseAgyUsage(printed(usage()))! }] }
});

test('the kept reading: private, without redeem keys, and worded with what is left', () => {
	expect(readQuotaFile(dir)).toBeNull();
	writeQuotaFile(dir, snapshot());
	expect(statSync(quotaFile(dir)).mode & 0o777).toBe(0o600);
	expect(readFileSync(quotaFile(dir), 'utf8')).not.toMatch(/KEY|CREDIT/);
	const kept = readQuotaFile(dir)!;
	const text = quotaText(kept, NOW);
	expect(text).toContain('讀不出額度：claude-swap 沒有回答（逾時）');
	expect(text).toContain('c@example.com（Plus，冷卻中・額度用完，剛剛更新）');
	expect(text).toContain('5 小時：剩 0%，已過重置時間，等待新資料');
	expect(text).toContain('7 天：剩 18%，12/25 20:20 重置（台灣時間）');
	expect(text).toContain('    5 小時：剩 90%，19:13 重置（台灣時間）');
	expect(text).toContain('Claude 7 天：剩 100%');
	expect(quotaJson(kept, NOW + FILE_STALE_MS + 1)).toMatchObject({
		stale: true,
		claude: { ok: false, accounts: [] },
		codex: { accounts: [{ state: 'cooling', windows: [{ remainingPercent: 0, waitingReset: true }, { remainingPercent: 18, resetsAt: '2026-12-25T12:20:19.000Z' }] }] },
		agy: { accounts: [{ email: 'me@example.com', current: true }] }
	});
});
