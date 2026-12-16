// The review tab's data through the board, down to the real helper and lat-unattended: no tab
// before the round has a review, the summary the snapshot carries (the parked count, the
// cross-check, when the file was written), the whole review the tab reads, the user's own
// goal changes and the cross-check showing in it, the files the evidence names read for the
// evidence window (and nothing else: not a file the review does not cite, a path out of the
// folder, a link out of it, a binary file, an over-long file, or a logged-out request), a review file written by the controller
// reaching an open page within five seconds, and the review staying readable once the grant ends and
// once the round is over and unbound.
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { named, startFixture, until, uvPython, type Fixture } from '../harness.ts';
import { writeRound } from '../review-fixture.ts';
import type { HelperController } from '../../src/lib/board/types.ts';
import type { Review } from '../../src/lib/board/review.ts';

setDefaultTimeout(60_000);

const TOOL = join(import.meta.dirname, '../../../skills/local/lat-legacy/scripts/lat-unattended.py');
const json = { 'content-type': 'application/json' };
const FORM = { goal: '#577 按鈕字改「儲存」', done: ['#577 合併進開發分支', '測試全過'], scope: { ticket_confirmation: true, assume_defaults: true, prototype_decide: true }, maxHours: 12 };

let fixture: Fixture;
let cookie: string;
let config: string;
let luna: HelperController;

beforeAll(async () => {
	config = mkdtempSync(join(tmpdir(), 'lat-board-review-'));
	fixture = await startFixture({ env: { XDG_CONFIG_HOME: config } });
	luna = fixture.bound('alpha', 'luna');
	spawnSync('git', ['init', '-q', '-b', 'dev', luna.workspace]);
	fixture.setHelper({ output: { controllers: [luna] }, realUnattended: uvPython() });
	cookie = await fixture.login();
});
afterAll(async () => {
	await fixture?.cleanup();
	if (config) rmSync(config, { recursive: true, force: true });
});
beforeEach(async () => {
	rmSync(join(config, 'lat'), { recursive: true, force: true });
	for (const folder of ['unattended', 'decisions', 'ledgers', 'preauth-records']) rmSync(join(luna.workspace, '.lat', folder), { recursive: true, force: true });
	mkdirSync(join(luna.workspace, '.lat/sessions'), { recursive: true });
	// The client decides which model family may cross-check the review.
	writeFileSync(join(luna.workspace, `.lat/sessions/${luna.session_id}.json`), JSON.stringify({ status: 'active', client: 'claude', history: [] }));
	await fixture.refresh(cookie);
});

const grant = (body: object) => fixture.fetch('/api/unattended', { method: 'POST', cookie, headers: json, body: JSON.stringify({ controllerId: luna.session_id, ...body }) });
const readReview = async (): Promise<{ status: number; review: Review | null }> => {
	const response = await fixture.fetch(`/api/review?controller=${luna.session_id}`, { cookie });
	return { status: response.status, review: (await response.json()).review ?? null };
};
const summary = async () => {
	const view = named(await fixture.refresh(cookie), 'luna')!.unattended;
	return 'review' in view ? view.review : undefined;
};
/** The controller's own tool, as it runs at a turn end. */
function tool(...args: string[]) {
	const run = spawnSync(uvPython(), [TOOL, ...args, `--workspace=${luna.workspace}`, `--session-id=${luna.session_id}`, '--json'], { encoding: 'utf8', env: fixture.serverEnv() });
	expect(run.status).toBe(0);
	return JSON.parse(run.stdout);
}
async function startRound() {
	expect((await grant({ op: 'create', ...FORM })).status).toBe(200);
	return writeRound(luna.workspace, luna.session_id);
}

test('not logged in, or for a controller the board does not list, nothing is read', async () => {
	expect((await fixture.fetch(`/api/review?controller=${luna.session_id}`)).status).toBe(401);
	expect((await fixture.fetch('/api/review?controller=nobody', { cookie })).status).toBe(404);
});

test('a round with no grant and one with a grant but no items have no review: the tab is not shown', async () => {
	expect(await summary()).toBeUndefined();
	expect(await readReview()).toEqual({ status: 200, review: null });
	expect((await grant({ op: 'create', ...FORM })).status).toBe(200);
	expect(await summary()).toEqual({ state: 'none' });
	expect(await readReview()).toEqual({ status: 200, review: null });
});

