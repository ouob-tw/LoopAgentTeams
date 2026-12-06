// The test tools' own checks: fixtures and Chrome take ports the system picks, and a Chrome a
// failed test started does not outlive it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { CHROME, launchChrome } from '../browser.ts';
import { sleep, startFixture, type Fixture } from '../harness.ts';

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** What a test acquired, released in the reverse order whatever happens after. */
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!().catch(() => {});
});
async function fixtureOf(): Promise<Fixture> {
	const fixture = await startFixture();
	cleanups.push(() => fixture.cleanup());
	return fixture;
}

test('two fixtures started together get different ports and both answer', async () => {
	const results = await Promise.allSettled([fixtureOf(), fixtureOf()]);
	const [a, b] = results.map((result) => (result.status === 'fulfilled' ? result.value : Promise.reject(result.reason)));
	const [first, second] = await Promise.all([a, b]);
	expect(new URL(first.url).port).not.toBe(new URL(second.url).port);
	for (const fixture of [first, second]) expect((await fetch(`${fixture.url}/login`)).status).toBe(200);
}, 60_000);

test('a fixture and a Chrome start while ports 7110–7201 are taken', async () => {
	const held: Server[] = [];
	cleanups.push(() => closeAll(held));
	for (let port = 7110; port <= 7201; port++) {
		const server = createServer((socket) => {
			// Another test's client on this shared host may connect to a port it thinks is its own.
			sockets.add(socket);
			socket.once('close', () => sockets.delete(socket));
			socket.on('error', () => {});
		});
		// A port somebody else already holds stays theirs.
		const bound = await new Promise<boolean>((resolve) => {
			server.once('error', () => resolve(false));
			server.listen(port, '127.0.0.1', () => resolve(true));
		});
		if (bound) held.push(server);
	}
	const fixture = await fixtureOf();
	expect(Number(new URL(fixture.url).port)).toBeGreaterThan(0);
	expect((await fetch(`${fixture.url}/login`)).status).toBe(200);
	if (CHROME) {
		const browser = await launchChrome();
		cleanups.push(() => browser.close());
		expect(await browser.tab.eval('1 + 1')).toBe(2);
	}
}, 60_000);

/** Connections strangers made to a held port: `close` waits for them, so they are dropped. */
const sockets = new Set<Socket>();
const closeAll = (servers: Server[]) => {
	// Closing first stops new connections at once; then the ones made are dropped.
	const closed = Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
	for (const socket of sockets) socket.destroy();
	return closed;
};

test.skipIf(!CHROME)('a browser test whose beforeAll fails leaves no Chrome behind', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-leak-'));
	const pidFile = join(dir, 'chrome.pid');
	try {
		const run = spawnSync(process.execPath, ['test', join(import.meta.dir, 'chrome-leak-case.ts')], {
			env: { ...process.env, LEAK_PID_FILE: pidFile },
			encoding: 'utf8'
		});
		expect(run.status).not.toBe(0);
		expect(existsSync(pidFile)).toBe(true);
		const pid = Number(readFileSync(pidFile, 'utf8'));
		// The kill has been sent by the time the run ends; the process table follows.
		const deadline = Date.now() + 5000;
		while (alive(pid) && Date.now() < deadline) await sleep(50);
		expect(alive(pid)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

test.skipIf(!CHROME)("a page's script that does not load is in the tab's errors with its URL and why; a failed API call is not", async () => {
	// A server that ends every connection at once, for a module whose load is cut off.
	const dropping = createServer((socket) => socket.destroy());
	await new Promise<void>((resolve) => dropping.listen(0, '127.0.0.1', resolve));
	cleanups.push(async () => dropping.close());
	const dropped = `http://127.0.0.1:${(dropping.address() as { port: number }).port}/dropped.js`;
	// A module the server does not have, the cut-off one, and an API call that is refused.
	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === '/') {
				return new Response(`<script type="module">import('/gone.js').catch(() => {}); import('${dropped}').catch(() => {}); fetch('/api/refused').then((response) => (window.refused = response.status));</script>`, { headers: { 'content-type': 'text/html' } });
			}
			return new Response('', { status: pathname === '/api/refused' ? 409 : 404 });
		}
	});
	cleanups.push(async () => server.stop(true));
	const browser = await launchChrome();
	cleanups.push(() => browser.close());
	const base = `http://127.0.0.1:${server.port}`;
	await browser.tab.navigate(`${base}/`);
	const failed = () => browser.tab.errors.filter((error) => error.startsWith('failed to load'));
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline && failed().length < 2) await sleep(50);
	expect(failed()).toContain(`failed to load ${base}/gone.js: HTTP 404`);
	expect(failed().find((error) => error.startsWith(`failed to load ${dropped}: net::`))).toBeDefined();
	// Looked at once the page has its refusal.
	await browser.tab.until('window.refused === 409', 'the refused API call');
	expect(browser.tab.errors.join('\n')).not.toContain('/api/refused');
}, 60_000);
