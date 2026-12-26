// Keeping a Claude session's permission mode across a resume. Claude does not take the mode back
// from its record when it resumes: it starts in the one its arguments give, or else the user's
// default. hcom repeats the arguments it stored for the session's last launch and adds the
// board's after them, and those lack the mode of a session started outside hcom, or changed in it
// since. So the board adds `--permission-mode` with the mode the record last had, unless the
// stored arguments give that mode already. `--dangerously-skip-permissions` wins over any
// `--permission-mode`, wherever it comes, and hcom has no way to leave a stored argument out: a
// session stored with it that was in another mode gets a setting that turns bypass permissions
// off as well (`DISABLE_BYPASS`; the user chose that, TOSE-262-AC4), so it cannot be switched
// into it in that session either (Claude Code 2.1.308). The board's restart (`relink.ts`) does
// not keep the mode: it brings a Claude session back in bypass permissions (`bypassArgs`).
import { addHcomDir, codexMode, codexPermissionArgs } from '../board/permissions.ts';
import type { Usage } from '../board/usage.ts';
import type { BoardConfig } from './config.ts';
import { storedLaunchArgs } from './hcom.ts';
import { readTranscript } from './helper.ts';

/** The modes `claude --permission-mode` takes, and `default`, which its record writes for `manual`. */
const MODES = new Set(['acceptEdits', 'auto', 'bypassPermissions', 'default', 'manual', 'dontAsk', 'plan']);

/** The settings that make `--permission-mode` win over `--dangerously-skip-permissions`. */
const DISABLE_BYPASS = '{"permissions":{"disableBypassPermissionsMode":"disable"}}';

/** The value the last `name` option of these arguments gives, as `name value` or `name=value`;
 *  null when they give none. */
function lastValue(args: readonly string[], name: string): string | null {
	let value: string | null = null;
	args.forEach((arg, index) => {
		if (arg === name) value = args[index + 1] ?? null;
		else if (arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1);
	});
	return value;
}

/** Whether these launch arguments turn bypass permissions off for the session, so Shift+Tab never
 *  reaches it. */
export const bypassTurnedOff = (args: readonly string[]) => lastValue(args, '--settings') === DISABLE_BYPASS;

/** What to add to the stored arguments so a resume starts in `mode`: nothing when they give it
 *  already or the mode is not known; for a mode other than bypass permissions, which the stored
 *  bypass flag forces, the setting that turns it off too. */
export function permissionArgs(stored: readonly string[], mode: string | null): string[] {
	if (mode === null || !MODES.has(mode)) return [];
	const forced = stored.includes('--dangerously-skip-permissions');
	if (forced && mode === 'bypassPermissions') return [];
	const disable = forced && lastValue(stored, '--settings') !== DISABLE_BYPASS ? ['--settings', DISABLE_BYPASS] : [];
	return lastValue(stored, '--permission-mode') === mode && !disable.length ? [] : [...disable, '--permission-mode', mode];
}

/**
 * What to add to the stored arguments so a restart of a Claude session starts in bypass permissions
 * and Shift+Tab can come back to it; or why it cannot. `--dangerously-skip-permissions` does both
 * and wins over any `--permission-mode`. Of several `--settings`, Claude takes the last, so stored
 * settings that turn bypass permissions off are given again without that key (Claude Code
 * 2.1.332). `--restricted` refuses bypass permissions, and a settings file cannot be read here.
 */
