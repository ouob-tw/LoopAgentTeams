// Run by board-lifetime.test.ts, not by `bun test` itself: a test process that starts a board and
// prints one line of JSON, `{ server, acceptor, dir }`, once both of its processes run. It holds them
// until its stdin ends, then cleans up and exits.
import { readFileSync } from 'node:fs';
import { logged, startFixture, until } from '../harness.ts';

const fixture = await startFixture({ password: null, totp: null });
const acceptor = await until(() => logged(fixture.serverOutput(), 'proposal_acceptor_ready')[0]?.pid as number | undefined, 60_000, 'the acceptor');
// The server is what started the acceptor.
const server = Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${acceptor}/status`, 'utf8'))![1]);
console.log(JSON.stringify({ server, acceptor, dir: fixture.dir }));
process.stdin.resume();
process.stdin.on('end', async () => {
	await fixture.cleanup();
	process.exit(0);
});
