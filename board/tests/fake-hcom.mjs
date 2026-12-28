// Stands in for `hcom`, so tests never start or resume a real agent. Each launch or resume (`r`)
// is logged to <dir>/hcom-calls.jsonl with its arguments and the Herdr workspace and tag it was
// given through the environment. What it prints and how it exits follow <dir>/hcom.json:
//   - `names`: the agent name each call in turn reports (default `agent<n>`); null prints no `Names:` line.
//   - `stdout`, `stderr`, `exit`: replace the launch output, add an error, set the exit code.
//   - `sleepMs`: wait this long after printing, before exiting.
//   - `prompt`: what becomes of a resume's first message once its client is up (`resumed`): recorded in
//     <dir>/transcripts/<session>.jsonl at once, as a real client does; `{ delayMs }` that much later;
//     `{ lost: true, afterMs }` never: the client is gone from both lists after `afterMs`, with hcom's
//     "database is locked" in its log; `{ silent: true }` never, the client running on.
//   - `sessionLateMs`: Herdr lists the resumed client without its session for that long, as a slow Codex.
//   - `listDelayMs`: `list` waits this long before printing, holding back a read of the board.
//   - `listBarrier: { ready, release }`: signals after capturing the list, then waits before printing.
//   - `agyClient`: a resume starts this stand-in for agy (`fake-agy.mjs`, which has its fields), with the
//     arguments of the session's last `stopped` event and the resume's own, as hcom gives them.
//   - `resumed`: an agent a resume adds to the agent list, as `list --json` prints one.
//   - `resumedHerdr`: an agent a resume adds to the fake Herdr's <dir>/herdr.json, as `agent list`
//     prints one, with its pane (in the agent's workspace and folder) and, when herdr.json lists
//     tabs, its tab at the end. Without it, a `resumed`
//     agent with a session is added in its pane (or a new one) of the workspace hcom was given,
//     unless `resumedExits` is set: then hcom lists it, but nothing runs in Herdr.
//   - `resumeDelayMs`: a resume waits this long before anything it adds shows.
//   - `resumedElsewhere`: a resume with `--terminal herdr-reuse` ends up in the pane `resumedHerdr` names anyway.
//   - `resumedProcess`: what the fake Herdr's `processes` then has for the pane a resume ran in.
//   - `resumedScreen`: what the fake Herdr's `screens` then has for the pane a resume ran in.
//   - `readOnly`: a file a resume makes read-only while it runs, so the board cannot write it.
//   - `launched`, `launchedHerdr`: per launch in turn (not a resume), the agent it adds to the
//     agent list like `resumed`, and the Herdr agent (or a list of them) it adds to the fake
//     Herdr's <dir>/herdr.json with its pane and, from `tab_label`, its tab at the end; null adds none.
// A launch with `--tag <tag>` lists its `launched` agent as `<tag>-<name>`, with `base_name` and `tag`, as hcom does.
// `launchLocked: { tagPrefix, times }`: the first `times` launches whose `--tag` starts with `tagPrefix` fail
// with `database is locked (attempt n)`, each leaving a listed agent with that tag and no terminal, as hcom does.
// `launchGivesUp: { times, detail, afterMs, waits }`: the first `times` launches open a tab labelled with the name they
// print (`gone<n>`) in the fake Herdr, its pane at a shell, and fail as hcom 0.7.31 does for a caller that is no agent:
// exit code 0 at once, the agent `launching` in the list, then (`afterMs` later) `launch_failed` with `detail` and no
// pane. With `waits`, as for a caller hcom waits for: exit code 1, the reason on standard output.
// Each launch or resume also logs to <dir>/hcom-env.jsonl the names of the variables it got that
// look like an agent's, hcom's or Herdr's own (HCOM_*, CLAUDE*, CODEX_*, HERDR_*, AI_AGENT), and
// the values of those it must still get (HCOM_DIR, CODEX_HOME, HERDR_SOCKET_PATH, HOME, PATH), with
// the command it ran (`r`, `kill`, or the client launched), so tests can check what of a calling
// agent's shell reaches hcom.
// `list --json` is logged to <dir>/hcom-list-calls.jsonl instead and prints `agents` plus those
// resumes added; `listFail: { exit, stderr }` acts out a failure. `listSeries` gives the agents of
// the next lists after it was written in turn, before `agents` takes over; an entry
// `{ fail: { exit, stderr } }` acts out a failure, and `{ agents, barrier }` holds that one list at a barrier.
// Without either, <dir>/hcom-running.json is listed: the
// test fixture keeps every controller it ever bound there, so none is closed unless a test says so.
// `acceptorListKill: <pid>`: the next list the board's task-proposal acceptor asks for (its parent
// runs task-proposal-acceptor.py) first kills that process (one the test started) and waits for it
// to be gone, as an agent ending while the acceptor checks it; the field is then taken off the plan.
// `kill.closes` names panes the kill closes besides the agent's own (an agent whose list entry has no pane).
// `kill <name>` is logged to hcom-calls.jsonl like a launch and follows `kill`: `exit`, `stderr`,
// `sleepMs` as above; unless `stays` is set, the agent leaves the list and its pane, with the
// Herdr agent in it, leaves the fake Herdr's <dir>/herdr.json, the way hcom closes it (its tab and
// workspace with it once they have no pane left, as Herdr does), and a
// `stopped` event by `cli` is added for it, with the agent's `launch_args` when it has them.
// `stop.herdrScreen` replaces the fake Herdr's `screens`, and `stop.herdrStatus` makes the fake Herdr list every agent in that status from then on, and
// `stop.launchArgs` adds a `stopped` event for the session with those arguments, as a stop records them.
// `stop <name>` is logged the same way and follows `stop` (`exit`, `stderr`, `sleepMs`, `stays`) like
// `kill`, but takes the agent off the list only, and before it sleeps (so a stop that runs out of time
// has still stopped it): its pane and Herdr agent stay, as `hcom stop` leaves them. `breaksList:
// { exit, stderr }` makes every list after it fail that way, as `listFail` does.
// An agent with `untracked: true` (never printed by `list`) is one `hcom start --as` registered again
// (hcom 0.7.31, seen with a disposable agent): hcom has no PID, launch arguments or launch context for
// it. `kill` refuses it with hcom's own words, which name it without its tag, and changes nothing;
// `stop` takes it off the list and adds a `stopped` event by `cli`, reason `external`, with null arguments.
// `kill.then`: the agents listed once a kill failed, as when a name is taken by another session then.
// `mustBeGone: [pid]`: `r` and a launch fail while one of these processes (the test's own) still runs,
// so no test passes with two clients on a session.
// `send` (the board's 任務提案 result messages) is logged to <dir>/hcom-send-calls.jsonl with its
// arguments, the text it read from standard input and the names of any HCOM_* variables (but
// HCOM_DIR) it got; `send: { exit, stderr, sleepMs }` makes it fail or wait before exiting. With
// `--json` it prints a receipt as hcom does, `{"delivered_to": [name], "event_id": 9000 + n}`.
// `config terminal --info` is logged to <dir>/hcom-config-calls.jsonl and lists the presets, with
// `herdr-reuse` among them only when `holdTerminal` is set; `configFail: [{ exit, stderr } | null, ...]`
// gives its next calls in turn, a failure or as usual. Every call is also logged, in the order they
// come, with the fake Herdr's, to <dir>/external-calls.jsonl. A launch or resume with
// `--terminal herdr-reuse` runs in the pane HCOM_REUSE_PANE names, and its tab, of the fake
// Herdr's <dir>/herdr.json instead of a new one; it fails, as the preset's `herdr pane run` would,
// without `holdTerminal` or when the fake Herdr does not list that pane.
// `events` (the board asks for `stopped` and `batch_launched` life events in full form, `--after` a time) prints the
// events of <dir>/hcom-events.jsonl, one JSON object per line as `hcom events --full` does, those
// at or after `--after` with one of the `--action`s asked for alone; it is logged to <dir>/hcom-events-calls.jsonl. `eventsFail:
// { exit, stderr }` acts out a failure; `eventsRaw` is printed instead of the events. With `--type status --agent
// <name>` it prints that agent's status events of the same file.
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { closePanes, nativeReadFault } from './fake-herdr.mjs';
import { promptArrives } from './fake-prompt.mjs';

