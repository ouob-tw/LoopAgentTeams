// The model families the forms offer agy, from `agy models` (#944). agy lists each family once per
// effort (`gemini-4-neon-high`, `gemini-4-neon-low`, ...); `--model` takes the family and `--effort`
// the level, so the list is the families in the order agy gives them, without its orchestrators. Read in the background and
// kept for an hour; until a read succeeds, or when `LAT_BOARD_MODEL_OPTIONS` sets agy's list, or
// without an agy command (`agyCommand`), the built-in list stands.
import type { ModelOptions } from '../board/models.ts';
import type { BoardConfig } from './config.ts';
import { agyModelParts } from './agy-transcript.ts';
import { runCommand } from './external.ts';

const KEEP_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const READ_TIMEOUT_MS = 30_000;

/** The families in `agy models` output: one model per line, its ID first. */
export function agyFamilies(output: string): string[] {
	const families: string[] = [];
	for (const line of output.split('\n')) {
		const id = line.split('\t')[0].trim();
		// An orchestrator is agy's plan-and-execute pairing of two models, set up in its own /model.
		if (!/^[a-z0-9][a-z0-9.-]*$/.test(id) || id.includes('orchestrator')) continue;
		const { model } = agyModelParts(id);
		if (!families.includes(model)) families.push(model);
	}
	return families;
}

const read = new WeakMap<object, { at: number; models: string[] | null; running: boolean }>();

/** The lists to offer now: the config's, with agy's models from its latest `agy models` read. A
 *  read that is due starts in the background; this one answers with what is known. */
export function modelOptionsNow(config: Pick<BoardConfig, 'modelOptions' | 'agyCommand' | 'agyModelsFixed'>): ModelOptions {
	if (!config.agyCommand || config.agyModelsFixed) return config.modelOptions;
	let state = read.get(config);
	if (!state) read.set(config, (state = { at: 0, models: null, running: false }));
	const due = Date.now() - state.at > (state.models ? KEEP_MS : RETRY_MS);
	if (due && !state.running) {
		const kept = state;
		kept.running = true;
		void runCommand(config.agyCommand, ['models'], { timeoutMs: READ_TIMEOUT_MS })
			.then((run) => {
				const families = run.failure ? [] : agyFamilies(run.stdout);
				if (families.length) kept.models = families;
			})
			.catch(() => undefined)
			.finally(() => {
				kept.at = Date.now();
				kept.running = false;
			});
	}
	return state.models ? { ...config.modelOptions, agy: { ...config.modelOptions.agy, models: state.models } } : config.modelOptions;
}
