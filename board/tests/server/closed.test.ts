// 已關閉: a bound controller whose session is gone from hcom's list is handled like an ended one.
// hcom, Herdr and the input command are fakes; nothing real is listed, typed into or resumed.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOSED_ANSWER_REASON, ENDED_ANSWER_REASON } from '../../src/lib/board/answers.ts';
import { CLOSED_REASON } from '../../src/lib/board/messages.ts';
import type { HelperController } from '../../src/lib/board/types.ts';
import { named, NODE, question, sleep, startFixture, titled, untilTold, type Fixture } from '../harness.ts';

// Herdr and the input command log outside the fixture directory: their command lines have to be
// known before the fixture exists. hcom is the harness's own fake, in the fixture directory.
const commandDir = mkdtempSync(join(tmpdir(), 'lat-board-closed-'));
const commandEnv = {
	LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), commandDir]),
	LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-inject.mjs'), commandDir]),
	LAT_BOARD_HCOM_TIMEOUT_SECONDS: '1'
};

let fixture: Fixture;
let cookie: string;

beforeAll(async () => {
	fixture = await startFixture({ env: commandEnv });
	cookie = await fixture.login();
});
afterAll(async () => {
	await fixture.cleanup();
	rmSync(commandDir, { recursive: true, force: true });
});
beforeEach(() => {
	for (const name of ['inject-calls.jsonl', 'inject-typed.jsonl', 'herdr.json']) rmSync(join(commandDir, name), { force: true });
	for (const name of ['hcom.json', 'hcom-calls.jsonl', 'hcom-added.json']) rmSync(join(fixture.dir, name), { force: true });
	// Each test's controllers are its own: no report of an earlier one is left to end up on the roster.
	rmSync(fixture.reportsDir, { recursive: true, force: true });
	mkdirSync(fixture.reportsDir);
});

const readLog = <T>(dir: string, name: string): T[] => {
	const file = join(dir, name);
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};
const resumes = () => readLog<{ args: string[] }>(fixture.dir, 'hcom-calls.jsonl').filter((call) => call.args[0] === 'r');
const injects = () => readLog<string[]>(commandDir, 'inject-calls.jsonl');
const running = (...bindings: HelperController[]) => bindings.map((binding) => ({ name: binding.hcom_name, session_id: binding.session_id }));

const post = async (path: string, body: object) => {
	const response = await fixture.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie });
	return { status: response.status, body: await response.json() };
};

/** luna runs; orin is bound with a report in the inbox and an open question, but its client is gone. */
function scene() {
	const luna = fixture.bound('beta', 'luna');
	const orin = fixture.bound('alpha', 'orin', { questions: [question({ id: 'Q-1', title: '已關閉主控的題目' })] });
	fixture.report(luna.session_id, { tag: 'NO REPLY', summary: '實作中', hcom_name: 'luna', workspace: luna.workspace });
	fixture.report(orin.session_id, { tag: 'DONE', summary: '交付後關掉了', hcom_name: 'orin', workspace: orin.workspace });
	fixture.list([luna, orin]);
	return { luna, orin };
}

test('a bound controller missing from hcom\'s list is 已關閉: last on the roster, no questions, no Herdr place', async () => {
	const { luna, orin } = scene();
	// Bound, gone and without a report in the inbox: off the roster like an ended one.
	const quiet = fixture.bound('alpha', 'quiet', { questions: [question({ id: 'Q-9', title: '沒人看的題目' })] });
	fixture.list([luna, orin, quiet]);
	fixture.setHcom({ agents: running(luna) });

	const snapshot = await fixture.refresh(cookie);

	expect(snapshot.errors).toEqual([]);
	expect(snapshot.controllers.map((controller) => [controller.hcomName, controller.status])).toEqual([
		['luna', 'working'],
		['orin', 'closed']
	]);
	expect(named(snapshot, 'orin')).toMatchObject({ phase: '交付後關掉了', pendingCount: 0, herdr: null, project: 'alpha' });
	expect(titled(snapshot, '已關閉主控的題目')).toBeUndefined();
	expect(titled(snapshot, '沒人看的題目')).toBeUndefined();
	expect(titled(snapshot, '交付後關掉了')).toMatchObject({ kind: 'report', controllerId: orin.session_id });
});

