// The host's model settings, as hcom-spawn's `model_config.py show` works them out from the skill's
// table and `~/.config/lat/models.toml`. That command runs again only when either file changed since
// the last good read, and whoever asks waits for it, so a change counts from the next use on. A read
// that fails leaves the last good one in use and is tried again at most every 30 seconds; before any
// good read a fixed use has no model, and says why instead of guessing one.
import { stat } from 'node:fs/promises';
import type { ReviewModels } from '../board/automation.ts';
import type { ModelChange, ModelItem, ModelRefusal, ModelRoute, ModelSettings, RouteKind } from '../board/model-settings.ts';
import type { ModelOptions } from '../board/models.ts';
import { agyModelIds, agyModelParts, agyOptionsNow } from './agy-models.ts';
import { agyEnv } from './agy-quota.ts';
import type { BoardConfig } from './config.ts';
import { runCommand } from './external.ts';

const READ_TIMEOUT_MS = 10_000;
const RETRY_MS = 30_000;
/** Past the longest a change takes: the model lists (20 s each) and one trial (60 s). */
const CHANGE_TIMEOUT_MS = 120_000;

/** The fixed uses the board itself has. */
export type BoardUse = 'voice-tidy' | 'translate' | 'claude-fallback' | 'review-claude' | 'review-codex' | 'voice-call';

interface Entry {
	client: string;
	model: string;
	default: string;
	/** Its name for the user; fixed uses only. */
	label?: string;
	/** Set by the host's file rather than the skill's table. */
	overridden: boolean;
}

interface Settings {
	models: Record<string, Entry>;
	uses: Record<string, Entry>;
	routes: Record<string, Partial<Record<RouteKind, ModelRoute>>>;
	/** What is wrong with the host's file, in words for the user. */
	notices: string[];
	problems: ModelSettings['problems'];
	/** `default` without a file, `file`, or what a broken one is replaced by: `copy`, `fallback`. */
	state: string;
	version: string;
	/** The two files the answer was made from. */
	files: string[];
}

interface Read {
	/** The last good read; null before there is one. */
	settings: Settings | null;
	/** Why the latest read failed; null when it did not. */
	failure: string | null;
}

interface State extends Read {
	stamp: string;
	failed: { at: number; stamp: string } | null;
	running: { stamp: string; done: Promise<void> } | null;
}

type Config = Pick<BoardConfig, 'modelConfigCommand' | 'modelConfigPath' | 'now'>;

const states = new WeakMap<object, State>();

async function stampOf(settings: Settings | null): Promise<string> {
	const marks = (settings?.files ?? []).map((file) =>
		stat(file, { bigint: true }).then(
			(found) => `${found.mtimeNs}:${found.size}:${found.ino}`,
			(error: NodeJS.ErrnoException) => error.code ?? 'unknown'
		)
	);
	return (await Promise.all(marks)).join(' ');
}

function parse(text: string): Settings | null {
	try {
		const answer = JSON.parse(text);
		const entries = (value: unknown) => Object.values(value as Record<string, Entry>);
		const usable = [...entries(answer.models), ...entries(answer.uses)].every((entry) => typeof entry.client === 'string' && typeof entry.model === 'string');
		if (answer.ok !== true || !usable || !Array.isArray(answer.notices)) return null;
		const { models, uses, routes, notices, problems, state, version } = answer;
		return { models, uses, routes, notices, problems, state, version, files: [String(answer.path), String(answer.defaults_path)] };
	} catch {
		return null;
	}
}

/** Run `model_config.py`, with the clients it asks within its reach and agy's login in its sight. */
const ask = (command: string[], config: Config, args: string[], timeoutMs: number) =>
	runCommand(command, args, { timeoutMs, killGroup: true, env: { ...agyEnv(), PATH: config.modelConfigPath } });

