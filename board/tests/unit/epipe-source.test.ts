// tests/epipe-source.ts, preloaded for every board test run, names where a stream that ends in an
// unhandled EPIPE was made, and leaves the error unhandled (#808).
import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

test('an unhandled EPIPE says which spawn made the pipe, and still fails as before', async () => {
	const tests = join(import.meta.dir, '..');
	// Its own group: the fixture dies of the error before it can end its child, which goes with the group.
	const run = spawn(process.execPath, ['--preload', join(tests, 'epipe-source.ts'), join(tests, 'fixtures/epipe-stdin.ts')], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
	let stderr = '';
	run.stderr!.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
	let status: number | null;
	try {
		status = await new Promise<number | null>((resolve, reject) => {
			run.on('error', reject);
			run.on('close', resolve);
			setTimeout(() => reject(new Error(`the fixture did not end in 20 s; stderr:\n${stderr}`)), 20_000);
		});
	} finally {
		try {
			process.kill(-run.pid!, 'SIGKILL');
		} catch {
			// The group is already gone, or never started.
		}
	}
	expect(stderr).toContain('EPIPE source (#808)');
	expect(stderr).toContain('the stdin of ["sh","-c","exec 0<&-; sleep 2"], spawned from');
	expect(stderr).toContain('fixtures/epipe-stdin.ts:6:');
	// Not caught: the process dies of the error, which is shown after the source.
	expect(status).not.toBe(0);
	expect(stderr.search(/error: (write EPIPE|EPIPE: broken pipe)/)).toBeGreaterThan(stderr.indexOf('EPIPE source (#808)'));
}, 30_000);
