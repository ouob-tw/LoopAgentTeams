import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSharedDemo, setDemoKept, setDemoShared, sharedDemoList } from '#lib/server/demo-share.ts';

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

test('published demos use the directory date and bounded HTML metadata, and follow the share URL priority', () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-demo-metadata-'));
	const state = join(dir, 'state');
	const site = join(dir, 'site');
	mkdirSync(state);
	mkdirSync(site);
	const publishedAt = '2026-02-25T08:30:00.125Z';
	const folderDate = new Date(publishedAt);
	const htmlDate = new Date('2020-01-01T00:00:00Z');
	const publish = (name: string, html?: string, date = folderDate) => {
		const folder = join(site, name);
		mkdirSync(folder);
		if (html !== undefined) {
			writeFileSync(join(folder, 'index.html'), html);
			utimesSync(join(folder, 'index.html'), htmlDate, htmlDate);
		}
		utimesSync(folder, date, date);
	};
	try {
		publish('titled', '<!-- <title>Wrong</title> --><TITLE>  示意 &amp; &#x7248;\n 次 </TITLE><h1>Fallback</h1>');
		publish('heading', '<textarea><title>Wrong</title></textarea><div data-label="<title>Also wrong</title>"></div><h1 class="hero"> A <b>heading</b> </h1><h1>Later</h1>', new Date('2026-02-26T08:30:00Z'));
		publish('truncated', '中'.repeat(5_462) + '<title>Past the byte limit</title>');
		publish('missing');
		publish('partial', '<title>' + 'a'.repeat(16_384) + '</title>');
		publish('linked');
		symlinkSync(join(site, 'titled', 'index.html'), join(site, 'linked', 'index.html'));
		utimesSync(join(site, 'linked'), folderDate, folderDate);

		const listed = sharedDemoList(state, site);
		expect(listed.map((demo) => [demo.name, demo.title])).toEqual([
			['heading', 'A heading'], ['linked', null], ['missing', null], ['partial', null], ['titled', '示意 & 版 次'], ['truncated', null]
		]);
		expect(listed.find((demo) => demo.name === 'titled')).toEqual({
			name: 'titled', title: '示意 & 版 次', shared: false, publishedAt,
			expiresAt: '2026-03-11T08:30:00.125Z', shareUrl: '/demo/titled/'
		});
		expect(setDemoShared(state, site, 'titled', true)).toBe(true);
		expect(sharedDemoList(state, site, { board: 'https://board.example' })[0]).toMatchObject({
			name: 'titled', shared: true, publishedAt, expiresAt: '2026-05-26T08:30:00.125Z', shareUrl: 'https://board.example/demo/titled/'
		});
		expect(sharedDemoList(state, site, { board: 'https://board.example', demo: 'https://demo.example' })[0].shareUrl).toBe('https://demo.example/titled/');
		renameSync(join(site, 'titled'), join(dir, 'previous'));
		publish('titled', '<h1>New version</h1>', new Date('2026-02-27T08:30:00Z'));
		expect(sharedDemoList(state, site)[0]).toMatchObject({
			name: 'titled', title: 'New version', shared: false,
			publishedAt: '2026-02-27T08:30:00.000Z', expiresAt: '2026-03-13T08:30:00.000Z'
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a kept demo has no end, through a share and a new version; a broken keep file is not overwritten', () => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-demo-keep-'));
	const state = join(dir, 'state');
	const site = join(dir, 'site');
	mkdirSync(state);
	mkdirSync(join(site, 'first'), { recursive: true });
	mkdirSync(join(site, 'second'));
	const ends = () => Object.fromEntries(sharedDemoList(state, site).map((demo) => [demo.name, demo.expiresAt === null]));
	try {
		setDemoKept(state, 'first', true);
		expect(ends()).toEqual({ first: true, second: false });
		setDemoShared(state, site, 'first', true);
		renameSync(join(site, 'first'), join(dir, 'previous'));
		mkdirSync(join(site, 'first'));
		expect(ends()).toEqual({ first: true, second: false });
		setDemoKept(state, 'first', false);
		expect(ends()).toEqual({ first: false, second: false });
		writeFileSync(join(state, 'demo-keep.json'), '{broken');
		expect(ends()).toEqual({ first: false, second: false });
		expect(() => setDemoKept(state, 'first', true)).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
