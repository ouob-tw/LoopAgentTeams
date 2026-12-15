import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const temporaryPath = (path: string) => join(dirname(path), `.lat-state-${randomUUID()}.tmp`);
const privateFile = { flag: 'wx', mode: 0o600 };
const privateDir = { recursive: true, mode: 0o700 } as const;

const STALE_TEMPORARY_MS = 60 * 60 * 1000;

export function ensureStateDir(dir: string): void {
	mkdirSync(dir, privateDir);
}

// A result or output might never be written again. Recognize our own files across
// destinations, and only known legacy patterns when sharing a directory.
const scratch = /^\.lat-state-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/;
function isTemporary(name: string, target?: string): boolean {
	if (!target) return name.endsWith('.tmp');
	if (scratch.test(name) || /^(?:seen-agents|translations)\.json\.\d+$/.test(name)) return true;
	const prefix = `.${target}.`;
	if (name.startsWith(prefix)) return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/.test(name.slice(prefix.length));
	return name.startsWith(target + '.') && /^\d+(?:\.[0-9a-f]{6})?\.tmp$/.test(name.slice(target.length + 1));
}

/** The proposal store also sweeps all .tmp files in its dedicated directory. */
export function cleanTemporaryFiles(dir: string, target?: string): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	removeStale(dir, names, target);
}

function removeStale(dir: string, names: string[], target?: string): void {
	for (const name of names) {
		if (!isTemporary(name, target)) continue;
		const file = join(dir, name);
		try {
			const info = lstatSync(file);
			if (info.isFile() && info.mtimeMs + STALE_TEMPORARY_MS <= Date.now()) rmSync(file);
		} catch {
			// A concurrent writer can publish or remove the file during the sweep.
		}
	}
}

function stage(path: string, text: string): string {
	ensureStateDir(dirname(path));
	cleanTemporaryFiles(dirname(path), basename(path));
	const temporary = temporaryPath(path);
	try {
		writeFileSync(temporary, text, privateFile);
		return temporary;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(temporary, { force: true });
		throw error;
	}
}

export function writeAtomic(path: string, text: string): void {
	const temporary = stage(path, text);
	try {
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

export function writeJson(path: string, value: unknown, indent?: number | string): void {
	writeAtomic(path, JSON.stringify(value, null, indent) + '\n');
}

/** ADR 0009: publish a finished file with a hard link. Only the first writer wins. */
export function writeFirst(path: string, text: string): boolean {
	const temporary = stage(path, text);
	try {
		linkSync(temporary, path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw error;
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** The message cache can be large. Keep its writes off the request path. */
export async function writeJsonAsync(path: string, value: unknown): Promise<void> {
	const dir = dirname(path);
	await mkdir(dir, privateDir);
	removeStale(dir, await readdir(dir).catch(() => []), basename(path));
	const temporary = temporaryPath(path);
	try {
		await writeFile(temporary, JSON.stringify(value) + '\n', privateFile);
		await rename(temporary, path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(temporary, { force: true });
		throw error;
	}
}

const STALE_LOCK_MS = 5_000;

/** Run `action` holding the state directory's lock, which the server and the host commands share:
 *  every change to a state file another process may also change goes through it. */
export function withLock<T>(stateDir: string, action: () => T): T {
	ensureStateDir(stateDir);
	const lock = join(stateDir, 'lock');
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			try {
				// A holder that died leaves the lock behind; every holder finishes in milliseconds.
				if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmdirSync(lock);
			} catch {
				// The holder released it between the two calls.
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
	}
	try {
		return action();
	} finally {
		rmdirSync(lock);
	}
}
