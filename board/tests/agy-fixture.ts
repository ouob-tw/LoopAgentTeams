// What the board reads of an agy conversation besides the lists: the status line recorder's file and
// agy's hooks with host-guard in them. The resumed client itself is `fake-agy.mjs`.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** What agy last said of the conversation, as `usage-recorder.sh` keeps it. */
export function agySaid(dir: string, session: string, agy: { mode?: string | null; skip?: boolean | null } = {}, at = Date.now()): void {
	mkdirSync(join(dir, 'usage'), { recursive: true });
	writeFileSync(join(dir, 'usage', `${session}.json`), JSON.stringify({ session_id: session, observed_at: Math.floor(at / 1000), agy: { pid: 1, skip: false, mode: 'plan', ...agy } }));
}

/** Give agy's hooks.json the host-guard entry agy-hook.py installs, or take the file away. */
export function guardAgy(home: string, on: boolean): void {
	const config = join(home, '.gemini/config');
	mkdirSync(config, { recursive: true });
	if (!on) return rmSync(join(config, 'hooks.json'), { force: true });
	const [adapter, guard] = ['agy-hook.py', 'host-guard.py'].map((name) => join(import.meta.dir, '../../skills/local/host-guard/scripts', name));
	const command = `uv run --no-project python ${adapter} run --timeout 25 ${guard} hook`;
	writeFileSync(join(config, 'hooks.json'), JSON.stringify({ 'host-guard': { PreToolUse: [{ matcher: '^(run_command|view_file)$', hooks: [{ type: 'command', command }] }] } }));
}
