// Each Codex account's weekly reserve (ouob-tw/LoopAgentTeams-work#931): the rule alone, its file in
// the board's state directory, and the Codex reader applying it against a fake CPA on a local port:
// an account at or under its reserve is turned off in CPA and shown 保留中, and turned on again only
// once the weekly window resets above it; one turned off by hand is never turned on; one turned on by
// hand under its reserve stays on until the weekly reset; every account may end off; usage that
// cannot be read or a change CPA refuses switches nothing and says why. Never the real CPA.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { RESERVE_NOTE, RESERVE_REASONS, reserveProblem, reserveText, reserveValue, type QuotaAccount, type QuotaGroup, type QuotaWindow } from '../../src/lib/board/quota.ts';
import { decideReserve, fileReserveStore, memoryReserveStore, type ReserveStore } from '../../src/lib/server/codex-reserve.ts';
import { CODEX_USAGE_INTERVAL_MS, createCodexQuotaReader } from '../../src/lib/server/quota.ts';
import { until } from '../harness.ts';
import { FAKE_CPA_KEY, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';

const NOW = Date.parse('2026-12-17T08:00:00Z');
const DAY = 86_400_000;
const WEEK_RESET = NOW + 2 * DAY;

const dirs: string[] = [];
const fakes: FakeCpa[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	for (const fake of fakes.splice(0)) await fake.close();
});
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-reserve-'));
	dirs.push(dir);
	return dir;
};

const weekly = (used: number, resetsAt = WEEK_RESET): QuotaWindow => ({ label: '7 天', used, resetsAt });

describe('reserveProblem', () => {
	test('an integer 0–100 or empty passes; anything else says why', () => {
		for (const ok of ['', ' ', '0', '10', '100', ' 25 ', '15%']) expect(reserveProblem(ok)).toBeNull();
		for (const bad of ['-1', '101', '2.5', 'ten', '1e2']) expect(reserveProblem(bad)).not.toBeNull();
		expect(reserveValue('')).toBeNull();
		expect(reserveValue(' 15% ')).toBe(15);
		expect(reserveText({ code: 'ok', percent: null })).toBe('已儲存：不保留');
		expect(reserveText({ code: 'ok', percent: 10 })).toBe('已儲存：剩 10% 以下停用');
	});
});

describe('decideReserve', () => {
	const base = { readable: true, now: NOW };
	test('no reserve: nothing', () => {
		expect(decideReserve({ ...base, record: undefined, weekly: weekly(99), on: true })).toEqual({ action: null, record: undefined });
		expect(decideReserve({ ...base, record: { percent: null }, weekly: weekly(99), on: true })).toEqual({ action: null, record: undefined });
	});
	test('at or under the reserve turns an account in use off; above it does nothing', () => {
		expect(decideReserve({ ...base, record: { percent: 10 }, weekly: weekly(90), on: true }).action).toBe('disable');
		expect(decideReserve({ ...base, record: { percent: 10 }, weekly: weekly(95), on: true }).action).toBe('disable');
		// 89.6 used shows 10 left: judged on the number shown.
		expect(decideReserve({ ...base, record: { percent: 10 }, weekly: weekly(89.6), on: true }).action).toBe('disable');
		expect(decideReserve({ ...base, record: { percent: 10 }, weekly: weekly(89), on: true }).action).toBeNull();
		expect(decideReserve({ ...base, record: { percent: 0 }, weekly: weekly(100), on: true }).action).toBe('disable');
	});
	test('only an account the rule turned off is turned on again, once above the reserve', () => {
		expect(decideReserve({ ...base, record: { percent: 10, held: true }, weekly: weekly(5), on: false }).action).toBe('enable');
		expect(decideReserve({ ...base, record: { percent: 10, held: true }, weekly: weekly(95), on: false }).action).toBeNull();
		// Off by hand: never turned on.
		expect(decideReserve({ ...base, record: { percent: 10 }, weekly: weekly(5), on: false }).action).toBeNull();
		// Its reserve taken away: turned on.
		expect(decideReserve({ ...base, record: { percent: null, held: true }, weekly: weekly(95), on: false })).toEqual({ action: 'enable', record: { percent: null, held: true } });
	});
	test('found on though held: turned on by hand, an exception until the weekly reset; then judged again', () => {
		const found = decideReserve({ ...base, record: { percent: 10, held: true }, weekly: weekly(95), on: true });
		expect(found).toEqual({ action: null, record: { percent: 10, exceptionUntil: WEEK_RESET } });
		expect(decideReserve({ ...base, record: found.record, weekly: weekly(97), on: true }).action).toBeNull();
		// The reset passed and the new window is under the reserve again: turned off.
		const later = decideReserve({ ...base, now: WEEK_RESET + 1, record: found.record, weekly: weekly(95, WEEK_RESET + 7 * DAY), on: true });
		expect(later).toEqual({ action: 'disable', record: { percent: 10 } });
		// Turned on by hand above the reserve: no exception needed.
		expect(decideReserve({ ...base, record: { percent: 10, held: true }, weekly: weekly(50), on: true })).toEqual({ action: null, record: { percent: 10 } });
	});
	test('usage not read, no weekly window, numbers waiting for the reset or a state not known: nothing, and why', () => {
		const record = { percent: 10, held: true };
		expect(decideReserve({ ...base, readable: false, record, weekly: weekly(5), on: false })).toEqual({ action: null, record, problem: RESERVE_REASONS.unreadable });
		expect(decideReserve({ ...base, record: { percent: 10 }, weekly: null, on: true })).toEqual({ action: null, record: { percent: 10 }, problem: RESERVE_REASONS.noWeekly });
		expect(decideReserve({ ...base, record: { percent: 10 }, weekly: weekly(95, NOW - 1), on: true }).problem).toBe(RESERVE_REASONS.unreadable);
		expect(decideReserve({ ...base, record: { percent: 10 }, weekly: weekly(95), on: null })).toEqual({ action: null, record: { percent: 10 }, problem: RESERVE_REASONS.unknown });
	});
});

