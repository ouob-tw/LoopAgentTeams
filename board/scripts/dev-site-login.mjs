// The login link of a `dev` test site (#1042): `GET /dev-login?k=<key>` logs the browser in as a new
// device with every right, as often as it is opened while the site runs. Only the test site's server
// loads this (`node --import`, from demo-board.ts), and everything it can change is made-up data.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const { LAT_BOARD_DEV_SITE_KEY: key, LAT_BOARD_STATE_DIR: stateDir, LAT_BOARD_COOKIE_NAME: cookie } = process.env;

const sha256 = (/** @type {string} */ value) => createHash('sha256').update(value).digest();

/** A device as the board registers one after both login steps (`registerDevice`, devices.ts). */
function register(/** @type {string} */ state, /** @type {string} */ label) {
	const file = join(state, 'devices.json');
	const token = randomBytes(32).toString('base64url');
	const at = new Date().toISOString();
	const device = { id: randomBytes(4).toString('hex'), label: label.slice(0, 200), pairedAt: at, lastSeenAt: at, secondStep: 'totp', tokenHash: sha256(token).toString('hex') };
	writeFileSync(`${file}.dev-login`, JSON.stringify([...JSON.parse(readFileSync(file, 'utf8')), device], null, 2), { mode: 0o600 });
	renameSync(`${file}.dev-login`, file);
	return token;
}

if (key && stateDir && cookie) {
	const create = http.createServer;
	http.createServer = /** @type {typeof http.createServer} */ ((/** @type {any[]} */ ...args) => {
		const server = Reflect.apply(create, http, args);
		const emit = server.emit;
		server.emit = /** @this {http.Server} */ function (/** @type {string} */ event, /** @type {any[]} */ ...rest) {
			const [request, response] = rest;
			// Split by hand: `new URL` throws on some request targets, such as `//`, and that would end the server.
			const [path, query] = event === 'request' ? request.url.split('?') : [];
			if (path !== '/dev-login' || !timingSafeEqual(sha256(new URLSearchParams(query).get('k') ?? ''), sha256(key)))
				return Reflect.apply(emit, this, [event, ...rest]);
			// Lax, not the board's Strict: the link is opened from a chat or a terminal.
			response.writeHead(303, { location: '/', 'cache-control': 'no-store', 'set-cookie': `${cookie}=${register(stateDir, request.headers['user-agent'] ?? '')}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400` });
			response.end();
			return true;
		};
		return server;
	});
}
