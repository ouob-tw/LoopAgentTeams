// Stands in for the LAT panel helper, so tests never run the real helper or touch real data.
// `board list` prints whatever <dir>/helper.json tells it to. `board answer` and `board notify`
// behave like the real commands against the controllers that file lists, and write the result back
// into it; `board answer` replies as the real one does, after the board has read the question file
// it touched (see `late`); `board questions` prints a listed controller's questions, or the plan's
// `files` entry for that path; `board answered` prints, for each path, the answered questions of
// the plan's `archives` entry for it followed by those `board questions` would print, the latest
// of an ID winning as the real command does. A plan entry named after the command (`answer`, `notify`,
// `questions`, `answered`) replaces
// that with a fixed output. `board provider` answers from the same transcript file (the latest applied thread settings, else session_meta). `board transcript` pages through <dir>/transcripts/<session>.jsonl, one
// item per line, the way the real command pages a client's record, with the latest turn's settings
// from <dir>/transcripts/<session>.current.json, its usage from <session>.usage.json and its
// permission mode from <session>.permission.json when there are, and fails with the reason in
// <session>.fail when there is one; with `transcriptChildMs` in the plan it instead waits that long on a child process, writing
// the child's PID to transcript-child.pid (`launchArgsChildMs` does the same for `board launch-args`). `board launch-args` prints what <dir>/launch-args.json holds for the
// session: a list of arguments, or `{ "unknown": reason }`. `board tracked-pid` answers with the plan's
// `trackedPid` entry for the session: `none`, `set`, `unknown`, or a list of these given out one per
// call (the last one stays); without an entry it fails as an older helper without the command does.
// With `trackedPidChildMs` it leaves a child that holds its standard output open that long, writing the
// child's PID to tracked-pid-child.pid, as a wrapper's child may. A fixed output's `lingerMs` keeps the
// helper running that long after it printed. `board prune-reports` deletes nothing,
// unless the plan sets `realPrune` to a Python interpreter: then that runs the real helper's command,
// on the test's own reports directory that the board passes it; `realPreauth` does the same for
// `board preauth-read` and `board preauth-write`, which otherwise fail. `board ledger` prints, for each
// session, the plan's `ledgers` entry for it (`status`, and `ledger` or `reason`), or no ledger.
// `board ledger-rounds` prints the plan's `rounds` entry for the session (`current` and `earlier`),
// or a first round with no earlier ones; an earlier round whose path the board names `--known` is
// printed `status: known` without its ledger, as the real command does.
// `board unattended` prints, for each session, the plan's `unattended` entry for it, or manual with
// no grant; with `realUnattended` set to a Python interpreter, it, `board review` and the other unattended commands
// run the real helper, on the files the test's environment names. With `holdOneUnattended`
// (`{ claim, ready, release }` paths) the first `board unattended` call for a single session to
// claim it reads, writes `ready` and waits for `release` before printing: a read that comes back late.
// An answer given `--via` and `--request-id` is kept in the plan's `requests` under that ID, as the
// real helper keeps it in the decision record; `board find-answer` prints it from there, or
// `not_found` with the plan's `requestsUnreadable` as the controllers it could not look in.
// Each call is logged to
// <dir>/helper-calls.log, and as JSON to helper-calls.jsonl.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, ...args] = process.argv.slice(2);
appendFileSync(join(dir, 'helper-calls.log'), args.join(' ') + '\n');
appendFileSync(join(dir, 'helper-calls.jsonl'), JSON.stringify(args) + '\n');
const planFile = join(dir, 'helper.json');
const plan = JSON.parse(readFileSync(planFile, 'utf8'));
const command = args[1];

/** Options as `--name value` or `--name=value`; a repeated option keeps every value. */
const FLAGS = new Set(['owner-consent']);
/** As argparse ends on arguments it does not take: exit 2. */
function usage(/** @type {string} */ reason) {
	process.stdout.write(JSON.stringify({ status: 'error', reason }));
	process.exit(2);
}
function options() {
	/** @type {Record<string, string[]>} */
	const found = {};
	const rest = args.slice(2);
	while (rest.length) {
		const [, name, joined] = /^--([^=]+)(?:=([\s\S]*))?$/.exec(rest.shift() ?? '') ?? [];
		// A flag takes no value, as in the real command, which refuses one given with `=`.
		if (name && FLAGS.has(name) && joined !== undefined) usage(`argument --${name}: ignored explicit argument '${joined}'`);
		if (name) (found[name] ??= []).push(FLAGS.has(name) ? '' : (joined ?? rest.shift() ?? ''));
	}
	return found;
}

