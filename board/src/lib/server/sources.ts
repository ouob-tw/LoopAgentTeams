// Where the panel helper keeps the binding registry and the pending notifications. The board
// shows nothing of either file; it only needs to know which directories to watch, and whether a
// write to the registry changed anything.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BoardConfig } from './config.ts';
import { runCommand } from './external.ts';

/** Mirrors the helper's own lookup order for its config and state directories. Herdr is asked
 *  through the configured command, so tests put a fake in its place. */
// 須與 `skills/local/lat/herdr-panel/bindings.py` 一致
export async function helperDirectories(config: BoardConfig): Promise<{ config: string; state: string }> {
	const env = process.env;
	let configDir = env.HERDR_PLUGIN_CONFIG_DIR;
	if (!configDir) {
		const run = await runCommand(config.herdrCommand, ['plugin', 'config-dir', 'lat.panel'], { timeoutMs: config.herdrTimeoutMs });
		// Herdr is not installed or not running when it fails; fall through to the XDG location.
		if (run.failure === null) configDir = run.stdout.trim();
	}
	configDir ||= join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'herdr/plugins/config/lat.panel');
	const state =
		env.HERDR_PLUGIN_STATE_DIR ||
		join(env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'herdr/plugins/lat.panel');
	return { config: configDir, state };
}

/** Whether the binding registry changed since the last call in anything but when the panes were last
 *  seen: every running controller renews that time all day, and the board shows nothing of it.
 *  One that cannot be read counts as changed. */
export function createBindingsCheck(path: string): () => boolean {
	let last: string | null = null;
	return () => {
		let now: string | null = null;
		try {
			now = JSON.stringify(JSON.parse(readFileSync(path, 'utf8')), (key, value) => (key === 'pane_confirmed_at' ? undefined : value));
		} catch {
			// Missing, or not JSON: the helper says what is wrong with it.
		}
		const changed = now === null || now !== last;
		last = now;
		return changed;
	};
}
