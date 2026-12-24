// Stands in for the `claude`, `codex` and `agy` that hcom-spawn's `model_config.py` asks whether a
// model exists: `node fake-model-clients.mjs <dir> <client> <its arguments>`. Lists a few models as the
// real `codex debug models` and `agy models` do; a trial goes by the model's name: `…-nope` is
// refused in the words Claude Code printed on 2026-12-25 (skills/local/hcom-spawn/tests/
// test_model_config.py), `…-limit` ends at the usage limit, `…-slow` answers once <dir>/go exists, and
// anything else answers. Logs each trial to <dir>/model-trials.jsonl.
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const [dir, client, ...args] = process.argv.slice(2);
if (args.join(' ') === 'debug models') {
	const supported_reasoning_levels = ['low', 'medium', 'high', 'xhigh'].map((effort) => ({ effort }));
	const weak = { slug: 'gpt-9-weak', visibility: 'list', supported_reasoning_levels: [{ effort: 'minimal' }] };
	console.log(JSON.stringify({ models: [...['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-9-sol'].map((slug) => ({ slug, visibility: 'list', supported_reasoning_levels })), weak] }));
	process.exit();
}
// The real agy looks for its login in a file only when it believes it runs over SSH, and otherwise in a
// keyring that has none on this host (seen on 2026-12-25 with the environment of the board's service).
if (client === 'agy' && !process.env.SSH_CONNECTION) {
	console.error('Error: Please sign in to view available models. Launch the CLI without arguments to sign in.');
	process.exit(1);
}
if (args.join(' ') === 'models') {
	console.log('Fetching available models...\ngemini-4-hydrogen-medium\tGemini Hydrogen (Medium)\ngemini-4-neon-medium\tGemini Neon (Medium)\ngemini-4-neon-high\tGemini Neon (High)');
	process.exit();
}
// The board asks agy for its quota too: no answer.
if (!args.includes('--model')) process.exit(1);
const model = args[args.indexOf('--model') + 1];
appendFileSync(join(dir, 'model-trials.jsonl'), JSON.stringify({ client, model }) + '\n');
while (model.endsWith('-slow') && !existsSync(join(dir, 'go'))) await new Promise((resolve) => setTimeout(resolve, 50));
const said = model.endsWith('-nope')
	? `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.`
	: model.endsWith('-limit')
		? "You've hit your limit · resets 3pm (Asia/Taipei)"
		: null;
console.log(JSON.stringify({ type: 'result', is_error: said !== null, api_error_status: null, result: said ?? 'ok' }));
process.exitCode = said === null ? 0 : 1;
