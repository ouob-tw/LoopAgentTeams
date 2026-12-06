// Preloaded for every board test run (bunfig.toml). A `write EPIPE` nobody listens for ends a run as
// "Unhandled error between tests" with only Node's stream frames, naming no test (#808). This says,
// on standard error just before that error goes on, where the socket or child pipe that failed was
// made: the server it was accepted by, the connect or the spawn, with the test file and stack.
// It only watches: the error is passed on unchanged, still unhandled, and still fails the run. When
// nothing fails it costs one Error stack per listen, connect and spawn, and a compare per event.
import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Server, Socket } from 'node:net';

const madeAt = new WeakMap<object, string>();
/** The frames that called in, the test file among them; this file's own and Node's left out. */
const caller = () =>
	(new Error().stack ?? '')
		.split('\n')
		.slice(1)
		.map((line) => line.trim())
		.filter((line) => line.startsWith('at ') && !line.includes('epipe-source.ts') && !line.includes('node:') && !line.includes('internal:'))
		.slice(0, 8)
		.join('\n    ');

const listen = Server.prototype.listen;
Server.prototype.listen = function (this: Server, ...args: unknown[]) {
	madeAt.set(this, `accepted by a server listening from\n    ${caller()}`);
	return (listen as (...args: unknown[]) => Server).apply(this, args);
} as typeof listen;

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
	if (!madeAt.has(this)) madeAt.set(this, `connected from\n    ${caller()}`);
	return (connect as (...args: unknown[]) => Socket).apply(this, args);
} as typeof connect;

// Node's internal start of a child, which `spawn` calls at once; not in its public types.
const child = ChildProcess.prototype as unknown as { spawn: (...args: unknown[]) => unknown };
const spawn = child.spawn;
child.spawn = function (this: ChildProcess, ...args: unknown[]) {
	const result = spawn.apply(this, args);
	if (this.stdin) madeAt.set(this.stdin, `the stdin of ${JSON.stringify(this.spawnargs).slice(0, 300)}, spawned from\n    ${caller()}`);
	return result;
};

const emit = EventEmitter.prototype.emit;
EventEmitter.prototype.emit = function (this: EventEmitter, event: string | symbol, ...args: unknown[]) {
	if (event === 'connection' && this instanceof Server && args[0] instanceof Socket) {
		madeAt.set(args[0], madeAt.get(this) ?? 'accepted by a server');
	} else if (event === 'error' && this.listenerCount('error') === 0) {
		// Whatever goes wrong here, the error itself goes on below.
		try {
			if ((args[0] as { code?: unknown } | undefined)?.code === 'EPIPE') {
				process.stderr.write(`EPIPE source (#808), in ${Bun.main}: a ${this.constructor?.name ?? 'stream'} ${madeAt.get(this) ?? 'made where this preload did not see'}\n`);
			}
		} catch {
			// The note is lost, not the error.
		}
	}
	return emit.call(this, event, ...args);
} as typeof emit;
