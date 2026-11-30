// The launch arguments of a running client, told by its command line. hcom forgets the ones it
// stored once `hcom start --as` registers the agent again, and a resume without them comes back
// with the user's defaults (another model, no `--add-dir`). What hcom adds comes after the
// agent's own arguments, and the conversation a resume names is left out, as `hcom r` gives it
// itself. Anything that cannot be told apart is a refusal, never a guess (seen with hcom 0.7.31,
// Claude Code 2.1.332 and codex-cli 0.164.0).
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export type OwnArgs = { args: string[] } | { refuse: string };

/** Why they cannot be told: the reason a refusal gives. */
const unknown = (why: string): OwnArgs => ({ refuse: `看不出它自己的啟動參數（${why}）` });

/** Claude options that pick the conversation, and whether they take a value. */
const CONVERSATION = new Map([['--resume', true], ['-r', true], ['--session-id', true], ['--continue', false], ['-c', false], ['--fork-session', false]]);

/** The command line after the program itself, run directly or by Node; null when it is not `client`. */
function afterProgram(client: string, argv: string[]): string[] | null {
	const at = argv.slice(0, 2).findIndex((arg) => basename(arg) === client);
	return at < 0 ? null : argv.slice(at + 1);
}

/** What the user's own `--settings` held, from the file hcom merged it into next to its `env` and
 *  `hooks`: null for nothing. Throws when the user's part of it cannot be told. */
function mergedSettings(file: string): Record<string, unknown> | null {
	const { env, hooks, ...own } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
	const names = Object.keys((env ?? {}) as object);
	if (names.some((name) => !name.startsWith('HCOM_') && name !== 'CLAUDE_CODE_STOP_HOOK_BLOCK_CAP')) throw new Error('設定裡有別的環境變數');
	const entries = Object.values((hooks ?? {}) as Record<string, { hooks?: { command?: unknown }[] }[]>).flat().flatMap((entry) => entry.hooks ?? [null]);
	if (entries.some((hook) => typeof hook?.command !== 'string' || !/^hcom(?:\s|$)/.test(hook.command))) throw new Error('設定裡有別的 hook');
	return Object.keys(own).length ? own : null;
}

function claudeArgs(args: string[], hcomDir: string): OwnArgs {
	const integrations = join(hcomDir, 'integrations') + '/';
	const added = (at: number) => (args[at] === '--plugin-dir' || args[at] === '--settings') && !!args[at + 1]?.startsWith(integrations);
	const end = args.findIndex((_, at) => added(at));
	const settings = args.findIndex((arg, at) => arg === '--settings' && added(at));
	if (end < 0 || settings < 0) return unknown('找不到 hcom 加上的部分');
	const own: string[] = [];
	for (let at = 0; at < end; at++) {
		if (args[at] === '--') return unknown('有直接寫在命令列的訊息');
		const takesValue = CONVERSATION.get(args[at]);
		if (takesValue === undefined) {
			if (![...CONVERSATION.keys()].some((name) => name.startsWith('--') && args[at].startsWith(`${name}=`))) own.push(args[at]);
		} else if (takesValue) at++;
	}
	try {
		const merged = mergedSettings(args[settings + 1]);
		return { args: merged ? [...own, '--settings', JSON.stringify(merged)] : own };
	} catch (error) {
		return unknown(`hcom 的設定檔：${(error as Error).message}`);
	}
}

function codexArgs(args: string[]): OwnArgs {
	const end = args.findIndex((arg, at) => arg === '-c' && args[at + 1] === 'features.hooks=true' && args[at + 2] === '-c' && !!args[at + 3]?.startsWith('hooks.'));
	if (end < 0) return unknown('找不到 hcom 加上的部分');
	const own = args.slice(0, end);
	if (own.includes('--')) return unknown('有直接寫在命令列的訊息');
	return { args: own[0] === 'resume' || own[0] === 'fork' ? own.slice(2) : own };
}

/** The client's own launch arguments, in their order, from its command line. */
export function ownLaunchArgs(client: string, argv: string[], hcomDir: string): OwnArgs {
	const args = afterProgram(client, argv);
	if (args === null) return unknown('命令列不是預期的格式');
	if (client === 'claude') return claudeArgs(args, hcomDir);
	return client === 'codex' ? codexArgs(args) : unknown(`看板不認得 ${client}`);
}
