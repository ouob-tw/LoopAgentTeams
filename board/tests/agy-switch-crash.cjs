// Loaded only by the route fixture's Node server. Stop after observable filesystem writes, or on
// either side of a child spawn, so the test can kill the board without adding production hooks.
const fs = require('node:fs');
const children = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { basename, join } = require('node:path');

const directory = process.env.LAT_TEST_AGY_CRASH_DIR;
const index = process.argv[1];
if (directory && index && basename(index) === 'index.js') {
	const append = fs.appendFileSync;
	const rename = fs.renameSync;
	const spawn = children.spawn;
	const armedFile = join(directory, 'crash-armed.json');
	const reachedFile = join(directory, 'crash-reached.json');

	/** @param {string} boundary */
	function barrier(boundary) {
		if (!fs.existsSync(armedFile)) return;
		const armed = JSON.parse(fs.readFileSync(armedFile, 'utf8'));
		if (armed.boundary !== boundary) return;
		fs.unlinkSync(armedFile);
		fs.writeFileSync(reachedFile, JSON.stringify({ boundary, pid: process.pid }));
		// There is intentionally no release. The parent must send SIGKILL to this board.
		const gate = new Int32Array(new SharedArrayBuffer(4));
		if (armed.release) {
			while (!fs.existsSync(armed.release)) Atomics.wait(gate, 0, 0, 20);
		} else Atomics.wait(gate, 0, 0);
	}

	fs.appendFileSync = function (file, data, ...options) {
		const entry = typeof file === 'string' && basename(file) === 'sent-log.jsonl' ? JSON.parse(String(data)) : null;
		if (entry?.kind === 'agy-plan') barrier('before launch reservation');
		const result = append.call(this, file, data, ...options);
		if (entry?.kind === 'switch' && entry.client === 'agy' && entry.state === 'stopping') barrier('switch reserved');
		if (entry?.kind === 'agy-exit-request') barrier('exit requested');
		if (entry?.kind === 'agy-exit') barrier('exit verified');
		if (entry?.kind === 'agy-plan') barrier('launch reserved');
		if (entry?.kind === 'agy-launch-mark' && entry.by === 'seen') barrier('arrival before confirmation');
		return result;
	};

	fs.renameSync = function (from, to) {
		const operation = typeof to === 'string' ? /-(exit|message|pause|permission)-[\w-]+$/.exec(basename(to))?.[1] : null;
		const claim = operation && typeof to === 'string' && to.includes('/agy-input/') ? JSON.parse(fs.readFileSync(from, 'utf8')) : null;
		if (claim?.stage === 'sending' && operation === 'exit') barrier('before exit sending');
		if (claim?.stage === 'sending' && operation === 'message') barrier('before first message sending');
		const permissionConfirmation = operation === 'permission' && claim?.stage === 'reserved' && fs.existsSync(to);
		const result = rename.call(this, from, to);
		if (operation === 'permission') {
			if (claim?.stage === 'sending') barrier('permission before press');
			else if (permissionConfirmation) barrier('permission confirmed');
			else if (claim?.stage === 'reserved') barrier('permission reserved');
			return result;
		}
		if (claim?.stage === 'reserved' && operation === 'pause') barrier('pause reserved');
		if (claim?.stage === 'sending') barrier(operation === 'exit' ? 'after exit sending' : 'before first message');
		return result;
	};

	children.spawn = new Proxy(spawn, {
		apply(target, receiver, call) {
			const args = Array.isArray(call[1]) ? call[1] : [];
			const fake = basename(args[0] ?? '');
			if (fake === 'fake-hcom.mjs' && args[2] === 'events' && new Error().stack?.includes('checkAgyReplay')) barrier('replay read');
			const resume = fake === 'fake-hcom.mjs' && args[2] === 'r';
			const exit = fake === 'fake-herdr.mjs' && args[2] === 'agent' && args[3] === 'prompt' && args[5] === '/exit';
			const message = fake === 'fake-inject.mjs' && args.includes('--enter');
			if (resume) barrier('before dispatch');
			const child = Reflect.apply(target, receiver, call);
			if (resume) barrier('after dispatch');
			if (exit) barrier('after exit dispatch');
			if (message) barrier('during first message');
			return child;
		}
	});
	syncBuiltinESMExports();
}
