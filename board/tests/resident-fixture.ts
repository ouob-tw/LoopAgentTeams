// A board with fake resident agents (fake-resident.mjs), registered through the host command.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, startFixture, type Fixture } from './harness.ts';

const FAKE = join(import.meta.dir, 'fake-resident.mjs');

export const status = (overrides: Record<string, unknown> = {}) => ({
	version: 1,
	activity: 'idle',
	since: '2026-11-28T01:00:00Z',
	paused: false,
	waiting: 0,
	needsYou: { drafts: [] as number[], gaveUp: 0 },
	connections: [{ name: 'LINE 連線', ok: true, since: '2026-11-28T00:00:00Z' }],
	model: 'Sonnet',
	lastDoneAt: '2026-11-28T00:57:00Z',
	recent: [] as unknown[],
	...overrides
});

export async function residentBoard(env: Record<string, string> = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'lat-resident-test-'));
	const board: Fixture = await startFixture({ env: { LAT_BOARD_SYSTEMCTL_COMMAND: JSON.stringify([NODE, FAKE, dir, 'systemctl']), ...env } });
	const write = (file: string, value: unknown) => writeFileSync(join(dir, file), typeof value === 'string' ? value : JSON.stringify(value));
	const services = () => (existsSync(join(dir, 'services.json')) ? JSON.parse(readFileSync(join(dir, 'services.json'), 'utf8')) : {});
	const service = (name: string, state: string) => write('services.json', { ...services(), [name]: state });

	/** The command words of one fake agent: an executable of its own, as a registration names one. */
	const command = (kind: string, id: string) => {
		const file = join(dir, `${kind}-${id}`);
		writeFileSync(file, `#!/bin/sh\nexec '${NODE}' '${FAKE}' '${dir}' ${kind} ${id} "$@"\n`);
		chmodSync(file, 0o755);
		return [file];
	};
	const registration = (id: string, name: string) => ({
		id,
		name,
		service: `${id}.service`,
		statusCommand: command('status', id),
		pauseCommand: command('pause', id),
		resumeCommand: command('resume', id)
	});
	const cli = (...args: string[]) => board.cli('resident', ...args);
	async function register(id: string, name: string, reported: unknown = status()) {
		write(`${id}.json`, reported);
		service(`${id}.service`, 'active');
		write(`add-${id}.json`, registration(id, name));
		const added = await cli('add', join(dir, `add-${id}.json`));
		if (added.code !== 0) throw new Error(added.stderr);
	}
	return {
		board,
		dir,
		write,
		service,
		registration,
		register,
		cli,
		calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : []),
		stateFile: (name: string) => join(board.dir, 'board-state', name),
		async stop() {
			await board.stop();
			rmSync(dir, { recursive: true, force: true });
		},
		mkdir: (path: string) => mkdirSync(path, { recursive: true })
	};
}
