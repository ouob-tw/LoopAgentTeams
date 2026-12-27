// Stands in for a resumed agy, run by fake-hcom.mjs under the name `agy` with the arguments hcom would
// give it (`agyClient` in its plan). It does what agy 1.6.4 was seen to do: holds
// `presence/<conversation>.lock` open, starts in the mode its arguments give (its settings' `auto`
// without one), and writes what is typed into it to the conversation's record, after `/plan` in plan
// mode. The status line recorder's file is written as the real one writes it.
//   - `mode`, `skip`: what it says instead of what its arguments give; `silent`: it says nothing.
//   - `prompt`: as in fake-hcom.mjs, for the text typed in.
// It ends when hcom no longer lists its conversation, the test's folder is gone, or after a minute.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promptArrives } from './fake-prompt.mjs';

const { board, lists, session, name, pane, prompt = {}, hcomDir, ...says } = JSON.parse(process.env.FAKE_AGY ?? '{}');
const args = process.argv.slice(2);
const replace = (/** @type {string} */ file, /** @type {unknown} */ value) => {
	writeFileSync(`${file}.${process.pid}`, JSON.stringify(value));
	renameSync(`${file}.${process.pid}`, file);
};
const typedFile = join(board, 'inject-typed.jsonl');
const typed = () => (existsSync(typedFile) ? readFileSync(typedFile, 'utf8').split('\n').slice(0, -1) : []);
let taken = typed().length;

mkdirSync(join(board, 'presence'), { recursive: true });
openSync(join(board, 'presence', `${session}.lock`), 'a');
const herdrFile = join(lists, 'herdr.json');
const herdr = JSON.parse(readFileSync(herdrFile, 'utf8'));
const self = { pid: process.pid, name: 'agy', argv: ['agy', ...args] };
replace(herdrFile, { ...herdr, processes: { ...herdr.processes, [pane]: { pane_id: pane, shell_pid: 1, foreground_process_group_id: process.pid, foreground_processes: [self] } } });
mkdirSync(join(board, 'processes'), { recursive: true });
symlinkSync(`/proc/${process.pid}`, join(board, 'processes', String(process.pid)));

let mode = 'auto';
if (args.some((arg, at) => args[at - 1] === '--settings' && JSON.parse(arg).agentMode === '')) mode = 'request-review';
const flag = args.findLast((arg, at) => args[at - 1] === '--mode' || arg.startsWith('--mode='))?.replace('--mode=', '');
if (flag && ['accept-edits', 'auto', 'plan'].includes(flag)) mode = flag;
// The last one counts, as agy reads it.
const skipFlag = args.findLast((arg) => /^--?dangerously-skip-permissions(=|$)/.test(arg));
const skips = skipFlag !== undefined && !/=(0|f|false)$/i.test(skipFlag);
if (!says.silent) {
	mkdirSync(join(board, 'usage'), { recursive: true });
	replace(join(board, 'usage', `${session}.json`), {
		session_id: session,
		observed_at: Math.floor(Date.now() / 1000),
		agy: { pid: process.pid, skip: says.skip ?? skips, sandbox: args.includes('--sandbox'), settings: args.some((arg, at) => args[at - 1] === '--settings' && arg !== '{"agentMode":""}'), mode: says.mode ?? mode }
	});
}

const started = Date.now();
if (says.exitDelayMs) process.once('SIGTERM', () => setTimeout(() => process.exit(), says.exitDelayMs));
setInterval(() => {
	let listed = false;
	try {
		listed = JSON.parse(readFileSync(join(lists, 'hcom-added.json'), 'utf8')).some((/** @type {any} */ agent) => agent.session_id === session);
	} catch {
		// Gone with the test's plan.
	}
	if ((!listed && !says.staysUnlinked) || Date.now() - started > 60_000) process.exit();
	for (const line of typed().slice(taken)) {
		taken++;
		if (prompt.silent) continue;
		const job = { dir: board, lists, session, name, pane, text: `${mode === 'plan' ? '/plan ' : ''}${JSON.parse(line).text}`, lost: !!prompt.lost, waitMs: (prompt.lost ? prompt.afterMs : prompt.delayMs) ?? 0, hcomDir };
		if (!job.waitMs && !job.lost) promptArrives(job);
		else spawn(process.execPath, [new URL('./fake-prompt.mjs', import.meta.url).pathname, JSON.stringify(job)], { detached: true, stdio: 'ignore' }).unref();
	}
}, 100);
