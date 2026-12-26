// What the LINE agent sent a controller is marked in its conversation and in 「我說過的話」, the
// user's own words are not (ouob-tw/LoopAgentTeams-work#1091).
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MyMessagesUpdate } from '../../src/lib/board/my-messages.ts';
import type { TranscriptPage, TranscriptUpdate } from '../../src/lib/board/transcript.ts';
import { linePass, NODE, sleep, startFixture, until, type Fixture } from '../harness.ts';

const injectDir = mkdtempSync(join(tmpdir(), 'lat-board-relayed-inject-'));
let fixture: Fixture;
let cookie: string;
let line: Awaited<ReturnType<typeof linePass>>;

beforeAll(async () => {
	fixture = await startFixture({ env: { LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-inject.mjs'), injectDir]) } });
	cookie = await fixture.login();
	line = await linePass(fixture, cookie);
	mkdirSync(join(fixture.dir, 'transcripts'), { recursive: true });
});
afterAll(async () => {
	await fixture.cleanup();
	rmSync(injectDir, { recursive: true, force: true });
});

const iso = (ms: number) => new Date(ms).toISOString();
const row = (kind: 'user' | 'assistant', text: string, ms: number) => JSON.stringify({ kind, time: iso(ms), text }) + '\n';
const recordPath = (session: string, on = fixture) => join(on.dir, 'transcripts', `${session}.jsonl`);
/** Lines the board logged before. */
const logged = (...lines: object[]) => {
	mkdirSync(join(fixture.dir, 'board-state'), { recursive: true });
	appendFileSync(join(fixture.dir, 'board-state/sent-log.jsonl'), lines.map((entry) => JSON.stringify(entry) + '\n').join(''));
};
async function running(name: string, on = fixture, as = cookie) {
	const bound = on.bound('alpha', name);
	on.list([...on.listed(), bound]);
	on.setHcom({ agents: [{ name, session_id: bound.session_id, tool: 'claude', status: 'listening', directory: bound.workspace }] });
	await on.refresh(as);
	return bound;
}
async function page(session: string, before?: number, on = fixture, as = cookie): Promise<TranscriptPage> {
	const response = await on.fetch(`/api/transcript?controller=${session}${before === undefined ? '' : `&before=${before}`}`, { cookie: as });
	const update: TranscriptUpdate = await response.json();
	if (!update.ok) throw new Error(update.reason);
	return update.page;
}
const marked = (found: TranscriptPage) => found.items.flatMap((item) => (item.kind === 'user' && item.via === 'line' ? [item.seq] : []));
async function mine(session: string, on = fixture, as = cookie): Promise<number[]> {
	for (;;) {
		const update: MyMessagesUpdate = await (await on.fetch(`/api/transcript/mine?controller=${session}`, { cookie: as })).json();
		if (!update.ok) throw new Error(update.reason);
		if (update.complete) return update.messages.flatMap((message) => (message.via === 'line' ? [message.seq] : []));
		await sleep(50);
	}
}
/** An open conversation page: what it is sent. */
async function feed(session: string, on = fixture, as = cookie) {
	const abort = new AbortController();
	const updates: TranscriptPage[] = [];
	const response = await on.fetch(`/api/transcript/events?controller=${session}`, { cookie: as, signal: abort.signal });
	void (async () => {
		let buffer = '';
		const decoder = new TextDecoder();
		for await (const chunk of response.body!) {
			buffer += decoder.decode(chunk as Uint8Array, { stream: true });
			const blocks = buffer.split('\n\n');
			buffer = blocks.pop()!;
			for (const block of blocks) if (block.startsWith('event: transcript')) updates.push(JSON.parse(block.split('\ndata: ')[1]).page);
		}
	})().catch(() => undefined);
	return { updates, abort };
}

test('a message the LINE agent sends is marked in every update, also while it is still being typed; the user’s same words are not', async () => {
	const luna = await running('luna');
	writeFileSync(recordPath(luna.session_id), row('assistant', '好了', Date.now() - 60_000));
	const { updates, abort } = await feed(luna.session_id);
	try {
		// The client records the text at once; the input command returns seconds later, and only then is it logged.
		writeFileSync(join(injectDir, 'inject.json'), JSON.stringify({ luna: { sleepMs: 4_000 } }));
		let over = false;
		const sending = line.post('/api/messages', { controllerId: luna.session_id, text: '繼續', requestId: 'relayed-1' }).finally(() => (over = true));
		await until(() => existsSync(join(injectDir, 'inject-calls.jsonl')), 10_000, 'the typing');
		appendFileSync(recordPath(luna.session_id), row('user', '繼續', Date.now()));
		await until(() => updates.at(-1)?.items.length === 2, 10_000, 'the message in the feed');
		expect(over).toBe(false);
		expect(marked(updates.at(-1)!)).toEqual([1]);
		expect((await sending).body.ok).toBe(true);

		appendFileSync(recordPath(luna.session_id), row('user', '繼續', Date.now() + 1));
		await until(() => updates.at(-1)?.items.length === 3, 10_000, 'the user’s own');
		for (const update of updates.filter((one) => one.items.length > 1)) expect(marked(update)).toEqual([1]);
		expect(marked(await page(luna.session_id))).toEqual([1]);
		expect(await mine(luna.session_id)).toEqual([1]);
	} finally {
		abort.abort();
	}
}, 40_000);

test('what was logged before is marked: a message, a wake’s text and a launch’s first message; failed, Morari’s and unmatched ones are not', async () => {
	const nova = await running('nova');
	const t = Date.now() - 3 * 3_600_000;
	const min = 60_000;
	const base = { controllerId: nova.session_id, hcomName: 'nova', via: 'line' };
	logged(
		{ id: 'old-l', kind: 'launch', time: iso(t), client: 'claude', folder: '/x', scope: '/x', text: '做 A', gitInit: false, herdrWorkspace: null, herdrWorkspaceLabel: null, workspaceCreated: false, hcomName: 'nova', earlierSessions: [], outcome: 'started', error: null, via: 'line' },
		{ ...base, id: 'old-m', kind: 'message', time: iso(t + 10 * min), text: '進度？', ok: true, error: null },
		{ ...base, id: 'old-f', kind: 'message', time: iso(t + 20 * min), text: '沒送到', ok: false, error: '逾時' },
		{ ...base, id: 'old-p', kind: 'message', time: iso(t + 30 * min), text: '助理說', ok: true, error: null, via: 'morari' },
		{ ...base, id: 'old-w', kind: 'wake', time: iso(t + 40 * min), text: '醒來', route: 'inject', herdrWorkspace: null, herdrWorkspaceLabel: null, workspaceCreated: false, resumedName: null, pane: null, extraArgs: [], outcome: 'sent', error: null }
	);
	writeFileSync(
		recordPath(nova.session_id),
		[
			row('user', '/lat 做 A', t + 5_000),
			row('user', '進度？', t + 10 * min - 2_000),
			row('user', '沒送到', t + 20 * min),
			row('user', '助理說', t + 30 * min),
			row('user', '醒來', t + 40 * min + 3_000),
			row('user', '進度？', t + 50 * min)
		].join('')
	);
	// No binding of the launch is logged yet: its agent's name tells whose it is.
	expect(marked(await page(nova.session_id))).toEqual([0, 1, 4]);
	expect(await mine(nova.session_id)).toEqual([4, 1, 0]);
	logged({ kind: 'launch-bound', launchId: 'old-l', controllerId: 'another-session', time: iso(t + min) });
	expect(marked(await page(nova.session_id))).toEqual([1, 4]);
});

test('pages agree where the same words are said again: a send from before the page is looked up, not guessed', async () => {
	const orin = await running('orin');
	const t = Date.now() - 5 * 3_600_000;
	logged({ id: 'edge', kind: 'message', time: iso(t), controllerId: orin.session_id, hcomName: 'orin', text: '繼續', ok: true, error: null, via: 'line' });
	// 0: the LINE agent's; 60: the user's own ten minutes later, on the latest page, which lacks 0.
	const rows = Array.from({ length: 80 }, (_, index) => row(index === 0 || index === 60 ? 'user' : 'assistant', index === 0 || index === 60 ? '繼續' : `回覆 ${index}`, t + index * 10_000));
	writeFileSync(recordPath(orin.session_id), rows.join(''));
	const latest = await page(orin.session_id);
	expect(latest.items[0].seq).toBe(30);
	expect(marked(latest)).toEqual([]);
	// 「我說過的話」 read as far as the latest page only: 60 is held, 0 is not yet.
	const partial: MyMessagesUpdate = await (await fixture.fetch(`/api/transcript/mine?controller=${orin.session_id}&newest=1`, { cookie })).json();
	expect(partial).toMatchObject({ ok: true, complete: false, messages: [{ seq: 60 }] });
	expect(partial.ok && partial.messages[0].via).toBeUndefined();
	expect(marked(await page(orin.session_id, latest.before!))).toEqual([0]);
	expect(await mine(orin.session_id)).toEqual([0]);
	// A send within the part read is marked at once.
	const pia = await running('pia');
	logged({ id: 'near-pia', kind: 'message', time: iso(t + 700_000), typedAt: iso(t + 700_000), controllerId: pia.session_id, hcomName: 'pia', text: '收尾', ok: true, error: null, via: 'line' });
	writeFileSync(recordPath(pia.session_id), Array.from({ length: 80 }, (_, index) => row(index === 70 ? 'user' : 'assistant', index === 70 ? '收尾' : `回覆 ${index}`, t + index * 10_000)).join(''));
	const near: MyMessagesUpdate = await (await fixture.fetch(`/api/transcript/mine?controller=${pia.session_id}&newest=1`, { cookie })).json();
	expect(near).toMatchObject({ ok: true, complete: false, messages: [{ seq: 70, via: 'line' }] });
});

for (const preview of [true, false]) {
	test(`what the other board typed in is marked on the ${preview ? 'preview' : 'live'} board, from its log as it stands, which is only read`, async () => {
		const peerDir = mkdtempSync(join(tmpdir(), 'lat-board-relayed-peer-'));
		const peerLog = join(peerDir, 'sent-log.jsonl');
		const board = await startFixture({ env: { LAT_BOARD_PEER_STATE_DIR: peerDir, ...(preview && { LAT_BOARD_PREVIEW: '1' }) } });
		let open: Awaited<ReturnType<typeof feed>> | undefined;
		try {
			const as = await board.login();
			mkdirSync(join(board.dir, 'transcripts'), { recursive: true });
			const { session_id: session } = await running('vera', board, as);
			const t = Date.now() - 3 * 3_600_000;
			const min = 60_000;
			const base = { controllerId: session, hcomName: 'vera', ok: true, error: null };
			const text = (...lines: object[]) => lines.map((entry) => JSON.stringify(entry) + '\n').join('');
			// Logged by both: it counts once, so the same words said again are the user's.
			const both = { ...base, id: 'both', kind: 'message', time: iso(t + 10 * min), text: '進度？', via: 'line' };
			mkdirSync(join(board.dir, 'board-state'), { recursive: true });
			appendFileSync(join(board.dir, 'board-state/sent-log.jsonl'), text(both, { ...base, id: 'own', kind: 'message', time: iso(t + 20 * min), typedAt: iso(t + 20 * min), text: '繼續' }));
			const peerText = text(
				// Past what a board keeps of its own log.
				{ ...base, id: 'ancient', kind: 'message', time: iso(t - 40 * 24 * 60 * min), text: '很久以前', via: 'line' },
				{ id: 'peer-l', kind: 'launch', time: iso(t), client: 'claude', folder: '/x', scope: '/x', text: '做 A', gitInit: false, herdrWorkspace: null, herdrWorkspaceLabel: null, workspaceCreated: false, hcomName: 'other', earlierSessions: [], outcome: 'started', error: null, via: 'line' },
				{ kind: 'launch-bound', launchId: 'peer-l', controllerId: session, time: iso(t + min) },
				both,
				{ ...base, id: 'peer-m', kind: 'message', time: iso(t + 21 * min), typedAt: iso(t + 21 * min), text: '繼續', via: 'line' },
				{ id: 'peer-w', controllerId: session, hcomName: 'vera', error: null, kind: 'wake', time: iso(t + 40 * min), text: '醒來', route: 'inject', herdrWorkspace: null, herdrWorkspaceLabel: null, workspaceCreated: false, resumedName: null, pane: null, extraArgs: [], outcome: 'sent', via: 'line' }
			);
			writeFileSync(
				recordPath(session, board),
				[
					row('user', '/lat 做 A', t + 5_000),
					row('user', '進度？', t + 10 * min),
					row('user', '進度？', t + 12 * min),
					// Recorded together once the client's turn ended: the first is this board's user's.
					row('user', '繼續', t + 25 * min),
					row('user', '繼續', t + 25 * min),
					row('user', '醒來', t + 40 * min + 3_000),
					row('user', '順便改', t + 50 * min)
				].join('')
			);
			// Missing, then not readable: this board's own log alone.
			expect(marked(await page(session, undefined, board, as))).toEqual([1]);
			mkdirSync(peerLog);
			expect(marked(await page(session, undefined, board, as))).toEqual([1]);
			rmSync(peerLog, { recursive: true });
			writeFileSync(peerLog, peerText);
			expect(marked(await page(session, undefined, board, as))).toEqual([0, 1, 4, 5]);
			expect(await mine(session, board, as)).toEqual([5, 4, 1, 0]);

			// An open conversation follows the other board's log with no new message.
			open = await feed(session, board, as);
			const { updates } = open;
			await until(() => updates.length > 0, 10_000, 'the first page');
			expect(marked(updates.at(-1)!)).toEqual([0, 1, 4, 5]);
			const later = text({ ...base, id: 'peer-late', kind: 'message', time: iso(t + 50 * min), text: '順便改', via: 'line' });
			appendFileSync(peerLog, later);
			await until(() => marked(updates.at(-1)!).includes(6), 5_000, 'the mark from the other board');
			expect(await mine(session, board, as)).toEqual([6, 5, 4, 1, 0]);
			expect(readFileSync(peerLog, 'utf8')).toBe(peerText + later);
		} finally {
			open?.abort.abort();
			await board.cleanup();
			rmSync(peerDir, { recursive: true, force: true });
		}
	}, 40_000);
}
