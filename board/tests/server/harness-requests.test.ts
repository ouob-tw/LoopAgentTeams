// How the harness sends requests to a test board (ouob-tw/LoopAgentTeams-work#791): each on its own
// connection and never sent again. A small Node server (tests/stand-in-board.mjs) takes the board's
// place, so each failure can be set up exactly and the requests that reached it counted.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { sleep, startFixture, until, type Fixture } from '../harness.ts';
import { httpsProxy } from '../https-proxy.ts';

interface Entry {
	event: 'open' | 'close' | 'request' | 'gone' | 'holding' | 'held';
	method?: string;
	url?: string;
	connection?: number;
	arrivedInTime?: boolean;
}

let fixture: Fixture;
let proxy: ReturnType<typeof httpsProxy> | undefined;
beforeEach(async () => {
	fixture = await startFixture({ runtime: join(import.meta.dir, '../stand-in-board.mjs'), password: null, totp: null });
});
afterEach(async () => {
	proxy?.close();
	proxy = undefined;
	await fixture.cleanup();
});

const entries = (): Entry[] =>
	fixture
		.serverOutput()
		.split('\n')
		.filter((line) => line.startsWith('{') && line.endsWith('}'))
		.map((line) => JSON.parse(line));
const seen = (event: Entry['event'], url?: string) => entries().filter((entry) => entry.event === event && (url === undefined || entry.url === url));
/** The status of a request that was answered, or the error code of one that failed. */
const outcome = (sent: Promise<Response>) =>
	sent.then(
		async (response) => (await response.text(), response.status),
		(error: Error & { code?: string | number }) => error.code ?? error.name
	);

/** The two ways the test tools reach a board: the harness's own fetch, and the page tests' HTTPS proxy. */
const SENDERS = [['fixture.fetch'], ['the HTTPS proxy']] as const;
type Send = (path: string, init?: RequestInit) => Promise<Response>;
function sender(name: (typeof SENDERS)[number][0]): Send {
	if (name === 'fixture.fetch') return (path, init) => fixture.fetch(path, init);
	proxy = httpsProxy(() => fixture.url);
	const origin = `https://127.0.0.1:${new URL(proxy.origin).port}`;
	// On a fresh connection, so what is counted is what the proxy sends on, not this leg.
	return (path, init) => fetch(origin + path, { ...init, keepalive: false, tls: { rejectUnauthorized: false } });
}

test.each(SENDERS)('%s: a request sent as the server closes the idle connection is handled once', async (name) => {
	const send = sender(name);
	await (await send('/hold', { method: 'POST' })).text();
	await until(() => seen('holding').length, 5_000, 'the server to stop reading');
	const result = await outcome(send('/echo', { method: 'POST' }));
	await until(() => seen('held').length, 5_000, 'the server to go on');
	// The server's lines come over a pipe, so the answer may be here before the request's line; one
	// sent twice would have come before this request too (#1019).
	await outcome(send('/after-echo'));
	await until(() => seen('request', '/after-echo').length, 5_000, 'the last request to be logged');
	expect({ result, handled: seen('request', '/echo').length, arrivedInTime: seen('held')[0].arrivedInTime }).toEqual({ result: 200, handled: 1, arrivedInTime: true });
});

test('a GET and a POST through the HTTPS proxy each reach the server once, on their own connections', async () => {
	const send = sender('the HTTPS proxy');
	for (const method of ['GET', 'POST']) expect(await outcome(send('/echo', { method }))).toBe(200);
	// The server's lines come over a pipe, after the answers; a request sent twice would be logged before this one (#1019).
	await outcome(send('/after-echo'));
	await until(() => seen('request', '/after-echo').length, 5_000, 'the last request to be logged');
	const sent = seen('request', '/echo');
	expect(sent.map((entry) => entry.method)).toEqual(['GET', 'POST']);
	expect(sent[0].connection).not.toBe(sent[1].connection);
});

// Through the proxy this cannot be checked here: Bun's test runner fails the test as soon as the
// proxy's own request fails.
test('a GET or POST the server handled before the connection broke fails and is not sent again', async () => {
	for (const method of ['GET', 'POST']) {
		// Answered first: Bun sends a GET again only when the connection it broke on was a kept one.
		expect(await outcome(fixture.fetch('/echo'))).toBe(200);
		const before = seen('request', '/reset').length;
		const result = await outcome(fixture.fetch('/reset', { method }));
		// Anything sent again would have come before this one.
		await outcome(fixture.fetch(`/after-${method}`));
		await until(() => seen('request', `/after-${method}`).length, 5_000, 'the last request to be logged');
		expect({ method, result, handled: seen('request', '/reset').length - before }).toEqual({ method, result: 'ECONNRESET', handled: 1 });
	}
});

