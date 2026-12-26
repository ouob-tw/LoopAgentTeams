// Pause records as the board writes and reads them: the format LAT's stall watcher reads too.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconnectText } from '../../src/lib/server/agent-control.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import { agyRecoveryList, clearOrdinaryPause, clearPause, linkedAgain, readPauses, settlePauses, writePause } from '../../src/lib/server/paused.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function folder(): string {
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-paused-'));
	dirs.push(dir);
	return join(dir, 'hcom-paused');
}
const record = { session_id: 's-1', hcom_name: 'lino', client: 'claude', pane: 'wA:p1', paused_at: '2026-10-23T12:00:00.000Z' };

test('a record is written whole under its session ID and read back; clearing removes it', () => {
	const dir = folder();
	writePause(dir, record);
	expect(readdirSync(dir)).toEqual(['s-1.json']);
	expect(readPauses(dir).get('s-1')).toEqual(record);
	clearPause(dir, 's-1');
	expect(readPauses(dir).size).toBe(0);
	// A folder that does not exist holds none.
	expect(readPauses(join(dir, 'missing')).size).toBe(0);
});

test('a file that cannot be read, lacks a field or is not named for its session is left out', () => {
	const dir = folder();
	writePause(dir, record);
	writeFileSync(join(dir, 's-2.json'), '{"session_id": "s-2", "hcom_name"');
	writeFileSync(join(dir, 's-3.json'), JSON.stringify({ ...record, session_id: 's-3', client: undefined }));
	writeFileSync(join(dir, 's-4.json'), JSON.stringify({ ...record, session_id: 's-5' }));
	expect([...readPauses(dir).keys()]).toEqual(['s-1']);
});

test('a 事件等待 record (#764) reads back with its reason and task; the reads\' cleanup and closing an agent leave it, while an ordinary one back on its link goes', async () => {
	const dir = folder();
	const waiting = { ...record, session_id: 's-w', reason: 'event-task' as const, task_id: 'proposal-0123456789ab' };
	writePause(dir, waiting);
	writePause(dir, record);
	expect(readPauses(dir).get('s-w')).toEqual(waiting);
	// A reason of another kind, or one without its task, is no record.
	writeFileSync(join(dir, 's-x.json'), JSON.stringify({ ...record, session_id: 's-x', reason: 'event-task' }));
	expect(readPauses(dir).has('s-x')).toBe(false);
	clearOrdinaryPause(dir, 's-w');
	expect(readPauses(dir).has('s-w')).toBe(true);
	// Both sessions back on their link, the event wait's pane gone from Herdr's list: only the ordinary one ends.
	const listed = (sessionId: string) => ({ name: sessionId, sessionId, pane: null, status: 'listening' });
	const pausesNow = await settlePauses({ pausedDir: dir } as never, { ok: true, agents: [listed('s-1'), listed('s-w')] }, { ok: true, agents: [] } as never, Date.now());
	expect([...pausesNow().keys()]).toEqual(['s-w']);
	expect(readPauses(dir).has('s-1')).toBe(false);
	expect(readPauses(dir).has('s-w')).toBe(true);
});

test('refreshing the preview view keeps a local dismissal until that pause is replaced', async () => {
	const dir = folder();
	const config = loadConfig({ LAT_HCOM_PAUSED_DIR: dir, LAT_BOARD_PREVIEW: '1' });
	const hcom = { ok: true as const, agents: [{ name: 'lino', sessionId: 's-1', pane: null, status: 'listening' }] };
	const herdr = { ok: false as const, reason: 'down' };
	writePause(dir, record);
	const pausesNow = await settlePauses(config, hcom, herdr, Date.now(), false);
	expect(readPauses(dir).get('s-1')).toEqual(record);
	expect(pausesNow().has('s-1')).toBe(false);

	const replacement = { ...record, paused_at: '2026-10-23T12:00:01.000Z' };
	writePause(dir, replacement);
	expect(pausesNow().get('s-1')).toEqual(replacement);
});

