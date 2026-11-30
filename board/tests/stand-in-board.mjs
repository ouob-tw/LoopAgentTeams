#!/usr/bin/env node
// A small Node server the harness can start in the board's place (`startFixture`'s `runtime`), for
// the checks of how the harness sends its requests. Not a fake of the board: each path below is one
// thing a server can do to a request. It logs a JSON line for every connection opened or closed and
// every request that reached its handler.
import { createHash } from 'node:crypto';
import { readFileSync, stat } from 'node:fs';
import { createServer } from 'node:http';

/** @param {string} event */
const log = (event, fields = {}) => process.stdout.write(`${JSON.stringify({ event, ...fields })}\n`);
/** Each connection's number, in the order they opened.
 *  @type {Map<import('node:net').Socket, number>} */
const numbers = new Map();
/** @type {(() => void)[]} */
const together = [];

/** Whether the system holds something for this port that Node has not read: bytes on an open
 *  connection, or a connection it has not accepted. Rows of /proc/net/tcp: state 01 is open, 0A is
 *  the listening socket, and after the colon in the fifth column is the size of what waits.
 *  @param {number} port */
function unread(port) {
	const local = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
	return readFileSync('/proc/net/tcp', 'utf8')
		.split('\n')
		.map((row) => row.trim().split(/\s+/))
		.some(([, address, , state, queues]) => address?.endsWith(local) && (state === '01' || state === '0A') && parseInt(queues.split(':')[1], 16) > 0);
}

/** Keep Node busy from just after a response until the next request has arrived unread and the
 *  connection's idle limit has passed. It starts in a file callback because Node runs timers after
 *  those and before it reads sockets again: the idle close then comes before the read. */
function holdAcrossIdleLimit() {
	const idleSince = performance.now();
	// Node closes an idle connection a second after its keepAliveTimeout.
	const limitMs = server.keepAliveTimeout + 1000;
	stat('/', () => {
		log('holding');
		const pause = new Int32Array(new SharedArrayBuffer(4));
		let arrivedMs = null;
		while (performance.now() - idleSince < (arrivedMs === null ? 10_000 : limitMs + 250)) {
			if (arrivedMs === null && unread(port())) arrivedMs = performance.now() - idleSince;
			Atomics.wait(pause, 0, 0, 5);
		}
		log('held', { arrivedInTime: arrivedMs !== null && arrivedMs < limitMs });
	});
}

const port = () => /** @type {import('node:net').AddressInfo} */ (server.address()).port;
const server = createServer((request, response) => {
	const { method, url, headers, socket } = request;
	log('request', { method, url, connection: numbers.get(socket) });
	const hash = createHash('sha256');
	let bytes = 0;
	request.on('data', (chunk) => {
		hash.update(chunk);
		bytes += chunk.length;
	});
	const echo = () => response.end(JSON.stringify({ method, cookie: headers.cookie, header: headers['x-test'], bytes, sha256: hash.digest('hex') }));
	if (url === '/wait') return response.on('close', () => log('gone', { url }));
	if (url === '/redirect') return response.writeHead(302, { location: '/echo' }).end();
	if (url === '/events') {
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		const timer = setInterval(() => response.write('data: tick\n\n'), 20);
		return response.on('close', () => clearInterval(timer));
	}
	if (url === '/hold') response.on('finish', holdAcrossIdleLimit);
	request.on('end', () => {
		if (url === '/reset') return socket.resetAndDestroy();
		// None is answered before all four have arrived.
		if (url === '/together') {
			together.push(echo);
			if (together.length === 4) for (const answer of together.splice(0)) answer();
			return;
		}
		echo();
	});
});
// Shorter than the board's, only so the checks take less time.
server.keepAliveTimeout = 1000;
server.on('connection', (socket) => {
	const connection = numbers.size + 1;
	numbers.set(socket, connection);
	log('open', { connection });
	socket.on('error', () => {});
	socket.on('close', () => log('close', { connection }));
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log(`Listening on http://127.0.0.1:${port()}`));