describe('fileReserveStore', () => {
	test('kept in the state directory and read again by a new store; odd records are left out', () => {
		const dir = tempDir();
		const store = fileReserveStore(dir);
		store.set('0123456789abcdef', { percent: 15 });
		store.set('fedcba9876543210', { percent: 5, held: true, exceptionUntil: 42 });
		const again = fileReserveStore(dir);
		expect(again.get('0123456789abcdef')).toEqual({ percent: 15 });
		expect(again.get('fedcba9876543210')).toEqual({ percent: 5, held: true, exceptionUntil: 42 });
		again.set('0123456789abcdef', { percent: null });
		expect(fileReserveStore(dir).get('0123456789abcdef')).toBeUndefined();
		writeFileSync(join(dir, 'codex-reserve.json'), JSON.stringify({ accounts: { '0123456789abcdef': { percent: 101 }, 'not-a-key': { percent: 5 }, fedcba9876543210: { percent: 7 } } }));
		const odd = fileReserveStore(dir);
		expect(odd.get('0123456789abcdef')).toBeUndefined();
		expect(odd.get('not-a-key')).toBeUndefined();
		expect(odd.get('fedcba9876543210')).toEqual({ percent: 7 });
		writeFileSync(join(dir, 'codex-reserve.json'), 'not json');
		expect(fileReserveStore(dir).get('fedcba9876543210')).toBeUndefined();
	});
});

// The reader against a fake CPA.

const usage = (weeklyUsed: number, resetAt = WEEK_RESET) => ({ body: usageBody('plus', { used: 10, seconds: 18_000, resetAt: NOW + 3_600_000 }, { used: weeklyUsed, seconds: 604_800, resetAt }) });
const account = (authIndex: string, weeklyUsed: number, extra: Partial<FakeCpaAccount> = {}): FakeCpaAccount => ({
	authIndex,
	email: `${authIndex}@example.com`,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	usage: usage(weeklyUsed),
	...extra
});

async function setup(accounts: FakeCpaAccount[], reserves: ReserveStore = memoryReserveStore()) {
	const fake = await startFakeCpa(accounts);
	fakes.push(fake);
	const dir = tempDir();
	const keyFile = join(dir, 'cpa-key');
	writeFileSync(keyFile, `${FAKE_CPA_KEY}\n`, { mode: 0o600 });
	const logs: { level: string; message: string; fields: Record<string, unknown> }[] = [];
	const clock = { now: NOW };
	let changed = 0;
	const read = createCodexQuotaReader({ url: fake.url, keyFile }, { now: () => clock.now, log: (level, message, fields) => logs.push({ level, message, fields }), onChange: () => changed++, reserves });
	return { fake, read, logs, clock, changed: () => changed };
}
const byEmail = (group: QuotaGroup, email: string): QuotaAccount => (group.ok ? group.accounts : []).find((each) => each.email === email)!;
const statuses = (fake: FakeCpa) => fake.patches().filter((each) => each.kind === 'status').map((each) => (each.body as { auth_index: string; disabled: boolean }));

