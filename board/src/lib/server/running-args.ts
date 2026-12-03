// The launch arguments of a running client, told by its command line. hcom forgets the ones it
// stored once `hcom start --as` registers the agent again, and a resume without them comes back
// with the user's defaults (another model, no `--add-dir`). What hcom adds comes after the
// agent's own arguments, and the conversation a resume names is left out, as `hcom r` gives it
// itself. hcom merges some of the agent's own into what it adds (Claude's `--settings`), so all it
// adds must be what it adds by itself. Anything that cannot be told apart is a refusal, never a
// guess (seen with hcom 0.7.31, Claude Code 2.1.332 and codex-cli 0.164.0).
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export type OwnArgs = { args: string[] } | { refuse: string };

/** Why they cannot be told: the reason a refusal gives. */
const unknown = (why: string): OwnArgs => ({ refuse: `看不出它自己的啟動參數（${why}）` });

/** How many words an option takes after it: none, one, one unless the next is an option (`?`), or
 *  all up to the next option (`+`, at least one). */
type Takes = 0 | 1 | '?' | '+';

/** The options of one client that a resume may give again (`keep`), and those that only pick the
 *  conversation (`drop`). Any other is refused: it may start something else, or be one this does not
 *  know the values of. From `--help` (Claude Code 2.1.332, codex-cli 0.164.0). */
interface Grammar {
	keep: Map<string, Takes>;
	drop: Map<string, Takes>;
	/** The subcommands that name the conversation, its ID after them. */
	subcommands: string[];
}

const options = (groups: [Takes, string][]) => new Map(groups.flatMap(([takes, names]) => names.split(' ').map((name): [string, Takes] => [name, takes])));

const CLAUDE: Grammar = {
	keep: options([
		[0, '--allow-dangerously-skip-permissions --dangerously-skip-permissions --ax-screen-reader --bare --brief --chrome --no-chrome'],
		[0, '--disable-slash-commands --exclude-dynamic-system-prompt-sections --ide --restricted --safe-mode --strict-mcp-config --verbose'],
		[1, '--agent --agents --append-system-prompt --append-system-prompt-file --autocompact --debug-file --effort --fallback-model --model'],
		[1, '--name -n --permission-mode --plugin-dir --plugin-url --remote-control-session-name-prefix --setting-sources'],
		[1, '--system-prompt --system-prompt-file --system-prompt-snapshot'],
		['?', '--debug -d --prompt-suggestions --remote-control'],
		['+', '--add-dir --allowedTools --allowed-tools --betas --disallowedTools --disallowed-tools --mcp-config --tools']
	]),
	drop: options([
		[0, '--continue -c --fork-session'],
		[1, '--session-id'],
		['?', '--resume -r']
	]),
	subcommands: []
};

const CODEX: Grammar = {
	keep: options([
		[0, '--approve-for-me --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --full-auto --no-alt-screen'],
		[0, '--no-daemon --oss --search --strict-config --yolo'],
		[1, '-c --config --enable --disable --remote --remote-auth-token-env -m --model --local-provider -p --profile -s --sandbox'],
		[1, '-C --cd --add-dir -a --ask-for-approval']
	]),
	drop: new Map(),
	subcommands: ['resume', 'fork']
};

/** The conversation after a subcommand, as hcom and the board give it. */
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** These words without what picks the conversation, each one accounted for as the client itself
 *  reads it; refused as a whole otherwise. A short option joined to its value (`-sread-only`) is
 *  refused too: what looks for a permission or a model in the arguments later would not see it. */