async function run(config: Config, state: State, stamp: string): Promise<void> {
	let failure: string | null = null;
	if (!config.modelConfigCommand) failure = '看板沒有讀取模型設定的指令';
	else {
		const answer = await ask(config.modelConfigCommand, config, ['show'], READ_TIMEOUT_MS);
		const settings = answer.failure === null ? parse(answer.stdout) : null;
		if (settings) {
			// Marks taken before the read, so a change made during it is read again. The first read is
			// what names the files: it leaves no marks of them, and a second one follows.
			state.stamp = stamp;
			state.settings = settings;
		} else failure = answer.timedOut ? `逾時，超過 ${READ_TIMEOUT_MS / 1000} 秒` : (answer.failure ?? '讀取指令的回應格式錯誤');
	}
	state.failure = failure;
	state.failed = failure === null ? null : { at: config.now(), stamp };
	if (failure !== null) console.error(`[model-config] reading the model settings failed: ${failure}`);
}

async function read(config: Config): Promise<Read> {
	let state = states.get(config);
	if (!state) states.set(config, (state = { settings: null, failure: null, stamp: '', failed: null, running: null }));
	for (;;) {
		const stamp = await stampOf(state.settings);
		if (state.running) {
			// One already on its way may have started before the latest change: looked at again after it.
			await state.running.done;
			continue;
		}
		if (state.settings && state.stamp === stamp) return { settings: state.settings, failure: null };
		if (state.failed?.stamp === stamp && Math.abs(config.now() - state.failed.at) < RETRY_MS) return { settings: state.settings, failure: state.failure };
		const running = { stamp, done: run(config, state, stamp).finally(() => (state.running = null)) };
		state.running = running;
		await running.done;
	}
}

/** The model of one fixed use now, or why there is none. */
export async function modelFor(config: Config, use: BoardUse): Promise<{ ok: true; model: string } | { ok: false; reason: string }> {
	const { settings, failure } = await read(config);
	const model = settings?.uses[use]?.model;
	return model ? { ok: true, model } : { ok: false, reason: `無法讀取模型設定：${failure ?? `沒有「${use}」這個用途`}` };
}

/** The model a task's checking agent gets when none is chosen, for each client. */
export async function reviewModels(config: Config): Promise<ReviewModels> {
	const [claude, codex] = [await modelFor(config, 'review-claude'), await modelFor(config, 'review-codex')];
	if (!claude.ok) return { failure: claude.reason };
	return codex.ok ? { claude: claude.model, codex: codex.model } : { failure: codex.reason };
}

/** The one list every model menu offers and every request is checked against: the built-in (or
 *  `LAT_BOARD_MODEL_OPTIONS`) one with the models of the host's file added, and what the user should
 *  know when that file or its reading has a problem. */
export async function modelOptionsNow(config: Config & Parameters<typeof agyOptionsNow>[0]): Promise<{ options: ModelOptions; notice: string | null }> {
	const { settings, failure } = await read(config);
	const options = { ...agyOptionsNow(config) };
	for (const entry of settings ? [...Object.values(settings.models), ...Object.values(settings.uses)] : []) {
		if (!entry.overridden || !(entry.client in options)) continue;
		const client = entry.client as keyof ModelOptions;
		// agy's settings name the effort too; its menu lists the model without it.
		const model = client === 'agy' ? agyModelParts(entry.model).model : entry.model;
		if (!options[client].models.includes(model)) options[client] = { ...options[client], models: [...options[client].models, model] };
	}
	const failed = failure && `無法讀取模型設定，${settings ? '沿用上次的結果' : '選單可能缺少自訂的模型'}（${failure}）`;
	return { options, notice: failed || settings?.notices.join('；') || null };
}

/** The `--model` that `LAT_BOARD_HAIKU_COMMAND` gives the Claude fallback itself, which goes before
 *  the host's settings; null when it gives none. */
export function givenFallback(config: Pick<BoardConfig, 'haikuCommand'>): string | null {
	const command = config.haikuCommand;
	const at = command.findIndex((part) => part === '--model' || part.startsWith('--model='));
	if (at < 0) return null;
	return command[at] === '--model' ? (command[at + 1] ?? '') : command[at].slice('--model='.length);
}