test('a deactivated controller still in hcom\'s list is 閒置 and runs; one gone from it is 已關閉', async () => {
	const { luna } = scene();
	const woken = { session_id: 'woken-session', hcom_name: 'nova' } as HelperController;
	const gone = { session_id: 'gone-session', hcom_name: 'vela' } as HelperController;
	for (const ended of [woken, gone]) {
		fixture.report(ended.session_id, { tag: 'DONE', summary: `${ended.hcom_name} 交付`, hcom_name: ended.hcom_name, workspace: luna.workspace });
	}
	fixture.setHcom({ agents: running(luna, woken) });

	const snapshot = await fixture.refresh(cookie);

	expect(named(snapshot, 'luna')).toMatchObject({ status: 'working', running: true });
	expect(named(snapshot, 'orin')).toMatchObject({ status: 'closed', running: false });
	expect(named(snapshot, 'nova')).toMatchObject({ status: 'idle', running: true });
	expect(named(snapshot, 'vela')).toMatchObject({ status: 'closed', running: false });
});

test('a closed controller\'s question cannot be answered and a message is refused; a wake resumes it', async () => {
	const { luna, orin } = scene();
	fixture.setHcom({ agents: running(luna) });
	await fixture.refresh(cookie);

	const answer = await post('/api/answers', {
		controllerId: orin.session_id,
		questionId: 'Q-1',
		revision: 1,
		sectionSha256: orin.questions[0].section_sha256,
		select: [1],
		text: '',
		note: ''
	});
	expect(answer).toMatchObject({ status: 409, body: { status: 'ended', reason: CLOSED_ANSWER_REASON } });
	const message = await post('/api/messages', { controllerId: orin.session_id, text: '還在嗎' });
	expect(message).toMatchObject({ status: 409, body: { ok: false, reason: CLOSED_REASON } });
	expect(injects()).toEqual([]);

	writeFileSync(
		join(commandDir, 'herdr.json'),
		JSON.stringify({ panes: [{ workspace_id: 'wA', cwd: orin.workspace, pane_id: 'wA:p1' }], workspaces: [{ workspace_id: 'wA', number: 1, label: 'alpha' }] })
	);
	const wake = await post('/api/wake', { controllerId: orin.session_id, text: '接回來' });
	expect(wake.body).toMatchObject({ ok: true, entry: { route: 'resume' } });
	expect(resumes().map((call) => call.args.slice(0, 2))).toEqual([['r', orin.session_id]]);
	expect(injects()).toEqual([]);

	// Its text is followed by reads of its own until it arrived.
	const told = async () => (await (await fixture.fetch(`/api/messages?controller=${orin.session_id}`, { cookie })).json()).entries[0]?.message;
	await untilTold(async () => (await told()) === 'delivered', 10_000, 'the text seen in the conversation');
	await Bun.sleep(300);
	// The resume is still open: a read settles it with the same list it judges the roster by.
	const lists = () => readLog<string[]>(fixture.dir, 'hcom-list-calls.jsonl').length;
	const before = lists();
	await fixture.refresh(cookie);
	expect(lists() - before).toBe(1);
});