test('a session ID that would leave the folder is never a file name', () => {
	const dir = folder();
	expect(() => writePause(dir, { ...record, session_id: '../x' })).toThrow();
	clearPause(dir, '../x');
});

test('after the board doing the stop exits, only a list started after recovery can clear the record', async () => {
	const dir = folder();
	const pending = { ...record, stop_check: { pid: 2_147_483_647, ticks: 0 } };
	const config = loadConfig({ LAT_HCOM_PAUSED_DIR: dir });
	const hcom = { ok: true as const, agents: [{ name: 'lino', sessionId: 's-1', pane: null, status: 'listening' }] };
	const herdr = { ok: false as const, reason: 'down' };
	writePause(dir, pending);

	const began = Date.now();
	const recoveredView = await settlePauses(config, hcom, herdr, began, false);
	expect(recoveredView().has('s-1')).toBe(true);
	const check = readPauses(dir).get('s-1')?.stop_check;
	expect(typeof check).toBe('string');
	const recovered = Date.parse(check as string);
	expect(recovered).toBeGreaterThanOrEqual(began);
	const sameTimeView = await settlePauses(config, hcom, herdr, recovered, false);
	expect(sameTimeView().has('s-1')).toBe(true);
	const laterView = await settlePauses(config, hcom, herdr, recovered + 1, false);
	expect(laterView().has('s-1')).toBe(false);
	expect(readPauses(dir).has('s-1')).toBe(false);
});

test('only a session back on its link ends a pause: listed while starting or failed is not', () => {
	const entry = (status: string) => ({ name: 'lino', sessionId: 's-1', pane: null, status });
	expect(linkedAgain([entry('listening')], 's-1')).toBeDefined();
	expect(linkedAgain([entry('launching'), entry('inactive')], 's-1')).toBeUndefined();
	expect(linkedAgain([{ ...entry('listening'), sessionId: 's-2' }], 's-1')).toBeUndefined();
});

test('Claude runs the reconnect as a `!` line; Codex and others are asked in words', () => {
	expect(reconnectText('claude', 'lino')).toBe('!hcom start --as lino');
	expect(reconnectText('codex', 'coda')).toBe('Run this shell command exactly and do nothing else: hcom start --as coda');
	expect(reconnectText('agy', 'lino')).toBe('Run this shell command exactly and do nothing else: hcom start --as lino');
});

test('the folder is LAT_HCOM_PAUSED_DIR when absolute, else under the XDG state home', () => {
	expect(loadConfig({ LAT_HCOM_PAUSED_DIR: '/x/paused', XDG_STATE_HOME: '/s' }).pausedDir).toBe('/x/paused');
	expect(loadConfig({ LAT_HCOM_PAUSED_DIR: 'relative', XDG_STATE_HOME: '/s' }).pausedDir).toBe('/s/lat/hcom-paused');
	expect(loadConfig({ XDG_STATE_HOME: 'relative', HOME: '/h' }).pausedDir).toMatch(/\/\.local\/state\/lat\/hcom-paused$/);
});

for (const paused of [false, true]) {
	for (const process of ['alive', 'gone', 'unknown'] as const) {
		for (const attempt of ['none', 'here', 'peer'] as const) {
			for (const controller of [false, true]) {
				const row = { paused, process, attempt, controller };
				test('R7 pause recovery placement ' + JSON.stringify(row), () => {
					const place = agyRecoveryList(row);
					const when = process === 'alive' ? 0 : process === 'gone' ? 1 : 2;
					const expected: ReturnType<typeof agyRecoveryList>[] = controller
						? (paused ? ['controller', 'controller', 'controller'] : ['controller', 'closed', 'controller'])
						: paused
							? ['paused', attempt === 'none' ? 'closed' : 'paused', 'paused']
							: ['agent', 'closed', 'agent'];
					expect(place).toBe(expected[when]);
					if (process !== 'gone') expect(place).not.toBe('closed');
				});
			}
		}
	}
}
