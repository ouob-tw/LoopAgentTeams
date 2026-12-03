// Pieces of the stale quota cooldown clear (ouob-tw/LoopAgentTeams-work#796) that need no server:
// the poller reading again when a clear went through, and loadConfig keeping a board built inside
// bun test away from a real CPA. The clear itself, against a fake CPA, is in
// tests/server/quota-reset.test.ts.
import { expect, test } from 'bun:test';
import { createQuotaPoller } from '../../src/lib/server/quota.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import type { QuotaGroup } from '../../src/lib/board/quota.ts';

const NOW = Date.parse('2026-12-01T00:00:00Z');
const MIN = 60_000;
async function eventually<T>(check: () => T | null | false | undefined, what: string, ms = 3_000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test('the poller reads again at once when asked, or right after a read under way', async () => {
	let reads = 0;
	let release!: () => void;
	const slow = () => new Promise<QuotaGroup>((resolve) => (release = () => resolve({ ok: true, accounts: [] })));
	const poller = createQuotaPoller(
		{
			claude: async () => ({ ok: true, accounts: [] }),
			codex: () => {
				reads++;
				return reads === 1 ? slow() : Promise.resolve({ ok: true, accounts: [] });
			}
		},
		{ intervalMs: 60 * MIN, now: () => NOW, onChange: () => {} }
	);
	try {
		await eventually(() => reads === 1, 'the first read');
		// Asked during the first read: one more right after it, not two side by side.
		poller.refresh();
		poller.refresh();
		expect(reads).toBe(1);
		release();
		await eventually(() => reads === 2, 'the read asked for');
		await settle();
		expect(reads).toBe(2);
		poller.refresh();
		await eventually(() => reads === 3, 'a read asked for between reads');
	} finally {
		poller.close();
	}
});

test('a board built inside bun test from the shell\'s own settings never reaches a real CPA; settings given to a test board still count', () => {
	const real = { LAT_BOARD_CPA_URL: 'http://127.0.0.1:8317', LAT_BOARD_CPA_MANAGEMENT_KEY_FILE: '/somewhere/cpa-key' };
	expect(loadConfig({ ...real, NODE_ENV: 'test' }).cpa).toEqual({ url: null, keyFile: null });
	expect(loadConfig(real).cpa).toEqual({ url: real.LAT_BOARD_CPA_URL, keyFile: real.LAT_BOARD_CPA_MANAGEMENT_KEY_FILE });
});
