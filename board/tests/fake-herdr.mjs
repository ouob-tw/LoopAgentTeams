// Stands in for the Herdr CLI, so tests never open or create anything in a real Herdr. Each call
// is logged to <dir>/herdr-calls.jsonl, except the lists every board read makes (`agent list`,
// `workspace list`, `tab list`) and screen reads (`pane read`, `pane get`), which go to <dir>/herdr-list-calls.jsonl. <dir>/herdr.json holds
// the panes, workspaces, agents and tabs `pane list`, `workspace list`, `agent list` and `tab list`
// print, the ID `workspace create` answers with (`created`; null leaves it out), and per command
// ("pane list", "workspace list", "agent list", "tab list", "workspace create", "agent prompt",
// "agent send-keys", "pane send-keys", "pane send-text", "pane get", "pane read", "pane close", "pane split", "pane move", "pane run", "tab rename", "tab create", "workspace close") a failure to act out, `fail: { exit, stderr }`, or output to
// print instead, `raw: <text>`. `createListed: true` has `workspace create` add the workspace to the list `workspace list` prints. `agent prompt` and `agent send-keys` succeed otherwise, without
// checking the pane; `pane close` takes the pane and its agent out of the panes and agents listed,
// and, as Herdr does, its tab and workspace once no pane is left in them (`closePanes`);
// `tab rename <tab> <label>` gives the listed tab that label; `tab create --workspace <w> --cwd <dir>
// --label <label>` adds a tab `<w>:t-new<n>` with that label and one pane `<w>:p-new<n>` in that
// workspace, and fails, as Herdr does, for a workspace it does not list; `workspace close <w>` takes the workspace and its tabs, panes and agents out, and fails
// for one it does not list; `pane split <pane>` adds a pane
// `<pane>-split` in that pane's tab and workspace, with a waiting `bash -l` as its process when the plan
// has `processes` (unless `splitBusy` gives other foreground processes), and fails for a pane it does not list. `pane move <pane> --tab <tab> --target-pane <other>` moves the pane there as
// `<other>-split` (its own ID with `moveKeepsId`), drops its old tab, and marks it `size: 'full'`; a split marks both panes `half`.
// `pane run` answers ok. `reconnect: { <pane>: <agent> }` has an
// `agent prompt` to that pane add the agent to the fake hcom's list (<dir>/hcom-added.json), the way
// typing `hcom start --as` brings one back.
// `screens: { <pane>: [<text>, ...] }` is what `pane read <pane>` prints, the entry `screenAt[<pane>]`
// (0 at first) names; `agent send-keys <pane> shift+tab` moves it on by one, round to the first.
// `scrolled: { <pane>: <text> }` is what `pane read <pane> --source visible` prints while the pane
// is scrolled up, until `pane.scroll` brings it to the bottom; `--source detection` always reads the bottom.
// `--format ansi` prints the same text. `recent: { <pane>: <text> }` is the pane's last lines, of which
// `--source recent --lines <n>` prints the last n; `unwrapped: { <pane>: <text> }` is what
// `--source recent-unwrapped` prints, else the current screen as for `visible`. `pane get <pane>` answers for a pane in `screens` or
// `paneScroll`, its `scroll` being `{ viewport_rows: 24, offset_from_bottom: 0 }` with `paneScroll[<pane>]`
// over it. `pane send-keys <pane> <key>` and `pane send-text <pane> <text>` are logged as acting calls
// and succeed for a pane `pane get` answers for; another pane fails `pane_not_found`, and a key name
// Herdr does not know fails `invalid_key`.
// `processes: { <pane>: <process_info> }` is what `pane process-info --pane <pane>` and the socket's
// `pane.process_info` answer, as Herdr prints them; a pane not in it fails. `exitOnPrompt: { <pane>: true }`
// has `agent prompt <pane> /exit` end the client: its agent leaves the list and only its shell is left,
// or what the value gives instead of `true`: `{ foreground: [...] }`, processes left in the foreground.
// `exitOnPrompt: { <pane>: { foreground, ends: <pid> } }` also ends that process (one the test started)
// and keeps the agent in `agent list`, as `working`, until its pane closes: Herdr 0.9.5 goes on
// listing an ended client for seconds (seen with a disposable agent).
// `onClose: { <pane>: [agent, ...] }` lists these agents once that pane is closed, as when someone
// resumes a session by hand at that moment.
// `endOnClose: { <pane>: <pid> }` ends that process (one the test started) when `pane close` closes it.
// `linkOnClose: { <pane>: [target, path] }` makes that link then, as when a process appears meanwhile.
// `afterTabCreate: { panes, ... }` takes the place of these lists once `tab create` made its tab;
// `swapLinks: { remove, add: [target, path] }` then also takes one link away and makes another.
// `slowMs: { <command>: ms }` makes a command wait that long before it answers.
// `workingBeforeModelWrite: { pane, moment }` turns the pane busy after the input
// or picker has first been read, before the separate last check at the write.
// `barriers: { <command>: { ready, release } }` signals when it captures its plan and waits to answer.
// `fail: { <command>: { signal } }` has the command killed by that signal instead; an input over the
// socket (`pane send-text`, `pane send-keys`, logged as the command's call) then gets no answer.
// Every call is also logged, as `['herdr', ...args]` in the order they come, with the fake hcom's,
// to <dir>/external-calls.jsonl.
// `failSeries: { <command>: [...] }` gives that command's next calls in turn: an entry `{ exit, stderr }`
// acts out a failure, null answers as usual; once the series is used up, `fail` applies again.
// `thenFail: { <command>: { <command>: { exit, stderr } } }` adds those to `fail` once the first command
// has run, so a failure starts only after it.
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Write a file whole, so a fake run alongside (the board reads the lists while a switch is
 *  followed) never reads it half written. */