test('under its reserve an account is turned off and shown 保留中; after the weekly reset above it, turned on again', async () => {
	const { fake, read, logs, clock } = await setup([account('a', 92), account('b', 20)]);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	expect(await read.setReserve(key, 10)).toEqual({ code: 'ok', percent: 10 });
	await read();
	await until(() => statuses(fake).length === 1, 5_000, 'the reserve turning a off');
	expect(statuses(fake)).toEqual([{ name: 'codex-a.json', auth_index: 'a', disabled: true } as never]);
	await until(() => logs.some((line) => line.fields.cause === 'reserve'), 5_000, 'its log line');
	const held = byEmail(await read(), 'a@example.com');
	expect(held.state).toEqual({ kind: 'disabled', note: RESERVE_NOTE });
	expect(held.reserve).toEqual({ percent: 10, held: true, exception: false });
	expect(logs.find((line) => line.fields.cause === 'reserve')).toEqual({ level: 'INFO', message: 'cpa_account_change', fields: { field: 'enabled', cause: 'reserve', action: 'disable', result: 'ok', http_status: 200 } });
	// b stays as it was: no reserve.
	expect(byEmail(await read(), 'b@example.com').reserve).toBeUndefined();

	// Still under: nothing more. The weekly window resets: turned on again.
	await read();
	expect(statuses(fake).length).toBe(1);
	fake.accounts[0].usage = usage(3, WEEK_RESET + 7 * 86_400_000);
	clock.now = WEEK_RESET + 1;
	await read();
	await until(() => statuses(fake).length === 2, 5_000, 'the reserve turning a on');
	expect(statuses(fake)[1]).toEqual({ name: 'codex-a.json', auth_index: 'a', disabled: false } as never);
	const back = byEmail(await read(), 'a@example.com');
	expect(back.state).toEqual({ kind: 'ready' });
	expect(back.reserve).toEqual({ percent: 10, held: false, exception: false });
});

test('an account turned off by hand is never turned on by the reserve', async () => {
	const { fake, read } = await setup([account('a', 50), account('b', 20)]);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	await read.setReserve(key, 10);
	expect((await read.change(key, { enabled: false })).code).toBe('ok');
	for (let i = 0; i < 3; i++) await read();
	await Bun.sleep(100);
	expect(statuses(fake).length).toBe(1);
	expect(byEmail(await read(), 'a@example.com').reserve).toEqual({ percent: 10, held: false, exception: false });
});

test('turned on by hand while held: left on until the weekly reset, then judged again', async () => {
	const { fake, read, clock } = await setup([account('a', 95), account('b', 20)]);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	await read.setReserve(key, 10);
	await read();
	await until(() => statuses(fake).length === 1, 5_000, 'the reserve turning a off');
	await read();
	expect((await read.change(key, { enabled: true })).code).toBe('ok');
	const excepted = byEmail(await read(), 'a@example.com');
	expect(excepted.reserve).toEqual({ percent: 10, held: false, exception: true });
	for (let i = 0; i < 2; i++) await read();
	await Bun.sleep(100);
	expect(statuses(fake).length).toBe(2);
	// The reset passed and the new week is spent again: turned off.
	fake.accounts[0].usage = usage(95, WEEK_RESET + 7 * 86_400_000);
	clock.now = WEEK_RESET + 1;
	await read();
	await until(() => statuses(fake).length === 3, 5_000, 'the reserve turning a off again');
	expect(statuses(fake)[2]).toEqual({ name: 'codex-a.json', auth_index: 'a', disabled: true } as never);
});

test('every account at its reserve: all turned off, the last without asking', async () => {
	const { fake, read } = await setup([account('a', 95), account('b', 99)]);
	const first = await read();
	for (const email of ['a@example.com', 'b@example.com']) await read.setReserve(byEmail(first, email).resetKey!, 10);
	await read();
	await until(() => statuses(fake).length === 2, 5_000, 'both turned off');
	const after = await read();
	expect(['a@example.com', 'b@example.com'].map((email) => byEmail(after, email).state?.kind)).toEqual(['disabled', 'disabled']);
});

