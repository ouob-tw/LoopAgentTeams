// The folder-trust question on the board (#775): a plain agent launched in a folder holding extra
// settings waits for the user's answer from /api/folder-trust, and meanwhile does not hold the
// launch queue. Fake hcom and Herdr; the fixture's HOME is a temp directory, so the trust record
// written here is never the real one.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LaunchResponse } from '../../src/lib/board/launch.ts';
import type { TrustConfirmation } from '../../src/lib/board/trust-confirm.ts';
import { answerHerdrList, NODE, startFixture, type Fixture } from '../harness.ts';
import { allowHangUp } from '../hang-up.ts';

const commandDir = mkdtempSync(join(tmpdir(), 'lat-board-trust-confirm-'));
const socketPath = join(commandDir, 'herdr.sock');
let fixture: Fixture;
let cookie: string;
let socket: Server;

beforeAll(async () => {
	socket = createServer((connection) => {
		allowHangUp(connection);
		connection.on('data', async (chunk) => {
			const request = JSON.parse(chunk.toString().trim());
			const listing = await answerHerdrList(commandDir, request);
			if (listing !== null) return connection.write(listing);
			appendFileSync(join(commandDir, 'herdr-calls.jsonl'), JSON.stringify(['socket', request.method]) + '\n');
			connection.write(JSON.stringify({ id: request.id, result: { type: 'tab_moved' } }) + '\n');
		});
	});
	await new Promise<void>((resolve) => socket.listen(socketPath, resolve));
	fixture = await startFixture({
		env: {
			LAT_BOARD_HCOM_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-hcom.mjs'), commandDir]),
			LAT_BOARD_HERDR_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../fake-herdr.mjs'), commandDir]),
			HERDR_SOCKET_PATH: socketPath,
			LAT_BOARD_HCOM_TIMEOUT_SECONDS: '2',
			LAT_BOARD_LAUNCH_WAIT_SECONDS: '5'
		}
	});
	cookie = await fixture.login();
});
afterAll(async () => {
	await fixture.cleanup();
	socket.close();
	rmSync(commandDir, { recursive: true, force: true });
});
beforeEach(() => {
	// Claude's own file exists with nothing trusted (without it the board cannot tell, and asks nothing).
	mkdirSync(join(fixture.dir, 'home'), { recursive: true });
	writeFileSync(join(fixture.dir, 'home/.claude.json'), JSON.stringify({ projects: {} }));
	for (const name of ['hcom-calls.jsonl', 'hcom.json', 'herdr.json']) rmSync(join(commandDir, name), { force: true });
	fixture.list([]);
	writeFileSync(
		join(commandDir, 'herdr.json'),
		JSON.stringify({ workspaces: [{ workspace_id: 'wA', number: 1, label: 'Alpha' }], tabs: [{ tab_id: 'wA:t1', label: 'one', workspace_id: 'wA' }], panes: [], agents: [] })
	);
	writeFileSync(
		join(commandDir, 'hcom.json'),
		JSON.stringify({
			names: ['nova', 'kilo', 'luna'],
			agents: [],
			launched: ['nova', 'kilo', 'luna'].map((name) => ({ name, session_id: `s-${name}`, launch_context: { pane_id: `wA:p-${name}` } })),
			launchedHerdr: ['nova', 'kilo', 'luna'].map((name) => ({ agent: 'claude', agent_status: 'idle', cwd: '/x', pane_id: `wA:p-${name}`, tab_id: `wA:t-${name}`, tab_label: name, workspace_id: 'wA', agent_session: { value: `s-${name}` } }))
		})
	);
});
let folders = 0;
function folder(withHooks: boolean): string {
	const path = join(fixture.dir, 'projects', `trust-${++folders}`);
	mkdirSync(join(path, '.git'), { recursive: true });
	if (withHooks) {
		mkdirSync(join(path, '.claude'));
		writeFileSync(join(path, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'true' }] }] } }));
	}
	return path;
}

const launch = (path: string): Promise<{ status: number; body: LaunchResponse }> =>
	fixture
		.fetch('/api/launches', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ client: 'claude', folder: path, text: '', gitInit: false, model: null, effort: null, workspace: { kind: 'existing', id: 'wA' }, agent: { tabName: '' } }),
			cookie
		})
		.then(async (response) => ({ status: response.status, body: await response.json() }));
const answer = (body: object) => fixture.fetch('/api/folder-trust', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cookie });
const hcomLaunches = (): string[][] => {
	const file = join(commandDir, 'hcom-calls.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line).args) : [];
};
const trustRecord = (): Record<string, { hasTrustDialogAccepted?: boolean }> => {
	const file = join(fixture.dir, 'home/.claude.json');
	return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).projects ?? {}) : {};
};

