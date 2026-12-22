// Conversations automation runs recorded, read off Herdr (#857): a run older than the latest the
// pages get is still served by its task and run ID; the session of a task agent, fix round or
// checker any run recorded is found and its history read with the client its record gives, while
// Herdr and the 已關閉 section know nothing of it; a session no run recorded stays a 404 on every
// conversation API, and all of them need a logged-in device.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startFixture, type Fixture } from '../harness.ts';
import type { AutomationRun, AutomationSnapshot, AutomationTask } from '../../src/lib/board/automation.ts';
import type { RecordedSession } from '../../src/lib/board/run-sessions.ts';
import type { TranscriptUpdate } from '../../src/lib/board/transcript.ts';

let fixture: Fixture;
let cookie: string;
let task: AutomationTask;
const now = Date.now();
const review = { status: 'fail', client: 'claude', model: 'claude-opus-5-6', effort: 'medium', startedAt: now - 5_000 } as const;

const send = (path: string, method: string, body?: unknown) =>
	fixture.fetch(path, { method, cookie, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

beforeAll(async () => {
	fixture = await startFixture({ clock: now });
	cookie = await fixture.login();
	const work = join(fixture.dir, 'work');
	mkdirSync(work, { recursive: true });
	writeFileSync(join(work, 'brief.md'), '# 整理信件\n');
	const created = await send('/api/automation', 'POST', {
		name: '每日整理客服信件',
		schedule: { type: 'monthly', fromDay: 28, toDay: 28 },
		time: '09:00',
		limitMinutes: 30,
		kind: 'agent',
		agent: { client: 'codex', model: 'gpt-6.1-sol', effort: 'medium', folder: work, brief: 'brief.md' },
		review: { enabled: true, checklist: ['信都分類了'] }
	});
	expect(created.status).toBe(201);
	task = await created.json();
	// The oldest run, with a fix round under its own session and both checks, then 25 newer ones.
	const runs: AutomationRun[] = [
		{
			id: 'r-old',
			taskId: task.id,
			trigger: 'auto',
			period: '2026-10',
			startedAt: now - 40 * 86_400_000,
			endedAt: now - 40 * 86_400_000 + 60_000,
			status: 'success',
			agentName: 'auto-old',
			sessionId: 's-old',
			fix: { status: 'replied', startedAt: now - 1, limitMinutes: 30, sessionId: 's-old-fix', agentName: 'auto-old-fix' },
			firstReview: { ...review, sessionId: 's-old-chk1' },
			review: { ...review, sessionId: 's-old-chk2' }
		},
		...Array.from({ length: 25 }, (_, index): AutomationRun => ({ id: `r-${index}`, taskId: task.id, trigger: 'auto', period: `2026-11-${index}`, startedAt: now - (25 - index) * 3_600_000, endedAt: now - (25 - index) * 3_600_000 + 1, status: 'success', agentName: `auto-${index}`, sessionId: `s-${index}` }))
	];
	await fixture.stop();
	for (const run of runs) appendFileSync(join(fixture.dir, 'board-state/automation/runs', `${task.id}.jsonl`), JSON.stringify(run) + '\n');
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
	for (const session of ['s-old', 's-old-fix', 's-old-chk1', 's-old-chk2']) writeFileSync(join(fixture.dir, 'transcripts', `${session}.jsonl`), JSON.stringify({ kind: 'assistant', time: null, text: `這是 ${session} 的回覆` }) + '\n');
	writeFileSync(join(fixture.dir, 'transcripts', 's-unrecorded.jsonl'), JSON.stringify({ kind: 'assistant', time: null, text: '不該被讀到' }) + '\n');
	await fixture.start();
	cookie = await fixture.login();
}, 60_000);
afterAll(() => fixture?.cleanup());

test('a run older than the latest the pages get is still served by task and run ID; an unknown one is a 404', async () => {
	const snapshot: AutomationSnapshot = await (await fixture.fetch('/api/automation', { cookie })).json();
	expect(snapshot.tasks.find((view) => view.task.id === task.id)!.runs.some((run) => run.id === 'r-old')).toBe(false);
	const response = await fixture.fetch(`/api/automation/${task.id}/runs/r-old`, { cookie });
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ id: 'r-old', sessionId: 's-old', review: { sessionId: 's-old-chk2' } });
	expect((await fixture.fetch(`/api/automation/${task.id}/runs/nope`, { cookie })).status).toBe(404);
	expect((await fixture.fetch(`/api/automation/0000000000/runs/r-old`, { cookie })).status).toBe(404);
});

test('each conversation an old run recorded is found and read with the client its record gives, off Herdr', async () => {
	const found = async (session: string): Promise<RecordedSession> => {
		const response = await fixture.fetch(`/api/agents/recorded?session=${session}`, { cookie });
		expect(response.status).toBe(200);
		return response.json();
	};
	expect(await found('s-old')).toEqual({ sessionId: 's-old', client: 'codex', role: 'task', agentName: 'auto-old', taskId: task.id, taskName: '每日整理客服信件', runId: 'r-old', startedAt: now - 40 * 86_400_000, folder: join(fixture.dir, 'work') });
	expect(await found('s-old-fix')).toMatchObject({ client: 'codex', role: 'fix' });
	expect(await found('s-old-chk1')).toMatchObject({ client: 'claude', role: 'first-review' });
	expect(await found('s-old-chk2')).toMatchObject({ client: 'claude', role: 'review' });
	for (const session of ['s-old', 's-old-fix', 's-old-chk1', 's-old-chk2']) {
		const response = await fixture.fetch(`/api/agents/transcript?session=${session}`, { cookie });
		expect(response.status).toBe(200);
		const update: TranscriptUpdate = await response.json();
		expect(update.ok && update.page.items.map((item) => (item.kind === 'tool' ? '' : item.text))).toEqual([`這是 ${session} 的回覆`]);
		expect((await fixture.fetch(`/api/agents/transcript/mine?session=${session}`, { cookie })).status).toBe(200);
		const events = await fixture.fetch(`/api/agents/transcript/events?session=${session}`, { cookie });
		expect(events.status).toBe(200);
		await events.body?.cancel();
	}
});

test('a session no run recorded stays a 404 on every conversation API, even when a record for it exists', async () => {
	for (const session of ['s-unrecorded', 's-old-x', '../s-old']) {
		const query = `session=${encodeURIComponent(session)}`;
		for (const path of ['/api/agents/recorded', '/api/agents/transcript', '/api/agents/transcript/mine', '/api/agents/transcript/events']) {
			expect([path, session, (await fixture.fetch(`${path}?${query}`, { cookie })).status]).toEqual([path, session, 404]);
		}
	}
	expect((await fixture.fetch('/api/agents/recorded', { cookie })).status).toBe(400);
});

test('none of it is served to a device that is not logged in', async () => {
	for (const path of [`/api/automation/${task.id}/runs/r-old`, '/api/agents/recorded?session=s-old', '/api/agents/transcript?session=s-old']) {
		expect([path, (await fixture.fetch(path)).status]).toEqual([path, 401]);
	}
});