/** Write a file whole, so a fake run alongside (the board reads the lists while a switch is
 *  followed) never reads it half written. */
function write(/** @type {string} */ file, /** @type {string} */ text) {
	writeFileSync(`${file}.${process.pid}`, text);
	renameSync(`${file}.${process.pid}`, file);
}

const [dir, ...args] = process.argv.slice(2);
appendFileSync(join(dir, 'external-calls.jsonl'), JSON.stringify(['hcom', ...args]) + '\n');
const planFile = join(dir, 'hcom.json');
const plan = existsSync(planFile) ? JSON.parse(readFileSync(planFile, 'utf8')) : {};
const addedFile = join(dir, 'hcom-added.json');
const added = () => (existsSync(addedFile) ? JSON.parse(readFileSync(addedFile, 'utf8')) : []);

/** Running by default: every controller the test fixture has had the fake helper list. */
/** @returns {{ name: string, session_id?: string | null, tool?: string }[]} */
function defaultAgents(folder = dir) {
	const runningFile = join(folder, 'hcom-running.json');
	return existsSync(runningFile) ? JSON.parse(readFileSync(runningFile, 'utf8')) : [];
}

// Some suites keep command logs in another folder. The binding fixture still records client types
// next to its board clock. An explicit tool in a planned hcom row always takes precedence.
const bindingAgents = () => defaultAgents(process.env.LAT_BOARD_CLOCK_FILE ? dirname(process.env.LAT_BOARD_CLOCK_FILE) : dir);

