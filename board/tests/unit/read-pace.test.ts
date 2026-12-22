// When the board reads everything again by itself: read-pace.ts, and what counts as a change.
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent } from '../../src/lib/board/types.ts';
import { createDepartures } from '../../src/lib/server/agents.ts';
import type { HerdrAgent } from '../../src/lib/server/herdr.ts';
import { createReadPace } from '../../src/lib/server/read-pace.ts';
import { createBindingsCheck } from '../../src/lib/server/sources.ts';

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

/** A board whose reads take `tookMs`, one more queued behind the one under way, as `refresh` does. */
function board(tookMs: number) {
	const from = Date.now();
	const reads: number[] = [];
	let running = false;
	let queued = false;
	const refresh = () => {
		if (running) return void (queued = true);
		running = true;
		// The fake clock runs a timer of 0 ms after 1.
		reads.push(Math.floor((Date.now() - from) / 100) * 100);
		pace.began();
		setTimeout(() => {
			running = false;
			pace.ended();
			if (queued) ((queued = false), refresh());
		}, tookMs);
	};
	const pace = createReadPace(10_000, refresh);
	const every = (ms: number, forMs: number, change: () => void) => {
		for (let at = 0; at < forMs; at += ms) (change(), jest.advanceTimersByTime(ms));
	};
	return { reads, pace, refresh, every };
}

test('a ledger write after a quiet time is read at once, steady ones at most every 10 seconds', () => {
	const { reads, pace, every } = board(3_000);
	pace.gather();
	jest.advanceTimersByTime(1);
	expect(reads).toEqual([0]);
	every(500, 60_000, pace.gather);
	expect(reads.map((at) => at / 1_000)).toEqual([0, 10, 20, 30, 40, 50, 60].slice(0, reads.length));
	expect(reads.length).toBeGreaterThanOrEqual(6);
	for (let index = 1; index < reads.length; index++) expect(reads[index]! - reads[index - 1]!).toBeGreaterThanOrEqual(10_000);
	// The last write is read too, and then nothing more.
	jest.advanceTimersByTime(60_000);
	const { length } = reads;
	jest.advanceTimersByTime(60_000);
	expect(reads.length).toBe(length);
	pace.gather();
	jest.advanceTimersByTime(1);
	expect(reads.length).toBe(length + 1);
});

test('reads that take long leave as much time again between them', () => {
	const { reads, pace, every } = board(8_000);
	every(500, 80_000, pace.gather);
	expect(reads.slice(0, 5).map((at) => Math.round(at / 1_000))).toEqual([0, 16, 32, 48, 64]);
});

test('what the user waits for is read at once, takes the gathered changes along, and a read of the user puts nothing off', () => {
	const { reads, pace, refresh } = board(1_000);
	pace.gather();
	jest.advanceTimersByTime(2_000);
	pace.gather();
	jest.advanceTimersByTime(1_000);
	pace.prompt();
	expect(reads).toEqual([0, 3_000]);
	jest.advanceTimersByTime(30_000);
	expect(reads).toEqual([0, 3_000]);
	refresh();
	jest.advanceTimersByTime(1_500);
	pace.gather();
	jest.advanceTimersByTime(1);
	expect(reads).toHaveLength(4);
});

test('a write to the binding registry that only renews when a pane was seen is no change', () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-bindings-'));
	const path = join(dir, 'bindings.json');
	const write = (binding: object) => writeFileSync(path, JSON.stringify({ version: 1, bindings: { 's-1': { hcom_name: 'luna', herdr_pane: 'w1:p1', ...binding } } }));
	try {
		const changed = createBindingsCheck(path);
		expect(changed()).toBe(true);
		write({});
		expect(changed()).toBe(true);
		write({ pane_confirmed_at: '2026-12-22T17:00:00Z' });
		expect(changed()).toBe(false);
		write({ pane_confirmed_at: '2026-12-22T17:00:09Z' });
		expect(changed()).toBe(false);
		write({ pane_confirmed_at: '2026-12-22T17:00:20Z', herdr_pane: 'w1:p2' });
		expect(changed()).toBe(true);
		writeFileSync(path, '{"version');
		expect(changed()).toBe(true);
		expect(changed()).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('an agent leaves Herdr’s list once; one that only lost its session ID has not left; one that flaps is not news', () => {
	let now = 0;
	const departures = createDepartures(() => now);
	const agent = (id: string, pane: string) => ({ id, inHerdr: true, herdr: { pane } }) as Agent;
	const listed = (sessionId: string | null, pane: string) => ({ sessionId, pane }) as HerdrAgent;
	const [a, b] = [agent('s-a', 'p-a'), agent('s-b', 'p-b')];
	const [inA, inB] = [listed('s-a', 'p-a'), listed('s-b', 'p-b')];
	expect(departures([a, b], [inA, inB])).toBe('none');
	expect(departures([b], [listed(null, 'p-a'), inB])).toBe('none');
	now = 5_000;
	expect(departures([b], [listed(null, 'p-a'), inB])).toBe('none');
	// Its pane goes too: now it left, and once only.
	expect(departures([b], [inB])).toBe('left');
	expect(departures([b], [inB])).toBe('none');
	expect(departures([a, b], [inA, inB])).toBe('none');
	now = 20_000;
	expect(departures([b], [inB])).toBe('again');
	expect(departures([a, b], [inA, inB])).toBe('none');
	// Another one leaving with it is news.
	expect(departures([], [])).toBe('left');
	expect(departures([a], [inA])).toBe('none');
	now = 90_000;
	expect(departures([], [])).toBe('left');
	// Its pane runs another conversation now.
	expect(departures([a], [inA])).toBe('none');
	now = 200_000;
	expect(departures([agent('s-c', 'p-a')], [listed('s-c', 'p-a')])).toBe('left');
});

test('a pane that stays without a session for a few polls runs another client: its agent has left, once', () => {
	let now = 0;
	const departures = createDepartures(() => now);
	const a = { id: 's-a', inHerdr: true, herdr: { pane: 'p-a' } } as Agent;
	const with_ = [{ sessionId: 's-a', pane: 'p-a' } as HerdrAgent];
	const without = [{ sessionId: null, pane: 'p-a' } as HerdrAgent];
	const at = (time: number, agents: Agent[], herdr: HerdrAgent[]) => ((now = time), departures(agents, herdr));
	expect(at(0, [a], with_)).toBe('none');
	expect(at(2_000, [], without)).toBe('none');
	expect(at(4_000, [], without)).toBe('none');
	// Back in between, so the time starts anew.
	expect(at(6_000, [a], with_)).toBe('none');
	expect(at(8_000, [], without)).toBe('none');
	expect(at(13_900, [], without)).toBe('none');
	expect(at(14_000, [], without)).toBe('left');
	expect(at(16_000, [], without)).toBe('none');
});

test('an agent that goes while a full read works out the closed ones is read for once more', async () => {
	const run = Bun.spawn([process.execPath, join(import.meta.dir, '../departure-race.ts')], { stdout: 'pipe', stderr: 'pipe' });
	const [output, errors, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
	expect({ code, errors }).toEqual({ code: 0, errors: '' });
	expect(output).toContain('read once more');
}, 20_000);
