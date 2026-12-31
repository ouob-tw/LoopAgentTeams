// 插隊 asked for by voice: the voice guard reads Herdr's list before each key, and a draft typed
// meanwhile must still be seen. Herdr is a socket of the test's own; no command is run.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { STEER_REASON } from '../../src/lib/board/agent-actions.ts';
import { actingAs } from '../../src/lib/server/acting.ts';
import { steerAgent } from '../../src/lib/server/agent-control.ts';
import type { Board } from '../../src/lib/server/board.ts';
import { loadConfig } from '../../src/lib/server/config.ts';
import { codexScreen } from '../fixtures/queued-messages.ts';

const box = (text: string) => `\x1b[1m›\x1b[0m ${text}`;
// The first list finds the agent; one more is the guard's before each key.
test.each([
	['before the first key', true, 2, box('a draft'), [], 409, STEER_REASON.draft],
	['before Enter', true, 3, box('later and more'), ['shift+left'], 502, STEER_REASON.unconfirmed],
	['before Enter, as a second paragraph in a box without rules,', false, 3, box('later\n\n  wait, do not'), ['shift+left'], 502, STEER_REASON.unconfirmed]
] as const)('what is typed while the voice guard reads its list %s is not sent', async (_, framed, list, typed, keys, status, reason) => {
	const dir = mkdtempSync(join(tmpdir(), 'lat-board-steer-voice-'));
	const asked: { method: string; params: Record<string, unknown> }[] = [];
	const lists = () => asked.filter(({ method }) => method === 'agent.list').length;
	const pressed = () => asked.flatMap(({ method, params }) => (method === 'pane.send_keys' ? (params.keys as string[]) : []));
	let screen = codexScreen([['later']], undefined, framed);
	const answers: Record<string, (params: Record<string, unknown>) => object | null> = {
		'agent.list': () => {
			if (lists() === list) screen = codexScreen(list === 2 ? [['later']] : [], typed, framed);
			return { agents: [{ agent: 'codex', agent_session: { kind: 'id', value: 's' }, agent_status: 'working', cwd: '/p', pane_id: 'w:p', tab_id: 'w:t', workspace_id: 'w' }] };
		},
		'workspace.list': () => ({ workspaces: [{ workspace_id: 'w', number: 1, label: 'A' }] }),
		'tab.list': () => ({ tabs: [{ tab_id: 'w:t', workspace_id: 'w', label: 'tab' }] }),
		'pane.read': ({ pane_id, source, format }) => (pane_id === 'w:p' && source === 'recent' && format === 'ansi' ? { read: { text: screen } } : null),
		'pane.send_keys': ({ pane_id, keys: [key] }: Record<string, any>) => {
			if (pane_id !== 'w:p' || (key !== 'shift+left' && key !== 'enter')) return null;
			screen = codexScreen([], key === 'shift+left' ? box('later') : undefined, framed);
			return { type: 'ok' };
		}
	};
	const server = createServer((socket) => {
		socket.on('error', () => {});
		socket.once('data', (chunk) => {
			const { id, method, params } = JSON.parse(chunk.toString());
			asked.push({ method, params });
			const result = answers[method]?.(params);
			socket.end(JSON.stringify(result ? { id, result } : { id, error: { code: 'invalid_request', message: `unexpected ${method}` } }) + '\n');
		});
	});
	await new Promise<void>((done) => server.listen(join(dir, 'herdr.sock'), done));
	try {
		const config = {
			...loadConfig({ HOME: dir, XDG_STATE_HOME: join(dir, 'state'), XDG_CONFIG_HOME: join(dir, 'config'), LAT_BOARD_STATE_DIR: join(dir, 'board') }),
			herdrSocket: join(dir, 'herdr.sock'),
			herdrCommand: ['/nonexistent/herdr'],
			hcomCommand: ['/nonexistent/hcom'],
			pausedDir: join(dir, 'paused'),
			peerStateDir: null
		};
		const agent = { id: 's', client: 'codex', name: 'x', inHerdr: true, hcom: 'none', herdr: { pane: 'w:p', tab: 'w:t', workspace: 'w' } };
		const board = { config, current: async () => ({ agents: [agent] }), automation: { aways: () => new Map() }, agentActed() {} } as unknown as Board;
		const sent = await actingAs(null, () => steerAgent(board, 's'), 'voice');
		expect(pressed()).toEqual([...keys]);
		expect(lists()).toBe(list);
		expect(sent).toMatchObject({ status, body: { ok: false, reason } });
	} finally {
		await new Promise<void>((done) => server.close(() => done()));
		rmSync(dir, { recursive: true, force: true });
	}
}, 15_000);
