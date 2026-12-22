// How often a busy host makes the board read everything again: each full read runs the helper's
// `board list` once, so its calls count them. Controllers write their ledgers, renew when their pane
// was seen and come and go in Herdr's list all the time; what the user waits for still shows at once.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep, startFixture, until, type Fixture } from '../harness.ts';

let fixture: Fixture;
let cookie: string;

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_STATUS_POLL_SECONDS: '0.3' } });
	cookie = await fixture.login();
});
afterAll(() => fixture.cleanup());

const reads = () => fixture.helperArgs('list').length;
/** Until no full read has begun for a while. */
async function quiet() {
	for (let last = -1; last !== reads(); await sleep(1_500)) last = reads();
}
async function every(ms: number, forMs: number, change: (index: number) => void) {
	for (let index = 0; index * ms < forMs; index++) (change(index), await sleep(ms));
}

const herdr = (agents: { session: string | null; pane: string }[]) =>
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({
		workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha', focused: false }],
		tabs: agents.map(({ pane }, index) => ({ tab_id: `t-${pane}`, workspace_id: 'wA', label: pane, number: index + 1, pane_count: 1 })),
		agents: agents.map(({ session, pane }) => ({
			agent: 'claude', agent_status: 'idle', cwd: '/projects/x', pane_id: pane, tab_id: `t-${pane}`, workspace_id: 'wA', terminal_title_stripped: 'Claude Code',
			...(session ? { agent_session: { kind: 'id', value: session } } : {})
		}))
	}));

test('steady ledger writes cause one read at once and then at most one every 10 seconds; a report in between shows at once', async () => {
	const luna = fixture.bound('alpha', 'luna');
	const ledger = join(luna.workspace, '.lat/ledgers/luna.json');
	mkdirSync(join(luna.workspace, '.lat/ledgers'), { recursive: true });
	writeFileSync(ledger, '{}\n');
	fixture.setHelper({ output: { controllers: [luna] }, ledgers: { [luna.session_id]: { status: 'ok', ledger_path: ledger, ledger: { items: [], tickets: [] } } } });
	await fixture.refresh(cookie);
	const page = fixture.watch(cookie);
	await quiet();
	await sleep(10_000);

	const before = reads();
	writeFileSync(ledger, '{"n": 0}\n');
	await until(() => reads() === before + 1, 2_000, 'the first write read at once');
	await every(250, 7_000, (index) => writeFileSync(ledger, `{"n": ${index + 1}}\n`));
	expect(reads()).toBe(before + 1);

	fixture.report(luna.session_id, { hcom_name: 'luna', workspace: luna.workspace, tag: 'DONE', summary: '做完了' });
	await until(() => page.latest()?.inbox.some((item) => item.kind === 'report' && item.tag === 'DONE'), 3_000, 'the report');
	expect(reads()).toBe(before + 2);
	// The next write waits from that read on, and is not lost.
	writeFileSync(ledger, '{"last": true}\n');
	await sleep(5_000);
	expect(reads()).toBe(before + 2);
	await until(() => reads() === before + 3, 8_000, 'the gathered write');
	page.close();
}, 60_000);

test('renewing when a pane was seen causes no read, another binding does', async () => {
	await quiet();
	const path = join(fixture.dir, 'herdr-config/bindings.json');
	const write = (seen: number, pane = 'w1:p1') => writeFileSync(path, JSON.stringify({ version: 1, bindings: { 's-luna': { herdr_pane: pane, pane_confirmed_at: new Date(seen * 1_000).toISOString() } } }));
	write(0);
	await quiet();
	expect(existsSync(path) && readFileSync(path, 'utf8')).toContain('w1:p1');
	const before = reads();
	await every(200, 3_000, (index) => write(index + 1));
	await sleep(1_000);
	expect(reads()).toBe(before);
	write(99, 'w1:p2');
	await until(() => reads() === before + 1, 2_000, 'the moved pane');
}, 30_000);

test('one departure from Herdr causes one read; a session ID gone for a moment none; one that flaps not one each time', async () => {
	const [one, two] = [{ session: 's-one', pane: 'wA:p1' }, { session: 's-two', pane: 'wA:p2' }];
	herdr([one, two]);
	fixture.setHcom({ agents: [] });
	await fixture.refresh(cookie);
	const page = fixture.watch(cookie);
	const listed = () => page.latest()?.agents.flatMap((agent) => agent.id ?? []) ?? [];
	await until(() => listed().includes('s-two'), 5_000, 'both agents');
	await quiet();

	const before = reads();
	await every(1_000, 4_000, (index) => herdr([one, index % 2 ? two : { ...two, session: null }]));
	expect(reads()).toBe(before);

	herdr([one]);
	await until(() => reads() === before + 1, 3_000, 'the departure');
	await sleep(3_000);
	expect(reads()).toBe(before + 1);

	await every(1_000, 6_000, (index) => herdr(index % 2 ? [one] : [one, two]));
	expect(reads()).toBeLessThanOrEqual(before + 2);
	page.close();
}, 40_000);
