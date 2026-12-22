// A test board lives no longer than the test process that started it, however that process ends,
// and a board another running test process started stays (#1019).
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { until } from '../harness.ts';
import { startTime, withOwner } from '../with-owner.ts';

const CASE = join(import.meta.dir, 'board-owner-case.ts');

/** What a test started, ended in the reverse order whatever happens after. */
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

/** A process by its PID and start time: a PID given out again is not it. */
function known(pid: number) {
	const started = startTime(pid);
	if (started === undefined) throw new Error(`process ${pid} is not running`);
	const alive = () => startTime(pid) === started;
	return { alive, kill: () => alive() && process.kill(pid, 'SIGKILL') };
}

/** A test process holding a board, and the board's two processes. */
async function owner() {
	const run = spawn(process.execPath, [CASE], { stdio: ['pipe', 'pipe', 'inherit'] });
	const exited = new Promise<void>((resolve) => run.once('exit', () => resolve()));
	const board: ReturnType<typeof known>[] = [];
	let dir = '';
	// Before any wait, so a board that never came up is cleared too: the case ends its own first.
	cleanups.push(async () => {
		run.stdin!.end();
		const late = setTimeout(() => run.kill('SIGKILL'), 20_000);
		await exited;
		clearTimeout(late);
		for (const { kill } of board) kill();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});
	run.stdin!.on('error', () => {});
	let out = '';
	run.stdout!.on('data', (chunk: Buffer) => (out += chunk));
	const line = await until(() => {
		if (run.exitCode !== null || run.signalCode !== null) throw new Error(`the case ended before its board ran: ${out}`);
		return out.split('\n').slice(0, -1).find((text) => text.startsWith('{"server"'));
	}, 90_000, 'the case’s board');
	const said = JSON.parse(line) as { server: number; acceptor: number; dir: string };
	dir = said.dir;
	for (const pid of [said.server, said.acceptor]) board.push(known(pid));
	return { run, exited, board };
}

for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
	test(`a test process ended by ${signal} takes its board server and acceptor with it within 30 s; another’s stay`, async () => {
		const other = await owner();
		const { run, exited, board } = await owner();
		run.kill(signal);
		await exited;
		await until(() => board.every(({ alive }) => !alive()), 30_000, 'the board of the ended test process to end');
		expect(other.board.map(({ alive }) => alive())).toEqual([true, true]);
	}, 240_000);
}

test('a command whose owner is gone before the signal is set does not run', () => {
	// As if this process had ended: the parent the command finds is another one.
	const [program, args] = withOwner(['echo', 'ran']);
	const orphaned = args.map((arg) => (arg === String(process.pid) ? '1' : arg));
	const run = (given: string[]) => Bun.spawnSync([program, ...given]).stdout.toString();
	expect(run(args)).toBe('ran\n');
	expect(run(orphaned)).toBe('');
});
