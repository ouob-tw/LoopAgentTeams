// Run by tests/unit/epipe-source.test.ts with tests/epipe-source.ts preloaded, in a process group the
// test removes afterwards: writes to the stdin of a child that has closed it, with no error listener,
// so the write ends in an unhandled EPIPE and this process dies of it.
import { spawn } from 'node:child_process';

const child = spawn('sh', ['-c', 'exec 0<&-; sleep 2'], { stdio: ['pipe', 'ignore', 'ignore'] });
setTimeout(() => {
	for (let i = 0; i < 5; i++) child.stdin!.write('x'.repeat(200_000));
}, 300);
setTimeout(() => {
	child.kill('SIGKILL');
	process.exit(0);
}, 2_000);
