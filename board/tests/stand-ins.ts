// Programs a test board must never really run, for the fixture's own environment, so that a test is
// as safe on any host it is sent to: each stand-in writes down that it was called and fails. The
// harness passes on the host's PATH, and gives the input command no fake of its own.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE } from './harness.ts';

const PROGRAMS = ['hcom', 'herdr', 'codex', 'claude', 'pd', 'cswap'];

/** `env` is for `startFixture`; `calls` names the programs called so far. Throws, before any board
 *  starts, when a program would not be its stand-in. */
export function standIns() {
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-stand-ins-'));
	const log = join(dir, 'calls');
	writeFileSync(log, '');
	for (const name of PROGRAMS) {
		writeFileSync(join(dir, name), `#!/bin/sh\necho ${name} >> '${log}'\nexit 97\n`);
		chmodSync(join(dir, name), 0o755);
	}
	const PATH = `${dir}:${process.env.PATH ?? ''}`;
	for (const name of PROGRAMS) {
		const found = Bun.which(name, { PATH });
		if (found !== join(dir, name)) throw new Error(`${name} would be ${found}, not its stand-in`);
	}
	return {
		env: { PATH, LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, 'fake-inject.mjs'), dir]) },
		calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
		remove: () => rmSync(dir, { recursive: true, force: true })
	};
}
