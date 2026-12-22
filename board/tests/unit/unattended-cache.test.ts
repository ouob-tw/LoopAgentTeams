// The helper starts two programs for every controller whose unattended mode is read, so one whose
// files did not change is not asked for again.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BoardConfig } from '../../src/lib/server/config.ts';
import { readUnattended, type UnattendedEntry } from '../../src/lib/server/helper.ts';
import { createFileCache } from '../../src/lib/server/read-cache.ts';

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'lat-board-unattended-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('only a controller whose files changed, whose grant ended or that was not read whole is asked for again', async () => {
	const old = new Date(Date.now() - 60_000);
	const file = (name: string, text = '1') => {
		writeFileSync(join(dir, name), text);
		utimesSync(join(dir, name), old, old);
		return join(dir, name);
	};
	const decisions = join(dir, 'decisions');
	mkdirSync(decisions);
	utimesSync(decisions, old, old);
	const entries: Record<string, object> = {
		a: { status: 'ok', state: 'none', files: [file('a.json'), decisions], review: { state: 'none' } },
		b: { status: 'ok', state: 'active', files: [file('b.json')], ends_at: new Date(Date.now() - 1_000).toISOString() },
		c: { status: 'ok', state: 'none', files: [file('c.json')], review: { state: 'error', reason: 'x' } },
		d: { status: 'error', reason: 'x', files: [file('d.json')] },
		e: { status: 'ok', state: 'none', files: [] },
		f: { status: 'ok', state: 'active', files: [file('f.json')], ends_at: new Date(Date.now() + 3_600_000).toISOString() }
	};
	writeFileSync(join(dir, 'entries.json'), JSON.stringify(entries));
	writeFileSync(join(dir, 'helper.mjs'), `
		import { appendFileSync, readFileSync } from 'node:fs';
		const ids = process.argv.filter((arg) => arg.startsWith('--session-id=')).map((arg) => arg.slice(13));
		appendFileSync(${JSON.stringify(join(dir, 'calls'))}, ids.join('') + '\\n');
		const entries = JSON.parse(readFileSync(${JSON.stringify(join(dir, 'entries.json'))}, 'utf8'));
		console.log(JSON.stringify({ unattended: ids.map((id) => ({ session_id: id, ...entries[id] })) }));
	`);
	const config = { helperCommand: [process.execPath, join(dir, 'helper.mjs')], helperTimeoutMs: 20_000 } as BoardConfig;
	const controllers = Object.keys(entries).map((sessionId) => ({ workspace: dir, sessionId }));
	const cache = createFileCache<UnattendedEntry>();
	const read = async () => {
		const got = await readUnattended(config, controllers, cache);
		if (!got.ok) throw new Error(got.reason);
		expect([...got.views.keys()].sort().join('')).toBe('abcdef');
		return got.views;
	};
	const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
	const first = await read();
	const second = await read();
	expect(calls()).toEqual(['abcdef', 'bcde']);
	expect(second.get('a')).toEqual(first.get('a')!);

	// A new decision record changes its folder.
	writeFileSync(join(decisions, 'D1.md'), 'x');
	await read();
	expect(calls().at(-1)).toBe('abcde');
	// Without a cache, as after a write of the board's own, everyone is asked for.
	await readUnattended(config, controllers);
	expect(calls().at(-1)).toBe('abcdef');
});