test('closed, then the list cannot be read, then it can again: the last list stands in meanwhile', async () => {
	const { luna, orin } = scene();
	fixture.setHcom({ agents: running(luna) });
	expect(named(await fixture.refresh(cookie), 'orin')?.status).toBe('closed');

	fixture.setHcom({ agents: running(luna), listFail: { exit: 1, stderr: 'hcom broke' } });
	const failed = await fixture.refresh(cookie);
	expect(named(failed, 'orin')?.status).toBe('closed');
	expect(named(failed, 'luna')?.status).toBe('working');
	expect(titled(failed, '已關閉主控的題目')).toBeUndefined();
	expect(failed.errors).toEqual([expect.stringContaining('hcom 的 Agent 清單讀不到')]);
	expect(failed.errors[0]).toContain('沿用上次讀到的清單');
	const message = await post('/api/messages', { controllerId: orin.session_id, text: '還在嗎' });
	expect(message.body.reason).toBe(CLOSED_REASON);

	// Back, and orin is listed again: it was resumed elsewhere, so it is active once more.
	fixture.setHcom({ agents: running(luna, orin) });
	const back = await fixture.refresh(cookie);
	expect(back.errors).toEqual([]);
	expect(named(back, 'orin')).toMatchObject({ status: 'waiting', pendingCount: 1, herdr: { workspace: 'ws-alpha', tab: 'tab-1', pane: 'pane-1' } });
	expect(titled(back, '已關閉主控的題目')).toMatchObject({ kind: 'question', controllerId: orin.session_id });
});

test('a closed controller that reappears in the list is active again, typed into and answerable', async () => {
	const { luna, orin } = scene();
	fixture.setHcom({ agents: running(luna) });
	expect(named(await fixture.refresh(cookie), 'orin')?.status).toBe('closed');

	fixture.setHcom({ agents: running(luna, orin) });
	expect(named(await fixture.refresh(cookie), 'orin')?.status).toBe('waiting');
	const message = await post('/api/messages', { controllerId: orin.session_id, text: '回來了嗎' });
	expect(message).toMatchObject({ status: 200, body: { ok: true } });
	expect(injects()).toEqual([['orin', '回來了嗎', '--enter']]);
});

test('a message to a controller the last read saw closed is typed in when hcom lists it again by now', async () => {
	const { luna, orin } = scene();
	fixture.setHcom({ agents: running(luna) });
	expect(named(await fixture.refresh(cookie), 'orin')?.status).toBe('closed');

	// Back in hcom's list before the board read it again.
	fixture.setHcom({ agents: running(luna, orin) });
	const message = await post('/api/messages', { controllerId: orin.session_id, text: '回來了嗎' });
	expect(message).toMatchObject({ status: 200, body: { ok: true } });
	expect(injects()).toEqual([['orin', '回來了嗎', '--enter']]);
});

test('a list that cannot be read since startup shows every bound controller as active, with an error', async () => {
	const hcomDir = mkdtempSync(join(tmpdir(), 'lat-board-closed-start-'));
	writeFileSync(join(hcomDir, 'hcom.json'), JSON.stringify({ listFail: { exit: 3, stderr: 'not ready' } }));
	const cold = await startFixture({
		env: { ...commandEnv, LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), hcomDir]) }
	});
	try {
		const coldCookie = await cold.login();
		const luna = cold.bound('beta', 'luna', { questions: [question({ id: 'Q-1', title: '啟動時的題目' })] });
		cold.list([luna]);

		const snapshot = await cold.refresh(coldCookie);

		expect(named(snapshot, 'luna')).toMatchObject({ status: 'waiting', pendingCount: 1 });
		expect(titled(snapshot, '啟動時的題目')).toMatchObject({ kind: 'question' });
		expect(snapshot.errors).toEqual([expect.stringContaining('hcom 的 Agent 清單讀不到')]);
		expect(snapshot.errors[0]).toContain('主控暫時都顯示為啟用中');
	} finally {
		await cold.cleanup();
		rmSync(hcomDir, { recursive: true, force: true });
	}
});

test('the bindings are never changed: the helper is only asked to list them', async () => {
	const { luna, orin } = scene();
	fixture.setHcom({ agents: running(luna) });
	await fixture.refresh(cookie);

	expect(fixture.helperArgs('answer')).toEqual([]);
	expect(fixture.helperArgs('notify')).toEqual([]);
	expect(fixture.listed()).toEqual([luna, orin]);
});