test('the snapshot counts the parked items and the tab reads its items, 代決 and questions', async () => {
	const files = await startRound();
	const found = await readReview();
	expect(found.status).toBe(200);
	const review = found.review!;
	// Parked: two records and one ledger row; the tab's number is the open ones.
	expect(await summary()).toMatchObject({ state: 'ok', count: review.items.length, parked: 3 });
	expect(review.items.filter((item) => item.kind === 'parked' || item.kind === 'parked-row').map((item) => item.id).sort()).toEqual([...files.parked].sort());
	// The delegated items in full, for the tab's 代決 rows (#664), in the review's order; no auto action.
	expect(review.delegated.map((card) => card.id)).toEqual(['LAT-AN', 'LAT-AU', 'LAT-PC']);
	expect(review.delegated[1]).toMatchObject({ kind: 'assumed', decision: '照 30 天做', revertTo: '改成 7 天或 90 天', state: 'open', answer: null });
	expect(review.asked).toEqual([]);
	expect(review.goals).toHaveLength(1);
	expect(review.goals[0]).toMatchObject({ version: 1, goal: FORM.goal, done: FORM.done, sourceLabel: '你在看板開啟', endedAt: null });
	const parked = review.items.find((item) => item.id === 'LAT-P1')!;
	expect(parked).toMatchObject({ kind: 'parked', title: '要不要加匯出功能', state: 'open', section: 'parked' });
	expect(parked.why).toContain('一定擱置');
	expect(review.items.some((item) => item.id.startsWith('auto-'))).toBe(false);
	expect(review).not.toHaveProperty('verified');
});

test('a round that only asked a question during the grant has a review, counted until the question is answered (#664)', async () => {
	expect((await grant({ op: 'create', ...FORM })).status).toBe(200);
	expect(await summary()).toEqual({ state: 'none' });
	const record = (status: string, tail = '') =>
		writeFileSync(join(luna.workspace, '.lat/decisions/Q-ONLY.md'), [`# Q-ONLY 匯出要不要分頁？`, '', `- status: ${status}`, '- advisor: needs-human', `- session: ${luna.session_id}`, '- grant: r1 v1', '- version: r1', '- question: 匯出要不要分頁', ''].join('\n') + tail);
	mkdirSync(join(luna.workspace, '.lat/decisions'), { recursive: true });
	record('pending');
	const asked = await summary();
	expect(asked).toMatchObject({ state: 'ok', count: 0, parked: 0, askedOpen: 1 });
	expect((await readReview()).review!.asked).toEqual([{ id: 'Q-ONLY', title: '匯出要不要分頁？', state: 'open', answer: null, answeredAt: null }]);
	record('approved', '\n## 答覆（r1，面板，2026-11-16T10:00:00+08:00）\n\n- 答覆：B. 不分頁\n');
	const answered = await summary();
	expect(answered).toMatchObject({ state: 'ok', askedOpen: 0 });
	// The review file lists the answer, so the tab reads the review again.
	expect(answered?.state === 'ok' && asked?.state === 'ok' && answered.stamp !== asked.stamp).toBe(true);
	expect((await readReview()).review!.asked[0]).toMatchObject({ state: 'answered', answer: 'B. 不分頁' });
});

test('the user\'s goal change adds a version', async () => {
	await startRound();
	const edited = await grant({ op: 'update', ...FORM, goal: '#577、#578 都做完' });
	expect(edited.status).toBe(200);
	const review = (await readReview()).review!;
	expect(review.goals.map((goal) => [goal.version, goal.sourceLabel, goal.goal])).toEqual([[1, '你在看板開啟', FORM.goal], [2, '你修改', '#577、#578 都做完']]);
	expect(review.goals[0].endedAt).not.toBeNull();
});

test('a review the controller rewrites reaches an open page within five seconds, with the parked count', async () => {
	await startRound();
	const page = fixture.watch(cookie);
	await until(() => page.latest(), 5_000, 'the first snapshot');
	const parkedNow = () => {
		const view = named(page.latest(), 'luna')?.unattended;
		return view && 'review' in view && view.review?.state === 'ok' ? view.review.parked : null;
	};
	await until(() => parkedNow() === 3, 5_000, 'the review in the snapshot');
	writeRound(luna.workspace, luna.session_id, { parkedRecords: 3 });
	const wrote = Date.now();
	tool('review', 'update');
	await until(() => parkedNow() === 4, 5_000, 'the new parked item');
	expect(Date.now() - wrote).toBeLessThan(5_000);
});

test('turning the grant off leaves the review, and the old assumptions and confirmations still open for overturning', async () => {
	await startRound();
	expect((await grant({ op: 'close' })).status).toBe(200);
	expect(await summary()).toMatchObject({ state: 'ok' });
	const review = (await readReview()).review!;
	expect(review.grant).toContain('已結束');
	expect(review.items.filter((item) => item.kind === 'assumed' || item.kind === 'proxy-confirmed').map((item) => item.state)).toEqual(['open', 'open', 'open']);
});

test('a round that ended and was unbound keeps its review tab while its last report is in the inbox (#638)', async () => {
	await startRound();
	expect((await grant({ op: 'close' })).status).toBe(200);
	try {
		// Deactivated: no longer bound, its final report a bare DONE as an automation task's controller ends.
		fixture.setHelper({ output: { controllers: [] }, realUnattended: uvPython() });
		fixture.report(luna.session_id, { tag: '', summary: '', message: '這一輪做完了。\n\nDONE', hcom_name: 'luna', workspace: luna.workspace, final: true });
		// Unbound, it has no Herdr place any more, and no grant can start for it: only the review is carried.
		expect(named(await fixture.refresh(cookie), 'luna')).toMatchObject({ herdr: null, phase: '這一輪做完了。', unattended: { state: 'unknown' } });
		expect(await summary()).toMatchObject({ state: 'ok', parked: 3 });
		expect((await readReview()).review!.items.filter((item) => item.kind === 'parked' && item.state === 'open')).toHaveLength(2);
	} finally {
		fixture.setHelper({ output: { controllers: [luna] }, realUnattended: uvPython() });
	}
});