test('a request fails when the server ends during it or is not there, and a restarted server gets neither', async () => {
	for (const method of ['GET', 'POST']) {
		const before = seen('request', '/wait').length;
		const cut = outcome(fixture.fetch('/wait', { method }));
		await until(() => seen('request', '/wait').length > before, 5_000, 'the request to reach the server');
		await fixture.stop();
		expect(await cut).toBe('ECONNRESET');
		expect(await outcome(fixture.fetch('/echo', { method }))).toBe('ECONNREFUSED');
		await fixture.start();
		await outcome(fixture.fetch(`/after-${method}`));
		await until(() => seen('request', `/after-${method}`).length, 5_000, 'the last request to be logged');
		expect(seen('request', '/wait').length - before).toBe(1);
		expect(seen('request', '/echo')).toEqual([]);
	}
});

test.each(SENDERS)('%s: an event stream brings its data, and cancelling it leaves no connection open', async (name) => {
	const response = await sender(name)('/events');
	const reader = response.body!.getReader();
	let text = '';
	while (text.split('data: tick\n\n').length < 4) text += new TextDecoder().decode((await reader.read()).value);
	await reader.cancel();
	await until(() => seen('request', '/events').length === 1 && seen('open').length === seen('close').length, 5_000, 'every connection to close');
});

test('a large body and a streamed one each arrive whole, once', async () => {
	const body = new Uint8Array(8 * 1024 * 1024).map((_, index) => (index * 31 + (index >> 8)) & 255);
	const expected = { bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') };
	const pieces = [0, 1, 70_000, 3_000_000, body.length];
	const streamed = new ReadableStream<Uint8Array>({
		async start(controller) {
			for (let piece = 1; piece < pieces.length; piece++) {
				controller.enqueue(body.slice(pieces[piece - 1], pieces[piece]));
				await sleep(5);
			}
			controller.close();
		}
	});
	expect(await (await fixture.fetch('/echo', { method: 'POST', body })).json()).toMatchObject(expected);
	expect(await (await fixture.fetch('/echo', { method: 'POST', body: streamed, duplex: 'half' } as RequestInit)).json()).toMatchObject(expected);
	expect(seen('request', '/echo')).toHaveLength(2);
});

test('requests sent together each keep their own cookie, header and body', async () => {
	const answers = await Promise.all(
		[1, 2, 3, 4].map(async (n) => (await fixture.fetch('/together', { method: 'PUT', cookie: `device=${n}`, headers: { 'x-test': `h${n}` }, body: 'x'.repeat(n) })).json())
	);
	expect(answers).toMatchObject([1, 2, 3, 4].map((n) => ({ method: 'PUT', cookie: `device=${n}`, header: `h${n}`, bytes: n })));
	expect(new Set(seen('request', '/together').map((entry) => entry.connection)).size).toBe(4);
});

test('a redirect is returned unless the caller follows it, and an abort ends the request', async () => {
	const redirected = await fixture.fetch('/redirect');
	expect([redirected.status, redirected.headers.get('location')]).toEqual([302, '/echo']);
	expect(await outcome(fixture.fetch('/redirect', { redirect: 'follow' }))).toBe(200);
	const stop = new AbortController();
	const aborted = fixture.fetch('/wait', { signal: stop.signal }).catch((error: Error) => error.name);
	await until(() => seen('request', '/wait').length, 5_000, 'the request to reach the server');
	stop.abort();
	expect(await aborted).toBe('AbortError');
	await until(() => seen('gone', '/wait').length, 5_000, 'the server to see the request end');
	expect(seen('request', '/wait')).toHaveLength(1);
});

test('no caller option, and not the start-up wait, leaves a connection for a later request', async () => {
	// A plain fetch takes a kept connection when there is one.
	await (await fetch(`${fixture.url}/echo`)).text();
	const login = seen('request', '/login')[0];
	expect(seen('request', '/echo')[0].connection).not.toBe(login.connection);
	for (let n = 0; n < 2; n++) await (await fixture.fetch('/kept', { keepalive: true, headers: { connection: 'keep-alive' } })).text();
	const [first, second] = seen('request', '/kept');
	expect(first.connection).not.toBe(second.connection);
});
