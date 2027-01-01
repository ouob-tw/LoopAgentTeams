import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import type { Agent } from '../../src/lib/board/types.ts';
import { createAgyQuotaRecovery } from '../../src/lib/server/agy-quota-recovery.ts';
import type { Board } from '../../src/lib/server/board.ts';
import { startTicks } from '../../src/lib/server/client-exit.ts';
import { agyAfterEsc, observedAgyQuota, quotaScreen } from '../fixtures/agy-quota-screen.ts';

const NOW = Date.parse('2027-01-01T11:00:00Z');
const MENU = quotaScreen;
const rule = '─'.repeat(60);
const INPUT = [rule, '> ', rule, 'Gemini Neon H · ~/work · 5h 57%'].join('\n');
const holder = { pid: process.pid, ticks: startTicks(process.pid).ticks, pane: 'pane', name: null, workspace: 'work' };
const directories: string[] = [];
afterEach(() => {
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const pausedDir = mkdtempSync(join(tmpdir(), 'lat-agy-recovery-'));
	directories.push(pausedDir);
	const agent = {
		id: 'session', client: 'agy', name: 'test-agy', hcom: 'unlinked', hcomName: null,
		inHerdr: true, switch: null, controller: false, herdr: { pane: holder.pane }
	} as unknown as Agent;
	const state = {
		now: NOW, screen: MENU, reset: NOW + 120_000, available: false, empty: true, running: holder as typeof holder | { unsure: string },
		finds: 0, provider: undefined as typeof observedAgyQuota.limited | null | undefined, reads: 0, escCloses: true, beforeEsc: () => {}, beforeSend: () => {}
	};
	const events: string[] = [];
	const agents = [agent];
	const board = {
		config: { pausedDir, agyCommand: ['unused'], now: () => state.now },
		current: async () => ({ agents }),
		sources: async () => ({ herdrError: null })
	} as unknown as Board;
	const start = () => createAgyQuotaRecovery(board, {
		screen: async () => ({ text: state.screen }),
		usage: async () => {
			state.reads++;
			const buckets = state.provider;
			if (buckets === null) return () => null;
			return () => buckets ? buckets.map((bucket) => ({
				window: bucket.window as 'weekly' | '5h',
				remaining: bucket.remaining_fraction, resetsAt: Date.parse(bucket.reset_time)
			})) : state.reset || state.available ? [
				{ window: '5h', remaining: state.available ? 1 : 0, resetsAt: state.reset || null },
				{ window: 'weekly', remaining: 1, resetsAt: null }
			] : null;
		},
		find: async () => { state.finds++; return state.running; },
		empty: async () => state.empty,
		status: async () => 'idle',
		activity: async () => [],
		interrupt: async (_id, check) => {
			state.beforeEsc();
			if (await check(agent) === null) {
				events.push('Esc');
				if (state.escCloses) state.screen = INPUT;
			}
			return {} as Awaited<ReturnType<typeof import('../../src/lib/server/agent-control.ts').interruptAgent>>;
		},
		send: async (_id, check) => {
			state.beforeSend();
			if (await check(agent) === null) events.push('Continue');
			return {} as Awaited<ReturnType<typeof import('../../src/lib/server/agent-control.ts').relayToAgent>>;
		},
		notice: async (target, body) => { events.push(target.name + ' ' + body); }
	});
	let tick = start();
	return {
		agent, agents, pausedDir, state, events,
		restart() { tick = start(); },
		async tick(ms = 0) { state.now += ms; await tick(); },
		keys: () => events.filter((event) => event === 'Esc' || event === 'Continue')
	};
}

test('non-LAT agy waits through restart, retries unavailable quota, then sends one Esc and one Continue', async () => {
	const f = fixture();
	await f.tick();
	expect(f.events).toEqual(['test-agy agy 額度已用完。預計恢復時間為 2027-01-01 19:02（台灣時間）。']);
	f.restart();
	await f.tick(119_999);
	expect(f.state.reads).toBe(1);
	expect(f.keys()).toEqual([]);
	f.state.reset = 0;
	await f.tick(1);
	expect(f.state.reads).toBe(2);
	expect(f.keys()).toEqual([]);
	f.state.available = true;
	await f.tick(59_999);
	expect(f.keys()).toEqual([]);
	await f.tick(1);
	expect(f.keys()).toEqual(['Esc']);
	await f.tick(10_000);
	await f.tick(59_999);
	expect(f.keys()).toEqual(['Esc']);
	await f.tick(1);
	expect(f.keys()).toEqual(['Esc', 'Continue']);
	f.restart();
	await f.tick(60_000);
	expect(f.events).toHaveLength(3);
	f.state.screen = MENU;
	f.state.available = false;
	f.state.reset = f.state.now + 3_600_000;
	await f.tick();
	expect(f.events).toHaveLength(4);
	expect(f.keys()).toEqual(['Esc', 'Continue']);
});

test('the recorded weekly limit recovers hours before its announced reset, across a failed read', async () => {
	const f = fixture();
	f.state.now = Date.parse('2026-12-31T12:29:00Z');
	f.state.provider = observedAgyQuota.limited;
	await f.tick();
	expect(f.events).toEqual(['test-agy agy 額度已用完。預計恢復時間為 2027-01-01 20:20（台灣時間）。']);
	await f.tick(180_000);
	expect(f.state.reads).toBe(2);
	expect(f.keys()).toEqual([]);
	f.state.provider = null;
	await f.tick(180_000);
	expect(f.state.reads).toBe(3);
	expect(f.keys()).toEqual([]);
	f.restart();
	f.state.provider = observedAgyQuota.refilled;
	await f.tick(Date.parse('2026-12-31T17:18:00Z') - f.state.now);
	expect(f.keys()).toEqual(['Esc']);
	expect(f.events).toHaveLength(2);
});

test('two blocked agents share one quota read at each due tick', async () => {
	const f = fixture();
	f.agents.push({ ...f.agent, id: 'other-session', name: 'other-agy' });
	f.state.provider = observedAgyQuota.limited;
	f.state.now = Date.parse('2026-12-31T12:29:00Z');
	await f.tick();
	expect(f.state.reads).toBe(1);
	expect(f.events).toHaveLength(2);
	await f.tick(179_999);
	expect(f.state.reads).toBe(1);
	await f.tick(1);
	expect(f.state.reads).toBe(2);
	expect(f.keys()).toEqual([]);
});

test('the local dialog time may label a notice but never authorizes Esc', async () => {
	const f = fixture();
	f.state.reset = 0;
	await f.tick();
	expect(f.events).toEqual(['test-agy agy 額度已用完。依視窗提示，預計 2027-01-02 20:20 恢復（台灣時間）。']);
	f.state.provider = observedAgyQuota.limited.map((bucket) => ({ ...bucket, remaining_fraction: 0.02 }));
	await f.tick(2 * 86_400_000);
	expect(f.state.reads).toBe(2);
	expect(f.keys()).toEqual([]);
	f.state.provider = observedAgyQuota.refilled;
	await f.tick(180_000);
	expect(f.keys()).toEqual(['Esc']);
});

test('a transient holder lookup failure stays retryable through restart with one notice', async () => {
	const f = fixture();
	f.state.running = { unsure: 'temporary HCOM list read failure' };
	await f.tick();
	expect(f.events).toHaveLength(1);
	expect(f.keys()).toEqual([]);
	f.restart();
	f.state.running = holder;
	await f.tick(10_000);
	expect(f.state.finds).toBeGreaterThan(1);
	expect(f.events).toHaveLength(1);
	f.state.available = true;
	await f.tick(110_000);
	expect(f.keys()).toEqual(['Esc']);
	expect(f.events).toHaveLength(2);
});

test('final reads prevent Esc after manual closure or a model change', async () => {
	for (const changed of [INPUT, MENU.replace('Gemini Neon H', 'Claude Sonnet H')]) {
		const f = fixture();
		await f.tick();
		f.state.available = true;
		f.state.beforeEsc = () => { f.state.screen = changed; };
		await f.tick(120_000);
		await f.tick(60_000);
		expect(f.keys()).toEqual([]);
	}
});

test('a changed dialog or an Esc that fails to close it only produces a notice', async () => {
	const unknown = fixture();
	unknown.state.screen = MENU.replace('Switch model', 'Choose a different model');
	await unknown.tick();
	await unknown.tick(120_000);
	expect(unknown.events).toEqual(['test-agy agy 額度已用完。目前查不到恢復時間。請到終端機查看。']);
	const stuck = fixture();
	stuck.state.escCloses = false;
	await stuck.tick();
	stuck.state.available = true;
	await stuck.tick(120_000);
	stuck.restart();
	await stuck.tick(10_000);
	await stuck.tick(120_000);
	expect(stuck.keys()).toEqual(['Esc']);
	expect(stuck.events.at(-1)).toContain('按 Esc 後額度視窗仍開著');
});

test('a draft, recent terminal input, or working conversation prevents Continue', async () => {
	for (const change of ['draft', 'wake', 'dialog', 'activity']) {
		const f = fixture();
		await f.tick();
		f.state.available = true;
		await f.tick(120_000);
		await f.tick(10_000);
		if (change === 'draft') f.state.beforeSend = () => { f.state.screen = INPUT.replace('> ', '> my draft'); };
		if (change === 'dialog') f.state.beforeSend = () => { f.state.screen = MENU; };
		if (change === 'activity') f.state.screen = 'New conversation activity\n' + INPUT;
		if (change === 'wake') {
			// lat-watch retains its input receipt in the shared, existing reservation format.
			const dir = join(f.pausedDir, 'agy-input');
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, 'session-123-456-message-terminal'), JSON.stringify({
				owner: { pid: 123, ticks: 456 }, stage: 'sending', settledAt: f.state.now, unknownAt: null
			}));
		}
		await f.tick(60_000);
		expect(f.keys()).toEqual(['Esc']);
	}
});

test('a clipped footer in both the quota panel and the idle composer still permits one Continue', async () => {
	const f = fixture();
	const clipped = 'Gemini Neon H · ~/work · Ctx 34.1W ·';
	f.state.screen = MENU.replace(/Gemini Neon H.*$/, clipped);
	await f.tick();
	f.state.available = true;
	await f.tick(120_000);
	f.state.screen = INPUT.replace(/Gemini Neon H.*$/, clipped);
	await f.tick(10_000);
	await f.tick(60_000);
	expect(f.keys()).toEqual(['Esc', 'Continue']);
});

test('the recorded post-Esc command avoids Continue even with a stale idle status and an empty composer', async () => {
	const f = fixture();
	await f.tick();
	f.agent.hcom = 'linked';
	f.agent.hcomName = 'test-agy';
	f.state.escCloses = false;
	f.state.available = true;
	await f.tick(120_000);
	f.state.screen = agyAfterEsc;
	await f.tick(10_000);
	await f.tick(60_000);
	expect(f.keys()).toEqual(['Esc']);
	expect(f.events).toHaveLength(2);
});
