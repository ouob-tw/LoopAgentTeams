// @ts-nocheck
// A resident agent that follows status format version 1 (#1009), and the board's systemctl, both
// kept in the files of one folder a test writes: `<name>.json` the status, `<name>.plan` how the
// commands behave, `services.json` each user service's state, `<name>.conversations.json` what the
// optional conversations command prints and `<name>.sent` each request the send command took, once.
// `<name>.permissions.json` is what the optional permissions command prints; the one that sets them
// changes it, with a new revision (#1068).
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

if (kind === 'send') {
	const [name, ...rest] = args;
	if (rest.length) fail(`unexpected: send ${args.join(' ')}`);
	const request = JSON.parse(readFileSync(0, 'utf8'));
	call(`send ${name} ${request.requestId}`);
	const plan = read(`${name}.plan`, {}).send ?? {};
	if (plan.fail) fail(plan.fail);
	const sent = read(`${name}.sent`, []);
	const duplicate = sent.some((each) => each.requestId === request.requestId);
	if (!duplicate) save(`${name}.sent`, [...sent, request]);
	// Taken, but the answer comes too late or not as agreed.
	if (plan.sleepMs) await sleep(plan.sleepMs);
	process.stdout.write(plan.print ?? JSON.stringify({ version: 1, status: duplicate ? 'duplicate' : 'accepted', held: plan.held ?? null }));
} else if (kind === 'set-permission') {
	const [name, ...rest] = args;
	if (rest.length) fail(`unexpected: set-permission ${args.join(' ')}`);
	const request = JSON.parse(readFileSync(0, 'utf8'));
	call(`set-permission ${name} ${JSON.stringify(request)}`);
	const plan = read(`${name}.plan`, {})['set-permission'] ?? {};
	if (plan.fail) fail(plan.fail);
	const file = `${name}.permissions.json`;
	const known = read(file, null);
	const subject = known.subjects.find((each) => each.ref === request.ref) ?? null;
	const cell = subject?.abilities[request.ability];
	const answer = (result, reason = null) => ({ version: 1, result, reason, subject });
	let answered;
	if (plan.refuse) answered = answer('refused', plan.refuse);
	else if (!cell) answered = answer('refused', '找不到這個對象或項目');
	else if (subject.revision !== request.revision) answered = answer('conflict', plan.conflictReason ?? null);
	else if (!cell.can_change) answered = answer('refused', cell.reason);
	else if (cell.on === request.on) answered = answer('unchanged');
	else {
		cell.on = request.on;
		subject.revision += '+';
		save(file, known);
		answered = answer('changed');
	}
	// Changed, but the answer comes too late or not as agreed.
	if (plan.sleepMs) await sleep(plan.sleepMs);
	process.stdout.write(plan.print ?? JSON.stringify(answered));
} else if (kind === 'systemctl') {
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
	if (rest.length || !['status', 'pause', 'resume', 'conversations', 'permissions'].includes(kind)) fail(`unexpected: ${kind} ${args.join(' ')}`);
	call(`${kind} ${name}`);
	const plan = read(`${name}.plan`, {})[kind] ?? {};
	// Taken before the wait, as a slow command reports what it saw when it began.
	const reports = { status: `${name}.json`, conversations: `${name}.conversations.json`, permissions: `${name}.permissions.json` }[kind];
	const text = reports ? (plan.print ?? readFileSync(join(dir, reports), 'utf8')) : '';
	if (plan.sleepMs) await sleep(plan.sleepMs);
	if (plan.fail) fail(plan.fail);
	if (reports) process.stdout.write(plan.bytes ? 'x'.repeat(plan.bytes) : text);
	else if (!plan.ignore) save(`${name}.json`, { ...read(`${name}.json`, {}), paused: kind === 'pause' });
	if (plan.exit) process.exit(plan.exit);
}
