// The other half of the shared files' compatibility (Spec #1036, decision 24): the installed skills'
// Python readers of what a board writes skip the fields a newer one adds, and read an older one's.
import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uvPython } from '../harness.ts';

const dir = mkdtempSync(join(tmpdir(), 'lat-board-readers-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test.each([
	['an older board', {}],
	['a newer board', { addedLater: { nested: [1] } }]
])("the skills read what %s wrote", (writer, added) => {
	const root = join(dir, writer.replaceAll(' ', '-'));
	const paused = join(root, 'paused');
	const proposals = join(root, 'proposals');
	const state = join(root, 'state');
	const config = join(root, 'config');
	for (const folder of [paused, proposals, state, config]) mkdirSync(folder, { recursive: true });
	const time = new Date().toISOString();
	const write = (path: string, ...values: object[]) => writeFileSync(path, values.map((value) => JSON.stringify({ ...value, ...added }) + '\n').join(''));
	write(join(paused, 's.json'), { session_id: 's', hcom_name: 'luna', client: 'claude', pane: null, paused_at: time });
	write(join(proposals, '0123456789ab.json'), { version: 1, id: '0123456789ab' });
	write(join(proposals, '0123456789ab.result.json'), { version: 1, id: '0123456789ab', status: 'rejected', at: time });
	const version = { goal: 'g', done: ['d'], scope: {}, stop: { max_hours: 1 } };
	write(
		join(state, 'sent-log.jsonl'),
		{ kind: 'unattended-request', id: 'r1', time, controllerId: 's', op: 'create', goal: 'g', done: ['d'], scope: {}, maxHours: 1 },
		{ kind: 'launch-mode', id: 'm1', time, launchId: 'l1', hcomName: 'luna', mode: 'manual' },
		// A kind the skills do not know.
		{ kind: 'restart-mark', id: 'k1', time, sessionId: 's', op: 'restart' }
	);
	write(join(state, 'preauth-writes.jsonl'), { at: time, file: join(config, 'lat/preauth.toml'), changes: [{ section: 'push', key: 'main', value: true }] });
	const result = join(root, 'ask.result.json');
	write(result, { kind: 'answer', answers: { 'Which?': 'A' } });
	const run = spawnSync(uvPython(), ['-I', join(import.meta.dir, '../shared-data-readers.py')], {
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH ?? '',
			HOME: root,
			XDG_CONFIG_HOME: config,
			XDG_STATE_HOME: join(root, 'xdg'),
			LAT_HCOM_PAUSED_DIR: paused,
			LAT_BOARD_PROPOSALS_DIR: proposals,
			LAT_BOARD_STATE_DIR: state,
			READERS: JSON.stringify({ proposal: '0123456789ab', version, result })
		}
	});
	expect(run.stderr).toBe('');
	expect(JSON.parse(run.stdout)).toEqual({
		reaper: ['luna'],
		watcher: ['luna'],
		proposal: ['rejected', expect.stringContaining('0123456789ab')],
		log: ['unattended-request', 'launch-mode', 'restart-mark'],
		request: null,
		launch: { mode: 'manual', source: 'board-launch:l1' },
		writes: [join(config, 'lat/preauth.toml')],
		answer: { 'Which?': 'A' }
	});
});
