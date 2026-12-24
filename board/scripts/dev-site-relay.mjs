// The only way in and out of a `dev` test site's sandbox (#1042), which has a network of its own:
// the host's port is passed to a socket file in the site's folder, and that to the board inside.
//
//   node dev-site-relay.mjs outer <address> <port> <socket> <port file>   # on the host
//   node dev-site-relay.mjs inner <socket> <port>                         # in the sandbox
import { writeFileSync } from 'node:fs';
import net from 'node:net';

const [side, ...args] = process.argv.slice(2);

/** Pass each connection on to `target`, both ways; either end going closes the other. */
const relay = (/** @type {{ path: string } | { host: string; port: number }} */ target) =>
	net.createServer({ allowHalfOpen: true }, (from) => {
		const to = net.connect({ ...target, allowHalfOpen: true });
		from.on('error', () => to.destroy());
		to.on('error', () => from.destroy());
		from.pipe(to).pipe(from);
	});

if (side === 'outer') {
	const [address, port, socket, portFile] = args;
	const server = relay({ path: socket });
	server.on('error', (/** @type {NodeJS.ErrnoException} */ error) => {
		console.error(
			error.code === 'EADDRINUSE'
				? `dev-site: port ${port} is taken by another server; close it, or set LAT_DEV_SITE_PORT to a free port`
				: `dev-site: cannot listen on ${address}:${port}: ${error.message}`
		);
		process.exit(1);
	});
	server.listen(Number(port), address, () => writeFileSync(portFile, String(/** @type {net.AddressInfo} */ (server.address()).port)));
} else {
	const [socket, port] = args;
	relay({ host: '127.0.0.1', port: Number(port) }).listen(socket);
}
