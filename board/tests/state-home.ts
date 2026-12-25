// Preloaded for every board test run (bunfig.toml). A configuration a test makes without naming its
// folders gets them under this run's own temporary folder: by default they are the real board's, and
// a test that only followed a conversation read its sent log and wrote it anew (#1091).
import { afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = join(tmpdir(), `lat-board-test-home-${process.pid}`);
// On the process, not in its environment: a board a test starts has a home of its own.
globalThis.latBoardTestHome = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
