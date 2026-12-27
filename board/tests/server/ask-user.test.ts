// 請使用者處理 (#875, ADR 0017) on the built board: the Morari pass asks the board to push one
// waiting 任務提案, pd request or demo share request to the user's devices, through a fake push
// service on this host (the board's own Web Push, test VAPID keys made in the test's state folder).
// The push names no secret and carries the item to open, the second of two of each kind included;
// with no device the board says so; a push service that refuses is told apart; and the pass still
// cannot approve any of them itself.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { morariPass, until, type Fixture } from '../harness.ts';
import { decrypt, deviceKeys } from '../push-keys.ts';
import { begin, hangUp, setVoice, step, voiceLog } from '../voice-call-fixture.ts';
import { commandTask, parsed, submit, withAgents, type AgentDouble } from '../task-proposal-fixture.ts';
import { publishedFolder } from '../../src/lib/server/demo-share-requests.ts';
import type { PdSnapshot } from '../../src/lib/board/pd.ts';

const BOARD = 'https://board.example.test';
const received: { path: string; body: Buffer }[] = [];
/** Paths the fake push service refuses, as one whose service is down. */
const refusing = new Set<string>();
const service = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	async fetch(request) {
		const path = new URL(request.url).pathname;
		received.push({ path, body: Buffer.from(await request.arrayBuffer()) });
		return new Response(null, { status: refusing.has(path) ? 500 : 201 });
	}
});
const ORIGIN = `http://127.0.0.1:${service.port}`;

let board: Fixture;
let agents: AgentDouble[];
let cookie: string;
let pass: Awaited<ReturnType<typeof morariPass>>;
let dir: string;
const keys = deviceKeys();

const pdRequest = (id: number, item: string) => ({ id, waiting: 3, remaining: 117, caller: 'claude', item, item_id: `item-${id}`, fields: ['password'], argv: ['gh', 'api', 'user'], cwd: '/home/u/work' });

/** A demo published and an agent's request to share it, as `demo.py share` leaves them. */
function askToShare(name: string) {
	const site = join(dir, 'data', 'site', name);
	mkdirSync(site, { recursive: true });
	writeFileSync(join(site, 'index.html'), `<!doctype html><title>${name}</title>`);
	const requests = join(dir, 'data', 'share-requests');
	mkdirSync(requests, { recursive: true });
	writeFileSync(join(requests, `${name}.json`), JSON.stringify({ name, folder: publishedFolder(join(dir, 'data', 'site'), name), at: new Date().toISOString(), by: 'keti-impl744-nuniva' }));
}

const ask = (body: unknown) => pass.post('/api/ask-user', body as object);
const pushesTo = (path: string) => received.filter((entry) => entry.path === path).map((entry) => decrypt(entry.body, keys) as Record<string, unknown>);

let proposals: string[] = [];

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'lat-board-ask-user-'));
	({ board, agents } = await withAgents(
		[
			{ name: 'ctrl', client: 'claude' },
			{ name: 'luna', client: 'codex' }
		],
		{ env: { LAT_BOARD_PUSH_TEST_ORIGIN: ORIGIN, LAT_BOARD_URL: BOARD, LAT_BOARD_PD_SECONDS: '1', LAT_BOARD_DEMO_DIR: join(dir, 'data') } }
	));
	cookie = await board.login('phone');
	pass = await morariPass(board, cookie);
	for (const [agent, name] of [
		[agents[0], '備份秘密筆記'],
		[agents[1], '另一個備份']
	] as const) {
		const reply = parsed(await submit(board, agent, commandTask(agent.folder, { name, command: { command: 'rsync -a ~/secret-notes /mnt/backup', folder: agent.folder, checks: [] } })));
		expect(reply).toMatchObject({ ok: true, status: 'pending' });
		proposals.push(reply.id);
	}
	writeFileSync(join(board.dir, 'pd.json'), JSON.stringify({ pending: [pdRequest(7, 'GitHub token'), pdRequest(8, 'npm token')] }));
	askToShare('d1');
	askToShare('d2');
}, 60_000);

afterAll(async () => {
	await board?.cleanup();
	service.stop(true);
	rmSync(dir, { recursive: true, force: true });
});

test('with no device to push to the board says so and sends nothing', async () => {
	expect(await ask({ kind: 'task-proposal', id: proposals[1] })).toEqual({ status: 409, body: { error: 'no_devices', reason: '沒有可推播的裝置。' } });
	expect(received).toEqual([]);
});