/** The controller whose question file is at this path, as the list has it.
 *  @param {string | undefined} path
 *  @returns {any} */
const listed = (path) => (plan.output?.controllers ?? []).find((/** @type {any} */ candidate) => candidate.questions_path === path);

function save() {
	// Renamed into place: the board may be listing at the same moment.
	writeFileSync(`${planFile}.${process.pid}.tmp`, JSON.stringify(plan));
	renameSync(`${planFile}.${process.pid}.tmp`, planFile);
}

/** @param {string} status @param {string | undefined} id @param {string} reason */
const refused = (status, id, reason) => ({ output: { status, id, reason }, exit: 1 });

/** As the real `answer_via`: a source and a well-formed request ID together, or neither. */
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SOURCES = { morari: 'Morari 助理', line: '經 LINE agent', voice: '看板語音' };
const CLASSES = ['ordinary', 'consent', 'unclassified'];
const badVia = (/** @type {Record<string, string[]>} */ given) =>
	(given.via || given['request-id']) && (!Object.hasOwn(SOURCES, given.via?.[0] ?? '') || !REQUEST_ID.test(given['request-id']?.[0] ?? ''));
/** As the real `answer_question`: the LINE agent must say the class it was shown, and a class is one of three. */
const badClass = (/** @type {Record<string, string[]>} */ given) =>
	given['expected-class'] ? !CLASSES.includes(given['expected-class'][0]) : given.via?.[0] === 'line';