function write(/** @type {string} */ file, /** @type {string} */ text) {
	writeFileSync(`${file}.${process.pid}`, text);
	renameSync(`${file}.${process.pid}`, file);
}

/** Take these panes and their agents out of a plan, and, as Herdr does, each tab and workspace a
 *  closed pane was in once no pane is left in it. */
export function closePanes(/** @type {any} */ plan, /** @type {string[]} */ ids) {
	const closed = (plan.panes ?? []).filter((/** @type {any} */ pane) => ids.includes(pane.pane_id));
	plan.panes = (plan.panes ?? []).filter((/** @type {any} */ pane) => !ids.includes(pane.pane_id));
	plan.agents = (plan.agents ?? []).filter((/** @type {any} */ agent) => !ids.includes(agent.pane_id));
	// A closed pane has no processes to tell: `pane.process_info` answers that it is not found.
	for (const id of ids) if (plan.processes) delete plan.processes[id];
	const emptied = (/** @type {string} */ field) =>
		closed.map((/** @type {any} */ pane) => pane[field]).filter((/** @type {any} */ id) => id && !plan.panes.some((/** @type {any} */ pane) => pane[field] === id));
	const tabs = emptied('tab_id');
	const workspaces = emptied('workspace_id');
	if (plan.tabs) plan.tabs = plan.tabs.filter((/** @type {any} */ tab) => !tabs.includes(tab.tab_id));
	if (plan.workspaces) plan.workspaces = plan.workspaces.filter((/** @type {any} */ workspace) => !workspaces.includes(workspace.workspace_id));
}

// Inject a fault at a scripted write boundary, by listing count or elapsed time.
export function nativeReadFault(/** @type {string} */ dir, /** @type {any} */ plan, /** @type {string} */ stream) {
	const fault = plan.nativeReadFault;
	if (!fault || plan.inputSteps?.[fault.pane]?.length === fault.steps) return null;
	const source = ['link', 'name', 'hcom listing'].includes(fault.kind) ? 'hcom' : fault.kind === 'process' ? 'process' : 'herdr';
	if (stream !== source) return null;
	const remaining = plan.inputSteps?.[fault.pane]?.length;
	if (fault.remaining !== undefined && fault.remaining !== remaining) return null;
	const file = join(dir, 'native-read-checks.jsonl');
	const history = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
	const calls = history.length;
	const now = Date.now();
	const skipped = fault.skipReads ?? 0;
	const first = history[skipped] ? JSON.parse(history[skipped]).time : now;
	const active = fault.durationMs === undefined
		? fault.persistent || (fault.after === undefined ? calls % 2 === 0 : calls === fault.after)
		: calls >= skipped && now - first < fault.durationMs;
	appendFileSync(file, JSON.stringify({ active, remaining, time: now }) + '\n');
	return active ? fault : null;
}

