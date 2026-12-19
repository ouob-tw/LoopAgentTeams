// Whether agy's own hooks run host-guard before shell commands. agy is started with its approvals
// off only then: host-guard is what still stops a dangerous command. The same rule as
// `agy_guarded` in the hcom-spawn skills' `spawn-guard.py`.
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';

interface HookGroup {
	matcher?: string;
	hooks?: { command?: string }[];
}

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** Runs host-guard.py through agy-hook.py on shell commands, with both files there: agy-hook.py
 *  lets everything pass when its script is missing. */
function runsHostGuard(group: HookGroup): boolean {
	const matcher = group.matcher ?? '';
	if (matcher !== '' && matcher !== '*' && !new RegExp(matcher).test('run_command')) return false;
	return (group.hooks ?? []).some((handler) => {
		const scripts = (handler.command ?? '').split(/\s+/).map((word) => word.replace(/^(['"])(.*)\1$/, '$2')).filter((word) => word.endsWith('.py'));
		const names = scripts.map((script) => basename(script));
		return names.includes('agy-hook.py') && names.includes('host-guard.py') && scripts.every(isFile);
	});
}

/** Whether this hooks.json has an enabled, working host-guard; one that cannot be read has none. */
export function agyGuarded(hooksFile: string): boolean {
	try {
		const hooks = JSON.parse(readFileSync(hooksFile, 'utf8')) as Record<string, { enabled?: boolean; PreToolUse?: HookGroup[] }>;
		return Object.values(hooks).some((hook) => hook.enabled !== false && (hook.PreToolUse ?? []).some(runsHostGuard));
	} catch {
		return false;
	}
}