test('usage that cannot be read switches nothing and says why', async () => {
	const { fake, read } = await setup([account('a', 50, { usage: { status: 500, body: 'boom' } }), account('b', 20)]);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	await read.setReserve(key, 60);
	const shown = byEmail(await read(), 'a@example.com');
	await Bun.sleep(100);
	expect(statuses(fake)).toEqual([]);
	expect(shown.reserve).toEqual({ percent: 60, held: false, exception: false, problem: RESERVE_REASONS.unreadable });
});

test('a change CPA refuses is shown with why and not tried again before the next usage read', async () => {
	const { fake, read, clock, logs } = await setup([account('a', 95), account('b', 20)]);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	fake.patch = { status: 500, body: { error: 'raw status text SECRET' } };
	await read.setReserve(key, 10);
	await read();
	await until(() => logs.some((line) => line.fields.cause === 'reserve'), 5_000, 'the failed try');
	const shown = byEmail(await read(), 'a@example.com');
	expect(shown.state?.kind).toBe('ready');
	expect(shown.reserve).toEqual({ percent: 10, held: false, exception: false, problem: `${RESERVE_REASONS.disableFailed}：CPA 回錯` });
	await read();
	await Bun.sleep(100);
	expect(statuses(fake).length).toBe(1);
	fake.patch = null;
	clock.now += CODEX_USAGE_INTERVAL_MS;
	await read();
	await until(() => statuses(fake).length === 2, 5_000, 'the next try');
	expect(JSON.stringify(logs)).not.toContain('SECRET');
});

test('setReserve: an account it does not know is gone; a value out of range is refused; kept in the store', async () => {
	const dir = tempDir();
	const { read } = await setup([account('a', 50)], fileReserveStore(dir));
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	expect(await read.setReserve('0000000000000000', 10)).toEqual({ code: 'gone' });
	expect((await read.setReserve(key, 101)).code).toBe('failed');
	expect(await read.setReserve(key, 20)).toEqual({ code: 'ok', percent: 20 });
	expect(JSON.parse(readFileSync(join(dir, 'codex-reserve.json'), 'utf8'))).toEqual({ accounts: { [key]: { percent: 20 } } });
	expect(byEmail(await read(), 'a@example.com').reserve).toEqual({ percent: 20, held: false, exception: false });
	expect(await read.setReserve(key, null)).toEqual({ code: 'ok', percent: null });
	expect(byEmail(await read(), 'a@example.com').reserve).toBeUndefined();
});

// Review findings on aff0b2e2 (F1–F3): a store that cannot save, and a hand-made on whose latest usage read failed.

/** A store in memory that refuses every save while `failing`, as a full disk or a read-only state directory would. */
function flakyStore(initial: Record<string, import('../../src/lib/server/codex-reserve.ts').ReserveRecord> = {}) {
	const inner = memoryReserveStore(initial);
	const state = { failing: false, throws: false };
	const store: ReserveStore = {
		get: inner.get,
		set(key, record) {
			if (state.failing) {
				if (state.throws) throw new Error('EROFS');
				return false;
			}
			return inner.set(key, record);
		}
	};
	return { store, state, inner };
}