async function answer() {
	const given = options();
	const id = given.id?.[0];
	if (given.via && !Object.hasOwn(SOURCES, given.via[0])) usage(`argument --via: invalid choice: '${given.via[0]}'`);
	if (given['expected-class'] && !CLASSES.includes(given['expected-class'][0])) usage(`argument --expected-class: invalid choice: '${given['expected-class'][0]}'`);
	if (badVia(given)) return { output: { status: 'error', reason: 'an answer sent through a service needs a request ID' }, exit: 1 };
	if (badClass(given)) return { output: { status: 'error', reason: 'an answer sent by line must say the consent class it was shown' }, exit: 1 };
	const controller = listed(given.questions?.[0]);
	if (!controller) return { output: { status: 'error', reason: 'questions file not found' }, exit: 1 };
	const question = controller.questions.find((/** @type {any} */ candidate) => candidate.id === id);
	// As the real helper: a caller that gave a class learns, with every refusal, the class of the
	// question as it is now (one that names none is unclassified), or null when it is gone.
	const shown = given['expected-class']?.[0];
	const actual = question ? (question.consent_class ?? 'unclassified') : null;
	const refused = (/** @type {string} */ status, /** @type {string | undefined} */ id, /** @type {string} */ reason) => ({ output: { status, id, reason, ...(shown && { consent_class: actual }) }, exit: 1 });
	if (!question) return refused('question_changed', id, 'question is no longer in the file');
	if (question.revision !== Number(given.revision?.[0])) {
		return refused('question_changed', id, `question is now at revision ${question.revision}`);
	}
	if (question.status !== 'pending') return refused('not_pending', id, 'question is already submitted or recorded');
	if (question.section_sha256 !== given['expected-section-sha256']?.[0]) {
		return refused('question_changed', id, 'question changed since it was loaded');
	}
	if (shown) {
		if (actual !== shown) return refused('question_changed', id, `question is now classed ${actual}`);
		if (actual !== 'ordinary' && !given['owner-consent']) return refused('consent_required', id, `a question classed ${actual} takes the owner's consent`);
	}

	const select = (given.select ?? []).map(Number);
	const text = (given.text?.[0] ?? '').trim();
	const fits =
		question.kind === 'text'
			? !select.length && text
			: question.kind === 'single'
				? select.length + (text ? 1 : 0) === 1
				: select.length + (text ? 1 : 0) >= 1;
	const inRange = select.every((position) => Number.isInteger(position) && position >= 1 && position <= question.options.length);
	if (!fits || !inRange || new Set(select).size !== select.length) {
		return refused('invalid_answer', id, 'answer does not fit the question kind');
	}
	if (/^## /m.test(text)) return refused('invalid_answer', id, 'answer holds a line that reads as question file structure');

	const chosen = select.map((position) => {
		const option = question.options[position - 1];
		return question.kind === 'single' ? `${option.letter}. ${option.label}` : option.label;
	});
	if (text) chosen.push(question.kind === 'text' ? text : `其他：${text}`);
	question.answer = chosen.join('；');
	question.note = given.note?.[0] ?? '';
	question.status = 'submitted';
	question.section_sha256 = createHash('sha256').update(JSON.stringify(question)).digest('hex');
	if (plan.recordOnAnswer) {
		// The controller records the answer before the board reads anything again.
		question.status = 'recorded';
		question.recorded_at = new Date().toISOString();
	}
	const output = { status: 'submitted', id, revision: question.revision, section_sha256: question.section_sha256, notified: true };
	if (plan.notifyFails) {
		controller.notification_pending = true;
		Object.assign(output, { notified: false, reason: plan.notifyFails });
	}
	const requestId = given['request-id']?.[0];
	if (requestId) {
		plan.requests = { ...plan.requests, [`${given.via[0]}:${requestId}`]: { id, revision: question.revision, answer: question.answer, note: question.note, source: SOURCES[/** @type {keyof typeof SOURCES} */ (given.via[0])], session_id: controller.session_id, hcom_name: controller.hcom_name } };
	}
	save();
	return { output, sleepMs: await late(controller.questions_path) };
}

/** How long `board answer` waits, after writing, before it prints: as with the real command, which
 *  records the answer and tells the controller first, the board has read the new question file by
 *  then. Its file is touched, as the real write does, and the reply waits for the board's read to
 *  start and get through its helper calls, and a moment more; at least `answerSleepMs` (300 ms
 *  unless the plan says; 0 replies at once, with no wait for the board).
 *  @param {string} path */
async function late(path) {
	const least = plan.answerSleepMs ?? 300;
	if (least <= 0) return 0;
	const started = Date.now();
	const log = join(dir, 'helper-calls.jsonl');
	const from = readFileSync(log, 'utf8').length;
	try {
		if (existsSync(path)) utimesSync(path, new Date(), new Date());
		else {
			writeFileSync(path, '');
			unlinkSync(path);
		}
	} catch {
		// A file the test cannot have touched: the board reads on its own schedule.
	}
	/** @param {string} call */
	const called = (call) => readFileSync(log, 'utf8').slice(from).includes(`"${call}"`);
	const wait = async (/** @type {() => boolean} */ done, /** @type {number} */ ms) => {
		const until = Date.now() + ms;
		while (Date.now() < until && !done()) await new Promise((resolve) => setTimeout(resolve, 20));
	};
	// A read starts with `board list`, some 200 ms after the change is seen. A board not watching the
	// file yet (one just bound) reads it later: not waited for long.
	await wait(() => called('list'), 800);
	// Then its answered questions, when it has any to read, and the page is told after that.
	if (called('list')) await wait(() => called('answered'), 300);
	return Math.max(least - (Date.now() - started), 150);
}

function notify() {
	const controller = listed(options().questions?.[0]);
	if (!controller?.notification_pending) return { output: { status: 'no_pending' } };
	if (plan.notifyFails) return { output: { status: 'failed', reason: plan.notifyFails }, exit: 1 };
	controller.notification_pending = false;
	save();
	return { output: { status: 'delivered' } };
}

function closeController() {
	const id = options()['session-id']?.[0];
	/** @type {{ session_id: string }[]} */
	const controllers = plan.output.controllers;
	const remaining = controllers.filter((controller) => controller.session_id !== id);
	plan.output.controllers = remaining;
	save();
	return { output: { status: 'unbound', removed: controllers.length - remaining.length } };
}

/** The answer kept under a request ID. */
function findAnswer() {
	const given = options();
	const requestId = given['request-id']?.[0];
	if (requestId === undefined) return { output: { status: 'error', reason: 'the following arguments are required: --request-id' }, exit: 2 };
	const via = given.via?.[0];
	if (via !== undefined && !Object.hasOwn(SOURCES, via)) usage(`argument --via: invalid choice: '${via}'`);
	// As the real command: with `--via` only that service's answer, else whichever has the ID.
	const kept = plan.requests ?? {};
	const found = via ? kept[`${via}:${requestId}`] : Object.entries(kept).find(([key]) => key.endsWith(`:${requestId}`))?.[1];
	return { output: found ? { status: 'found', ...found } : { status: 'not_found', unreadable: plan.requestsUnreadable ?? [] } };
}

/** One question file, whether or not a listed controller has it. */
function questions() {
	const path = options().questions?.[0] ?? '';
	return { output: { questions: listed(path)?.questions ?? plan.files?.[path] ?? [] } };
}

/** The answered questions of each question file and its archive; a controller's file is
 *  <workspace>/.lat/questions-<name>.md, the test names being file names already. */
function answered() {
	const given = options();
	const controllers = (given.workspace ?? []).map((workspace, index) => ({ workspace, hcom_name: given['hcom-name']?.[index] ?? '' }));
	const paths = [...(given.questions ?? []), ...controllers.map(({ workspace, hcom_name }) => join(workspace, '.lat', `questions-${hcom_name}.md`))];
	const files = paths.map((path, index) => {
		const controller = controllers[index - (given.questions ?? []).length];
		/** @type {Map<string, any>} */
		const latest = new Map();
		for (const question of [...(plan.archives?.[path] ?? []), ...(listed(path)?.questions ?? plan.files?.[path] ?? [])]) {
			latest.delete(question.id);
			if (question.status === 'recorded' && question.answer) latest.set(question.id, question);
		}
		return { questions_path: path, ...controller, questions: [...latest.values()], error: plan.answeredErrors?.[path] ?? null };
	});
	return { output: { files } };
}

/** One page of <dir>/transcripts/<session>.jsonl: the last 50 texts before the cursor and every
 *  operation after the first of them. A line that is not JSON is skipped and counted. */
/** Like `uv run`, wait on a child that does the work; its PID, in <dir>/<name>-child.pid, tells
 *  the test whether it is gone. @param {string} name @param {number} ms */
function waitOnChild(name, ms) {
	const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], { stdio: 'ignore' });
	writeFileSync(join(dir, `${name}-child.pid`), String(child.pid));
	return { output: { status: 'error', reason: 'child finished' }, sleepMs: ms };
}

