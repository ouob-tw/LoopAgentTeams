import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withLock, writeFirst, writeJson, writeJsonAsync } from '../../src/lib/server/state-file.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lat-state-file-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('creates private directories and replaces JSON with the requested formatting', () => {
	const folder = join(dir, 'nested/state');
	const path = join(folder, 'state.json');
	writeJson(path, { n: 1 });
	expect(readFileSync(path, 'utf8')).toBe('{"n":1}\n');
	writeJson(path, { n: 2 }, 2);
	expect(readFileSync(path, 'utf8')).toBe('{\n  "n": 2\n}\n');
	expect(statSync(folder).mode & 0o777).toBe(0o700);
	expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('only the first claim wins, leaving no temporary files', () => {
	const path = join(dir, 'result.json');
	expect(writeFirst(path, 'first\n')).toBe(true);
	expect(writeFirst(path, 'second\n')).toBe(false);
	expect(readFileSync(path, 'utf8')).toBe('first\n');
	expect(readdirSync(dir)).toEqual(['result.json']);
});

test('cleans stale temporary files without touching recent or unrelated files', () => {
	const path = join(dir, 'cache.json');
	const stale = join(dir, '.cache.json.3ded6741-e008-487c-946e-409aa8f57519.tmp');
	const abandoned = join(dir, '.lat-state-a5e3660b-bb8c-47c0-a9d0-60bec496c5b9.tmp');
	for (const file of [stale, abandoned, join(dir, 'translations.json.123'), join(dir, 'seen-agents.json.456'), path + '.123.tmp', path + '.456.tmp', path + '.other.tmp']) {
		writeFileSync(file, 'old');
		if (!file.endsWith('.456.tmp')) utimesSync(file, 0, 0);
	}
	writeJson(path, {});
	expect(readdirSync(dir).sort()).toEqual(['cache.json', 'cache.json.456.tmp', 'cache.json.other.tmp']);
});

test('overlapping writes in one process both finish and publish one whole value', async () => {
	const path = join(dir, 'cache.json');
	const values = ['a', 'b'].map((text) => text.repeat(128 * 1024));
	await Promise.all(values.map((value) => writeJsonAsync(path, value)));
	expect(values).toContain(JSON.parse(readFileSync(path, 'utf8')));
	expect(readdirSync(dir)).toEqual(['cache.json']);
});

test('two processes serialize updates under the same directory lock', async () => {
	const path = join(dir, 'counter');
	writeFileSync(path, '0');
	const script = `
		import { withLock } from ${JSON.stringify(import.meta.resolve('../../src/lib/server/state-file.ts'))};
		import { readFileSync, writeFileSync } from 'node:fs';
		withLock(process.argv[1], () => {
			const n = Number(readFileSync(process.argv[2], 'utf8'));
			Bun.sleepSync(100);
			writeFileSync(process.argv[2], String(n + 1));
		});
	`;
	const run = () => Bun.spawn([process.execPath, '-e', script, dir, path]).exited;
	expect(await Promise.all([run(), run()])).toEqual([0, 0]);
	expect(withLock(dir, () => readFileSync(path, 'utf8'))).toBe('2');
});

test('failed publication leaves the destination intact and discards the temporary file', async () => {
	const path = join(dir, 'folder');
	writeJson(join(path, 'keep.json'), {});
	expect(() => writeJson(path, {})).toThrow();
	await expect(writeJsonAsync(path, {})).rejects.toThrow();
	expect(readdirSync(dir)).toEqual(['folder']);
	expect(readdirSync(path)).toEqual(['keep.json']);
});