test('a bound round whose client is gone keeps its review tab too (#638)', async () => {
	await startRound();
	try {
		fixture.setHcom({ agents: [] });
		await fixture.refresh(cookie);
		expect(named(await fixture.refresh(cookie), 'luna')).toMatchObject({ status: 'closed', unattended: { state: 'unknown' } });
		expect(await summary()).toMatchObject({ state: 'ok', parked: 3 });
	} finally {
		rmSync(join(fixture.dir, 'hcom.json'), { force: true });
	}
});

const fileOf = (path: string, withCookie = true) => fixture.fetch(`/api/review/file?controller=${luna.session_id}&path=${encodeURIComponent(path)}`, withCookie ? { cookie } : {});
const decision = (id: string) => `.lat/decisions/${id}.md`;

test('a file the review cites as evidence is read for the evidence window', async () => {
	await startRound();
	const response = await fileOf(decision('LAT-P1'));
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body.truncated).toBe(false);
	expect(body.text).toContain('# LAT-P1 要不要加匯出功能');
	expect(body.text).toContain('parked-reason');
	// A row of the ledger and a record's line cite their files the same way.
	expect((await fileOf(`.lat/ledgers/${luna.session_id}-r1.json`)).status).toBe(200);
});

test('nothing the review does not cite is read: logged out, another path, ../, an absolute path, no path', async () => {
	await startRound();
	expect((await fileOf(decision('LAT-P1'), false)).status).toBe(401);
	// The file exists in the folder, but no evidence names it.
	expect((await fileOf(`.lat/sessions/${luna.session_id}.json`)).status).toBe(404);
	expect((await fileOf(`.lat/decisions/../sessions/${luna.session_id}.json`)).status).toBe(404);
	expect((await fileOf('../../../../etc/passwd')).status).toBe(404);
	expect((await fileOf('/etc/passwd')).status).toBe(404);
	expect((await fileOf('')).status).toBe(404);
	const refused = await fileOf('/etc/passwd');
	expect(JSON.stringify(await refused.json())).not.toContain('/etc');
});

test('a cited file that is a link out of the folder, a binary or longer than 200KB is refused or cut, with a short reason', async () => {
	await startRound();
	const outside = mkdtempSync(join(tmpdir(), 'lat-board-review-outside-'));
	try {
		// A record turned into a link to a copy outside the folder: the review still reads it.
		const target = join(outside, 'LAT-AU.md');
		const record = join(luna.workspace, decision('LAT-AU'));
		copyFileSync(record, target);
		rmSync(record);
		symlinkSync(target, record);
		const escaped = await fileOf(decision('LAT-AU'));
		expect(escaped.status).toBe(403);
		expect(JSON.stringify(await escaped.json())).not.toContain(outside);
		// The same link to a file inside the folder is fine.
		rmSync(record);
		symlinkSync(join(luna.workspace, decision('LAT-AN')), record);
		expect((await fileOf(decision('LAT-AU'))).status).toBe(200);
		rmSync(record);
		copyFileSync(target, record);

		appendFileSync(join(luna.workspace, decision('LAT-AN')), '\n\0\0binary\n');
		const binary = await fileOf(decision('LAT-AN'));
		expect(binary.status).toBe(415);
		expect((await binary.json()).reason).toBe('這不是文字檔');

		appendFileSync(join(luna.workspace, decision('LAT-PC')), `\n${'長'.repeat(100_000)}\n`);
		const long = await fileOf(decision('LAT-PC'));
		expect(long.status).toBe(200);
		const body = await long.json();
		expect(body.truncated).toBe(true);
		expect(Buffer.byteLength(body.text)).toBeLessThanOrEqual(200 * 1024);
		expect(body.text).not.toContain('\uFFFD');
	} finally {
		rmSync(outside, { recursive: true, force: true });
	}
});

test('a line of a record that starts with a path cannot make the board serve that file', async () => {
	await startRound();
	writeFileSync(join(luna.workspace, '.env.json'), '{"token":"secret"}');
	appendFileSync(join(luna.workspace, decision('LAT-PC')), '- .env.json 滿足\n- .lat/sessions/x.json 也是\n');
	const review = (await readReview()).review!;
	expect(review.items.find((item) => item.id === 'LAT-PC')!.evidence.some((entry) => entry.startsWith('.env.json'))).toBe(true);
	expect((await fileOf('.env.json')).status).toBe(404);
	expect((await fileOf('.lat/sessions/x.json')).status).toBe(404);
});