function transcript() {
	if (plan.transcriptChildMs) return waitOnChild('transcript', plan.transcriptChildMs);
	const given = options();
	const session = given['session-id']?.[0] ?? '';
	const path = join(dir, 'transcripts', `${session}.jsonl`);
	// A record that is there but cannot be read: the helper's error, with the reason in <session>.fail.
	const fail = join(dir, 'transcripts', `${session}.fail`);
	if (existsSync(fail)) return { output: { status: 'error', reason: readFileSync(fail, 'utf8') }, exit: 1 };
	let lines;
	try {
		lines = readFileSync(path, 'utf8').split('\n').slice(0, -1);
	} catch {
		return { output: { status: 'not_found', reason: `找不到 session ${session} 的對話紀錄檔` }, exit: 1 };
	}
	/** @type {any[]} */
	const items = [];
	let skipped = 0;
	for (const line of lines) {
		try {
			const item = JSON.parse(line);
			// A line of the client's own log, there for the board to read directly: the real helper prints none.
			// `session_meta` is Codex's first line, shaped as a real session file has it (#710); a Claude
			// record's line tells of background work (#750).
			if (item.type === 'system' || item.type === 'session_meta' || item.type === 'event_msg' || (typeof item.type === 'string' && !('kind' in item))) continue;
			items.push({ ...item, seq: items.length });
		} catch {
			skipped += 1;
		}
	}
	const end = given.before ? Math.min(Number(given.before[0]), items.length) : items.length;
	// Display-only text does not count towards a page's 50, as in the real helper.
	const texts = items.slice(0, end).filter((item) => item.kind !== 'tool' && !item.displayOnly);
	const start = texts.length > 50 ? texts[texts.length - 50].seq : 0;
	let current = null;
	try {
		current = JSON.parse(readFileSync(join(dir, 'transcripts', `${session}.current.json`), 'utf8'));
	} catch {
		// No turn yet.
	}
	let usage = null;
	try {
		usage = JSON.parse(readFileSync(join(dir, 'transcripts', `${session}.usage.json`), 'utf8'));
	} catch {
		// A Claude record, or no token count yet.
	}
	let permission = null;
	try {
		permission = JSON.parse(readFileSync(join(dir, 'transcripts', `${session}.permission.json`), 'utf8'));
	} catch {
		// No permission mode recorded.
	}
	return {
		output: { status: 'ok', path, items: items.slice(start, end), before: start || null, skipped, current, usage, permission,
			...(existsSync(`${path}.revision`) && { revision: readFileSync(`${path}.revision`, 'utf8') }) },
		sleepMs: plan.transcriptDelayMs ?? 0
	};
}

