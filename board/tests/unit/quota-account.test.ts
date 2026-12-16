// Changing a Codex account in CPA from the 額度 tab (ouob-tw/LoopAgentTeams-work#926), against a fake
// CPA on a local port: the weight and on/off requests as CPA v8.1.2 takes them, each read back from
// CPA's list; the last account in use is not turned off unconfirmed; a refusal, an unreachable or
// garbled CPA, a value CPA did not keep and a list that cannot be read back each come out in fixed
// words, and the tab is read again after anything sent. Never the real CPA.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { CHANGE_REASONS, changeText, weightProblem, type QuotaAccount, type QuotaGroup } from '../../src/lib/board/quota.ts';
import { CPA_REASONS, createCodexQuotaReader, weightOf } from '../../src/lib/server/quota.ts';
import { until } from '../harness.ts';
import { FAKE_CPA_KEY, FAKE_CPA_SECRETS, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';

const NOW = Date.parse('2026-12-17T08:00:00Z');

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

function reader(fake: FakeCpa, url = fake.url) {
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-account-'));
	dirs.push(dir);
	const keyFile = join(dir, 'cpa-key');
	writeFileSync(keyFile, `${FAKE_CPA_KEY}\n`, { mode: 0o600 });
	const logs: { level: string; message: string; fields: Record<string, unknown> }[] = [];
	let changed = 0;
	const read = createCodexQuotaReader({ url, keyFile }, { now: () => NOW, log: (level, message, fields) => logs.push({ level, message, fields }), onChange: () => changed++ });
	return { read, logs, changed: () => changed };
}

const account = (authIndex: string, extra: Partial<FakeCpaAccount> = {}): FakeCpaAccount => ({
	authIndex,
	email: `${authIndex}@example.com`,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	usage: { body: usageBody('plus', { used: 10, seconds: 18_000, resetAt: NOW + 3_600_000 }) },
	...extra
});
const accounts = (group: QuotaGroup): QuotaAccount[] => (group.ok ? group.accounts : []);
const byEmail = (group: QuotaGroup, email: string) => accounts(group).find((each) => each.email === email)!;

test('a weight is sent by the account file name and read back; the tab shows it and is read again', async () => {
	const fake = await cpa([account('a'), account('b', { weight: 5 })]);
	const { read, logs, changed } = reader(fake);
	const first = await read();
	expect(byEmail(first, 'a@example.com').weight).toBe(1);
	expect(byEmail(first, 'b@example.com').weight).toBe(5);
	const key = byEmail(first, 'a@example.com').resetKey!;

	expect(await read.change(key, { weight: 250 })).toEqual({ code: 'ok', weight: 250, enabled: true });
	expect(fake.patches()).toEqual([{ kind: 'fields', body: { name: 'codex-a.json', weight: 250 } }]);
	expect(changed()).toBe(1);
	expect(byEmail(await read(), 'a@example.com').weight).toBe(250);
	expect(logs).toEqual([{ level: 'INFO', message: 'cpa_account_change', fields: { field: 'weight', result: 'ok', http_status: 200 } }]);
	for (const secret of [...FAKE_CPA_SECRETS, 'a@example.com']) expect(JSON.stringify(logs)).not.toContain(secret);
});

test('turning off sends name, index and disabled; the account stays listed as 停用 and turns on again', async () => {
	const fake = await cpa([account('a'), account('b')]);
	const { read, changed } = reader(fake);
	const key = byEmail(await read(), 'a@example.com').resetKey!;

	expect(await read.change(key, { enabled: false })).toEqual({ code: 'ok', weight: 1, enabled: false });
	const off = byEmail(await read(), 'a@example.com');
	expect(off.state).toEqual({ kind: 'disabled' });
	expect(off.resetKey).toBe(key);

	expect(await read.change(key, { enabled: true })).toEqual({ code: 'ok', weight: 1, enabled: true });
	expect(byEmail(await read(), 'a@example.com').state).toEqual({ kind: 'ready' });
	expect(fake.patches()).toEqual([
		{ kind: 'status', body: { name: 'codex-a.json', auth_index: 'a', disabled: true } },
		{ kind: 'status', body: { name: 'codex-a.json', auth_index: 'a', disabled: false } }
	]);
	expect(changed()).toBe(2);
});

test('the last account in use is turned off only when confirmed; with others off it counts as last', async () => {
	const fake = await cpa([account('a'), account('b', { disabled: true, status: 'disabled' })]);
	const { read, changed } = reader(fake);
	const group = await read();
	const key = byEmail(group, 'a@example.com').resetKey!;

	expect(await read.change(key, { enabled: false })).toEqual({ code: 'last' });
	expect(fake.patches()).toEqual([]);
	expect(changed()).toBe(0);
	expect(await read.change(key, { enabled: false, confirmLast: true })).toEqual({ code: 'ok', weight: 1, enabled: false });
	// One already off needs no confirmation to stay off, nor to come back.
	expect(await read.change(byEmail(group, 'b@example.com').resetKey!, { enabled: true })).toMatchObject({ code: 'ok', enabled: true });
});

describe('CPA refusing or failing: fixed words, the tab read again whenever something was sent', () => {
	const cases: { name: string; patch: { status: number; body: unknown }; result: unknown }[] = [
		{ name: 'a value CPA refuses (400)', patch: { status: 400, body: { error: 'raw status text SECRET' } }, result: { code: 'failed', reason: CHANGE_REASONS.refusedValue } },
		{ name: 'an account CPA no longer has (404)', patch: { status: 404, body: { error: 'auth file not found' } }, result: { code: 'gone' } },
		{ name: 'remote management off (403)', patch: { status: 403, body: { error: 'remote management disabled' } }, result: { code: 'failed', reason: CPA_REASONS.remoteOff } },
		{ name: 'a server error (500)', patch: { status: 500, body: { error: 'raw status text SECRET' } }, result: { code: 'failed', reason: CHANGE_REASONS.failed } },
		{ name: 'a 200 that is not ok', patch: { status: 200, body: { nope: true } }, result: { code: 'failed', reason: CPA_REASONS.garbled } }
	];
	for (const { name, patch, result } of cases)
		test(name, async () => {
			const fake = await cpa([account('a', { weight: 3 }), account('b')]);
			const { read, logs, changed } = reader(fake);
			const key = byEmail(await read(), 'a@example.com').resetKey!;
			fake.patch = patch;
			expect(await read.change(key, { weight: 9 })).toEqual(result as never);
			expect(await read.change(key, { enabled: false })).toEqual(result as never);
			expect(changed()).toBe(2);
			// CPA's real state stands on the next read.
			const after = byEmail(await read(), 'a@example.com');
			expect(after.weight).toBe(3);
			expect(after.state).toEqual({ kind: 'ready' });
			expect(logs.map((line) => line.level)).toEqual(['WARNING', 'WARNING']);
			expect(JSON.stringify(logs)).not.toContain('SECRET');
		});
});

test('a refused key (401) is not sent again, and the tab keeps its last accounts', async () => {
	const fake = await cpa([account('a'), account('b')]);
	const { read } = reader(fake);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	fake.patch = { status: 401, body: { error: 'invalid management key' } };
	expect(await read.change(key, { weight: 2 })).toEqual({ code: 'failed', reason: CPA_REASONS.rejected });
	const sent = fake.calls.length;
	expect(await read.change(key, { weight: 2 })).toEqual({ code: 'failed', reason: CPA_REASONS.rejected });
	const group = await read();
	expect(fake.calls.length).toBe(sent);
	expect(group).toMatchObject({ ok: false, reason: CPA_REASONS.rejected });
	expect(!group.ok && group.accounts?.map((each) => each.email)).toEqual(['a@example.com', 'b@example.com']);
});

test('CPA unreachable: before sending, the list reason; nothing claims to be saved', async () => {
	const fake = await cpa([account('a'), account('b')]);
	const { read, changed } = reader(fake);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	await fake.close();
	fakes.splice(fakes.indexOf(fake), 1);
	expect(await read.change(key, { weight: 2 })).toEqual({ code: 'failed', reason: CPA_REASONS.unreachable });
	expect(changed()).toBe(0);
});

test('CPA says ok but keeps the old value: the read-back says so', async () => {
	const fake = await cpa([account('a', { weight: 3 }), account('b')]);
	const { read } = reader(fake);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	fake.patchIgnored = true;
	expect(await read.change(key, { weight: 9 })).toEqual({ code: 'failed', reason: CHANGE_REASONS.mismatch });
	expect(await read.change(key, { enabled: false })).toEqual({ code: 'failed', reason: CHANGE_REASONS.mismatch });
});

test('the list cannot be read back after CPA took the change: unsure, with why', async () => {
	const fake = await cpa([account('a'), account('b')]);
	const { read, changed } = reader(fake);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	let release!: () => void;
	fake.patchGate = new Promise((resolve) => (release = resolve));
	const pending = read.change(key, { weight: 4 });
	await Bun.sleep(50);
	fake.list = { status: 500, body: {} };
	release();
	expect(await pending).toEqual({ code: 'unsure', reason: CPA_REASONS.garbled });
	expect(changed()).toBe(1);
});

test('nothing is sent for an unknown key, a weight out of bounds, or while a change of the account is under way', async () => {
	const fake = await cpa([account('a'), account('b')]);
	const { read } = reader(fake);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	expect(await read.change('0123456789abcdef', { weight: 2 })).toEqual({ code: 'gone' });
	for (const weight of [0, -1, 1.5, 1_000_001]) expect(await read.change(key, { weight })).toEqual({ code: 'failed', reason: CHANGE_REASONS.refusedValue });
	expect(fake.patches()).toEqual([]);

	let release!: () => void;
	fake.patchGate = new Promise((resolve) => (release = resolve));
	const first = read.change(key, { weight: 2 });
	await Bun.sleep(50);
	expect(await read.change(key, { enabled: false })).toEqual({ code: 'busy' });
	release();
	expect(await first).toMatchObject({ code: 'ok', weight: 2 });
	expect(fake.patches()).toHaveLength(1);
});

test('an account gone from CPA since the tab was read: gone, nothing sent', async () => {
	const fake = await cpa([account('a'), account('b')]);
	const { read } = reader(fake);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	fake.accounts.splice(0, 1);
	expect(await read.change(key, { weight: 2 })).toEqual({ code: 'gone' });
	expect(fake.patches()).toEqual([]);
});

test('weightOf: none set is 1, a number as is, anything else unknown', () => {
	expect(weightOf({})).toBe(1);
	expect(weightOf({ weight: null })).toBe(1);
	expect(weightOf({ weight: 0 })).toBe(0);
	expect(weightOf({ weight: 1_000_000 })).toBe(1_000_000);
	expect(weightOf({ weight: '7' })).toBeNull();
	expect(weightOf({ weight: 1.5 })).toBeNull();
});

test('weightProblem: integers 1–1000000 only, each other input with its reason', () => {
	for (const ok of ['1', '42', ' 1000000 ', '+5']) expect(weightProblem(ok)).toBeNull();
	expect(weightProblem('')).toBe('請輸入 1–1000000 的整數');
	expect(weightProblem('  ')).toBe('請輸入 1–1000000 的整數');
	for (const bad of ['1.5', 'abc', '1e3', '0x10', '3,000']) expect(weightProblem(bad)).toBe('要是整數');
	for (const out of ['0', '-3', '1000001', '99999999999999999999']) expect(weightProblem(out)).toBe('範圍是 1–1000000');
});

test('changeText words each result', () => {
	expect(changeText({ code: 'ok', weight: 2, enabled: true })).toBe('已儲存');
	expect(changeText({ code: 'failed', reason: CPA_REASONS.unreachable })).toBe('沒有儲存：CPA 連不上');
	expect(changeText({ code: 'unsure', reason: CPA_REASONS.garbled })).toBe('已送出，但讀不回結果：CPA 回應看不懂');
	expect(changeText({ code: 'gone' })).toBe('找不到這個帳號，請等額度更新後再試');
});

test('two accounts turned off side by side: the second sees the first off and is the last, unconfirmed', async () => {
	const fake = await cpa([account('a'), account('b')]);
	const { read } = reader(fake);
	const group = await read();
	let release!: () => void;
	fake.patchGate = new Promise((resolve) => (release = resolve));
	const first = read.change(byEmail(group, 'a@example.com').resetKey!, { enabled: false });
	const second = read.change(byEmail(group, 'b@example.com').resetKey!, { enabled: false });
	try {
		// The second waits for the first: one change sent so far.
		await until(() => fake.patches().length || null, 5_000, 'the first change sent');
		await Bun.sleep(50);
		expect(fake.patches()).toHaveLength(1);
	} finally {
		release();
	}
	expect(await first).toMatchObject({ code: 'ok', enabled: false });
	expect(await second).toEqual({ code: 'last' });
	expect(fake.patches()).toHaveLength(1);
	expect(fake.accounts.map((each) => each.disabled)).toEqual([true, false]);
});

test('an on/off answer without the state it set, or a read-back without `disabled`: unsure, never saved', async () => {
	const fake = await cpa([account('a'), account('b')]);
	const { read } = reader(fake);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	fake.patch = { status: 200, body: { status: 'ok' } };
	expect(await read.change(key, { enabled: false })).toEqual({ code: 'unsure', reason: CPA_REASONS.garbled });
	fake.patch = null;
	// CPA answers ok, but its list does not say whether the account is off.
	fake.patchIgnored = true;
	delete fake.accounts[0].disabled;
	expect(await read.change(key, { enabled: true })).toEqual({ code: 'unsure', reason: CPA_REASONS.garbled });
	fake.patchIgnored = false;
	expect(await read.change(key, { weight: 3 })).toEqual({ code: 'unsure', reason: CPA_REASONS.garbled });
});

test('a read-back whose `disabled` and status disagree is unsure; an account of unknown state is not counted as in use', async () => {
	const fake = await cpa([account('a'), account('b')]);
	const { read } = reader(fake);
	const group = await read();
	const key = byEmail(group, 'a@example.com').resetKey!;
	// CPA answers ok to turning A off, but lists it `disabled: false` with the status `disabled`.
	fake.patchIgnored = true;
	fake.accounts[0].status = 'disabled';
	expect(await read.change(key, { enabled: false })).toEqual({ code: 'unsure', reason: CPA_REASONS.garbled });
	fake.patchIgnored = false;
	fake.accounts[0].status = 'active';
	// B's list entry no longer says whether it is off: A counts as the last one in use.
	delete fake.accounts[1].disabled;
	expect(await read.change(key, { enabled: false })).toEqual({ code: 'last' });
});