/** The folder-trust questions the event stream reports, once `ready` says they are the ones looked for. */
async function waiting(ready: (list: TrustConfirmation[]) => boolean): Promise<TrustConfirmation[]> {
	const response = await fixture.fetch('/api/events', { cookie });
	const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
	let buffer = '';
	const deadline = Date.now() + 10_000;
	try {
		while (Date.now() < deadline) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += value;
			for (const block of buffer.split('\n\n')) {
				if (!block.startsWith('event: trust')) continue;
				const list = JSON.parse(block.split('\ndata: ')[1]) as TrustConfirmation[];
				if (ready(list)) return list;
			}
		}
	} finally {
		await reader.cancel();
	}
	throw new Error('no folder-trust question came on the event stream');
}

test('extra settings: the question names the kind and the file; 信任並啟動 trusts the folder and starts the agent', async () => {
	const path = folder(true);
	const started = launch(path);
	const [question] = await waiting((list) => list.length === 1);
	expect(question).toMatchObject({ client: 'claude', folder: path, extras: [{ kind: 'hooks', file: join(path, '.claude/settings.json') }] });
	expect(hcomLaunches()).toEqual([]);
	expect(trustRecord()[path]).toBeUndefined();

	expect((await answer({ id: question.id, answer: 'trust' })).status).toBe(200);
	const { status, body } = await started;
	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ hcomName: 'nova', error: null });
	expect(trustRecord()[path]?.hasTrustDialogAccepted).toBe(true);
	expect(hcomLaunches()).toHaveLength(1);
	// Answered: the list is empty again, and the same answer is gone.
	await waiting((list) => list.length === 0);
	expect((await answer({ id: question.id, answer: 'trust' })).status).toBe(404);
});

test('取消啟動: the folder stays untrusted, hcom never runs, the launch is logged as cancelled', async () => {
	const path = folder(true);
	const started = launch(path);
	const [question] = await waiting((list) => list.length === 1);
	expect((await answer({ id: question.id, answer: 'cancel' })).status).toBe(200);
	const { status, body } = await started;
	// A failed launch answers with its log entry, like any other failure.
	expect(status).toBe(502);
	expect(body.entry).toMatchObject({ outcome: 'failed', hcomName: null });
	expect(body.entry!.error).toContain('你取消了');
	expect(trustRecord()[path]).toBeUndefined();
	expect(hcomLaunches()).toEqual([]);
});

test('a question that waits does not hold the launch queue: another launch goes ahead meanwhile', async () => {
	const held = launch(folder(true));
	const [question] = await waiting((list) => list.length === 1);
	// A plain folder is trusted at once and started while the first still waits for the user.
	const other = folder(false);
	const { status, body } = await launch(other);
	expect(status).toBe(200);
	expect(body.entry).toMatchObject({ error: null });
	expect(trustRecord()[other]?.hasTrustDialogAccepted).toBe(true);
	expect(hcomLaunches()).toHaveLength(1);
	await answer({ id: question.id, answer: 'cancel' });
	expect((await held).body.entry!.error).toContain('你取消了');
	expect(hcomLaunches()).toHaveLength(1);
});

test('an answer that is not trust or cancel, or has no id, is refused', async () => {
	expect((await answer({ id: 'x', answer: 'maybe' })).status).toBe(400);
	expect((await answer({ answer: 'trust' })).status).toBe(400);
	expect((await answer({ id: 'nope', answer: 'cancel' })).status).toBe(404);
});

test('each question names the launch that raised it, for the page that shows it (#941)', async () => {
	// A plain agent from a workspace's new-agent form: that workspace, and the launch's own id.
	const fromForm = fixture
		.fetch('/api/launches', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ client: 'claude', folder: folder(true), text: '', gitInit: false, model: null, effort: null, workspace: { kind: 'auto' }, agent: { tabName: '', from: 'wA' } }),
			cookie
		})
		.then(async (response) => ({ status: response.status, body: (await response.json()) as LaunchResponse }));
	const [agentQuestion] = await waiting((list) => list.length === 1);
	expect(agentQuestion.origin).toMatchObject({ kind: 'agent', workspace: 'wA' });
	await answer({ id: agentQuestion.id, answer: 'cancel' });
	expect((await fromForm).body.entry!.id).toBe((agentQuestion.origin as { launchId: string }).launchId);

	// A controller: its roster launch card's id, the card on the board while the question waits.
	const controller = fixture
		.fetch('/api/launches', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ client: 'claude', folder: folder(true), text: '請開始', gitInit: false, model: null, effort: null, mode: 'manual' }),
			cookie
		})
		.then(async (response) => ({ status: response.status, body: (await response.json()) as LaunchResponse }));
	const [controllerQuestion] = await waiting((list) => list.length === 1);
	expect(controllerQuestion.origin.kind).toBe('controller');
	const launchId = (controllerQuestion.origin as { launchId: string }).launchId;
	expect((await fixture.refresh(cookie)).launching.map((card) => card.id)).toContain(launchId);
	await answer({ id: controllerQuestion.id, answer: 'cancel' });
	const { status, body } = await controller;
	expect(status).toBe(502);
	expect(body.entry!.id).toBe(launchId);
	expect(hcomLaunches()).toEqual([]);
});
