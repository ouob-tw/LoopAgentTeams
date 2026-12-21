// The review tab's data through the board, down to the real helper: no tab before the round has a
// review, the summary the snapshot carries, the whole review the tab reads, the user's own goal
// changes showing in it, a new decision record reaching an open page within five seconds, and the
// review staying readable once the grant ends and once the round is over and unbound.
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { named, startFixture, until, uvPython, type Fixture } from '../harness.ts';
import { writeSession } from '../lat-session.ts';
import { writeDelegated, writeRound } from '../review-fixture.ts';
import type { HelperController } from '../../src/lib/board/types.ts';
import type { Review } from '../../src/lib/board/review.ts';

setDefaultTimeout(60_000);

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
	for (const folder of ['v2/unattended', 'decisions']) rmSync(join(luna.workspace, '.lat', folder), { recursive: true, force: true });
	writeSession(fixture, { sessionId: luna.session_id, workspace: luna.workspace, agent: 'luna' });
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
async function startRound() {
	expect((await grant({ op: 'create', ...FORM })).status).toBe(200);
	writeRound(luna.workspace, luna.session_id);
}

/** Wait until the board has not run its helper for a second: nothing is left to re-read. */
async function quiet() {
	let calls = fixture.helperCalls();
	let since = Date.now();
	await until(() => {
		const now = fixture.helperCalls();
		if (now !== calls) [calls, since] = [now, Date.now()];
		return Date.now() - since >= 1_000;
	}, 15_000, 'the board to be quiet');
}

test('not logged in, or for a controller the board does not list, nothing is read', async () => {
	expect((await fixture.fetch(`/api/review?controller=${luna.session_id}`)).status).toBe(401);
	expect((await fixture.fetch('/api/review?controller=nobody', { cookie })).status).toBe(404);
});

test('a round with no grant and one with a grant but no items have no review: the tab is not shown', async () => {
	expect(await summary()).toEqual({ state: 'none' });
	expect(await readReview()).toEqual({ status: 200, review: null });
	expect((await grant({ op: 'create', ...FORM })).status).toBe(200);
	expect(await summary()).toEqual({ state: 'none' });
	expect(await readReview()).toEqual({ status: 200, review: null });
});

test('the snapshot says there is a review and the tab reads its 代決 and questions', async () => {
	await startRound();
	const found = await readReview();
	expect(found.status).toBe(200);
	const review = found.review!;
	expect(await summary()).toMatchObject({ state: 'ok', count: review.delegated.length, askedOpen: 0 });
	// The delegated items in full, for the tab's 代決 rows (#664), in the review's order.
	expect(review.delegated.map((card) => card.id)).toEqual(['LAT-AN', 'LAT-AU', 'LAT-PC']);
	expect(review.delegated[1]).toMatchObject({ kind: 'assumed', decision: '照 30 天做', revertTo: '改成 7 天或 90 天', state: 'open', answer: null });
	expect(review.asked).toEqual([]);
	expect(review.goals).toHaveLength(1);
	expect(review.goals[0]).toMatchObject({ version: 1, goal: FORM.goal, done: FORM.done, sourceLabel: '你在看板開啟', endedAt: null });
});

test('a round that only asked a question during the grant has a review, counted until the question is answered (#664)', async () => {
	expect((await grant({ op: 'create', ...FORM })).status).toBe(200);
	expect(await summary()).toEqual({ state: 'none' });
	const record = (status: string, tail = '') =>
		writeFileSync(join(luna.workspace, '.lat/decisions/Q-ONLY.md'), [`# Q-ONLY 匯出要不要分頁？`, '', `- status: ${status}`, '- advisor: needs-human', `- session: ${luna.session_id}`, '- grant: r1 v1', '- version: r1', '- question: 匯出要不要分頁', ''].join('\n') + tail);
	mkdirSync(join(luna.workspace, '.lat/decisions'), { recursive: true });
	record('pending');
	const asked = await summary();
	expect(asked).toMatchObject({ state: 'ok', count: 0, askedOpen: 1 });
	expect((await readReview()).review!.asked).toEqual([{ id: 'Q-ONLY', title: '匯出要不要分頁？', state: 'open', answer: null, answeredAt: null }]);
	record('approved', '\n## 答覆（r1，面板，2026-11-16T10:00:00+08:00）\n\n- 答覆：B. 不分頁\n');
	const answered = await summary();
	expect(answered).toMatchObject({ state: 'ok', askedOpen: 0 });
	// Its content changed, so the tab reads the review again.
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

// The first record of a round also creates the decisions folder (#976).
test.each([['a decision', 3], ['the first decision', 0]])('%s the controller records reaches an open page within five seconds', async (_, before) => {
	if (before) await startRound();
	else expect((await grant({ op: 'create', ...FORM })).status).toBe(200);
	const page = fixture.watch(cookie);
	await until(() => page.latest(), 5_000, 'the first snapshot');
	const count = () => {
		const view = named(page.latest(), 'luna')?.unattended;
		if (!view || !('review' in view)) return null;
		return view.review?.state === 'ok' ? view.review.count : view.review?.state === 'none' ? 0 : null;
	};
	await until(() => count() === before, 5_000, 'the review in the snapshot');
	// A read still under way or queued would pick the record up by luck: only a quiet board shows
	// that the new file itself is noticed (#976).
	await quiet();
	const wrote = Date.now();
	writeDelegated(luna.workspace, luna.session_id, 'LAT-PR', 'prototype-decided', 1);
	await until(() => count() === before + 1, 5_000, 'the new decision');
	expect(Date.now() - wrote).toBeLessThan(5_000);
});

test('turning the grant off leaves the review, and the old assumptions and confirmations still open for overturning', async () => {
	await startRound();
	expect((await grant({ op: 'close' })).status).toBe(200);
	expect(await summary()).toMatchObject({ state: 'ok' });
	const review = (await readReview()).review!;
	expect(review.goals[0]).toMatchObject({ endLabel: '使用者關掉' });
	expect(review.delegated.map((card) => card.state)).toEqual(['open', 'open', 'open']);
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
		expect(await summary()).toMatchObject({ state: 'ok', count: 3 });
		expect((await readReview()).review!.delegated).toHaveLength(3);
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
		expect(await summary()).toMatchObject({ state: 'ok', count: 3 });
	} finally {
		rmSync(join(fixture.dir, 'hcom.json'), { force: true });
	}
});
