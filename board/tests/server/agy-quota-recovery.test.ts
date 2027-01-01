import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { lateAgy } from '../agy-fixture.ts';
import { quotaScreen } from '../fixtures/agy-quota-screen.ts';
import { jsonLines, NODE, startFixture, until, type Fixture } from '../harness.ts';

test('the built board observes a non-LAT agy and routes only Esc after a fresh quota read', async () => {
	const quotaDir = mkdtempSync(join(tmpdir(), 'lat-agy-recovery-server-'));
	const pane = 'wA:p-quota';
	const session = randomUUID();
	let board: Fixture | undefined;
	let agy: Awaited<ReturnType<typeof lateAgy>> | undefined;
	function usage(resetAt: number, remaining: number) {
		writeFileSync(join(quotaDir, 'agy.json'), JSON.stringify({
			email: 'fixture@example.test',
			usage: { groups: [{ buckets: [
				{ id: 'gemini-5h', window: '5h', remaining_fraction: remaining, reset_time: new Date(resetAt).toISOString() },
				{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 1 }
			] }] }
		}));
	}
	try {
		board = await startFixture({
			env: { LAT_BOARD_AGY_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-agy-quota.mjs'), quotaDir]) }
		});
		const cookie = await board.login();
		const reset = Date.now() + 14_000;
		usage(reset, 0);
		agy = await lateAgy(board, { session, pane, name: 'quota-agy', args: [], says: { staysUnlinked: true } });
		const plan = join(board.dir, 'herdr.json');
		writeFileSync(plan, JSON.stringify({ ...JSON.parse(readFileSync(plan, 'utf8')), screens: { [pane]: [quotaScreen] } }));
		await board.refresh(cookie);
		const calls = () => jsonLines(join(board!.dir, 'herdr-calls.jsonl')) as string[][];
		const actions = () => calls().filter(([group, action]) => group === 'agent' && (action === 'send-keys' || action === 'prompt'));
		const notice = await until(() => calls().find(([group, action]) => group === 'notification' && action === 'show'), 15_000, 'the quota notice');
		expect(notice.join(' ')).toContain('quota-agy');
		expect(notice.join(' ')).toContain('台灣時間');
		expect(actions()).toEqual([]);
		const before = jsonLines(join(quotaDir, 'agy-calls.jsonl')).length;
		usage(reset, 1);
		await until(() => actions().length, 18_000, 'the fresh quota and Esc');
		expect(Date.now()).toBeGreaterThanOrEqual(reset);
		expect(actions()).toEqual([['agent', 'send-keys', pane, 'esc']]);
		expect(jsonLines(join(quotaDir, 'agy-calls.jsonl')).slice(before)).toContainEqual(['usage', '--json']);
	} finally {
		agy?.kill();
		await agy?.exited;
		await board?.cleanup();
		rmSync(quotaDir, { recursive: true, force: true });
	}
}, 45_000);
