// A running board drops the text of the LINE agent pass's requests past their 30 days on its own
// check, with no request or lookup of the pass arriving (ouob-tw/LoopAgentTeams-work#1020).
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startFixture, type Fixture } from '../harness.ts';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-04-01T00:00:00Z');
let fixture: Fixture;

beforeAll(async () => {
	fixture = await startFixture({ clock: T0 + DAY, env: { LAT_BOARD_LINE_EXPIRY_CHECK_SECONDS: '0.2' } });
});
afterAll(() => fixture.cleanup());

test('a running board removes expired request text with no LINE request', async () => {
	const file = join(fixture.dir, 'board-state/line-agent-requests.jsonl');
	const body = { controllerId: 'c', text: '放了三十一天的話', requestId: 'idle-1' };
	// Written while the board is down, as an earlier run of it left them.
	await fixture.stop();
	writeFileSync(
		file,
		[
			{ kind: 'start', id: 'idle-1', action: 'POST /api/messages', time: new Date(T0).toISOString(), hash: 'h', ownerConsent: false, request: body },
			{ kind: 'end', id: 'idle-1', time: new Date(T0 + 1000).toISOString(), status: 200, body: { ok: true, entry: { text: body.text } } }
		]
			.map((line) => JSON.stringify(line) + '\n')
			.join(''),
		{ mode: 0o600 }
	);
	await fixture.start();

	// Several checks on day 1: kept.
	await new Promise((resolve) => setTimeout(resolve, 1000));
	expect(readFileSync(file, 'utf8')).toContain('放了三十一天的話');

	fixture.setClock(T0 + 31 * DAY + 2000);
	for (const end = Date.now() + 10_000; readFileSync(file, 'utf8').includes('放了三十一天的話'); ) {
		if (Date.now() > end) throw new Error('the text was still on disk 10s after day 31');
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	expect(readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))).toEqual([
		{ kind: 'used', id: 'idle-1', action: 'POST /api/messages', time: new Date(T0).toISOString(), hash: 'h', ownerConsent: false, endedAt: new Date(T0 + 1000).toISOString(), status: 200 }
	]);
});