export async function runHerdr(/** @type {string} */ dir, /** @type {string[]} */ args, transport = 'cli') {
	let stdout = '', stderr = '', code = 0;
	const command = args.slice(0, 2).join(' ');
	const listing = ['agent list', 'workspace list', 'tab list', 'pane read', 'pane get'].includes(command);
	appendFileSync(join(dir, transport === 'socket' ? 'herdr-socket-calls.jsonl' : listing ? 'herdr-list-calls.jsonl' : 'herdr-calls.jsonl'), JSON.stringify(args) + '\n');
	appendFileSync(join(dir, 'external-calls.jsonl'), JSON.stringify(['herdr', ...args]) + '\n');
	const planFile = join(dir, 'herdr.json');
	const plan = existsSync(planFile) ? JSON.parse(readFileSync(planFile, 'utf8')) : {};
	// Optional exchange script for a native slash command or picker. Reads do not consume steps.
	const inputStep = plan.inputSteps?.[args[2]]?.[0];
	if (inputStep && `${command} ${args[3]}` === inputStep.action) {
		plan.inputSteps[args[2]].shift();
		plan.screens[args[2]] = [inputStep.screen];
		write(planFile, JSON.stringify(plan));
	}

	const series = plan.failSeries?.[command];
	const failure = series?.length ? series.shift() : plan.fail?.[command];
	if (series) write(planFile, JSON.stringify(plan));
	const later = plan.thenFail?.[command];
	if (later) {
		plan.fail = { ...plan.fail, ...later };
		delete plan.thenFail[command];
		write(planFile, JSON.stringify(plan));
	}
	if (plan.slowMs?.[command]) await new Promise((resolve) => setTimeout(resolve, plan.slowMs[command]));
	const barrier = plan.barriers?.[command];
	if (barrier) {
		writeFileSync(barrier.ready, 'ready');
		while (!existsSync(barrier.release)) await new Promise((resolve) => setTimeout(resolve, 10));
	}
	if (plan.raw?.[command] !== undefined) {
		stdout += plan.raw[command];
	} else if (failure?.signal && transport === 'cli') {
		// Killed from outside without a word. Never over the socket, which the test process itself answers.
		process.kill(process.pid, failure.signal);
		await new Promise((resolve) => setTimeout(resolve, 10_000));
	} else if (failure) {
		stderr += failure.stderr ?? '';
		code = failure.exit ?? (failure.signal ? 137 : 1);
	} else if (command === 'pane list') {
		stdout += JSON.stringify({ id: 'cli:pane:list', result: { panes: plan.panes ?? [] } });
	} else if (command === 'workspace list') {
		stdout += JSON.stringify({ id: 'cli:workspace:list', result: { type: 'workspace_list', workspaces: plan.workspaces ?? [] } });
	} else if (command === 'agent list') {
		const fault = nativeReadFault(dir, plan, 'herdr');
		if (fault?.kind === 'listing') return { stdout: '', stderr: 'test listing temporarily unavailable', code: 1 };
		const row = plan.agents?.find((/** @type {any} */ agent) => agent.pane_id === fault?.pane);
		if (row && fault.kind === 'stale roster') row.agent_status = 'working';
		if (row && fault.kind === 'missing roster') plan.agents = plan.agents.filter((/** @type {any} */ agent) => agent !== row);
		if (row && fault.kind === 'pane') row.pane_id = 'wA:p-other';
		if (row && fault.kind === 'session') row.agent_session = { kind: 'id', value: 'different-session' };
		const busy = plan.workingBeforeModelWrite;
		if (busy && existsSync(join(dir, 'model-write-ready'))) {
			const agent = plan.agents?.find((/** @type {any} */ row) => row.pane_id === busy.pane);
			if (agent) {
				agent.agent_status = 'working';
				appendFileSync(join(dir, 'herdr-model-busy.jsonl'), JSON.stringify(busy.pane) + '\n');
			}
		}
		stdout += JSON.stringify({ id: 'cli:agent:list', result: { agents: plan.agents ?? [] } });
	} else if (command === 'tab list') {
		const workspace = args[2] === '--workspace' ? args[3] : null;
		const tabs = (plan.tabs ?? []).filter((/** @type {any} */ tab) => workspace === null || tab.workspace_id === workspace);
		stdout += JSON.stringify({ id: 'cli:tab:list', result: { tabs } });
	} else if (command === 'workspace create') {
		const id = plan.created === undefined ? 'wNew' : plan.created;
		const workspace = id === null ? {} : { workspace_id: id };
		if (id !== null && plan.createListed) {
			// `createListed`: the workspace made is listed from now on, under its label, as Herdr lists it.
			plan.workspaces = [...(plan.workspaces ?? []), { workspace_id: id, number: (plan.workspaces ?? []).length + 1, label: args[args.indexOf('--label') + 1] }];
			write(planFile, JSON.stringify(plan));
		}
		stdout += JSON.stringify({ id: 'cli:workspace:create', result: { workspace, tab: { tab_id: `${id}:t1` }, root_pane: { pane_id: `${id}:p1` } } });
	} else if (command === 'pane close') {
		closePanes(plan, [args[2]]);
		if (plan.endOnClose?.[args[2]]) process.kill(plan.endOnClose[args[2]], 'SIGTERM');
		if (plan.linkOnClose?.[args[2]]) symlinkSync(plan.linkOnClose[args[2]][0], plan.linkOnClose[args[2]][1]);
		plan.agents = [...(plan.agents ?? []), ...(plan.onClose?.[args[2]] ?? [])];
		write(planFile, JSON.stringify(plan));
		stdout += JSON.stringify({ id: 'cli:pane:close', result: { type: 'ok' } });
	} else if (command === 'pane split') {
		const from = (plan.panes ?? []).find((/** @type {any} */ pane) => pane.pane_id === args[2]);
		if (from) {
			// A split keeps half the size for both in a tab nobody looks at.
			const pane = { ...from, pane_id: `${from.pane_id}-split`, size: 'half' };
			from.size = 'half';
			plan.panes = [...plan.panes, pane];
			if (plan.processes) {
				const foreground = plan.splitBusy ?? [{ pid: 1, name: 'bash', argv: ['bash', '-l'] }];
				plan.processes[pane.pane_id] = { pane_id: pane.pane_id, shell_pid: 1, foreground_process_group_id: foreground[0].pid, foreground_processes: foreground };
			}
			write(planFile, JSON.stringify(plan));
			stdout += JSON.stringify({ id: 'cli:pane:split', result: { pane, type: 'pane_info' } });
		} else {
			stderr += `pane ${args[2]} not found\n`;
			code = 1;
		}
	} else if (command === 'pane move') {
		const option = (/** @type {string} */ name) => args[args.indexOf(name) + 1];
		const moving = (plan.panes ?? []).find((/** @type {any} */ pane) => pane.pane_id === args[2]);
		const target = (plan.panes ?? []).find((/** @type {any} */ pane) => pane.pane_id === option('--target-pane'));
		if (moving && target) {
			// The new ID is the brief's case; `moveKeepsId` answers as a move within one workspace did on 0.9.5.
			const id = plan.moveKeepsId ? moving.pane_id : `${target.pane_id}-split`;
			const pane = { ...moving, pane_id: id, tab_id: option('--tab'), workspace_id: target.workspace_id, size: 'full' };
			plan.panes = plan.panes.map((/** @type {any} */ listed) => (listed === moving ? pane : listed));
			plan.tabs = (plan.tabs ?? []).filter((/** @type {any} */ tab) => tab.tab_id !== moving.tab_id);
			if (plan.processes) {
				const foreground = plan.splitBusy ?? [{ pid: 1, name: 'bash', argv: ['bash', '-l'] }];
				plan.processes[id] = { pane_id: id, shell_pid: 1, foreground_process_group_id: foreground[0].pid, foreground_processes: foreground };
			}
			write(planFile, JSON.stringify(plan));
			stdout += JSON.stringify({ id: 'cli:pane:move', result: { type: 'pane_move', move_result: { changed: true, previous_pane_id: args[2], pane } } });
		} else {
			stderr += `pane ${args[2]} not found\n`;
			code = 1;
		}
	} else if (command === 'pane run') {
		stdout += JSON.stringify({ id: 'cli:pane:run', result: { type: 'ok' } });
	} else if (command === 'tab move') {
		const tab = (plan.tabs ?? []).find((/** @type {any} */ candidate) => candidate.tab_id === args[2]);
		if (tab) {
			const own = plan.tabs.filter((/** @type {any} */ candidate) => candidate.workspace_id === tab.workspace_id);
			const before = own[Number(args[3])];
			const others = plan.tabs.filter((/** @type {any} */ candidate) => candidate !== tab);
			const at = before === tab ? plan.tabs.indexOf(tab) : before ? others.indexOf(before) : others.length;
			plan.tabs = [...others.slice(0, at), tab, ...others.slice(at)];
			write(planFile, JSON.stringify(plan));
		}
		stdout += JSON.stringify({ result: { type: 'tab_moved' } });
	} else if (command === 'tab rename') {
		plan.tabs = (plan.tabs ?? []).map((/** @type {any} */ tab) => (tab.tab_id === args[2] ? { ...tab, label: args.slice(3).join(' ') } : tab));
		write(planFile, JSON.stringify(plan));
		stdout += JSON.stringify({ id: 'cli:tab:rename', result: { type: 'ok' } });
	} else if (command === 'tab create') {
		const option = (/** @type {string} */ name) => args[args.indexOf(name) + 1];
		const workspace = option('--workspace');
		if (!(plan.workspaces ?? []).some((/** @type {any} */ listed) => listed.workspace_id === workspace)) {
			stderr += JSON.stringify({ error: { code: 'workspace_not_found', message: `workspace ${workspace} not found` }, id: 'cli:tab:create' });
			code = 1;
		} else {
			const n = (plan.tabs ?? []).length + 1;
			const tab = { tab_id: `${workspace}:t-new${n}`, workspace_id: workspace, label: option('--label') ?? String(n) };
			const pane = { pane_id: `${workspace}:p-new${n}`, workspace_id: workspace, tab_id: tab.tab_id, cwd: option('--cwd') };
			plan.tabs = [...(plan.tabs ?? []), tab];
			plan.panes = [...(plan.panes ?? []), pane];
			write(planFile, JSON.stringify(plan));
			if (plan.swapLinks) {
				rmSync(plan.swapLinks.remove);
				symlinkSync(plan.swapLinks.add[0], plan.swapLinks.add[1]);
			}
			if (plan.afterTabCreate) {
				// What someone else did to the lists meanwhile.
				const { afterTabCreate, ...rest } = plan;
				write(planFile, JSON.stringify({ ...rest, ...afterTabCreate, panes: [...afterTabCreate.panes, pane], tabs: plan.tabs }));
			}
			stdout += JSON.stringify({ id: 'cli:tab:create', result: { type: 'tab_created', tab, root_pane: pane } });
		}
	} else if (command === 'workspace close') {
		const id = args[2];
		if ((plan.workspaces ?? []).some((/** @type {any} */ workspace) => workspace.workspace_id === id)) {
			const other = (/** @type {any} */ item) => item.workspace_id !== id;
			plan.workspaces = plan.workspaces.filter(other);
			plan.tabs = (plan.tabs ?? []).filter(other);
			plan.panes = (plan.panes ?? []).filter(other);
			plan.agents = (plan.agents ?? []).filter(other);
			write(planFile, JSON.stringify(plan));
			stdout += JSON.stringify({ id: 'cli:workspace:close', result: { type: 'ok' } });
		} else {
			stderr += JSON.stringify({ error: { code: 'workspace_not_found', message: `workspace ${id} not found` }, id: 'cli:workspace:close' });
			code = 1;
		}
	} else if (command === 'pane read') {
		let screens = plan.screens?.[args[2]];
		const fault = plan.nativeReadFault;
		if (fault?.pane === args[2] && (fault.screen || fault.frames?.length)) {
			const file = join(dir, 'native-read-checks.jsonl');
			const reads = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
			const latest = reads.at(-1);
			if (latest && JSON.parse(latest).active)
				screens = [fault.frames?.[Math.floor((reads.length - 1) / 2) % fault.frames.length] ?? fault.screen];
		}
		const afterRead = Array.isArray(plan.afterRead) ? plan.afterRead[0] : plan.afterRead;
		if (afterRead && screens?.[0] === afterRead.screen) {
			plan.screens[args[2]] = [afterRead.next];
			if (afterRead.agents) plan.agents = afterRead.agents;
			if (afterRead.processes) plan.processes = afterRead.processes;
			if (Array.isArray(plan.afterRead)) plan.afterRead.shift();
			write(planFile, JSON.stringify(plan));
		}
		if (plan.observeDraft && screens?.[0]?.includes('typed draft')) writeFileSync(join(dir, 'saw-draft'), '1');
		const options = args.slice(3);
		const option = (/** @type {string} */ name) => (options.includes(name) ? options[options.indexOf(name) + 1] : undefined);
		const source = option('--source');
		const repaint = plan.detectionRepaint;
		if (source === 'detection' && repaint?.pane === args[2]) {
			if (--repaint.after === 0) screens = [repaint.frame];
			write(planFile, JSON.stringify(plan));
		}
		const known = ['--source', '--format', '--lines'];
		const valid =
			options.length % 2 === 0 &&
			options.every((word, index) => index % 2 === 1 || known.includes(word)) &&
			['visible', 'detection', 'recent', 'recent-unwrapped'].includes(source ?? '') &&
			[undefined, 'ansi'].includes(option('--format')) &&
			source?.startsWith('recent') === (option('--lines') !== undefined);
		const legacy = plan.legacyModelSwitch ?? (existsSync(join(dir, 'legacy-model-switch')) ? JSON.parse(readFileSync(join(dir, 'legacy-model-switch'), 'utf8')) : null);
		const legacyClient = plan.agents?.find((/** @type {any} */ agent) => agent.pane_id === args[2])?.agent ?? legacy;
		const legacyBanner = legacy && legacyClient === 'claude' ? 'Claude Code v2.1.250'
			: legacy && legacyClient === 'codex' ? '>_ OpenAI Codex (v0.179.0)' : null;
		if (!valid) {
			stderr += `unexpected herdr command: ${args.join(' ')}\n`;
			code = 2;
		} else if (source === 'visible' && plan.scrolled?.[args[2]] !== undefined) stdout += plan.scrolled[args[2]];
		else if (source === 'recent-unwrapped' && plan.unwrapped?.[args[2]] !== undefined) stdout += plan.unwrapped[args[2]];
		else if (source === 'recent' && plan.recent?.[args[2]] !== undefined) stdout += plan.recent[args[2]].split('\n').slice(-Number(option('--lines'))).join('\n');
		else if (screens) stdout += screens[(plan.screenAt?.[args[2]] ?? 0) % screens.length];
		else {
			stderr += JSON.stringify({ error: { code: 'pane_not_found', message: `pane ${args[2]} not found` } });
			code = 1;
		}
		if (valid && (source === 'detection' || source === 'recent') && legacyBanner && !/Claude Code v|OpenAI Codex \(v/.test(stdout)) {
			if (code === 0) stdout = legacyBanner + '\n' + stdout;
			else if (legacy !== 'existing-screen' && code === 1) {
				code = 0;
				stderr = '';
				stdout = legacyBanner + '\n' + '─'.repeat(45) + (legacyClient === 'claude'
					? '\n❯\n' + '─'.repeat(45) + '\n  ⏵⏵ auto mode on'
					: '\n› Ask Codex to do anything\n\n GPT-5 high · /project');
			}
		}
		if (valid && option('--format') === 'ansi' && !plan.recent?.[args[2]] && (legacyClient === 'codex' || plan.nativeCodexStyle))
			stdout = stdout.replace(/^› Ask Codex to do anything$/m, '› \x1b[2mAsk Codex to do anything\x1b[0m');
		const busy = plan.workingBeforeModelWrite;
		if (code === 0 && busy?.pane === args[2] && source === 'recent' && option('--lines') === '120' &&
			(busy.moment === 'prompt' || (busy.moment === 'picker' && /^\s*Effort\s*$/m.test(stdout))))
			writeFileSync(join(dir, 'model-write-ready'), '');
	} else if (command === 'pane get') {
		const scroll = plan.paneScroll?.[args[2]];
		if (args.length !== 3) {
			stderr += `unexpected herdr command: ${args.join(' ')}\n`;
			code = 2;
		} else if (plan.screens?.[args[2]] || scroll) {
			const pane = { pane_id: args[2], scroll: { viewport_rows: 24, offset_from_bottom: 0, max_offset_from_bottom: 0, ...scroll } };
			stdout += JSON.stringify({ id: 'cli:pane:get', result: { type: 'pane_info', pane } });
		} else {
			stderr += JSON.stringify({ error: { code: 'pane_not_found', message: `pane ${args[2]} not found` }, id: 'cli:pane:get' });
			code = 1;
		}
	} else if (command === 'pane send-keys' || command === 'pane send-text') {
		// As Herdr 0.9.5: one key or one text after the pane, the pane must exist, an unknown key name is refused.
		if (args.length !== 4) {
			stderr += `unexpected herdr command: ${args.join(' ')}\n`;
			code = 2;
		} else if (!plan.screens?.[args[2]] && !plan.paneScroll?.[args[2]]) {
			stderr += JSON.stringify({ error: { code: 'pane_not_found', message: `pane ${args[2]} not found` }, id: `cli:pane:${args[1]}` });
			code = 1;
		} else if (command === 'pane send-keys' && !/^(?:enter|esc|escape|up|down|left|right|tab|shift\+(?:tab|enter|up|down|left|right)|backspace|space|(?:ctrl|alt)\+[a-z])$/.test(args[3])) {
			stderr += JSON.stringify({ error: { code: 'invalid_key', message: `unsupported key ${args[3]}` }, id: 'cli:request' });
			code = 1;
		} else stdout += JSON.stringify({ id: `cli:pane:${args[1]}`, result: { type: 'ok' } });
	} else if (command === 'pane scroll') {
		if (!plan.screens?.[args[2]]) {
			stderr += JSON.stringify({ error: { code: 'pane_not_found', message: `pane ${args[2]} not found` } });
			code = 1;
		} else if (!/^\d+$/.test(args[3])) {
			stderr += `unexpected herdr command: ${args.join(' ')}\n`;
			code = 2;
		} else {
			if (args[3] === '0' && plan.scrolled) {
				delete plan.scrolled[args[2]];
				write(planFile, JSON.stringify(plan));
			}
			stdout += JSON.stringify({ id: 'cli:pane:scroll', result: { type: 'pane_info' } });
		}
	} else if (command === 'pane process-info') {
		if (args[2] === plan.nativeReadFault?.pane && nativeReadFault(dir, plan, 'process')) {
			plan.processes[args[2]] = { foreground_processes: [] };
		}
		const pane = args.at(-1) ?? '';
		const swap = plan.swapHolderOnProcessInfo;
		if (swap?.pane === pane) {
			const reads = join(dir, 'swap-holder-reads');
			const count = 1 + (existsSync(reads) ? Number(readFileSync(reads, 'utf8')) : 0);
			write(reads, String(count));
			if (count === (swap.read ?? 1)) {
				if (swap.remove) rmSync(swap.remove);
				symlinkSync(swap.add[0], swap.add[1]);
			}
		}
		let info = plan.processes?.[pane];
		const versions = join(dir, 'legacy-model-processes.json');
		const marker = join(dir, 'legacy-model-switch');
		const row = plan.agents?.find((/** @type {any} */ agent) => agent.pane_id === pane);
		const client = row?.agent ?? (existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : null);
		if (!info && client && existsSync(versions)) {
			const pid = JSON.parse(readFileSync(versions, 'utf8'))[client];
			if (pid) info = { foreground_process_group_id: pid, foreground_processes: [{ pid, name: client, argv: [client] }] };
		}
		if (info) stdout += JSON.stringify({ id: 'cli:pane:process_info', result: { type: 'pane_process_info', process_info: info } });
		else {
			stderr += JSON.stringify({ error: { code: 'pane_not_found', message: `pane ${args.at(-1)} not found` } });
			code = 1;
		}
	} else if (command === 'agent prompt' || command === 'agent send-keys') {
		if (command === 'agent prompt' && args[3] === '/exit' && plan.exitOnPrompt?.[args[2]]) {
			const info = plan.processes[args[2]];
			const ends = plan.exitOnPrompt[args[2]].ends;
			if (ends) process.kill(ends, 'SIGTERM');
			plan.agents = ends
				? plan.agents.map((/** @type {any} */ agent) => (agent.pane_id === args[2] ? { ...agent, agent_status: 'working' } : agent))
				: plan.agents.filter((/** @type {any} */ agent) => agent.pane_id !== args[2]);
			const left = plan.exitOnPrompt[args[2]].foreground ?? [{ pid: info.shell_pid, name: 'bash', argv: ['bash'] }];
			plan.processes[args[2]] = { ...info, foreground_process_group_id: left[0]?.pid ?? null, foreground_processes: left };
			write(planFile, JSON.stringify(plan));
		}
		if (command === 'agent send-keys' && args[3] === 'shift+tab' && plan.screens?.[args[2]]) {
			plan.screenAt = { ...plan.screenAt, [args[2]]: (plan.screenAt?.[args[2]] ?? 0) + 1 };
			write(planFile, JSON.stringify(plan));
		}
		const pane = args[2];
		const agyReconnect = command === 'agent prompt' &&
			/^(?:!|Run this shell command exactly and do nothing else: )hcom start --as /.test(args[3]) &&
			(plan.agents ?? []).some((/** @type {any} */ agent) => agent.pane_id === pane && agent.agent === 'agy');
		if (agyReconnect) {
			const argv = plan.processes?.[pane]?.foreground_processes?.[0]?.argv ?? [];
			const prefix = argv[argv.indexOf('--mode') + 1] === 'plan' ? '/plan ' : '';
			appendFileSync(join(dir, 'agy-model-input.jsonl'), JSON.stringify([pane, prefix + args[3]]) + '\n');
		}
		const needsPermission = agyReconnect && plan.agyReconnectPermission?.includes(pane);
		const back = command === 'agent prompt' && !needsPermission ? plan.reconnect?.[pane] : undefined;
		if (back) {
			const addedFile = join(dir, 'hcom-added.json');
			const added = existsSync(addedFile) ? JSON.parse(readFileSync(addedFile, 'utf8')) : [];
			write(addedFile, JSON.stringify([...added, back]));
		}
		stdout += JSON.stringify({ id: `cli:agent:${args[1]}`, result: { type: 'ok' } });
	} else {
		stderr += `unexpected herdr command: ${args.join(' ')}\n`;
		code = 2;
	}

	return { stdout, stderr, code };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [dir, ...args] = process.argv.slice(2);
	const result = await runHerdr(dir, args);
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	process.exitCode = result.code;
}