type PageConfig = Config & Pick<BoardConfig, 'haikuCommand'> & Parameters<typeof modelOptionsNow>[0];

/** Everything the settings dialog's 模型 category shows, or why nothing could be read yet. */
export async function modelSettingsNow(config: PageConfig): Promise<{ ok: true; settings: ModelSettings } | { ok: false; reason: string }> {
	const { settings, failure } = await read(config);
	if (!settings) return { ok: false, reason: failure ?? '原因不明' };
	const offered = (await modelOptionsNow(config)).options;
	const items = (section: 'models' | 'uses'): ModelItem[] =>
		Object.entries(settings[section]).map(([name, entry]) => {
			const given = section === 'uses' && name === 'claude-fallback' ? givenFallback(config) : null;
			return {
				item: `${section}.${name}`,
				label: entry.label ?? name,
				client: entry.client,
				model: entry.model,
				default: entry.default,
				overridden: entry.overridden,
				fixedBy: given === null ? null : { name: 'LAT_BOARD_HAIKU_COMMAND', model: given }
			};
		});
	const models = items('models');
	const uses = items('uses');
	const options: Record<string, string[]> = {};
	for (const { client, model, default: usual } of [...models, ...uses]) {
		// agy's names here carry the effort, which the list its own menu shows leaves out.
		options[client] ??= client === 'agy' ? [...agyModelIds(config)] : client in offered ? [...offered[client as keyof ModelOptions].models] : [];
		for (const name of [usual, model]) if (!options[client].includes(name)) options[client].push(name);
	}
	const broken = settings.problems.length > 0;
	return {
		ok: true,
		settings: {
			version: settings.version,
			path: settings.files[0],
			problems: settings.problems.map(({ line, message }) => ({ line: line ?? null, message })),
			instead: broken ? (settings.state === 'copy' ? 'copy' : 'fallback') : null,
			// A broken file is told by its problems.
			notices: [...(failure === null ? [] : [`無法讀取模型設定，沿用上次的結果（${failure}）`]), ...(broken ? [] : settings.notices)],
			models,
			uses,
			routes: Object.entries(settings.routes).map(([task, kinds]) => ({ task, kinds })),
			options
		}
	};
}

/** Save one change through `model_config.py`, which checks that the model exists and that the file is
 *  still the one the page showed. */
export async function changeModel(config: PageConfig, { item, model, version }: ModelChange): Promise<{ ok: true; settings: ModelSettings } | { ok: false; refusal: ModelRefusal }> {
	const failed = (message: string) => ({ ok: false, refusal: { code: 'failed', message } }) as const;
	if (!config.modelConfigCommand) return failed('看板沒有讀取模型設定的指令');
	// The command would take the first for an option of its own, and cannot be given the second.
	if (model?.startsWith('-') || model?.includes('\0')) return { ok: false, refusal: { code: 'invalid', message: `${JSON.stringify(model)} 格式錯誤` } };
	const args = model === null ? ['restore', item] : ['set', item, model];
	const run = await ask(config.modelConfigCommand, config, [...args, '--expect', version], CHANGE_TIMEOUT_MS);
	let answer: { ok?: unknown; error?: ModelRefusal } | null = null;
	try {
		answer = JSON.parse(run.stdout);
	} catch {
		// It ended before it could answer: its own reason is all there is.
	}
	if (answer?.ok === true) {
		const { failure } = await read(config);
		const now = await modelSettingsNow(config);
		// The last good read, from before this change, must not pass for what was saved.
		return failure === null && now.ok ? now : { ok: false, refusal: { code: 'unread', message: failure ?? '原因不明' } };
	}
	if (typeof answer?.error?.code !== 'string') return failed(run.failure ?? '指令的回應格式錯誤');
	const { code, reason, message } = answer.error;
	return { ok: false, refusal: { code, ...(reason ? { reason } : {}), message } };
}
