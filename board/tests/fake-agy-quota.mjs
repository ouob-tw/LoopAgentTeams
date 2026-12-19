// Stands in for agy's quota commands, so tests never run the real one (which goes online). As
// strict as it: without SSH_CONNECTION it looks in the keyring and finds no login, and it refuses
// any other arguments. <dir>/agy.json holds `email` (null: signed out), `usage` (the printed
// `command.data`), or `usageExit`. Each call's arguments go to <dir>/agy-calls.jsonl.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, ...args] = process.argv.slice(2);
appendFileSync(join(dir, 'agy-calls.jsonl'), JSON.stringify(args) + '\n');
const file = join(dir, 'agy.json');
const plan = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { email: null };
const signedIn = plan.email && process.env.SSH_CONNECTION;
/** @param {string} text */
const fail = (text) => {
	process.stderr.write(`${text}\n`);
	process.exit(1);
};
if (args.join(' ') === 'login --status') {
	if (!signedIn) fail("Error: not signed in; run 'agy login' to sign in");
	console.log(`Signed in as ${plan.email} (Google OAuth).`);
} else if (args.join(' ') === 'usage --json') {
	if (!signedIn) fail('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.');
	if (plan.usageExit) fail('Error: upstream text SECRET');
	console.log(JSON.stringify({ conversation_id: '', status: 'SUCCESS', command: { name: 'usage', data: plan.usage } }));
} else if (args.join(' ') === 'models') console.log('gemini-4-neon-high\tGemini Neon (High)');
else fail('Error: unknown arguments');