/** `board provider`: the latest applied thread settings' provider, else session_meta's, read from the
 *  same transcript file; the real helper's rule (tested in the helper's own tests), on the records it keeps. */
function provider() {
	const given = options();
	const session = given['session-id']?.[0] ?? '';
	const client = given.client?.[0];
	// As the real command: both are required, the client is Claude or Codex, the session ID has its form.
	if (!client || !session) return { output: { status: 'error', reason: 'provider takes --client and --session-id' }, exit: 2 };
	if (!['claude', 'codex'].includes(client)) return { output: { status: 'error', reason: `對話紀錄只支援 Claude 與 Codex，這個主控的 client 是 ${client}` }, exit: 1 };
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) return { output: { status: 'error', reason: `不是 session ID：${session}` }, exit: 1 };
	let text;
	try {
		text = readFileSync(join(dir, 'transcripts', `${session}.jsonl`), 'utf8');
	} catch {
		return { output: { status: 'not_found', reason: `找不到 session ${session} 的對話紀錄檔` }, exit: 1 };
	}
	let applied = null;
	let started = null;
	for (const line of text.split('\n')) {
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (record?.type === 'session_meta' && typeof record.payload?.model_provider === 'string' && started === null) started = record.payload.model_provider;
		if (record?.payload?.type === 'thread_settings_applied' && typeof record.payload.thread_settings?.model_provider_id === 'string') applied = record.payload.thread_settings.model_provider_id;
	}
	// A Claude record names no provider.
	return { output: { status: 'ok', provider: client === 'codex' ? (applied ?? started) : null } };
}

/** What <dir>/launch-args.json holds for the session. */
function launchArgs() {
	if (plan.launchArgsChildMs) return waitOnChild('launch-args', plan.launchArgsChildMs);
	const session = options()['session-id']?.[0] ?? '';
	let stored;
	try {
		stored = JSON.parse(readFileSync(join(dir, 'launch-args.json'), 'utf8'))[session];
	} catch {
		stored = undefined;
	}
	if (Array.isArray(stored)) return { output: { status: 'ok', args: stored } };
	return { output: { status: 'unknown', reason: stored?.unknown ?? `hcom 沒有 session ${session} 的 Agent` }, exit: 1 };
}