// An answer and a resent notification are judged by the last read too (#783): closed there, they are
// refused only on a read begun for them. Each test has a board of its own on which nothing but the
// test and its requests starts a read: the report, the ask folder and the other watched folders are
// there before it starts, so no file event asks for one. `reads` counts them.
async function closedAtTheLastRead(overrides: Partial<HelperController>, env: Record<string, string> = {}, agents: (orin: HelperController) => object[] = () => []) {
	const board = await startFixture({ env: { ...commandEnv, ...env } });
	try {
		const orin = board.bound('alpha', 'orin', overrides);
		board.report(orin.session_id, { tag: 'DONE', summary: '交付後關掉了', hcom_name: 'orin', workspace: orin.workspace });
		board.list([orin]);
		board.setHcom({ agents: agents(orin) });
		await board.stop();
		await board.start({ anyPort: true });
		const device = await board.login();
		expect(named(await board.refresh(device), 'orin')).toMatchObject(agents(orin).length ? { running: true } : { status: 'closed', running: false });
		const reads = () => readLog(board.dir, 'hcom-list-calls.jsonl').length;
		const send = async (path: string, body: object) => {
			const response = await board.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie: device });
			return { status: response.status, body: await response.json() };
		};
		const asked = orin.questions[0];
		return {
			board,
			orin,
			reads,
			refresh: () => board.refresh(device),
			before: reads(),
			answer: () => send('/api/answers', { controllerId: orin.session_id, questionId: asked.id, revision: asked.revision, sectionSha256: asked.section_sha256, select: [], text: '好', note: '' }),
			notify: () => send('/api/answers/notify', { controllerId: orin.session_id }),
			cleanup: () => board.cleanup()
		};
	} catch (error) {
		await board.cleanup();
		throw error;
	}
}
/** Waits until a held list has taken in its plan, or its request ended without asking for that list:
 *  what the test then checks says how it ended. */
async function takenOrEnded(ready: string, request: Promise<unknown>) {
	let ended = false;
	const end = () => void (ended = true);
	request.then(end, end);
	while (!existsSync(ready) && !ended) await sleep(10);
}
const pending = () => ({ questions: [question({ id: 'Q-1', title: '待決的題目' })] });
const unnotified = () => ({ notification_pending: true, questions: [question({ id: 'Q-1', title: '沒通知到的題目', status: 'submitted', answer: '好' })] });
const REFUSED = { status: 409, body: { status: 'ended', reason: CLOSED_ANSWER_REASON } };

test('an answer to a controller the last read saw closed is written once when hcom lists it again by now', async () => {
	const s = await closedAtTheLastRead(pending());
	try {
		// Back in hcom's list before the board read it again: the last read still says closed.
		s.board.setHcom({ agents: running(s.orin) });
		expect(s.reads()).toBe(s.before);

		const answered = await s.answer();

		expect({ ...answered, calls: s.board.helperArgs('answer').length }).toMatchObject({ status: 200, body: { status: 'submitted' }, calls: 1 });
		expect(s.board.listed()[0].questions[0]).toMatchObject({ status: 'submitted', answer: '好' });
	} finally {
		await s.cleanup();
	}
}, 30_000);

test('a notification of a controller the last read saw closed is resent once when hcom lists it again by now', async () => {
	const s = await closedAtTheLastRead(unnotified());
	try {
		s.board.setHcom({ agents: running(s.orin) });
		expect(s.reads()).toBe(s.before);

		const resent = await s.notify();

		expect({ ...resent, calls: s.board.helperArgs('notify').length }).toEqual({ status: 200, body: { status: 'delivered', reason: null }, calls: 1 });
		expect(s.board.helperArgs('answer')).toEqual([]);
	} finally {
		await s.cleanup();
	}
}, 30_000);

