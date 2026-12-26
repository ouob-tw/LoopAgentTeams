// What becomes of a resumed client's first message (`prompt` in fake-hcom.mjs): it reaches the
// conversation's record, or the client ends before that. Run with the job when that takes a while.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The board's clock in tests (`LAT_BOARD_CLOCK_FILE`), else the real one. */
function now(/** @type {string} */ dir) {
	const file = join(dir, 'clock');
	const time = existsSync(file) ? Date.parse(readFileSync(file, 'utf8').trim()) : NaN;
	return new Date(Number.isNaN(time) ? Date.now() : time).toISOString();
}
/** `dir` has the records and the clock, `lists` the fake hcom's and Herdr's lists.
 *  @typedef {{ dir: string, lists: string, session: string, name: string, text: string, lost: boolean, waitMs: number, hcomDir: string, pane?: string }} Job */

/** @param {Job} job */
export function promptArrives({ dir, session, text }) {
	mkdirSync(join(dir, 'transcripts'), { recursive: true });
	appendFileSync(join(dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'user', time: now(dir), text }) + '\n');
}

/** @param {Job} job */
function clientEnds({ dir, lists, session, name, hcomDir, pane }) {
	const change = (/** @type {string} */ file, /** @type {(value: any) => any} */ make) => {
		if (!existsSync(file)) return;
		writeFileSync(`${file}.${process.pid}`, JSON.stringify(make(JSON.parse(readFileSync(file, 'utf8')))));
		renameSync(`${file}.${process.pid}`, file);
	};
	const line = { event: 'spawn_failed', instance: name, level: 'ERROR', msg: 'Failed to spawn PTY: failed to persist PTY process: database is locked', subsystem: 'pty', ts: now(dir).replace(/\.\d+/, '') };
	try {
		mkdirSync(join(hcomDir, '.tmp/logs'), { recursive: true });
		appendFileSync(join(hcomDir, '.tmp/logs/hcom.log'), JSON.stringify(line) + '\n');
	} catch {
		// A test whose hcom directory cannot be written has no log.
	}
	change(join(lists, 'hcom-added.json'), (agents) => agents.filter((/** @type {any} */ agent) => agent.session_id !== session));
	change(join(lists, 'herdr.json'), (herdr) => ({ ...herdr, agents: (herdr.agents ?? []).filter((/** @type {any} */ agent) => agent.agent_session?.value !== session && agent.pane_id !== pane) }));
}

if (process.argv[1]?.endsWith('fake-prompt.mjs')) {
	const job = JSON.parse(process.argv[2]);
	const learn = () => {
		const herdr = JSON.parse(readFileSync(job.herdrFile, 'utf8'));
		herdr.agents = herdr.agents.map((/** @type {any} */ agent) => (agent.pane_id === job.known.pane_id ? job.known : agent));
		writeFileSync(`${job.herdrFile}.${process.pid}`, JSON.stringify(herdr));
		renameSync(`${job.herdrFile}.${process.pid}`, job.herdrFile);
	};
	setTimeout(() => (job.known ? learn() : job.lost ? clientEnds(job) : promptArrives(job)), job.waitMs);
}
