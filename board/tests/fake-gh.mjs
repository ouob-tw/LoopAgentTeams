// Stands in for the GitHub CLI, so tests never reach GitHub. Each call's arguments are logged to
// <dir>/gh-calls.jsonl. <dir>/gh.json maps a repository to its newest ticket number; a repository
// it does not name, or a missing file, fails as gh does when it cannot connect.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, ...args] = process.argv.slice(2);
appendFileSync(join(dir, 'gh-calls.jsonl'), JSON.stringify(args) + '\n');
const file = join(dir, 'gh.json');
const newest = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const repo = /^repos\/([^/]+\/[^/]+)\/issues\?/.exec(args[1] ?? '')?.[1] ?? '';
if (args[0] !== 'api' || newest[repo] === undefined) {
	process.stderr.write('error connecting to api.github.com\n');
	process.exit(1);
}
process.stdout.write(`${newest[repo]}\n`);
