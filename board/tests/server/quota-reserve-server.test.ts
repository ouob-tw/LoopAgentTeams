// A Codex account's weekly reserve on the built board, against a fake CPA
// (ouob-tw/LoopAgentTeams-work#931): a device not logged in is refused and nothing is kept; a
// malformed body is refused; a logged-in one sets a reserve, the board turns the account off in CPA
// once its weekly quota left is at or under it and shows it 保留中, the reserve and the hold survive
// a restart, and after the weekly reset the board turns it on again. Never the real CPA.
import { afterEach, expect, test } from 'bun:test';
import { FAKE_CPA_KEY, startFakeCpa, usageBody, type FakeCpa, type FakeCpaAccount } from '../fake-cpa.ts';
import { DAY, startFixture, until, type Fixture } from '../harness.ts';

let fixture: Fixture | undefined;
let cpa: FakeCpa | undefined;
afterEach(async () => {
	await fixture?.cleanup();
	fixture = undefined;
	await cpa?.close();
	cpa = undefined;
});

const START = Date.now();
const usage = (weeklyUsed: number, resetAt: number) => ({ body: usageBody('plus', { used: 20, seconds: 18_000, resetAt: START + 3_600_000 }, { used: weeklyUsed, seconds: 604_800, resetAt }) });
const account = (authIndex: string, email: string, weeklyUsed: number): FakeCpaAccount => ({
	authIndex,
	email,
	plan: 'plus',
	status: 'active',
	disabled: false,
	unavailable: false,
	usage: usage(weeklyUsed, START + 2 * DAY)
});

test('only a logged-in device sets a reserve; the board holds the account under it, across a restart, and lets it go after the weekly reset', async () => {
	cpa = await startFakeCpa([account('idx-a', 'one@example.com', 95), account('idx-b', 'two@example.com', 20)]);
	fixture = await startFixture({ env: { LAT_BOARD_QUOTA_SECONDS: '1' }, cpa: { url: cpa.url, key: FAKE_CPA_KEY }, clock: START });
	const cookie = await fixture.login();
	let watch = fixture.watch(cookie);
	const first = await until(() => watch.quotas.findLast((reading) => reading.codex.ok && reading.codex.accounts.length === 2), 10_000, 'the accounts read');
	const one = first.codex.ok ? first.codex.accounts.find((each) => each.email === 'one@example.com')! : null;
	const resetKey = one!.resetKey!;
	const find = (reading: (typeof watch.quotas)[number]) => (reading.codex.ok ? reading.codex.accounts.find((each) => each.resetKey === resetKey) : undefined);

	const post = (body: unknown, withCookie = true) =>
		fixture!.fetch('/api/quota/reserve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(withCookie ? { cookie } : {}) });
	const refused = await post({ resetKey, reserve: 10 }, false);
	expect(refused.ok).toBe(false);
	expect([401, 403, 303, 302]).toContain(refused.status);
	for (const body of [{ resetKey, reserve: -1 }, { resetKey, reserve: 101 }, { resetKey, reserve: 2.5 }, { resetKey, reserve: '10' }, { resetKey }, { resetKey: 'idx-a', reserve: 10 }, { resetKey, reserve: 10, weight: 3 }])
		expect((await post(body)).status).toBe(400);
	expect(cpa.patches()).toEqual([]);

	expect(await (await post({ resetKey, reserve: 10 })).json()).toEqual({ code: 'ok', percent: 10 });
	const held = await until(() => watch.quotas.findLast((reading) => find(reading)?.reserve?.held), 10_000, 'the account held');
	expect(find(held)?.state).toEqual({ kind: 'disabled', note: '保留額度' });
	expect(cpa.patches()).toEqual([{ kind: 'status', body: { name: 'codex-idx-a.json', auth_index: 'idx-a', disabled: true } }]);
	const lines = () => fixture!.serverOutput().split('\n').filter((line) => line.includes('cpa_account_change')).map((line) => JSON.parse(line));
	expect(lines().map((line) => [line.cause, line.action, line.result])).toEqual([['reserve', 'disable', 'ok']]);

	// Restarted: the reserve and the hold are still there.
	await fixture.stop();
	await fixture.start();
	watch = fixture.watch(cookie);
	const again = await until(() => watch.quotas.findLast((reading) => find(reading)?.reserve), 10_000, 'the reserve after a restart');
	expect(find(again)?.reserve).toEqual({ percent: 10, held: true, exception: false });

	// The weekly window resets: turned on again.
	cpa.accounts[0].usage = usage(2, START + 9 * DAY);
	fixture.setClock(START + 2 * DAY + 60_000);
	const back = await until(() => watch.quotas.findLast((reading) => find(reading)?.state?.kind === 'ready'), 15_000, 'the account back on');
	expect(find(back)?.reserve).toEqual({ percent: 10, held: false, exception: false });
	expect(cpa.patches().at(-1)).toEqual({ kind: 'status', body: { name: 'codex-idx-a.json', auth_index: 'idx-a', disabled: false } });
	expect(fixture.serverOutput()).not.toContain('one@example.com');
});