function ownOf(words: string[], grammar: Grammar): OwnArgs {
	const own: string[] = [];
	let conversation: 'none' | 'named' | 'given' = 'none';
	for (let at = 0; at < words.length; ) {
		const word = words[at];
		if (word === '--') return unknown('有直接寫在命令列的訊息');
		if (!word.startsWith('-') || word === '-') {
			if (conversation === 'none' && grammar.subcommands.includes(word)) conversation = 'named';
			else if (conversation === 'named' && SESSION_ID.test(word)) conversation = 'given';
			else return unknown('有看板認不出的文字，可能是訊息');
			at++;
			continue;
		}
		const joined = word.startsWith('--') && word.includes('=');
		const name = joined ? word.slice(0, word.indexOf('=')) : word;
		const takes = grammar.keep.get(name) ?? grammar.drop.get(name);
		if (takes === undefined || (joined && takes === 0)) return unknown(`看板不認得 ${name}`);
		const isOption = (index: number) => words[index] === undefined || words[index].startsWith('-');
		let end = at + 1;
		if (joined) {
			// Whether more words would belong to it is not clear.
			if (takes === '+' && !isOption(end)) return unknown(`看不出 ${name} 有幾個值`);
		} else if (takes === 1 || takes === '+') {
			if (words[end] === undefined) return unknown(`${name} 少了值`);
			end++;
			while (takes === '+' && !isOption(end)) end++;
		} else if (takes === '?' && !isOption(end)) end++;
		if (grammar.keep.has(name)) own.push(...words.slice(at, end));
		at = end;
	}
	return conversation === 'named' ? unknown('看不出它接的是哪段對話') : { args: own };
}

/** The command line after the program itself, run directly or by Node; null when it is not `client`. */
function afterProgram(client: string, argv: string[]): string[] | null {
	const at = argv.slice(0, 2).findIndex((arg) => basename(arg) === client);
	return at < 0 ? null : argv.slice(at + 1);
}

/** The permission rules seen in one settings file hcom 0.7.31 wrote with its `auto_approve` on, for a
 *  Claude given none (`tests/fixtures/hcom-claude-settings.json`). Another version may have others,
 *  which is refused. Given back, they would stay after `auto_approve` is turned off. */
export const HCOM_RULES = new Set([
	...['send:*', 'start:*', 'help:*', '--help', '-h', 'list:*', 'events:*', 'listen:*', 'relay:*', 'config:*', 'transcript:*', 'archive:*', 'bundle:*']
		.concat('status:*', 'term:*', 'hooks:*', '--version', '-v', '--new-terminal')
		.flatMap((command) => [`Bash(hcom ${command})`, `PowerShell(hcom ${command})`]),
	'Bash(export HCOM_CLAUDE_ACTOR=* HCOM_CLAUDE_ACTOR_SESSION=*)',
	'PowerShell($env:HCOM_CLAUDE_ACTOR = *)',
	'PowerShell($env:HCOM_CLAUDE_ACTOR_SESSION = *)'
]);

/** Permission settings without hcom's own rules; undefined when nothing else is left. A rule alone
 *  does not tell who gave it: the user may have the same one. Only the whole set, each once, is
 *  hcom's. Throws on any other rule about hcom: it could be the user's or a newer hcom's. */
function withoutHcomRules(permissions: unknown): unknown {
	if (!permissions || typeof permissions !== 'object' || !Array.isArray((permissions as { allow?: unknown }).allow)) return permissions;
	const { allow, ...rest } = permissions as { allow: unknown[] };
	const own = allow.filter((rule) => !HCOM_RULES.has(rule as string));
	const matching = allow.length - own.length;
	const whole = matching === HCOM_RULES.size && [...HCOM_RULES].every((rule) => allow.includes(rule));
	if ((matching && !whole) || own.some((rule) => /hcom/i.test(String(rule)))) throw new Error('設定裡有分不出是誰加的 hcom 權限規則');
	const left = own.length ? { ...rest, allow: own } : rest;
	return Object.keys(left).length ? left : undefined;
}

/** What the user's own `--settings` held, from the file hcom merged it into next to its `env`,
 *  `hooks` and permission rules: null for nothing. Throws when the user's part of it cannot be told. */
function mergedSettings(file: string): Record<string, unknown> | null {
	const { env, hooks, permissions, ...others } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
	const names = Object.keys((env ?? {}) as object);
	if (names.some((name) => !name.startsWith('HCOM_') && name !== 'CLAUDE_CODE_STOP_HOOK_BLOCK_CAP')) throw new Error('設定裡有別的環境變數');
	const entries = Object.values((hooks ?? {}) as Record<string, { hooks?: { command?: unknown }[] }[]>).flat().flatMap((entry) => entry.hooks ?? [null]);
	if (entries.some((hook) => typeof hook?.command !== 'string' || !/^hcom(?:\s|$)/.test(hook.command))) throw new Error('設定裡有別的 hook');
	const kept = withoutHcomRules(permissions);
	const own = kept === undefined ? others : { ...others, permissions: kept };
	return Object.keys(own).length ? own : null;
}

