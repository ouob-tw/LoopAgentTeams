import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import type { Agent } from '../../src/lib/board/types.ts';
import { createAgyQuotaRecovery } from '../../src/lib/server/agy-quota-recovery.ts';
import type { Board } from '../../src/lib/server/board.ts';
import { startTicks } from '../../src/lib/server/client-exit.ts';
import { quotaScreen } from '../fixtures/agy-quota-screen.ts';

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
		now: NOW, screen: MENU, reset: NOW + 120_000, available: false, empty: true, running: holder,
		reads: 0, escCloses: true, beforeEsc: () => {}, beforeSend: () => {}
	};
	const events: string[] = [];
	const board = {
		config: { pausedDir, agyCommand: ['unused'], now: () => state.now },
		current: async () => ({ agents: [agent] }),
		sources: async () => ({ herdrError: null })
	} as unknown as Board;
	const start = () => createAgyQuotaRecovery(board, {
		screen: async () => ({ text: state.screen }),
		usage: async () => {
			state.reads++;
			return () => state.reset || state.available ? { reset: state.reset || null, available: state.available } : null;
		},
		find: async () => state.running,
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
		agent, pausedDir, state, events,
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

test('the local dialog time may label a notice but never authorizes Esc', async () => {
	const f = fixture();
	f.state.reset = 0;
	await f.tick();
	expect(f.events).toEqual(['test-agy agy 額度已用完。依視窗提示，預計 2027-01-02 20:20 恢復（台灣時間）。']);
	f.state.available = true;
	await f.tick(2 * 86_400_000);
	expect(f.state.reads).toBe(2);
	expect(f.keys()).toEqual([]);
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
