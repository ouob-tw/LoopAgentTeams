// The model families the forms offer agy, from `agy models` (#944). agy lists each family once per
// effort (`gemini-4-neon-high`, `gemini-4-neon-low`, ...); `--model` takes the family and `--effort`
// the level, so the list is the families in the order agy gives them, without its orchestrators. Read in the background and
// kept for an hour; until a read succeeds, or when `LAT_BOARD_MODEL_OPTIONS` sets agy's list, or
// without an agy command (`agyCommand`), the built-in list stands.
import { agyInputFrame } from '../board/permissions.ts';
import type { ModelOptions } from '../board/models.ts';
import { agyEnv } from './agy-quota.ts';
import type { BoardConfig } from './config.ts';
import { runCommand } from './external.ts';

const EFFORT_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max)$/;

/** A model as `agy models` lists it, `gemini-4-neon-high`, as the family `--model` takes and its effort. */
export function agyModelParts(model: string): { model: string; effort: string | null } {
	const suffix = EFFORT_SUFFIX.exec(model);
	return suffix ? { model: model.slice(0, suffix.index), effort: suffix[1] } : { model, effort: null };
}

const KEEP_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const READ_TIMEOUT_MS = 30_000;

/** The models in `agy models` output: one per line, its ID first. An orchestrator is agy's
 *  plan-and-execute pairing of two models, set up in its own /model. */
const agyIds = (output: string): string[] =>
	output
		.split('\n')
		.map((line) => line.split('\t')[0].trim())
		.filter((id) => /^[a-z0-9][a-z0-9.-]*$/.test(id) && !id.includes('orchestrator'));

/** The families in `agy models` output. */
export const agyFamilies = (output: string): string[] => [...new Set(agyIds(output).map((id) => agyModelParts(id).model))];

/** Each family's display name without its effort, as `agy models` shows it (`Gemini Neon` for `gemini-4-neon`). */
export function agyDisplayNames(output: string): Record<string, string> {
	const names: Record<string, string> = Object.create(null);
	for (const line of output.split('\n')) {
		const [id = '', label = ''] = line.split('\t').map((part) => part.trim());
		if (!id || id.includes('orchestrator')) continue;
		const name = /^(.*?)\s*\([^)]*\)$/.exec(label)?.[1];
		if (name) {
			const family = agyModelParts(id).model;
			names[name] = name in names && names[name] !== family ? '' : family;
		}
	}
	return names;
}

const read = new WeakMap<object, { at: number; models: string[] | null; ids: string[]; names: Record<string, string>; running: boolean }>();

/** The families by display name from the latest `agy models` read: empty until one succeeds. */
export const agyFamilyNames = (config: object): Record<string, string> => read.get(config)?.names ?? {};

/** The models with their efforts, as `agy models` lists them, from its latest read; empty until one succeeds. */
export const agyModelIds = (config: object): string[] => read.get(config)?.ids ?? [];

/** The lists without the host's model settings (`model-config.ts` adds those): the config's, with agy's models from its latest `agy models` read. A
 *  read that is due starts in the background; this one answers with what is known. */
export function agyOptionsNow(config: Pick<BoardConfig, 'modelOptions' | 'agyCommand' | 'agyModelsFixed'>): ModelOptions {
	if (!config.agyCommand || config.agyModelsFixed) return config.modelOptions;
	let state = read.get(config);
	if (!state) read.set(config, (state = { at: 0, models: null, ids: [], names: {}, running: false }));
	const due = Date.now() - state.at > (state.models ? KEEP_MS : RETRY_MS);
	if (due && !state.running) {
		const kept = state;
		kept.running = true;
		void runCommand(config.agyCommand, ['models'], { timeoutMs: READ_TIMEOUT_MS, env: agyEnv() })
			.then((run) => {
				const families = run.failure ? [] : agyFamilies(run.stdout);
				if (families.length) {
					kept.models = families;
					kept.ids = agyIds(run.stdout);
					kept.names = agyDisplayNames(run.stdout);
				}
			})
			.catch(() => undefined)
			.finally(() => {
				kept.at = Date.now();
				kept.running = false;
			});
	}
	return state.models ? { ...config.modelOptions, agy: { ...config.modelOptions.agy, models: state.models } } : config.modelOptions;
}


// The footer can omit the generation between the provider and the family. Version
// components after the family stay part of the name, including dots in display labels.
const agyLabelKey = (value: string) => value.toLowerCase().trim().replace(/[ .-]+/g, '-');

function agyFooterFamily(config: object, label: string, offered: readonly string[]): string | undefined {
	const key = agyLabelKey(label);
	const matches = new Set(offered.filter((id) => {
		const full = agyLabelKey(id);
		return full === key || full.replace(/^([a-z]+)-\d+-(?=[a-z])/, '$1-') === key;
	}));
	for (const [name, model] of Object.entries(agyFamilyNames(config))) {
		if (agyLabelKey(name) !== key) continue;
		if (!model) return undefined;
		matches.add(model);
	}
	return matches.size === 1 ? matches.values().next().value : undefined;
}

const paneEfforts: Readonly<Record<string, string>> = { L: 'low', M: 'medium', H: 'high', XH: 'xhigh', MAX: 'max' };

/** Accept only the complete status row attached to the current input frame, never a row in history. */
export function agyPaneSettingsMatch(config: object, screen: string, expected: { model: string | null; effort: string | null }, offered: readonly string[]): boolean {
	const frame = agyInputFrame(screen);
	if (!frame) return false;
	const footer = screen.trimEnd().split('\n')[frame.end + 1];
	const separator = footer.indexOf(' · ');
	if (separator < 0) return false;
	const match = /^(.+?) ([A-Z]+)$/.exec(footer.slice(0, separator));
	if (!match) return false;
	const [ , label, effort] = match;
	if (/[⋯…]|\.\.\./.test(label)) return false;
	const model = agyFooterFamily(config, label, offered);
	const level = paneEfforts[effort];
	return !!model && !!level && (expected.model === null || model === expected.model) &&
		(expected.effort === null || level === expected.effort);
}