test('F1: the hold cannot be saved after CPA turned the account off: no throw, kept in memory and shown, saved later, and the account comes back after the reset', async () => {
	const rejections: unknown[] = [];
	const onRejection = (reason: unknown) => rejections.push(reason);
	process.on('unhandledRejection', onRejection);
	try {
		const flaky = flakyStore();
		const { fake, read, clock, logs } = await setup([account('a', 95), account('b', 20)], flaky.store);
		const key = byEmail(await read(), 'a@example.com').resetKey!;
		expect(await read.setReserve(key, 10)).toEqual({ code: 'ok', percent: 10 });
		flaky.state.failing = true;
		flaky.state.throws = true;
		const during = await read();
		expect(during.ok).toBe(true);
		await until(() => statuses(fake).length === 1, 5_000, 'the reserve turning a off');
		await until(() => logs.some((line) => line.fields.cause === 'reserve'), 5_000, 'its log line');
		const held = byEmail(await read(), 'a@example.com');
		expect(held.reserve).toEqual({ percent: 10, held: true, exception: false, problem: RESERVE_REASONS.unsaved });
		expect(logs.some((line) => line.message === 'codex_reserve_save' && line.level === 'WARNING')).toBe(true);
		// The disk is back: the hold is saved at the next read.
		flaky.state.failing = false;
		await read();
		expect(flaky.inner.get(key)).toEqual({ percent: 10, held: true });
		expect(byEmail(await read(), 'a@example.com').reserve).toEqual({ percent: 10, held: true, exception: false });
		// Saving fails again before the reset: the account is still the rule's to turn on.
		flaky.state.failing = true;
		fake.accounts[0].usage = usage(3, WEEK_RESET + 7 * DAY);
		clock.now = WEEK_RESET + 1;
		await read();
		await until(() => statuses(fake).length === 2, 5_000, 'the reserve turning a on');
		expect(statuses(fake)[1]).toEqual({ name: 'codex-a.json', auth_index: 'a', disabled: false } as never);
		await Bun.sleep(50);
		expect(rejections).toEqual([]);
	} finally {
		process.off('unhandledRejection', onRejection);
	}
});

test('F1: a board stopped after the disable was sent finds the account off and its own to turn on again', async () => {
	// Saved before the disable went out; the board stopped before it saved the hold.
	const store = memoryReserveStore();
	const { fake, read, clock } = await setup([account('a', 95, { disabled: true, status: 'disabled' }), account('b', 20)], store);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	store.set(key, { percent: 10, holding: true });
	expect(byEmail(await read(), 'a@example.com').reserve).toEqual({ percent: 10, held: true, exception: false });
	expect(store.get(key)).toEqual({ percent: 10, held: true });
	fake.accounts[0].usage = usage(3, WEEK_RESET + 7 * DAY);
	clock.now = WEEK_RESET + 1;
	await read();
	await until(() => statuses(fake).length === 1, 5_000, 'the reserve turning a on');
	expect(statuses(fake)[0]).toEqual({ name: 'codex-a.json', auth_index: 'a', disabled: false } as never);
	// Found on instead: the disable never went through, judged afresh.
	expect(decideReserve({ record: { percent: 10, holding: true }, weekly: weekly(50), readable: true, on: true, now: NOW })).toEqual({ action: null, record: { percent: 10 } });
});

test('F2: a held account turned on by hand while its latest usage read failed is this week\'s exception', async () => {
	const { fake, read, clock } = await setup([account('a', 95), account('b', 20)]);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	await read.setReserve(key, 10);
	await read();
	await until(() => statuses(fake).length === 1, 5_000, 'the reserve turning a off');
	await read();
	// The next usage read of a fails; its last good numbers (5% left) stay.
	fake.accounts[0].usage = { status: 500, body: 'boom' };
	clock.now += CODEX_USAGE_INTERVAL_MS;
	expect(byEmail(await read(), 'a@example.com').unreadable).toBe(true);
	expect((await read.change(key, { enabled: true })).code).toBe('ok');
	expect(byEmail(await read(), 'a@example.com').reserve).toEqual({ percent: 10, held: false, exception: true, problem: RESERVE_REASONS.unreadable });
	// Read well again, still under: left on.
	fake.accounts[0].usage = usage(96);
	clock.now += CODEX_USAGE_INTERVAL_MS;
	await read();
	await read();
	await Bun.sleep(100);
	expect(statuses(fake).length).toBe(2);
	expect(byEmail(await read(), 'a@example.com').reserve).toEqual({ percent: 10, held: false, exception: true });
	// The same through CPA itself, with no good numbers at all: an exception all the same, for a week at most.
	expect(handOnCheck()).toEqual({ percent: 10, exceptionUntil: NOW + 7 * DAY });
});
const handOnCheck = () => decideReserve({ record: { percent: 10, held: true }, weekly: null, readable: false, on: true, now: NOW }).record;

test('F3: a reserve that cannot be saved is refused and not used', async () => {
	const flaky = flakyStore();
	const { fake, read, logs } = await setup([account('a', 95), account('b', 20)], flaky.store);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	flaky.state.failing = true;
	expect(await read.setReserve(key, 10)).toEqual({ code: 'failed', reason: RESERVE_REASONS.unsaved });
	expect(reserveText({ code: 'failed', reason: RESERVE_REASONS.unsaved })).toBe('沒有儲存：看板存不了保留設定');
	flaky.state.throws = true;
	expect((await read.setReserve(key, 10)).code).toBe('failed');
	expect(byEmail(await read(), 'a@example.com').reserve).toBeUndefined();
	await Bun.sleep(100);
	expect(statuses(fake)).toEqual([]);
	expect(logs.filter((line) => line.message === 'codex_reserve_set').map((line) => line.fields.result)).toEqual(['failed', 'failed']);
});

