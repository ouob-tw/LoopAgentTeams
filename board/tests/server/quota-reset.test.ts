// The board clearing a CPA quota cooldown that outlived the quota (ouob-tw/LoopAgentTeams-work#796),
// against a fake CPA on a local port, so an integration test (tests/server) though no board is built:
// only when the usage read in this very poll is plainly open and CPA keeps the account cooling for
// its quota alone; a new list read first; tries spaced and counted; every failure leaves the tab
// alone. CPA is a fake on a local port. The reset's answers are built from CPA v8.1.2's source,
// not seen from a real CPA (tests must never reset one), so how a real CPA answers stays UNPROVEN
// here; what the board does with each answer is what these tests prove.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { codexQuotaSpent, CODEX_USAGE_INTERVAL_MS, CPA_REASONS, createCodexQuotaReader, RESET_LIMIT, RESET_SPACING_MS, RESET_WINDOW_MS } from '../../src/lib/server/quota.ts';
import { FAKE_CPA_KEY, FAKE_CPA_SECRETS, limitedAccount, spentAccount, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';
import { until } from '../harness.ts';
import type { QuotaGroup } from '../../src/lib/board/quota.ts';

const NOW = Date.parse('2026-12-01T00:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const LATER = NOW + 40 * HOUR;
/** An auth index and email that must reach no log line. */
const ID = 'idx-SECRET-7';

const dirs: string[] = [];
const fakes: FakeCpa[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	for (const fake of fakes.splice(0)) await fake.close();
});
function keyFile(content = `${FAKE_CPA_KEY}\n`): string {
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-cpa-reset-'));
	dirs.push(dir);
	const file = join(dir, 'key');
	writeFileSync(file, content, { mode: 0o600 });
	return file;
}
async function cpa(accounts: FakeCpaAccount[]): Promise<FakeCpa> {
	const fake = await startFakeCpa(accounts);
	fakes.push(fake);
	return fake;
}

/** ChatGPT's answer for an account whose quota came back: allowed, not reached, both windows low. */
const OPEN = usageBody('plus', { used: 1, seconds: 18_000, resetAt: NOW + 4 * HOUR }, { used: 5, seconds: 604_800, resetAt: NOW + 6 * 24 * HOUR });
type RateLimit = { allowed: boolean; limit_reached: boolean; primary_window: { used_percent: number }; secondary_window: { used_percent: number } | null };
const withLimit = (change: (limit: RateLimit) => object) => ({ ...OPEN, rate_limit: change(structuredClone(OPEN.rate_limit) as RateLimit) });

/** An account CPA keeps cooling for its quota, as CPA v8.1.2 lists one (fake-cpa's spentAccount),
 *  whose usage says the quota is back. */
const stale = (authIndex = ID, retryAt = LATER): FakeCpaAccount => ({ ...spentAccount(authIndex, retryAt), usage: { body: OPEN } });
const ready = (authIndex: string): FakeCpaAccount => ({
	authIndex,
	email: `${authIndex}@example.com`,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	quotaBlocked: false,
	requiresSignIn: false,
	usage: { body: OPEN }
});

interface Line {
	level: string;
	message: string;
	fields: Record<string, unknown>;
}
/** A reader on the fake with a clock the test moves, its log lines and how often it asked for a new read. */
function reader(fake: { url: string }, settings = { url: fake.url, keyFile: keyFile() }, extra: { resetTimeoutMs?: number } = {}) {
	const clock = { now: NOW };
	const lines: Line[] = [];
	const refreshed = { count: 0 };
	const read = createCodexQuotaReader(settings, {
		now: () => clock.now,
		log: (level, message, fields) => lines.push({ level, message, fields }),
		onReset: () => refreshed.count++,
		...extra
	});
	return { clock, lines, refreshed, read, settings };
}
async function eventually<T>(check: () => T | null | false | undefined, what: string, ms = 3_000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
/** The calls but the reset-credit list asks, which every usage read makes too (#822). */
const calls = (fake: FakeCpa) => fake.calls.filter((call) => call.url !== 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits');
const lists = (fake: FakeCpa) => fake.calls.filter((call) => call.path === '/v8/management/credentials').length;
const stateOf = (group: QuotaGroup, email: string) => (group.ok ? group.accounts.find((account) => account.email === email)?.state : null);
const gate = () => {
	let open!: () => void;
	return { done: new Promise<void>((resolve) => (open = resolve)), open };
};
/** A refused group's kept accounts, each with its CPA state unknown; null for any other group. */
const refusedKeeping = (group: QuotaGroup) =>
	!group.ok && group.reason === CPA_REASONS.rejected && group.accounts?.every((account) => account.state?.kind === 'unknown') ? group.accounts.map((account) => account.email) : null;
/** Nothing more happens: no clear is under way (none was started, or it has come back). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test('an account cooling for its quota alone whose usage, read just now, is open: cleared after the group is returned, by a new list read and then the reset with its auth_index; the tab is read again and shows it available', async () => {
	const fake = await cpa([stale(), ready('b')]);
	const { lines, refreshed, read, clock } = reader(fake);
	const group = await read();
	// The group is returned with what CPA said then; the clear comes after.
	expect(stateOf(group, `${ID}@example.com`)).toEqual({ kind: 'cooling', note: '額度用完' });
	await eventually(() => refreshed.count === 1, 'the clear');
	expect(calls(fake).map((call) => [call.path, call.authIndex ?? null])).toEqual([
		['/v8/management/credentials', null],
		['/v8/management/requests/api-call', ID],
		['/v8/management/requests/api-call', 'b'],
		['/v8/management/credentials', null],
		['/v8/management/routing/cooldown/reset', ID]
	]);
	expect(fake.calls.every((call) => call.authorization === `Bearer ${FAKE_CPA_KEY}`)).toBe(true);
	expect(lines).toEqual([{ level: 'INFO', message: 'cpa_cooldown_reset', fields: { result: 'ok', http_status: 200 } }]);
	for (const secret of [...FAKE_CPA_SECRETS, ID, `${ID}@example.com`, fake.url]) expect(JSON.stringify(lines)).not.toContain(secret);
	// The next read, 30 s on: available, and ChatGPT not asked again before 5 minutes.
	clock.now += 30_000;
	expect(stateOf(await read(), `${ID}@example.com`)).toEqual({ kind: 'ready' });
	expect(fake.usageCalls(ID)).toBe(1);
});

test('two stale accounts: each is cleared after a list read of its own, one after the other', async () => {
	const fake = await cpa([stale('x'), stale('y')]);
	const { refreshed, read, lines } = reader(fake);
	await read();
	await eventually(() => refreshed.count === 1, 'the clears');
	expect(calls(fake).map((call) => call.path.split('/').at(-1))).toEqual(['credentials', 'api-call', 'api-call', 'credentials', 'reset', 'credentials', 'reset']);
	expect(fake.resets()).toEqual(['x', 'y']);
	expect(lines.map((line) => line.fields.result)).toEqual(['ok', 'ok']);
});

test('usage that does not plainly say the quota is back: no clear, and no second list read', async () => {
	const answers: [string, FakeCpaAccount['usage']][] = [
		['limit reached', { body: withLimit((limit) => ({ ...limit, limit_reached: true })) }],
		['not allowed', { body: withLimit((limit) => ({ ...limit, allowed: false })) }],
		['allowed missing', { body: withLimit(({ allowed, ...limit }) => limit) }],
		['limit_reached missing', { body: withLimit(({ limit_reached, ...limit }) => limit) }],
		['allowed not a boolean', { body: withLimit((limit) => ({ ...limit, allowed: 'true' })) }],
		['5 hours used up', { body: usageBody('plus', { used: 100, seconds: 18_000, resetAt: NOW + HOUR }, { used: 5, seconds: 604_800, resetAt: NOW + 24 * HOUR }) }],
		['7 days used up', { body: usageBody('plus', { used: 1, seconds: 18_000, resetAt: NOW + HOUR }, { used: 100, seconds: 604_800, resetAt: NOW + 24 * HOUR }) }],
		['the one window used up', { body: usageBody('prolite', { used: 100, seconds: 604_800, resetAt: NOW + 24 * HOUR }) }],
		['5 hours below zero', { body: usageBody('plus', { used: -1, seconds: 18_000, resetAt: NOW + HOUR }, { used: 5, seconds: 604_800, resetAt: NOW + 24 * HOUR }) }],
		['7 days below zero', { body: usageBody('plus', { used: 1, seconds: 18_000, resetAt: NOW + HOUR }, { used: -0.5, seconds: 604_800, resetAt: NOW + 24 * HOUR }) }],
		['ChatGPT failed', { status: 500, body: {} }],
		['ChatGPT refused', { status: 401, body: { detail: 'raw status text SECRET' } }],
		['not JSON', { body: 'not json' }],
		['a window without its length', { body: withLimit((limit) => ({ ...limit, primary_window: { used_percent: 1, reset_at: 1 } })) }]
	];
	for (const [name, usage] of answers) {
		const fake = await cpa([{ ...stale(), usage }]);
		const { read, lines } = reader(fake);
		await read();
		await settle();
		expect([name, fake.resets(), lists(fake), lines]).toEqual([name, [], 1, []]);
	}
	// The same account with open usage is cleared: the cases above differ in the usage alone.
	const fake = await cpa([stale()]);
	await reader(fake).read();
	await eventually(() => fake.resets().length === 1, 'the control clear');
});

test('a usage answer remembered from an earlier read never counts: only one asked in this very read does', async () => {
	const fake = await cpa([ready(ID)]);
	const { read, clock } = reader(fake);
	await read();
	// Within 5 minutes the account starts cooling for its quota: its open usage is from before.
	Object.assign(fake.accounts[0], { ...stale(), usage: { body: OPEN } });
	for (const step of [1, 2, 9]) {
		clock.now = NOW + step * 30_000;
		await read();
		await settle();
	}
	expect([fake.resets(), fake.usageCalls(ID)]).toEqual([[], 1]);
	clock.now = NOW + CODEX_USAGE_INTERVAL_MS;
	await read();
	await eventually(() => fake.resets().length === 1, 'the clear once asked again');
});

test('which cooldowns may be cleared: CPA lists only quota ones, a live account-wide credential_quota, every model ending at its very end; anything else or unknown is left be', async () => {
	const base = stale();
	const end = new Date(LATER).toISOString().replace('Z', '206499Z');
	const account = { scope: 'credential', reason: 'credential_quota', retry_at: end, remaining_seconds: 100 };
	const model = (fields: object = {}) => ({ scope: 'model', model_key: 'gpt-6-luna', reason: 'quota', retry_at: end, remaining_seconds: 100, backoff_level: 0, http_status: 429, ...fields });
	const cooling = (...cooldowns: unknown[]): FakeCpaAccount => ({ ...base, cooldowns });
	const cases: [string, FakeCpaAccount, boolean][] = [
		['spent, as CPA lists it: the account, and its models with it', base, true],
		['the account alone', cooling(account), true],
		['the account and a model labelled credential_quota', cooling(account, model({ reason: 'credential_quota' })), true],
		['status listed as active', { ...base, status: 'active' }, true],
		['disabled', { ...base, disabled: true }, false],
		['disabled by its status', { ...base, status: 'disabled' }, false],
		['no disabled field', { ...base, disabled: undefined }, false],
		['a login to redo', { ...base, requiresSignIn: true }, false],
		['no login field', { ...base, requiresSignIn: undefined }, false],
		['another state', { ...base, status: 'refreshing' }, false],
		['no status', { ...base, status: null }, false],
		['a model limited for capacity', cooling(account, model({ reason: 'transient_rate_limit' })), false],
		['a model refused', cooling(account, model({ reason: 'unauthorized', http_status: 401 })), false],
		['a model for an unknown reason', cooling(account, model({ reason: 'unknown' })), false],
		['a model with no reason', cooling(account, model({ reason: undefined })), false],
		['only a model, for quota: a plain 429 too', { ...limitedAccount(ID, LATER), usage: { body: OPEN } }, false],
		['only a model, labelled credential_quota', cooling(model({ reason: 'credential_quota' })), false],
		['the account for quota, not credential_quota', cooling({ ...account, reason: 'quota' }), false],
		['the account for another reason', cooling({ ...account, reason: 'payment_required' }), false],
		['a model ending later: a limit of its own', cooling(account, model({ retry_at: new Date(LATER + MIN).toISOString() })), false],
		['a model ending earlier', cooling(account, model({ retry_at: new Date(LATER - MIN).toISOString() })), false],
		['a model at the same moment written otherwise', cooling(account, model({ retry_at: new Date(LATER).toISOString() })), false],
		['the account over', cooling({ ...account, retry_at: new Date(NOW - MIN).toISOString() }), false],
		['the account over right now', cooling({ ...account, retry_at: new Date(NOW).toISOString() }), false],
		['two account-wide cooldowns', cooling(account, account), false],
		['an account-wide cooldown naming a model', cooling({ ...account, model_key: 'gpt-6-luna' }), false],
		['a model cooldown without its model', cooling(account, model({ model_key: undefined })), false],
		['an unknown scope', cooling(account, model({ scope: 'project' })), false],
		['an end that is not a time', cooling(account, model({ retry_at: 'soon' })), false],
		['no end', cooling(account, model({ retry_at: undefined })), false],
		['a cooldown that is not one', cooling(account, 'x'), false],
		['no cooldowns', cooling(), false],
		['cooldowns not a list', { ...base, cooldowns: null }, false]
	];
	const fake = await cpa([]);
	for (const [name, row, expected] of cases) {
		fake.accounts = [structuredClone(row)];
		fake.calls.length = 0;
		await reader(fake).read();
		if (expected) await eventually(() => fake.resets().length === 1, name);
		else await settle();
		expect([name, fake.resets().length]).toEqual([name, expected ? 1 : 0]);
	}
});

test('cooldowns that changed after the usage answer, or a list that cannot be read again, are left untried', async () => {
	const changes: [string, (fake: FakeCpa) => void][] = [
		['a new 429 moved the end', (fake) => Object.assign(fake.accounts[0], spentAccount(ID, LATER + HOUR), { usage: { body: OPEN } })],
		['a model now limited for capacity', (fake) => (fake.accounts[0].cooldowns as object[]).push({ scope: 'model', model_key: 'gpt-6-sol', reason: 'transient_rate_limit', retry_at: new Date(NOW + MIN).toISOString(), remaining_seconds: 60 })],
		// The usage answer is the fake's for the account still; only the list leaves it out.
		['the account gone from the list', (fake) => (fake.list = { status: 200, body: { files: [] } })],
		['the list failing', (fake) => (fake.list = { status: 500, body: { error: 'raw status text SECRET' } })],
		// At the list read alone: the reset-credit ask after the usage answer would stop the group first.
		['CPA gone quiet', (fake) => (fake.list = { status: 403, body: { error: 'remote management disabled' } })]
	];
	for (const [name, change] of changes) {
		const fake = await cpa([stale()]);
		const { read, lines, refreshed } = reader(fake);
		const usage = gate();
		fake.apiCallGate = usage.done;
		const reading = read();
		await eventually(() => fake.usageCalls(ID) === 1, 'the usage ask');
		change(fake);
		usage.open();
		await reading;
		await eventually(() => lists(fake) === 2, `${name}: the second list read`);
		await settle();
		expect([name, fake.resets(), lines, refreshed.count]).toEqual([name, [], [], 0]);
	}
});

test('the list read before a clear is a new request: one started before the usage answer is waited out, not used', async () => {
	const fake = await cpa([stale()]);
	const { read, settings, refreshed } = reader(fake);
	const [usage, list] = [gate(), gate()];
	fake.apiCallGate = usage.done;
	const reading = read();
	await eventually(() => fake.usageCalls(ID) === 1, 'the usage ask');
	// A quota check reads the list meanwhile: begun before the usage answer, it is held.
	fake.listGate = list.done;
	const checked = codexQuotaSpent(settings, 'gpt-6-luna', () => NOW);
	await eventually(() => lists(fake) === 2, 'the check\'s list read');
	usage.open();
	await reading;
	await settle();
	expect(fake.resets()).toEqual([]);
	fake.listGate = null;
	list.open();
	expect(await checked).toBe(true);
	await eventually(() => refreshed.count === 1, 'the clear');
	expect(calls(fake).map((call) => call.path.split('/').at(-1))).toEqual(['credentials', 'api-call', 'credentials', 'credentials', 'reset']);
});

/** Board times of the polls below, each at least 5 minutes after the one before, so ChatGPT is asked
 *  every time: just short of and at each spacing and window edge. */
const POLLS = [0, 5, 55, 60, 65, 115, 120, 125, 180, 6 * 60, 12 * 60, 23 * 60 + 55, 24 * 60, 24 * 60 + 55, 25 * 60, 25 * 60 + 30].map((minutes) => minutes * MIN);
/** The clears the rules allow at those polls: the first, an hour on, an hour on again, then the
 *  third try fills the 24 hours until the first falls out of them, and the next an hour later. */
const ALLOWED = [0, HOUR, 2 * HOUR, 24 * HOUR, 25 * HOUR];

/** Polls the fake at each of POLLS, the account stale at each; the board times of the clears. */
async function triesAt(fake: FakeCpa, read: () => Promise<QuotaGroup>, clock: { now: number }, staleAgain: boolean) {
	const times: number[] = [];
	for (const at of POLLS) {
		clock.now = NOW + at;
		const before = fake.resets().length;
		await read();
		await settle();
		if (fake.resets().length > before) times.push(at);
		// A clear went through, and a new 429 made CPA cool the account again, with a later end.
		if (staleAgain) Object.assign(fake.accounts[0], spentAccount(ID, LATER + at), { usage: { body: OPEN } });
	}
	return times;
}

test(`clear -> 429 -> clear is held off: tries ${RESET_SPACING_MS / MIN} minutes apart at least, ${RESET_LIMIT} in any ${RESET_WINDOW_MS / HOUR} hours, by account`, async () => {
	const fake = await cpa([stale()]);
	const { read, clock, lines } = reader(fake);
	expect(await triesAt(fake, read, clock, true)).toEqual(ALLOWED);
	expect(lines.map((line) => line.fields.result)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
});

test('a failed clear counts as a try: CPA failing every time is asked no more often', async () => {
	const fake = await cpa([stale()]);
	fake.reset = { status: 500, body: { error: 'failed to reset quota: raw status text SECRET' } };
	const { read, clock, lines, refreshed } = reader(fake);
	expect(await triesAt(fake, read, clock, false)).toEqual(ALLOWED);
	expect(lines.length).toBe(ALLOWED.length);
	expect(lines.every((line) => line.level === 'WARNING' && line.fields.result === 'failed' && line.fields.http_status === 500)).toBe(true);
	expect(JSON.stringify(lines)).not.toContain('SECRET');
	expect(refreshed.count).toBe(0);
});

test('the tries are kept in memory alone: a restarted board starts counting afresh, three more an hour apart, then is held off the same way', async () => {
	const fake = await cpa([stale()]);
	const settings = { url: fake.url, keyFile: keyFile() };
	/** One poll at `at`; whether it cleared. A new 429 makes CPA cool the account again after it. */
	const poll = async (board: ReturnType<typeof reader>, at: number) => {
		board.clock.now = NOW + at;
		const before = fake.resets().length;
		await board.read();
		await settle();
		Object.assign(fake.accounts[0], spentAccount(ID, LATER + at), { usage: { body: OPEN } });
		return fake.resets().length > before;
	};
	const first = reader(fake, settings);
	const before: boolean[] = [];
	for (const at of [0, HOUR, 2 * HOUR, 3 * HOUR]) before.push(await poll(first, at));
	expect(before).toEqual([true, true, true, false]);
	// The board restarts at 3:05: a new reader, nothing remembered.
	const second = reader(fake, settings);
	const after: boolean[] = [];
	for (const at of [3 * HOUR + 5 * MIN, 3 * HOUR + 10 * MIN, 4 * HOUR + 5 * MIN, 5 * HOUR + 5 * MIN, 6 * HOUR + 5 * MIN]) after.push(await poll(second, at));
	expect(after).toEqual([true, false, true, true, false]);
});

test('a list read under way when a clear is refused with 401 is not used: the key is not sent again', async () => {
	const fake = await cpa([stale(), ready('b')]);
	fake.reset = { status: 401, body: { error: 'invalid management key' } };
	const held = gate();
	fake.resetGate = held.done;
	const { read, clock, lines } = reader(fake);
	await read();
	await eventually(() => fake.resets().length === 1, 'the clear sent');
	// The next poll's list leaves before the refusal and comes back after it.
	const list = gate();
	fake.listGate = list.done;
	clock.now += CODEX_USAGE_INTERVAL_MS;
	const next = read();
	await eventually(() => lists(fake) === 3, 'the next poll\'s list read');
	held.open();
	await eventually(() => lines.length === 1, 'the refusal');
	const calls = fake.calls.length;
	list.open();
	expect(refusedKeeping(await next)).toEqual([`${ID}@example.com`, 'b@example.com']);
	expect(fake.calls.length).toBe(calls);
});

test('a clear refused with 401 while a poll is asking for usage: that poll asks for no further account', async () => {
	const fake = await cpa([stale(), ready('b')]);
	fake.reset = { status: 401, body: { error: 'invalid management key' } };
	const held = gate();
	fake.resetGate = held.done;
	const { read, clock, lines } = reader(fake);
	await read();
	await eventually(() => fake.resets().length === 1, 'the clear sent');
	// The next poll has its list and is waiting on the first account's usage when the refusal comes.
	const usage = gate();
	fake.apiCallGate = usage.done;
	clock.now += CODEX_USAGE_INTERVAL_MS;
	const next = read();
	await eventually(() => fake.usageCalls(ID) === 2, 'the next poll\'s first usage ask');
	held.open();
	await eventually(() => lines.length === 1, 'the refusal');
	usage.open();
	expect(refusedKeeping(await next)).toEqual([`${ID}@example.com`, 'b@example.com']);
	expect(fake.usageCalls('b')).toBe(1);
});

test('a failed clear leaves the tab alone: 403, 404, 400, 503, a strange answer and a time-out each logged with their result alone; no new read is asked', async () => {
	const answers: [string, { status: number; body: unknown } | 'timeout', string, number?][] = [
		['remote management off', { status: 403, body: { error: 'remote management disabled' } }, 'forbidden', 403],
		['banned', { status: 403, body: { error: 'IP banned due to too many failed attempts. Try again in 29m' } }, 'forbidden', 403],
		['auth not found', { status: 404, body: { error: 'auth not found' } }, 'not_found', 404],
		['invalid body', { status: 400, body: { error: 'invalid request body' } }, 'failed', 400],
		['manager unavailable', { status: 503, body: { error: 'core auth manager unavailable' } }, 'failed', 503],
		['200 without ok', { status: 200, body: {} }, 'garbled', 200],
		['200 for another account', { status: 200, body: { status: 'ok', auth_index: 'other', models: [] } }, 'garbled', 200],
		['no answer in time', 'timeout', 'unreachable']
	];
	for (const [name, answer, result, status] of answers) {
		const fake = await cpa([stale(), ready('b')]);
		const held = gate();
		if (answer === 'timeout') fake.resetGate = held.done;
		else fake.reset = answer;
		const { read, lines, refreshed, clock } = reader(fake, undefined, { resetTimeoutMs: 100 });
		const group = await read();
		expect([name, group.ok && group.accounts.length]).toEqual([name, 2]);
		await eventually(() => lines.length === 1, `${name}: the log line`);
		expect([name, lines[0]]).toEqual([name, { level: 'WARNING', message: 'cpa_cooldown_reset', fields: { result, ...(status === undefined ? {} : { http_status: status }) } }]);
		expect([name, refreshed.count]).toEqual([name, 0]);
		for (const secret of ['SECRET', 'IP banned', 'auth not found', ID]) expect(JSON.stringify(lines)).not.toContain(secret);
		// The key is still sent: none of these refuses it.
		clock.now += 30_000;
		expect([name, (await read()).ok]).toEqual([name, true]);
		held.open();
	}
});

test('a clear refused with 401 marks the key refused for the tab and the quota checks alike: none of them sends it again', async () => {
	const fake = await cpa([stale(), ready('b')]);
	fake.reset = { status: 401, body: { error: 'invalid management key' } };
	const { read, lines, settings, clock } = reader(fake);
	const group = await read();
	// This read's group was already given in full.
	expect(group.ok && group.accounts.length).toBe(2);
	await eventually(() => lines.length === 1, 'the log line');
	expect(lines[0]).toEqual({ level: 'WARNING', message: 'cpa_cooldown_reset', fields: { result: 'refused', http_status: 401 } });
	const calls = fake.calls.length;
	clock.now += 30_000;
	expect(refusedKeeping(await read())).toEqual([`${ID}@example.com`, 'b@example.com']);
	expect(await codexQuotaSpent(settings, 'gpt-6-luna', () => NOW)).toBe(false);
	expect(fake.calls.length).toBe(calls);
});

test('a clear never holds up the tab: while one waits on CPA every read comes back at once with every account, and the account is not tried twice', async () => {
	const fake = await cpa([stale(), ready('b')]);
	const held = gate();
	fake.resetGate = held.done;
	const { read, clock, refreshed } = reader(fake);
	await read();
	await eventually(() => fake.resets().length === 1, 'the clear sent');
	for (const step of [1, 2]) {
		clock.now = NOW + step * CODEX_USAGE_INTERVAL_MS;
		const group = await read();
		expect(group.ok && group.accounts.map((account) => account.email)).toEqual([`${ID}@example.com`, 'b@example.com']);
	}
	await settle();
	expect(fake.resets().length).toBe(1);
	held.open();
	await eventually(() => refreshed.count === 1, 'the clear back');
});

test('an account logged in again while the same read waits on another is not cleared on its old usage (#1109)', async () => {
	const fake = await startFakeCpa([stale(), ready('b')]);
	try {
		const { read } = reader(fake);
		let open!: () => void;
		const gate = new Promise<void>((resolve) => (open = resolve));
		// Holds what is asked for b alone.
		Object.defineProperty(fake, 'apiCallGate', { get: () => (fake.calls.at(-1)?.authIndex === 'b' ? gate : null) });
		const reading = read();
		await until(() => fake.usageCalls('b') > 0, 2_000, 'b asked');
		read.reread(ID);
		open();
		await reading;
		await Bun.sleep(50);
		expect(fake.resets()).toEqual([]);
	} finally {
		await fake.close();
	}
});
