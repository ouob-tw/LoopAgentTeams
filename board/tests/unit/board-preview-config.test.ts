// The preview board's settings (#1041): the LAT tools of its own commit, its own folders, and
// production unchanged.
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/lib/server/config.ts';

test('the preview board runs the LAT tools its build carries; the live board the installed ones', () => {
	const build = mkdtempSync(join(tmpdir(), 'lat-board-build-'));
	const entry = process.argv[1]!;
	try {
		mkdirSync(join(build, 'lat-tools/lat'), { recursive: true });
		process.argv[1] = build;
		const preview = loadConfig({ HOME: '/home/x', LAT_BOARD_PREVIEW: '1' });
		expect(preview.latDir).toBe(join(build, 'lat-tools/lat'));
		expect(preview.helperCommand.at(-1)).toBe(join(build, 'lat-tools/lat/herdr-panel/lat_panel.py'));
		const live = loadConfig({ HOME: '/home/x' });
		expect(live.latDir).toEndWith('.agents/skills/lat');
		expect(live.helperCommand.at(-1)).toEndWith('.agents/skills/lat/herdr-panel/lat_panel.py');
		expect(live.preview).toBe(false);
	} finally {
		process.argv[1] = entry;
		rmSync(build, { recursive: true, force: true });
	}
});

test('the preview board keeps its own state and uploads, reads the live board, and never takes its folder', () => {
	const preview = loadConfig({ XDG_STATE_HOME: '/s', LAT_BOARD_PREVIEW: '1' });
	expect([preview.stateDir, preview.peerStateDir, preview.uploadDir]).toEqual(['/s/lat/board-preview', '/s/lat/board', '/tmp/lat-board-uploads-preview']);
	expect(() => loadConfig({ XDG_STATE_HOME: '/s', LAT_BOARD_PREVIEW: '1', LAT_BOARD_STATE_DIR: '/s/lat/board' })).toThrow('LAT_BOARD_PREVIEW');
	const live = loadConfig({ XDG_STATE_HOME: '/s' });
	expect([live.stateDir, live.peerStateDir, live.uploadDir]).toEqual(['/s/lat/board', null, '/tmp/lat-board-uploads']);
});