test('fileReserveStore: a save that cannot be written leaves the record and the file as they were', () => {
	const dir = tempDir();
	const store = fileReserveStore(dir);
	expect(store.set('0123456789abcdef', { percent: 15 })).toBe(true);
	// The state directory turned into a file: nothing can be written in it.
	const blocked = join(dir, 'blocked');
	writeFileSync(blocked, 'x');
	const broken = fileReserveStore(blocked);
	expect(broken.set('0123456789abcdef', { percent: 20 })).toBe(false);
	expect(broken.get('0123456789abcdef')).toBeUndefined();
	expect(store.get('0123456789abcdef')).toEqual({ percent: 15 });
});

test('N1: a disable CPA answered with an error is still settled from its list: taken, held and turned on after the reset; not taken, judged afresh', async () => {
	const store = memoryReserveStore();
	const { fake, read, clock } = await setup([account('a', 95), account('b', 20)], store);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	await read.setReserve(key, 10);
	// CPA turns the account off but answers 500.
	fake.patch = { status: 500, body: { error: 'raw status text SECRET' } };
	await read();
	await until(() => statuses(fake).length === 1, 5_000, 'the disable sent');
	await Bun.sleep(100);
	expect(store.get(key)).toEqual({ percent: 10, holding: true });
	Object.assign(fake.accounts[0], { disabled: true, status: 'disabled' });
	fake.patch = null;
	expect(byEmail(await read(), 'a@example.com').reserve).toMatchObject({ percent: 10, held: true });
	expect(store.get(key)).toEqual({ percent: 10, held: true });
	fake.accounts[0].usage = usage(3, WEEK_RESET + 7 * DAY);
	clock.now = WEEK_RESET + 1;
	await read();
	await until(() => statuses(fake).length === 2, 5_000, 'the reserve turning a on');
	expect(statuses(fake)[1]).toEqual({ name: 'codex-a.json', auth_index: 'a', disabled: false } as never);
	// Never sent (the key refused before the change went out): the mark goes at once.
	expect(decideReserve({ record: { percent: 10, holding: true }, weekly: weekly(95), readable: true, on: true, now: NOW })).toEqual({ action: 'disable', record: { percent: 10 } });
});

test('usage read before the account was logged in again never turns it off (#1109)', async () => {
	const { fake, read, clock } = await setup([account('a', 92)]);
	const key = byEmail(await read(), 'a@example.com').resetKey!;
	await read.setReserve(key, 10);
	clock.now += 6 * 60_000;
	let open!: () => void;
	fake.apiCallGate = new Promise((resolve) => (open = resolve));
	const asked = fake.usageCalls('a');
	const stale = read();
	await until(() => fake.usageCalls('a') > asked, 2_000, 'the usage asked');
	read.reread('a');
	open();
	await stale;
	fake.accounts[0].usage = usage(20);
	await read();
	await Bun.sleep(50);
	expect(statuses(fake)).toEqual([]);
	expect(byEmail(await read(), 'a@example.com').reserve?.held).toBe(false);
});

test('a login that ends while the same read waits on another account stops what was queued for it (#1109)', async () => {
	const { fake, read, clock } = await setup([account('a', 92), account('b', 20)]);
	await read.setReserve(byEmail(await read(), 'a@example.com').resetKey!, 10);
	clock.now += 6 * 60_000;
	const asked = fake.usageCalls('b');
	let open!: () => void;
	const gate = new Promise<void>((resolve) => (open = resolve));
	// Holds what is asked for b alone.
	Object.defineProperty(fake, 'apiCallGate', { get: () => (fake.calls.at(-1)?.authIndex === 'b' ? gate : null) });
	const stale = read();
	await until(() => fake.usageCalls('b') > asked, 2_000, 'b asked');
	read.reread('a');
	fake.accounts[0].usage = usage(20);
	open();
	await stale;
	await Bun.sleep(50);
	expect(statuses(fake)).toEqual([]);
});