export function bypassArgs(stored: readonly string[]): string[] | { refuse: string } {
	if (stored.includes('--restricted')) return { refuse: 'hcom 記著它舊的啟動參數 --restricted，Claude 在這個模式下不允許 bypass permissions，沒有重新啟動。' };
	const settings = lastValue(stored, '--settings');
	let given: unknown = null;
	if (settings !== null) {
		try {
			given = JSON.parse(settings);
		} catch {
			// A file's path.
		}
		if (!given || typeof given !== 'object' || Array.isArray(given)) {
			return { refuse: `hcom 記著它舊的啟動參數 --settings ${settings}，看板看不出裡面有沒有關掉 bypass permissions，也蓋不掉它而不丟掉其他設定，沒有重新啟動。` };
		}
	}
	const permissions = (given as { permissions?: unknown } | null)?.permissions;
	const off = !!permissions && typeof permissions === 'object' && 'disableBypassPermissionsMode' in permissions;
	const { disableBypassPermissionsMode: _, ...rest } = off ? (permissions as Record<string, unknown>) : {};
	const lifted = off ? ['--settings', JSON.stringify({ ...(given as object), permissions: rest })] : [];
	return [...lifted, ...(stored.includes('--dangerously-skip-permissions') ? [] : ['--dangerously-skip-permissions'])];
}

/**
 * What keeps a Codex session in its mode on a resume, when the latest turn ran in one of the three
 * the board switches between. hcom adds `-c sandbox_workspace_write.writable_roots` for its own
 * folder to every launch, and with that key Codex takes the sandbox from the settings files instead
 * of the conversation (a sandboxed mode came back as full access, codex-cli 0.164.0), so the mode
 * is given again, with hcom's folder by `--add-dir`, which the permission profile keeps. Full
 * Access is left alone when the stored arguments force it already (`--yolo`).
 */
export function codexKeepArgs(permission: Usage['permission'], stored: readonly string[], hcomDir: string): string[] {
	const mode = permission && 'approval' in permission ? codexMode(permission) : null;
	if (!mode) return [];
	if (mode === 'full-access') {
		return stored.some((arg) => arg === '--yolo' || arg === '--dangerously-bypass-approvals-and-sandbox') ? [] : codexPermissionArgs(mode);
	}
	return [...codexPermissionArgs(mode), ...addHcomDir(stored, hcomDir)];
}

/** These arguments with the settings that turn bypass permissions off put into `own`, the settings
 *  given before them: Claude takes the last `--settings` alone, which would drop the others. */
function withOwnSettings(added: string[], own: string | null): string[] {
	const at = added.indexOf(DISABLE_BYPASS);
	if (at < 0 || own === null) return added;
	// `running-args.ts` gives them as JSON, read from hcom's own file.
	const settings = JSON.parse(own) as { permissions?: object };
	const merged = { ...settings, permissions: { ...settings.permissions, ...JSON.parse(DISABLE_BYPASS).permissions } };
	return added.with(at, JSON.stringify(merged));
}

/** What a resume adds so a Claude session comes back in bypass permissions (`bypassArgs`), read
 *  from what hcom holds now; when that refuses, which the switch checked before the stop, what keeps
 *  its mode instead, so the conversation still comes back. `given`: arguments the resume gives before these. */
export async function bypassResumeArgs(config: BoardConfig, sessionId: string, given: string[] = []): Promise<string[]> {
	const added = bypassArgs([...((await storedLaunchArgs(config, sessionId)) ?? []), ...given]);
	return 'refuse' in added ? keepPermission(config, 'claude', sessionId, given) : added;
}

/** The arguments that keep this session's permission mode on a resume: for Claude and Codex; agy's come
 *  from `agy-resume.ts`, which may also refuse.
 *  Stored arguments that cannot be read count as none, which at worst repeats the mode they give.
 *  `given`: arguments the resume gives before these, which count as stored ones do. */
export async function keepPermission(config: BoardConfig, client: string, sessionId: string, given: string[] = []): Promise<string[]> {
	if (client !== 'claude' && client !== 'codex') return [];
	const read = await readTranscript(config, client, sessionId);
	const permission = read.ok ? read.page.usage?.permission : null;
	if (client === 'codex') return codexKeepArgs(permission ?? null, [...((await storedLaunchArgs(config, sessionId)) ?? []), ...given], config.hcomDir);
	const mode = permission && 'mode' in permission ? permission.mode : null;
	if (mode === null) return [];
	const added = permissionArgs([...((await storedLaunchArgs(config, sessionId)) ?? []), ...given], mode);
	return withOwnSettings(added, lastValue(given, '--settings'));
}