/** @param {{ ready: string, release: string } | undefined} barrier */
async function waitAt(barrier) {
	if (!barrier) return;
	writeFileSync(barrier.ready, 'ready');
	while (!existsSync(barrier.release)) await new Promise((resolve) => setTimeout(resolve, 10));
}

if (args[0] === 'list') {
	if (plan.removeGuardBeforeResume && existsSync(join(dir, 'agy-restart-replay-read'))) write(join(dir, 'home/.gemini/config/hooks.json'), '{}');
	appendFileSync(join(dir, 'hcom-list-calls.jsonl'), JSON.stringify(args) + '\n');
	if (plan.listFail) {
		process.stderr.write(plan.listFail.stderr ?? '');
		process.exit(plan.listFail.exit ?? 1);
	}
	// Taken from the plan as they are used: the board lists on every read too, so only lists after
	// the plan was written count.
	const herdrFile = join(dir, 'herdr.json');
	const fault = existsSync(herdrFile) && nativeReadFault(dir, JSON.parse(readFileSync(herdrFile, 'utf8')), 'hcom');
	const listed = plan.listSeries?.length ? plan.listSeries.shift() : (plan.agents ?? defaultAgents()).map((/** @type {any} */ agent) =>
		fault && agent.launch_context?.pane_id === fault.pane
			? { ...agent, ...(fault.kind === 'name' ? { name: 'substituted-agent' } : { status: 'active' }) } : agent);
	const defaults = bindingAgents();
	if (plan.listSeries) write(planFile, JSON.stringify(plan));
	if (fault?.kind === 'hcom listing') {
		process.stderr.write('test hcom listing temporarily unavailable');
		process.exit(1);
	}
	if (listed.fail) {
		process.stderr.write(listed.fail.stderr ?? '');
		process.exit(listed.fail.exit ?? 1);
	}
	if (plan.acceptorListKill) {
		let parent = '';
		try {
			parent = readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8');
		} catch {
			// No parent to read: not the acceptor.
		}
		if (parent.includes('task-proposal-acceptor.py')) {
			const pid = plan.acceptorListKill;
			delete plan.acceptorListKill;
			write(planFile, JSON.stringify(plan));
			process.kill(pid, 'SIGKILL');
			const gone = () => {
				try {
					return /^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
				} catch {
					return true;
				}
			};
			while (!gone()) await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}
	if (plan.listDelayMs) await new Promise((resolve) => setTimeout(resolve, plan.listDelayMs));
	// A user action during the registration read after the close has rechecked the pane.
	if (plan.closeInputChange) {
		const { after, late, pane, state } = plan.closeInputChange;
		const calls = readFileSync(join(dir, 'external-calls.jsonl'), 'utf8').trim().split('\n').slice(after).map((line) => JSON.parse(line));
		const paneRead = (/** @type {string[]} */ [kind, group, op]) => kind === 'herdr' && group === 'pane' && op === 'read';
		const reads = calls.filter(paneRead).length;
		const changed = join(dir, 'close-input-changed');
		if ((late ? reads >= 2 && paneRead(calls.at(-2) ?? []) : reads >= 1) && !existsSync(changed)) {
			const path = join(dir, 'herdr.json');
			const herdr = JSON.parse(readFileSync(path, 'utf8'));
			if (state === 'draft') herdr.screens[pane][0] = herdr.screens[pane][0].replace('\n>\n', '\n> unsent draft\n');
			else herdr.agents.find((/** @type {{ pane_id: string }} */ agent) => agent.pane_id === pane).agent_status = 'working';
			write(path, JSON.stringify(herdr));
			writeFileSync(changed, '');
		}
	}
	await waitAt(listed.barrier ?? plan.listBarrier);
	process.stdout.write(JSON.stringify(
			[...(listed.agents ?? listed), ...added()].map(({ untracked: _, givesUp, ...agent }) => ({
				tool: defaults.find((entry) => entry.session_id === agent.session_id)?.tool ?? 'claude',
				...(givesUp && Date.now() >= givesUp.at ? { ...agent, status: 'inactive', status_context: 'launch_failed', status_detail: givesUp.detail } : agent)
			}))
		));
	process.exit(0);
}

if (args[0] === 'config') {
	appendFileSync(join(dir, 'hcom-config-calls.jsonl'), JSON.stringify(args) + '\n');
	const failure = plan.configFail?.length ? plan.configFail.shift() : null;
	if (plan.configFail) write(planFile, JSON.stringify(plan));
	if (failure) {
		process.stderr.write(failure.stderr ?? '');
		process.exit(failure.exit ?? 1);
	}
	process.stdout.write(`HCOM_TERMINAL\n\nManaged (open + close on kill):\n  [+] herdr          panes\n${plan.holdTerminal ? '  [+] herdr-reuse    (open + close)\n' : ''}`);
	process.exit(0);
}

if (args[0] === 'events') {
	if (plan.removeGuardBeforeResume && args.includes('--sql')) {
		const file = join(dir, 'agy-restart-args-reads');
		appendFileSync(file, '.');
		if (readFileSync(file, 'utf8').length >= 2) write(join(dir, 'agy-restart-replay-read'), '');
	}
	appendFileSync(join(dir, 'hcom-events-calls.jsonl'), JSON.stringify(args) + '\n');
	if (plan.eventsFail) {
		process.stderr.write(plan.eventsFail.stderr ?? '');
		process.exit(plan.eventsFail.exit ?? 1);
	}
	if (plan.eventsRaw !== undefined) {
		process.stdout.write(plan.eventsRaw);
		process.exit(0);
	}
	const after = args.indexOf('--after') >= 0 ? Date.parse(args[args.indexOf('--after') + 1]) : -Infinity;
	const eventsFile = join(dir, 'hcom-events.jsonl');
	const lines = existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean) : [];
	const zoned = (/** @type {string} */ ts) => (/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts}Z`);
	// As hcom: repeated `--action`s are one filter, any of them; events with no action are not filtered.
	const actions = args.flatMap((arg, index) => (args[index - 1] === '--action' ? [arg] : []));
	const option = (/** @type {string} */ name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
	const [type, agent] = [option('--type'), option('--agent')];
	for (const line of lines) {
		const event = JSON.parse(line);
		// Some tests write their life events without a type.
		if (type && (event.type ?? 'life') !== type) continue;
		// As hcom: an agent's events are under its name without the tag.
		if (type === 'status' && agent && event.instance !== agent.split('-').at(-1)) continue;
		if (actions.length && event.data?.action && !actions.includes(event.data.action)) continue;
		if (Date.parse(zoned(event.ts)) >= after) process.stdout.write(line + '\n');
	}
	process.exit(0);
}

if (args[0] === 'send') {
	// Never a real message: logged with the text it read from standard input.
	const text = readFileSync(0, 'utf8');
	// As hcom refuses them: no single target, or an intent it does not know.
	const intent = args[args.indexOf('--intent') + 1];
	if (!args[1]?.startsWith('@') || (args.includes('--intent') && !['request', 'inform', 'ack'].includes(intent))) {
		process.stderr.write('fake hcom: send needs @target and a known --intent\n');
		process.exit(2);
	}
	appendFileSync(join(dir, 'hcom-send-calls.jsonl'), JSON.stringify({ args, text, agentLike: Object.keys(process.env).filter((name) => name.startsWith('HCOM_') && name !== 'HCOM_DIR') }) + '\n');
	const send = plan.send ?? {};
	if (send.sleepMs) await new Promise((resolve) => setTimeout(resolve, send.sleepMs));
	process.stderr.write(send.stderr ?? '');
	// `--json` prints hcom's receipt, its event ID counted from 9000 by the sends so far.
	if (args.includes('--json') && !send.exit) {
		const count = readFileSync(join(dir, 'hcom-send-calls.jsonl'), 'utf8').trim().split('\n').length;
		process.stdout.write(JSON.stringify({ delivered_to: [args[1].slice(1)], event_id: 9000 + count }) + '\n');
	}
	process.exit(send.exit ?? 0);
}

const reusing = args.includes('herdr-reuse');
/** The Herdr agent as it runs in the pane HCOM_REUSE_PANE names, taken out of the pane list so it
 *  is listed once; as it is when not run with `--terminal herdr-reuse`. */
function intoHeld(/** @type {any} */ herdr, /** @type {any} */ agent) {
	const held = reusing && (herdr.panes ?? []).find((/** @type {any} */ pane) => pane.pane_id === process.env.HCOM_REUSE_PANE);
	if (!held || plan.resumedElsewhere) return agent;
	herdr.panes = herdr.panes.filter((/** @type {any} */ pane) => pane !== held);
	return { ...agent, pane_id: held.pane_id, tab_id: held.tab_id, workspace_id: held.workspace_id };
}

/** Whether the fake Herdr lists the pane HCOM_REUSE_PANE names. */
function heldPaneListed() {
	const herdrFile = join(dir, 'herdr.json');
	const panes = existsSync(herdrFile) ? (JSON.parse(readFileSync(herdrFile, 'utf8')).panes ?? []) : [];
	return panes.some((/** @type {any} */ pane) => pane.pane_id === process.env.HCOM_REUSE_PANE);
}

const log = join(dir, 'hcom-calls.jsonl');
appendFileSync(log, JSON.stringify({ args, workspace: process.env.HERDR_WORKSPACE_ID ?? null, tag: process.env.HCOM_TAG ?? null }) + '\n');
const agentLike = Object.keys(process.env).filter((name) => /^(HCOM_|CLAUDE|CODEX_|HERDR_|AI_AGENT$)/.test(name)).sort();
const kept = Object.fromEntries(['HCOM_DIR', 'CODEX_HOME', 'HERDR_SOCKET_PATH', 'HOME', 'PATH'].map((name) => [name, process.env[name] ?? null]));
appendFileSync(join(dir, 'hcom-env.jsonl'), JSON.stringify({ command: args[0], agentLike, kept }) + '\n');

if (args[0] === 'stop') {
	const stop = plan.stop ?? {};
	// Keep the agent listed until the test lets the stop take effect.
	await waitAt(stop.barrier);
	if (stop.herdrStatus) {
		const herdrFile = join(dir, 'herdr.json');
		const herdr = JSON.parse(readFileSync(herdrFile, 'utf8'));
		herdr.agents = herdr.agents.map((/** @type {any} */ agent) => ({ ...agent, agent_status: stop.herdrStatus }));
		write(herdrFile, JSON.stringify(herdr));
	}
	if (stop.herdrScreen) {
		const herdrFile = join(dir, 'herdr.json');
		write(herdrFile, JSON.stringify({ ...JSON.parse(readFileSync(herdrFile, 'utf8')), screens: stop.herdrScreen }));
	}
	if (stop.launchArgs) {
		const session = (plan.agents ?? []).find((/** @type {any} */ agent) => agent.name === args[1])?.session_id;
		const event = { id: 99, instance: args[1], ts: new Date().toISOString(), type: 'life', data: { action: 'stopped', by: 'cli', reason: 'stop', snapshot: { name: args[1], session_id: session, tool: 'codex', launch_args: JSON.stringify(stop.launchArgs) } } };
		appendFileSync(join(dir, 'hcom-events.jsonl'), JSON.stringify(event) + '\n');
	}
	const unknown = (plan.agents ?? []).find((/** @type {any} */ agent) => agent.name === args[1] && agent.untracked);
	if (unknown && !stop.exit && !stop.stays) {
		const snapshot = { name: unknown.base_name ?? unknown.name, session_id: unknown.session_id, tool: unknown.tool ?? 'claude', directory: '/', tag: unknown.tag ?? null, pid: null, launch_args: null };
		const event = { id: 100, instance: snapshot.name, ts: new Date().toISOString(), type: 'life', data: { action: 'stopped', by: 'cli', reason: 'external', snapshot } };
		appendFileSync(join(dir, 'hcom-events.jsonl'), JSON.stringify(event) + '\n');
	}
	if (!stop.exit && !stop.stays) {
		plan.agents = (plan.agents ?? []).filter((/** @type {any} */ agent) => agent.name !== args[1]);
		write(addedFile, JSON.stringify(added().filter((/** @type {any} */ agent) => agent.name !== args[1])));
	}
	if (stop.breaksList) plan.listFail = stop.breaksList;
	write(planFile, JSON.stringify(plan));
	setTimeout(() => {
		process.stderr.write(stop.stderr ?? '');
		process.exitCode = stop.exit ?? 0;
	}, stop.sleepMs ?? 0);
} else if (args[0] === 'kill') {
	const untracked = [...(plan.agents ?? []), ...added()].find((/** @type {any} */ agent) => agent.name === args[1] && agent.untracked);
	const base = untracked?.tag && args[1].startsWith(`${untracked.tag}-`) ? args[1].slice(untracked.tag.length + 1) : args[1];
	const kill = plan.kill ?? (untracked ? { exit: 1, stderr: `Error: No tracked PID for '${base}' — use 'hcom stop ${base}' instead\n` } : {});
	setTimeout(() => {
		if (!kill.exit && !kill.stays) {
			const gone = [...(plan.agents ?? []), ...added()].filter((/** @type {any} */ agent) => agent.name === args[1]);
			const eventsFile = join(dir, 'hcom-events.jsonl');
			for (const agent of gone) {
				const id = existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).length + 1 : 1;
				const snapshot = {
					name: agent.name,
					session_id: agent.session_id ?? null,
					tool: agent.tool ?? 'claude',
					directory: agent.directory ?? '/',
					...(agent.launch_args !== undefined && { launch_args: agent.launch_args })
				};
				const event = { data: { action: 'stopped', by: 'cli', reason: 'killed', snapshot }, id, instance: agent.name, ts: new Date().toISOString(), type: 'life' };
				appendFileSync(eventsFile, JSON.stringify(event) + '\n');
			}
			plan.agents = (plan.agents ?? []).filter((/** @type {any} */ agent) => agent.name !== args[1]);
			write(planFile, JSON.stringify(plan));
			write(addedFile, JSON.stringify(added().filter((/** @type {any} */ agent) => agent.name !== args[1])));
			const herdrFile = join(dir, 'herdr.json');
			const panes = [...gone.map((/** @type {any} */ agent) => agent.launch_context?.pane_id), ...(kill.closes ?? [])].filter(Boolean);
			if (existsSync(herdrFile) && panes.length) {
				const herdr = JSON.parse(readFileSync(herdrFile, 'utf8'));
				closePanes(herdr, panes);
				write(herdrFile, JSON.stringify(herdr));
			}
		}
		if (kill.then) write(planFile, JSON.stringify({ ...plan, agents: kill.then }));
		process.stderr.write(kill.stderr ?? '');
		process.exitCode = kill.exit ?? 0;
	}, kill.sleepMs ?? 0);
} else if ((plan.mustBeGone ?? []).some((/** @type {number} */ pid) => existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')))) {
	process.stderr.write('fake hcom: the old client still runs\n');
	process.exitCode = 1;
} else if (reusing && !(plan.holdTerminal && heldPaneListed())) {
	process.stderr.write(`herdr-reuse: no pane ${process.env.HCOM_REUSE_PANE ?? '(HCOM_REUSE_PANE not set)'}\n`);
	process.exitCode = 1;
} else {
	if (args[0] === 'r') await waitAt(plan.resumeBarrier);
	if (args[0] === 'r' && plan.resumeDelayMs) await new Promise((resolve) => setTimeout(resolve, plan.resumeDelayMs));
	const call = readFileSync(log, 'utf8').trim().split('\n').length;
	if (args[0] === 'r' && plan.resumed) {
		const resumed = plan.agyClient ? { tool: 'antigravity', ...plan.resumed } : plan.resumed;
		write(addedFile, JSON.stringify([...added(), resumed]));
	}
	// A resumed client runs in Herdr like a real one, unless the plan says it exited at once.
	const resumedHerdr =
		plan.resumedHerdr ??
		(plan.resumed?.session_id && !plan.resumedExits
			? {
					agent: plan.agyClient || plan.resumed.tool === 'antigravity' ? 'agy' : plan.resumed.tool ?? bindingAgents().find((entry) => entry.session_id === plan.resumed.session_id)?.tool ?? 'claude',
					agent_status: 'idle',
					cwd: '/',
					pane_id: plan.resumed.launch_context?.pane_id ?? `${process.env.HERDR_WORKSPACE_ID}:p-${plan.resumed.session_id}`,
					tab_id: `${process.env.HERDR_WORKSPACE_ID}:t-${plan.resumed.session_id}`,
					workspace_id: process.env.HERDR_WORKSPACE_ID,
					// Herdr reports no session for agy.
					...(plan.agyClient ? {} : { agent_session: { value: plan.resumed.session_id } })
				}
			: null);
	if (args[0] === 'r' && resumedHerdr) {
		const herdrFile = join(dir, 'herdr.json');
		const herdr = existsSync(herdrFile) ? JSON.parse(readFileSync(herdrFile, 'utf8')) : {};
		const known = intoHeld(herdr, resumedHerdr);
		const resumed = plan.sessionLateMs ? { ...known, agent_session: undefined } : known;
		if (plan.agyClient && !herdr.screens?.[resumed.pane_id]) {
			const rule = '─'.repeat(45);
			herdr.screens = { ...herdr.screens, [resumed.pane_id]: [[rule, '>', rule, 'Gemini Helium L · /tmp · 5h 100% · 7d 100%'].join('\n')] };
		}
		if (plan.sessionLateMs) spawn(process.execPath, [new URL('./fake-prompt.mjs', import.meta.url).pathname, JSON.stringify({ known, herdrFile, waitMs: plan.sessionLateMs })], { detached: true, stdio: 'ignore' }).unref();
		herdr.agents = [...(herdr.agents ?? []), resumed];
		herdr.panes = [...(herdr.panes ?? []), { pane_id: resumed.pane_id, workspace_id: resumed.workspace_id, cwd: resumed.cwd, tab_id: resumed.tab_id }];
		// Its new tab goes last, as Herdr adds one.
		if (herdr.tabs && !herdr.tabs.some((/** @type {any} */ tab) => tab.tab_id === resumed.tab_id)) {
			herdr.tabs = [...herdr.tabs, { tab_id: resumed.tab_id, workspace_id: resumed.workspace_id, label: 'resumed' }];
		}
		write(herdrFile, JSON.stringify(herdr));
	}
	if (args[0] === 'r' && plan.agyClient && resumedHerdr) {
		const board = process.env.LAT_BOARD_CLOCK_FILE ? dirname(process.env.LAT_BOARD_CLOCK_FILE) : dir;
		const eventsFile = join(dir, 'hcom-events.jsonl');
		const stops = existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.data?.snapshot?.session_id === args[1]) : [];
		const stored = JSON.parse(stops.at(-1)?.data.snapshot.launch_args || '[]');
		const own = args.slice(args.indexOf('--go') + 1);
		const job = { ...plan.agyClient, board, lists: dir, session: args[1], name: plan.resumed?.name, pane: resumedHerdr.pane_id, prompt: plan.prompt, hcomDir: process.env.HCOM_DIR || join(process.env.HOME ?? dir, '.hcom') };
		const cwd = args.indexOf('--dir');
		spawn(process.execPath, [new URL('./fake-agy.mjs', import.meta.url).pathname, '--conversation', args[1], ...stored, ...own], { argv0: 'agy', ...(cwd >= 0 && { cwd: args[cwd + 1] }), detached: true, stdio: 'ignore', env: { PATH: process.env.PATH, FAKE_AGY: JSON.stringify(job) } }).unref();
	}
	const promptAt = args.indexOf('--hcom-prompt');
	const up = plan.resumed ? plan.resumed.session_id && !plan.resumedExits : !plan.exit && !plan.sleepMs;
	if (args[0] === 'r' && up && promptAt >= 0) {
		const { delayMs = 0, lost = false, afterMs = 0, silent = false } = plan.prompt ?? {};
		const session = plan.resumed?.session_id ?? args[1];
		// By a process of its own, as the client's own work outlives hcom's command.
		if (!silent) {
			const job = { dir: process.env.LAT_BOARD_CLOCK_FILE ? dirname(process.env.LAT_BOARD_CLOCK_FILE) : dir, lists: dir, session, name: plan.resumed?.name, text: args[promptAt + 1], lost, waitMs: lost ? afterMs : delayMs, hcomDir: process.env.HCOM_DIR || join(process.env.HOME ?? dir, '.hcom') };
			if (!job.waitMs && !lost) promptArrives(job);
			else spawn(process.execPath, [new URL('./fake-prompt.mjs', import.meta.url).pathname, JSON.stringify(job)], { detached: true, stdio: 'ignore' }).unref();
		}
	}
	if (args[0] === 'r' && plan.resumedProcess) {
		const herdrFile = join(dir, 'herdr.json');
		const herdr = JSON.parse(readFileSync(herdrFile, 'utf8'));
		herdr.processes = { ...herdr.processes, [process.env.HCOM_REUSE_PANE ?? '']: plan.resumedProcess };
		write(herdrFile, JSON.stringify(herdr));
	}
	if (args[0] === 'r' && plan.resumedScreen) {
		const herdrFile = join(dir, 'herdr.json');
		const herdr = JSON.parse(readFileSync(herdrFile, 'utf8'));
		herdr.screens = { ...herdr.screens, [process.env.HCOM_REUSE_PANE ?? '']: plan.resumedScreen };
		write(herdrFile, JSON.stringify(herdr));
	}
	if (args[0] === 'r' && plan.readOnly) chmodSync(plan.readOnly, 0o444);
	// As hcom: a launch with `--tag` prints the agent's own name, and lists it as `<tag>-<name>`.
	const tagged = args.indexOf('--tag') >= 0 ? args[args.indexOf('--tag') + 1] : null;
	const lockedFile = join(dir, 'hcom-locked-count.txt');
	const lockedSoFar = existsSync(lockedFile) ? Number(readFileSync(lockedFile, 'utf8')) : 0;
	if (args[0] !== 'r' && plan.launchLocked && tagged?.startsWith(plan.launchLocked.tagPrefix) && lockedSoFar < plan.launchLocked.times) {
		const attempt = lockedSoFar + 1;
		write(lockedFile, String(attempt));
		write(addedFile, JSON.stringify([...added(), { name: `${tagged}-half${attempt}`, base_name: `half${attempt}`, tag: tagged, session_id: null, status: 'inactive', tool: 'codex' }]));
		process.stderr.write(`Launch failed: Failed to spawn PTY: failed to persist PTY process: database is locked: Error code 5 (attempt ${attempt})\n`);
		process.exit(1);
	}
	const gaveUpFile = join(dir, 'hcom-gave-up-count.txt');
	const gaveUp = existsSync(gaveUpFile) ? Number(readFileSync(gaveUpFile, 'utf8')) : 0;
	if (args[0] !== 'r' && plan.launchGivesUp && gaveUp < plan.launchGivesUp.times) {
		const { detail, afterMs = 0, waits = false } = plan.launchGivesUp;
		const base = `gone${gaveUp + 1}`;
		const workspace = process.env.HERDR_WORKSPACE_ID;
		write(gaveUpFile, String(gaveUp + 1));
		const entry = { name: tagged ? `${tagged}-${base}` : base, base_name: base, tag: tagged, session_id: '', status: 'launching', status_context: 'new', tool: args[0], launch_context: { process_id: 'x' } };
		write(addedFile, JSON.stringify([...added(), { ...entry, givesUp: { at: Date.now() + afterMs, detail } }]));
		const herdrFile = join(dir, 'herdr.json');
		const herdr = JSON.parse(readFileSync(herdrFile, 'utf8'));
		herdr.tabs = [...(herdr.tabs ?? []), { tab_id: `${workspace}:t-${base}`, label: entry.name, workspace_id: workspace }];
		herdr.panes = [...(herdr.panes ?? []), { pane_id: `${workspace}:p-${base}`, workspace_id: workspace, cwd: '/', tab_id: `${workspace}:t-${base}` }];
		write(herdrFile, JSON.stringify(herdr));
		process.stdout.write(`Started the launch process for 1 Claude agent\nNames: ${base}\nBatch id: 0000\n\n[info] Terminal: herdr (managed)\n${waits ? `Launch failed: ${base}: ${detail} (batch: 0000).\n` : ''}`);
		process.exit(waits ? 1 : 0);
	}
	const given = args[0] === 'r' ? null : plan.launched?.[call - 1];
	const listedLaunch = given && tagged && !given.name.startsWith(`${tagged}-`) ? { ...given, name: `${tagged}-${given.name}`, base_name: given.name, tag: tagged } : given;
	if (listedLaunch) {
		const tool = args[0] === 'agy' ? 'antigravity' : args[0];
		write(addedFile, JSON.stringify([...added(), { tool, ...listedLaunch }]));
	}
	const launchedHerdr = args[0] === 'r' ? null : plan.launchedHerdr?.[call - 1];
	if (launchedHerdr) {
		const herdrFile = join(dir, 'herdr.json');
		const herdr = existsSync(herdrFile) ? JSON.parse(readFileSync(herdrFile, 'utf8')) : {};
		for (const { tab_label, ...launched } of [launchedHerdr].flat()) {
			const agent = intoHeld(herdr, launched);
			herdr.agents = [...(herdr.agents ?? []), agent];
			herdr.panes = [...(herdr.panes ?? []), { pane_id: agent.pane_id, workspace_id: agent.workspace_id, cwd: agent.cwd, tab_id: agent.tab_id }];
			if (!herdr.tabs?.some((/** @type {any} */ tab) => tab.tab_id === agent.tab_id)) {
				herdr.tabs = [...(herdr.tabs ?? []), { tab_id: agent.tab_id, label: tab_label, workspace_id: agent.workspace_id }];
			}
		}
		write(herdrFile, JSON.stringify(herdr));
	}

	const name = plan.names === undefined ? `agent${call}` : plan.names[call - 1];
	const client = args[0] === 'codex' ? 'Codex' : 'Claude';
	const launched = `Started the launch process for 1 ${client} agent\n${name ? `Names: ${name}\n` : ''}Batch id: 0000${call}\n\n[info] Terminal: herdr (managed)\n`;
	process.stdout.write(plan.stdout ?? launched);
	process.stderr.write(plan.stderr ?? '');
	setTimeout(() => (process.exitCode = plan.exit ?? 0), plan.sleepMs ?? 0);
}