/** The plan's `trackedPid` entry for the session, as the real command prints it. */
function trackedPid() {
	if (plan.trackedPidChildMs) {
		const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${plan.trackedPidChildMs})`], { stdio: ['ignore', 'inherit', 'inherit'] });
		writeFileSync(join(dir, 'tracked-pid-child.pid'), String(child.pid));
		return { output: { status: 'ok', pid: 'none' }, sleepMs: plan.trackedPidChildMs };
	}
	const session = options()['session-id']?.[0] ?? '';
	const entry = plan.trackedPid?.[session];
	if (entry === undefined) return { output: null, raw: '', stderrText: "lat_panel.py board: error: argument board_command: invalid choice: 'tracked-pid'\n", exit: 2 };
	let pid = entry;
	if (Array.isArray(entry)) {
		pid = entry.length > 1 ? entry.shift() : entry[0];
		save();
	}
	return pid === 'unknown' ? { output: { status: 'unknown', reason: 'hcom 的資料庫讀不出來' }, exit: 1 } : { output: { status: 'ok', pid } };
}

/** Each session's planned ledger, as the real command prints it. */
function ledger() {
	const sessions = options()['session-id'] ?? [];
	return { output: { ledgers: sessions.map((session) => ({ session_id: session, ...(plan.ledgers?.[session] ?? { status: 'none' }) })) } };
}

/** The session's planned rounds, as the real command prints them. */
function ledgerRounds() {
	const given = options();
	const known = new Set(given.known ?? []);
	// As the real command: both are required, the session ID in its form.
	if (given.workspace?.length !== 1 || given['session-id']?.length !== 1) return { output: { status: 'error', reason: 'ledger-rounds takes one --workspace and one --session-id' }, exit: 2 };
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(given['session-id'][0])) return { output: { session_id: given['session-id'][0], status: 'error', reason: `不是 session ID：${given['session-id'][0]}` }, exit: 1 };
	const planned = plan.rounds?.[given['session-id']?.[0] ?? ''] ?? { current: { round: 1, started_at: null }, earlier: [] };
	const earlier = planned.earlier.map((/** @type {any} */ entry) =>
		known.has(entry.ledger_path) ? { round: entry.round, ledger_path: entry.ledger_path, started_at: entry.started_at, ended_at: entry.ended_at, status: 'known' } : entry
	);
	return { output: { session_id: given['session-id']?.[0], status: 'ok', ...planned, earlier } };
}

/** The real helper's `board prune-reports`, with the arguments the board gave. */
function prune() {
	if (!plan.realPrune) return { output: { status: 'ok', deleted: [], failed: [] } };
	return real(plan.realPrune);
}

const MANUAL = {
	status: 'ok',
	state: 'none',
	settings: Object.fromEntries(
		[['mode', 'manual'], ['ticket_confirmation', true], ['assume_defaults', true], ['prototype_decide', true], ['max_hours', 12]].map(([key, value]) => [key, { value, layer: 'default', source: null }])
	),
	layer_modes: { controller: null, project: null, global: null },
	version: null,
	problems: [],
	files: []
};

function unattended() {
	if (plan.realUnattended) {
		const hold = plan.holdOneUnattended;
		let claimed = false;
		if (hold && command === 'unattended' && (options()['session-id'] ?? []).length === 1) {
			try {
				writeFileSync(hold.claim, String(process.pid), { flag: 'wx' });
				claimed = true;
			} catch {
				// Another call has it.
			}
		}
		const result = real(plan.realUnattended);
		return claimed ? { ...result, barrier: { ready: hold.ready, release: hold.release } } : result;
	}
	if (command !== 'unattended') return { output: { status: 'error', reason: 'the plan has no realUnattended' }, exit: 1 };
	const sessions = options()['session-id'] ?? [];
	// As the real helper: one workspace per session.
	if ((options().workspace ?? []).length !== sessions.length) return { output: { status: 'error', reason: 'each --workspace needs one --session-id' }, exit: 1 };
	return { output: { unattended: sessions.map((session) => ({ ...(plan.unattended?.[session] ?? MANUAL), session_id: session })) } };
}

/** The real helper's command, with the arguments the board gave. @param {string} python */
function real(python) {
	const helper = join(import.meta.dirname, '../../skills/local/lat/herdr-panel/lat_panel.py');
	const run = spawnSync(python, [helper, ...args], { encoding: 'utf8' });
	return { raw: run.stdout, exit: run.status ?? 1 };
}

/** The real helper's preauth commands, on the files the test's environment names. */
function preauth() {
	if (!plan.realPreauth) return { output: { status: 'error', reason: 'the plan has no realPreauth' }, exit: 1 };
	return real(plan.realPreauth);
}

const act =
	command === 'preauth-read' || command === 'preauth-write'
		? preauth
		: command.startsWith('unattended') || command === 'review'
		? unattended
		: command === 'close-controller'
		? closeController
		: command === 'answer'
		? answer
		: command === 'find-answer'
		? findAnswer
		: command === 'questions'
			? questions
			: command === 'answered'
				? answered
				: command === 'transcript'
					? transcript
					: command === 'provider'
						? provider
					: command === 'launch-args'
						? launchArgs
					: command === 'tracked-pid'
						? trackedPid
						: command === 'prune-reports'
							? prune
							: command === 'ledger'
								? ledger
								: command === 'ledger-rounds'
									? ledgerRounds
									: notify;
const result = command === 'list' ? plan : (plan[command] ?? (await act()));
if (result.barrier) {
	writeFileSync(result.barrier.ready, 'ready');
	while (!existsSync(result.barrier.release)) await new Promise((resolve) => setTimeout(resolve, 10));
}
setTimeout(() => {
	// `stderrBytes` and `padBytes` make the output too large: spaces before the real output.
	if (result.stderrBytes) process.stderr.write(' '.repeat(result.stderrBytes));
	if (result.stderrText) process.stderr.write(result.stderrText);
	process.stdout.write(' '.repeat(result.padBytes ?? 0) + (result.raw ?? JSON.stringify(result.output)));
	process.exitCode = result.exit ?? 0;
	if (result.lingerMs) setTimeout(() => {}, result.lingerMs);
}, result.sleepMs ?? 0);
