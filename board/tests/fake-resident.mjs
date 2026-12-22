// @ts-nocheck
// A resident agent that follows status format version 1 (#1009), and the board's systemctl, both
// kept in the files of one folder a test writes: `<name>.json` the status, `<name>.plan` how the
// commands behave, `services.json` each user service's state.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, kind, ...args] = process.argv.slice(2);
const read = (file, fallback) => (existsSync(join(dir, file)) ? JSON.parse(readFileSync(join(dir, file), 'utf8')) : fallback);
const save = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value));
const call = (words) => appendFileSync(join(dir, 'calls'), `${words}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (words) => {
	console.error(words);
	process.exit(1);
};

if (kind === 'systemctl') {
	const [user, verb, service, property] = args;
	if (args.length !== (verb === 'restart' ? 3 : 4) || user !== '--user' || !service?.endsWith('.service')) fail(`unexpected systemctl: ${args.join(' ')}`);
	const services = read('services.json', {});
	if (verb === 'show' && property === '--property=LoadState') console.log(`LoadState=${service in services ? 'loaded' : 'not-found'}`);
	else if (verb === 'show' && property === '--property=ActiveState') console.log(`ActiveState=${services[service] ?? 'inactive'}`);
	else if (verb === 'restart' && property === undefined) {
		call(`restart ${service}`);
		if (!(service in services)) fail(`Unit ${service} not found.`);
		if (read('restart.plan', {}).fail) fail('Job failed.');
		save('services.json', { ...services, [service]: 'active' });
	} else fail(`unexpected systemctl: ${args.join(' ')}`);
} else {
	const [name, ...rest] = args;
	if (rest.length || !['status', 'pause', 'resume'].includes(kind)) fail(`unexpected: ${kind} ${args.join(' ')}`);
	call(`${kind} ${name}`);
	const plan = read(`${name}.plan`, {})[kind] ?? {};
	// Taken before the wait, as a slow command reports what it saw when it began.
	const text = kind === 'status' ? (plan.print ?? readFileSync(join(dir, `${name}.json`), 'utf8')) : '';
	if (plan.sleepMs) await sleep(plan.sleepMs);
	if (plan.fail) fail(plan.fail);
	if (kind === 'status') process.stdout.write(plan.bytes ? 'x'.repeat(plan.bytes) : text);
	else if (!plan.ignore) save(`${name}.json`, { ...read(`${name}.json`, {}), paused: kind === 'pause' });
	if (plan.exit) process.exit(plan.exit);
}
