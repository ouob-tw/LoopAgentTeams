// tests/epipe-source.ts, preloaded for every board test run, names where a stream that ends in an
// unhandled EPIPE was made, and leaves the error unhandled (#808).
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

test('an unhandled EPIPE says which spawn made the pipe, and still fails as before', () => {
	const tests = join(import.meta.dir, '..');
	const run = spawnSync(process.execPath, ['--preload', join(tests, 'epipe-source.ts'), join(tests, 'fixtures/epipe-stdin.ts')], { encoding: 'utf8', timeout: 20_000 });
	expect(run.stderr).toContain('EPIPE source (#808)');
	expect(run.stderr).toContain('the stdin of ["sh","-c","exec 0<&-; sleep 5"], spawned from');
	expect(run.stderr).toContain('fixtures/epipe-stdin.ts:5:');
	// Not caught: the process dies of the error, which is shown after the source.
	expect(run.status).not.toBe(0);
	expect(run.stderr.search(/error: (write EPIPE|EPIPE: broken pipe)/)).toBeGreaterThan(run.stderr.indexOf('EPIPE source (#808)'));
});