test('a controller that is still closed is refused an answer and a resend, each on one more read, and the helper writes nothing', async () => {
	const s = await closedAtTheLastRead(unnotified());
	try {
		expect(s.reads()).toBe(s.before);
		expect(await s.answer()).toMatchObject(REFUSED);
		expect(s.reads() - s.before).toBe(1);
		expect(await s.notify()).toMatchObject(REFUSED);
		expect(s.reads() - s.before).toBe(2);
		expect(s.board.helperArgs('answer')).toEqual([]);
		expect(s.board.helperArgs('notify')).toEqual([]);
	} finally {
		await s.cleanup();
	}
}, 30_000);

test('a read begun for an answer or a resend that cannot read hcom leaves the controller closed: both are refused and nothing is written', async () => {
	const s = await closedAtTheLastRead(unnotified());
	try {
		// It may be back, but nothing read now says so.
		s.board.setHcom({ agents: running(s.orin), listFail: { exit: 1, stderr: 'hcom broke' } });
		expect(s.reads()).toBe(s.before);
		expect(await s.answer()).toMatchObject(REFUSED);
		expect(await s.notify()).toMatchObject(REFUSED);
		expect(s.reads() - s.before).toBe(2);
		expect(s.board.helperArgs('answer')).toEqual([]);
		expect(s.board.helperArgs('notify')).toEqual([]);
	} finally {
		await s.cleanup();
	}
}, 30_000);

test('a read begun for an answer or a resend whose helper list fails leaves a controller hcom does not list closed: both are refused and nothing is written', async () => {
	const s = await closedAtTheLastRead(unnotified());
	try {
		for (const [name, request] of [['answer', s.answer], ['notify', s.notify]] as const) {
			// The request's own list is held with its binding in it; every list after that one fails.
			const barrier = { ready: join(s.board.dir, `${name}-ready`), release: join(s.board.dir, `${name}-release`) };
			s.board.setHelper({ output: { controllers: [s.orin] }, barrier });
			const reads = s.reads();
			const refused = request();
			await takenOrEnded(barrier.ready, refused);
			expect(s.reads()).toBe(reads);
			s.board.setHelper({ output: { status: 'error', reason: 'invalid bindings file' }, exit: 1 });
			const lists = s.board.helperArgs('list').length;
			writeFileSync(barrier.release, '');

			expect(await refused).toMatchObject(REFUSED);
			expect(s.reads() - reads).toBe(1);
			expect(s.board.helperArgs('list').length - lists).toBe(1);
		}
		expect(s.board.helperArgs('answer')).toEqual([]);
		expect(s.board.helperArgs('notify')).toEqual([]);
	} finally {
		await s.cleanup();
	}
}, 30_000);

// While the read begun for a request runs, the binding can go away too, or the list of bindings can
// fail. The real `board answer` looks only at the question, never at the bindings, so only the board
// can refuse then: here it runs on a list of its own that always has the question, in `question-only`.
const helperDir = mkdtempSync(join(tmpdir(), 'lat-board-closed-helper-'));
afterAll(() => rmSync(helperDir, { recursive: true, force: true }));
const questionOnly = join(helperDir, 'helper.mjs');
writeFileSync(
	questionOnly,
	`import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
const dir = dirname(process.env.LAT_BOARD_STATE_DIR);
const args = process.argv.slice(2);
const ran = spawnSync(process.execPath, [${JSON.stringify(join(import.meta.dir, '../fake-helper.mjs'))}, args[1] === 'answer' ? join(dir, 'question-only') : dir, ...args], { stdio: 'inherit' });
process.exitCode = ran.status ?? 1;
`
);

/** What `board list` prints when it cannot read the bindings. */
const FAILED = { output: { status: 'error', reason: 'invalid bindings file' }, exit: 1 };