function claudeArgs(args: string[], hcomDir: string): OwnArgs {
	const integrations = join(hcomDir, 'integrations') + '/';
	const added = (at: number) => (args[at] === '--plugin-dir' || args[at] === '--settings') && !!args[at + 1]?.startsWith(integrations);
	const end = args.findIndex((_, at) => added(at));
	const settings = args.findIndex((arg, at) => arg === '--settings' && added(at));
	if (end < 0 || settings < 0) return unknown('找不到 hcom 加上的部分');
	// One plugin folder at most, the settings file, and after `--` the first message.
	const tail = args.slice(end, args.indexOf('--', end) < 0 ? undefined : args.indexOf('--', end));
	if (tail.length !== (args[end] === '--plugin-dir' ? 4 : 2) || settings !== end + tail.length - 2) return unknown('hcom 加上的部分不是預期的格式');
	// hcom takes the agent's own `--settings` into its file; another one is refused as not known.
	const own = ownOf(args.slice(0, end), CLAUDE);
	if ('refuse' in own) return own;
	try {
		const merged = mergedSettings(args[settings + 1]);
		return { args: merged ? [...own.args, '--settings', JSON.stringify(merged)] : own.args };
	} catch (error) {
		return unknown(`hcom 的設定檔：${(error as Error).message}`);
	}
}

/** hcom's own text in a Codex's developer instructions, and the line it adds on a resume; the
 *  agent's own instructions would be merged around it. */
const CODEX_INSTRUCTIONS = /^developer_instructions="""\n<hcom_system_context>\n(?:(?!<\/hcom_system_context>)[\s\S])*<\/hcom_system_context>\n?(?:---\nYOUR SESSION HAS BEEN RESUMED! You are still '[\w-]+'\.\n?)?"""$/;

/** Whether this `-c` value is one hcom adds to a Codex by itself. */
function codexAdded(value: string, hcomDir: string): boolean {
	if (value === 'features.hooks=true' || value === 'sandbox_workspace_write.network_access=true' || value.startsWith('hooks.state=')) return true;
	// Its `auto_trust_workspace` setting: the agent's one folder; more would be the agent's own.
	if (value.startsWith('projects=')) return /^projects=\{ "[^"\\]+" = \{ trust_level = "trusted" \} \}$/.test(value);
	if (value.startsWith('sandbox_workspace_write.writable_roots=')) return value === `sandbox_workspace_write.writable_roots=${JSON.stringify([hcomDir])}`;
	if (value.startsWith('hooks.')) {
		const commands = [...value.matchAll(/"command" = "([^"]*)"/g)];
		return commands.length === 1 && /^hcom codex-[a-z]+$/.test(commands[0][1]);
	}
	return CODEX_INSTRUCTIONS.test(value);
}

function codexArgs(args: string[], hcomDir: string): OwnArgs {
	const end = args.findIndex((arg, at) => arg === '-c' && args[at + 1] === 'features.hooks=true' && args[at + 2] === '-c' && !!args[at + 3]?.startsWith('hooks.'));
	if (end < 0) return unknown('找不到 hcom 加上的部分');
	// Its options, with the first message among them at most once.
	let messages = 0;
	for (let at = end; at < args.length; at++) {
		if (args[at] !== '-c' && (args[at].startsWith('-') || ++messages > 1)) return unknown('hcom 加上的部分不是預期的格式');
		if (args[at] === '-c' && !codexAdded(args[++at] ?? '', hcomDir)) return unknown('hcom 加上的部分混有別的設定');
	}
	return ownOf(args.slice(0, end), CODEX);
}

/** The client's own launch arguments, in their order, from its command line. */
export function ownLaunchArgs(client: string, argv: string[], hcomDir: string): OwnArgs {
	const args = afterProgram(client, argv);
	if (args === null) return unknown('命令列不是預期的格式');
	if (client === 'claude') return claudeArgs(args, hcomDir);
	return client === 'codex' ? codexArgs(args, hcomDir) : unknown(`看板不認得 ${client}`);
}
