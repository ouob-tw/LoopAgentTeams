import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSharedDemo, setDemoShared, sharedDemoList } from '#lib/server/demo-share.ts';

test('shares default off, survive rereading, and fail closed for a broken file', () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-demo-share-'));
	const state = join(dir, 'state');
	const site = join(dir, 'site');
	mkdirSync(state);
	mkdirSync(join(site, 'first'), { recursive: true });
	mkdirSync(join(site, 'second'));
	try {
		expect(sharedDemoList(state, site).map((demo) => [demo.name, demo.shared]).sort()).toEqual([['first', false], ['second', false]]);
		expect(setDemoShared(state, site, 'first', true)).toBe(true);
		expect(isSharedDemo(state, site, 'first/index.html')).toBe(true);
		expect(isSharedDemo(state, site, 'second/index.html')).toBe(false);
		writeFileSync(join(state, 'demo-share.json'), '{broken');
		expect(sharedDemoList(state, site).every((demo) => !demo.shared)).toBe(true);
		expect(isSharedDemo(state, site, 'first/index.html')).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