async function heldRequests(overrides: Partial<HelperController>, agents?: (orin: HelperController) => object[]) {
	const s = await closedAtTheLastRead(overrides, { LAT_BOARD_HELPER_COMMAND: JSON.stringify([NODE, questionOnly]) }, agents);
	const own = join(s.board.dir, 'question-only');
	mkdirSync(own);
	writeFileSync(join(own, 'helper.json'), JSON.stringify({ output: { controllers: [s.orin] }, answerSleepMs: 0 }));
	/** A list that takes in its plan, then waits: `taken` once it has (or the request ended without it), `release` lets it go on. */
	const hold = (name: string, plan: HelperController[] | typeof FAILED) => {
		const barrier = { ready: join(s.board.dir, `${name}-ready`), release: join(s.board.dir, `${name}-release`) };
		s.board.setHelper({ ...(Array.isArray(plan) ? { output: { controllers: plan } } : plan), barrier });
		return {
			taken: (request: Promise<unknown>) => takenOrEnded(barrier.ready, request),
			release: () => writeFileSync(barrier.release, '')
		};
	};
	return {
		...s,
		hold,
		/** What the request asked the helper to write or send, and what was written. */
		outcome: () => ({
			answers: readLog<string[]>(own, 'helper-calls.jsonl').length,
			notifies: s.board.helperArgs('notify').length,
			question: JSON.parse(readFileSync(join(own, 'helper.json'), 'utf8')).output.controllers[0].questions[0].status,
			log: readLog<{ kind: string }>(join(s.board.dir, 'board-state'), 'sent-log.jsonl').filter((line) => line.kind === 'answer').length
		})
	};
}
const UNBOUND = { status: 409, body: { status: 'ended', reason: ENDED_ANSWER_REASON } };
const ACTIONS = [
	{ action: 'answer', overrides: pending, kept: { answers: 0, notifies: 0, question: 'pending', log: 0 } },
	{ action: 'notify', overrides: unnotified, kept: { answers: 0, notifies: 0, question: 'submitted', log: 0 } }
] as const;

