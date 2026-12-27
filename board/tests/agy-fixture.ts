// What the board reads of an agy conversation besides the lists: the status line recorder's file and
// agy's hooks with host-guard in them. The resumed client itself is `fake-agy.mjs`.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NODE, until, type Fixture } from './harness.ts';

/** What agy last said of the conversation, as `usage-recorder.sh` keeps it. */
export function agySaid(dir: string, session: string, agy: { mode?: string | null; skip?: boolean | null; pid?: number; sandbox?: boolean; settings?: boolean } = {}, at = Date.now()): void {
	mkdirSync(join(dir, 'usage'), { recursive: true });
	writeFileSync(join(dir, 'usage', `${session}.json`), JSON.stringify({ session_id: session, observed_at: Math.floor(at / 1000), agy: { pid: 1, skip: false, sandbox: false, settings: false, mode: 'plan', ...agy } }));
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

/** An agy that runs without this board's resume having shown it: listed, in its pane, its process up. */
export async function lateAgy(fixture: Fixture, { session, pane, name, args, says = {}, status = 'idle', cwd = process.cwd() }: { session: string; pane: string; name: string; args: string[]; says?: object; status?: string; cwd?: string }) {
	fixture.setHcom({ agents: [] });
	writeFileSync(join(fixture.dir, 'hcom-added.json'), JSON.stringify([{ name, tool: 'antigravity', session_id: session, status: 'listening', launch_context: { pane_id: pane } }]));
	const place = { pane_id: pane, tab_id: `${pane}-t`, workspace_id: 'wA', cwd: '/' };
	writeFileSync(join(fixture.dir, 'herdr.json'), JSON.stringify({ agents: [{ ...place, agent: 'agy', agent_status: status }], panes: [place], tabs: [{ tab_id: place.tab_id, workspace_id: 'wA', label: 'x' }], workspaces: [{ workspace_id: 'wA', number: 1, label: 'proj' }] }));
	const job = { ...says, board: fixture.dir, lists: fixture.dir, session, name, pane, hcomDir: join(fixture.dir, 'home/.hcom') };
	const agy = Bun.spawn([NODE, join(import.meta.dir, 'fake-agy.mjs'), '--conversation', session, ...args], { argv0: 'agy', cwd, stdio: ['ignore', 'ignore', 'ignore'], env: { PATH: process.env.PATH, FAKE_AGY: JSON.stringify(job) } });
	await until(() => existsSync(join(fixture.dir, 'processes', String(agy.pid))), 5_000, 'the agy');
	// Its first word comes right after.
	await Bun.sleep(150);
	return agy;
}