test('each kind pushes the second waiting item, naming no secret and carrying that item to open', async () => {
	const subscribed = await board.fetch('/api/push/subscription', { method: 'PUT', cookie, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: `${ORIGIN}/push/phone`, keys: keys.json }) });
	expect(subscribed.status).toBe(200);
	received.length = 0;

	// What the pass reads to name them: the proposals, pd's list and the board's share requests,
	// read again as the pass can ask for.
	expect((await pass.post('/api/refresh', {})).status).toBe(200);
	const listed = await (await pass.fetch('/api/task-proposals')).json();
	expect(listed.proposals.map((proposal: { id: string }) => proposal.id)).toEqual(proposals);
	// pd is read every second; the pages hear it on their stream, the pass reads it.
	const watch = board.watch(cookie);
	try {
		await until(() => watch.pds.some((pd) => pd.ok && pd.requests.length === 2), 10_000, "pd's two requests");
	} finally {
		watch.close();
	}
	const read = (await (await pass.fetch('/api/pd')).json()) as { pd: PdSnapshot };
	const pd = read.pd.ok ? read.pd.requests : [];
	expect(pd.map((request) => [request.id, request.item])).toEqual([
		[7, 'GitHub token'],
		[8, 'npm token']
	]);
	expect((await (await pass.fetch('/api/board')).json()).demoShareRequests.map((share: { name: string }) => share.name)).toEqual(['d1', 'd2']);

	expect(await ask({ kind: 'task-proposal', id: proposals[1] })).toEqual({ status: 200, body: { ok: true, devices: 1 } });
	expect(await ask({ kind: 'pd', id: 8 })).toEqual({ status: 200, body: { ok: true, devices: 1 } });
	expect(await ask({ kind: 'demo-share', id: 'd2' })).toEqual({ status: 200, body: { ok: true, devices: 1 } });

	const pushes = pushesTo('/push/phone');
	expect(pushes).toEqual([
		{ title: '任務提案待核准', body: 'Morari 助理請你處理這筆任務提案\n已查證：grp-luna（Codex）', alert: `task-proposal-${proposals[1]}`, focus: { kind: 'task-proposal', id: proposals[1] } },
		{ title: 'pd 請求 #8（讀取）等你核准', body: 'Morari 助理請你處理這筆密碼庫請求', alert: 'pd-8', focus: { kind: 'pd', id: `${pd[1].daemon ?? ''}#8` } },
		{ title: '示意頁分享申請等你確認', body: 'Morari 助理請你處理「d2」的公開申請', alert: 'share-d2', focus: { kind: 'demo-share', id: 'd2' } }
	]);
	for (const text of ['備份', 'rsync', 'secret', 'npm token', 'gh api', '/home/u/work', agents[1].folder]) expect(JSON.stringify(pushes)).not.toContain(text);
	// Each use is in the pass's usage log by its plain name.
	expect(pass.uses().filter((use) => use.route === 'POST /api/ask-user').map((use) => [use.action, use.status])).toEqual([
		['請使用者處理', 409],
		['請使用者處理', 200],
		['請使用者處理', 200],
		['請使用者處理', 200]
	]);
});

test('asked for by voice, the push names the voice as who asks, and nothing is approved', async () => {
	received.length = 0;
	const text = '那筆提案推到我手機';
	setVoice(board, { turns: { [text]: { tools: [{ name: 'board_operate', args: { operation: 'POST /api/ask-user', body: { kind: 'task-proposal', id: proposals[1] } } }], reply: '推播送出了。' } } });
	const call = await begin(board, cookie);
	step(board, { said: 'user', text });
	await until(() => voiceLog(board).some((entry) => entry.tool), 10_000, 'the voice asking');
	const told = JSON.parse(voiceLog(board).find((entry) => entry.tool).result.contentItems[0].text);
	expect(told).toMatchObject({ state: 'done', tell_user: expect.stringContaining('不確定手機有沒有跳出來') });
	expect(pushesTo('/push/phone')).toEqual([{ title: '任務提案待核准', body: '看板語音請你處理這筆任務提案\n已查證：grp-luna（Codex）', alert: `task-proposal-${proposals[1]}`, focus: { kind: 'task-proposal', id: proposals[1] } }]);
	expect((await (await pass.fetch('/api/task-proposals')).json()).proposals.map((proposal: { id: string }) => proposal.id)).toEqual(proposals);
	await hangUp(board, cookie, call);
}, 30_000);

test('an item not waiting, or a request that names none, is refused before anything is sent', async () => {
	const before = received.length;
	const gone = { status: 404, body: { error: 'not_waiting', reason: '這一筆不在待處理清單：可能已處理、已過期或編號不對。' } };
	expect(await ask({ kind: 'task-proposal', id: 'nope' })).toEqual(gone);
	expect(await ask({ kind: 'pd', id: 99 })).toEqual(gone);
	expect(await ask({ kind: 'pd', id: '8' })).toEqual(gone);
	expect(await ask({ kind: 'demo-share', id: 'd9' })).toEqual(gone);
	expect(await ask({ kind: 'demo-share', id: '../d1' })).toEqual(gone);
	expect((await ask({ kind: 'unattended', id: 'x' })).status).toBe(400);
	expect((await ask({})).status).toBe(400);
	expect(received.length).toBe(before);
});

test('a push service that takes none is told apart from no device', async () => {
	refusing.add('/push/phone');
	try {
		expect(await ask({ kind: 'demo-share', id: 'd1' })).toEqual({ status: 502, body: { error: 'push_failed', reason: '推播服務沒有收下，請稍後再試。' } });
	} finally {
		refusing.delete('/push/phone');
	}
});

test('the pass still cannot approve any of them: each passkey step is refused and the item keeps waiting', async () => {
	const refused = { error: 'pass_refused', reason: '這個動作要使用者本人在看板用 passkey 完成。' };
	const id = proposals[1];
	for (const [path, body] of [
		[`/api/task-proposals/${id}/challenge`, {}],
		[`/api/task-proposals/${id}/approve`, { response: {} }],
		['/api/pd/challenge', { id: 8 }],
		['/api/pd/approve', { id: 8, credential: {} }],
		['/api/demo-share/requests/d2/options', {}],
		['/api/demo-share/requests/d2/confirm', { response: {} }]
	] as const)
		expect([path, await pass.post(path, body)]).toEqual([path, { status: 403, body: refused }]);
	expect((await (await pass.fetch('/api/task-proposals')).json()).proposals.map((proposal: { id: string }) => proposal.id)).toEqual(proposals);
	const pd = (await (await pass.fetch('/api/pd')).json()) as { pd: PdSnapshot };
	expect(pd.pd.ok && pd.pd.requests.map((request) => request.id)).toEqual([7, 8]);
	expect((await (await pass.fetch('/api/board')).json()).demoShareRequests.map((share: { name: string }) => share.name)).toEqual(['d1', 'd2']);
});