for (const { action, overrides, kept } of ACTIONS) {
	for (const listed of [true, false]) {
		test(`${action}: a controller unbound while the read begun for the request runs is refused, its client ${listed ? 'in' : 'out of'} hcom's list`, async () => {
			const s = await heldRequests(overrides());
			try {
				const first = s.hold('first', [s.orin]);
				const request = s[action]();
				await first.taken(request);
				// Its own list has the binding; the list of the read begun for it no longer does.
				s.board.setHcom({ agents: listed ? running(s.orin) : [] });
				const confirming = s.hold('confirming', []);
				first.release();
				await confirming.taken(request);
				s.board.list([]);
				confirming.release();

				const refused = await request;
				expect({ ...refused, ...s.outcome() }).toMatchObject({ ...UNBOUND, ...kept });
			} finally {
				await s.cleanup();
			}
		}, 30_000);
	}

	test(`${action}: a controller unbound at the read begun for the request and bound again after it, its client still gone, is refused`, async () => {
		const s = await heldRequests(overrides());
		try {
			const first = s.hold('first', [s.orin]);
			const request = s[action]();
			await first.taken(request);
			const confirming = s.hold('confirming', []);
			first.release();
			await confirming.taken(request);
			s.board.list([s.orin]);
			confirming.release();

			const refused = await request;
			expect({ ...refused, ...s.outcome() }).toMatchObject({ status: 409, body: { status: 'ended' }, ...kept });
		} finally {
			await s.cleanup();
		}
	}, 30_000);

	for (const read of ['lists them', 'cannot list them either'] as const) {
		test(`${action}: hcom lists the controller again but the bindings cannot be listed after the read begun for the request, which ${read}: refused with that reason`, async () => {
			const s = await heldRequests(overrides());
			try {
				const first = s.hold('first', [s.orin]);
				const request = s[action]();
				await first.taken(request);
				s.board.setHcom({ agents: running(s.orin) });
				const confirming = s.hold('confirming', read === 'lists them' ? [s.orin] : FAILED);
				first.release();
				await confirming.taken(request);
				s.board.setHelper(FAILED);
				confirming.release();

				const refused = await request;
				expect({ ...refused, ...s.outcome() }).toMatchObject({ status: 409, body: { status: 'error', reason: expect.stringContaining('invalid bindings file') }, ...kept });
			} finally {
				await s.cleanup();
			}
		}, 30_000);
	}

	// hcom's list says it runs, and the bindings listed after that read say it is bound: that is
	// all a request needs, so that read's own failed list of them is not a reason to refuse.
	test(`${action}: hcom lists the controller again and the bindings are listed after the read begun for the request, which could not list them: it goes through once`, async () => {
		const s = await heldRequests(overrides());
		try {
			const first = s.hold('first', [s.orin]);
			const request = s[action]();
			await first.taken(request);
			s.board.setHcom({ agents: running(s.orin) });
			const confirming = s.hold('confirming', FAILED);
			first.release();
			await confirming.taken(request);
			s.board.list([s.orin]);
			confirming.release();

			const done = await request;
			expect({ ...done, ...s.outcome() }).toMatchObject(
				action === 'answer'
					? { status: 200, body: { status: 'submitted' }, answers: 1, notifies: 0, question: 'submitted', log: 1 }
					: { status: 200, body: { status: 'delivered' }, answers: 0, notifies: 1, log: 0 }
			);
		} finally {
			await s.cleanup();
		}
	}, 30_000);

	test(`${action}: a controller a read finds closed while the request's own list runs is refused`, async () => {
		const s = await heldRequests(overrides(), (orin) => running(orin));
		try {
			const first = s.hold('first', [s.orin]);
			const request = s[action]();
			await first.taken(request);
			s.board.list([s.orin]);
			s.board.setHcom({ agents: [] });
			expect(named(await s.refresh(), 'orin')).toMatchObject({ status: 'closed' });
			first.release();

			const refused = await request;
			expect({ ...refused, ...s.outcome() }).toMatchObject({ ...REFUSED, ...kept });
		} finally {
			await s.cleanup();
		}
	}, 30_000);

	test(`${action}: a controller a read finds closed while the bindings are listed again is refused`, async () => {
		const s = await heldRequests(overrides());
		try {
			const first = s.hold('first', [s.orin]);
			const request = s[action]();
			await first.taken(request);
			// The read begun for the request lists it as running and bound, so the bindings are listed again.
			s.board.setHcom({ agents: running(s.orin) });
			const confirming = s.hold('confirming', [s.orin]);
			first.release();
			await confirming.taken(request);
			const again = s.hold('again', [s.orin]);
			confirming.release();
			await again.taken(request);
			// That list has the binding; a read that ends before it does finds its client gone.
			s.board.list([s.orin]);
			s.board.setHcom({ agents: [] });
			expect(named(await s.refresh(), 'orin')).toMatchObject({ status: 'closed', running: false });
			again.release();

			const refused = await request;
			expect({ ...refused, ...s.outcome() }).toMatchObject({ ...REFUSED, ...kept });
		} finally {
			await s.cleanup();
		}
	}, 30_000);
}

test('an answer to a controller the last read saw running lists the bindings once and starts no read before the helper is asked', async () => {
	const s = await heldRequests(pending(), (orin) => running(orin));
	try {
		const lists = s.board.helperArgs('list').length;
		// The helper is asked, and refuses: the question is at another version there. The one read is the one after it.
		const own = join(s.board.dir, 'question-only/helper.json');
		writeFileSync(own, readFileSync(own, 'utf8').replace('"revision":1', '"revision":2'));
		expect(await s.answer()).toMatchObject({ status: 409, body: { status: 'question_changed' } });
		expect(s.outcome()).toMatchObject({ answers: 1, question: 'pending', log: 0 });
		expect(s.reads() - s.before).toBe(1);
		expect(s.board.helperArgs('list').length - lists).toBe(2);
	} finally {
		await s.cleanup();
	}
}, 30_000);
