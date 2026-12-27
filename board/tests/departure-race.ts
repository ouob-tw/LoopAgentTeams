// Isolated child of read-pace.test.ts: the real board, with an agent leaving Herdr's list while a full
// read is working out the closed agents. That read cannot have it in the section, so one more must follow.
import { expect, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as configuration from '../src/lib/server/config.ts';
import * as helper from '../src/lib/server/helper.ts';
import * as hcom from '../src/lib/server/hcom.ts';
import * as herdr from '../src/lib/server/herdr.ts';
import * as watchers from '../src/lib/server/watch.ts';
import * as quota from '../src/lib/server/quota.ts';
import * as pd from '../src/lib/server/pd.ts';
import * as taskProposals from '../src/lib/server/task-proposals.ts';
import * as sources from '../src/lib/server/sources.ts';
import * as paused from '../src/lib/server/paused.ts';
import * as closed from '../src/lib/server/closed-agents.ts';
import { EMPTY_CLOSED } from '../src/lib/board/closed-agents.ts';
import { getBoard } from '../src/lib/server/board.ts';

const dir = mkdtempSync(join(tmpdir(), 'lat-departure-race-'));
const config = configuration.loadConfig({
	HOME: dir, LAT_BOARD_STATE_DIR: join(dir, 'state'), LAT_REPORTS_DIR: join(dir, 'reports'),
	LAT_BOARD_ASKS_DIR: join(dir, 'asks'), LAT_HCOM_PAUSED_DIR: join(dir, 'paused'),
	LAT_BOARD_STATUS_POLL_SECONDS: '0.05', LAT_BOARD_STATUS_WORKING_POLL_SECONDS: '0.05',
	LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS: '1', LAT_BOARD_HERDR_TIMEOUT_SECONDS: '1'
});
// The board refuses to start under bun test without its own folder (#615); this one is the mock's.
process.env.LAT_BOARD_STATE_DIR = config.stateDir;
spyOn(configuration, 'loadConfig').mockReturnValue(config);
spyOn(watchers, 'createSourceWatcher').mockReturnValue({ sync() {}, close() {} });
spyOn(sources, 'helperDirectories').mockResolvedValue({ config: join(dir, 'config'), state: join(dir, 'helper-state') });
spyOn(quota, 'createQuotaPoller').mockReturnValue({ current: () => null, refresh() {}, close() {} });
spyOn(pd, 'createPdPoller').mockReturnValue({ current: () => null, refresh: async () => {}, close() {} });
spyOn(taskProposals, 'createTaskProposals').mockReturnValue({ pending: () => [], detail: () => null, submit: () => ({ ok: false, error: 'board', reason: '' }), withdraw: () => ({ ok: false, error: 'board', reason: '' }), challenge: async () => ({ status: 503, body: {} }), approve: async () => ({ status: 503, body: {} }), reject: () => ({ status: 503, body: {} }), sweep() {}, idle: async () => {}, close() {} });

const agent = { client: 'claude', sessionId: 's-one', pane: 'p-1', workspace: 'w-1', workspaceLabel: 'Alpha', workspaceNumber: 1, tab: 't-1', tabPlace: null, cwd: dir, title: null, status: 'idle' } as unknown as herdr.HerdrAgent;
let agents = [agent];
/** Set while a full read is held at the closed agents. */
let release: (() => void) | undefined;
let hold = false;
/** Set while a poll is held after its lists are in and before it looks for departures. */
let releasePoll: (() => void) | undefined;
let holdPoll = false;
spyOn(paused, 'settlePauses').mockImplementation(async (_config, _hcom, _herdr, _at, askHerdr) => {
	// Only the full read asks Herdr about panes.
	if (askHerdr === false && holdPoll) await new Promise<void>((resolve) => (releasePoll = resolve));
	return () => new Map();
});
spyOn(hcom, 'listAgents').mockResolvedValue({ ok: true, agents: [] });
spyOn(herdr, 'listHerdrAgents').mockImplementation(async () => ({ ok: true, agents, workspaces: [], places: {} }));
spyOn(closed, 'createClosedRoster').mockReturnValue({
	stoppedAt: () => new Map(), readStops: async () => ({ ok: true, stops: [], launches: [] }), see() {}, seen: () => null, notePausedExit() {}, records: () => ({ launches: [], stops: [] }), learn() {},
	update: async () => {
		if (hold) await new Promise<void>((resolve) => (release = resolve));
		return EMPTY_CLOSED;
	}
});
let reads = 0;
spyOn(helper, 'listControllers').mockImplementation(async () => (reads++, { ok: true, controllers: [] }));
spyOn(helper, 'readAnswered').mockResolvedValue({ ok: true, files: [] });

const until = async (check: () => boolean, what: string) => {
	for (const from = Date.now(); !check(); await Bun.sleep(10)) if (Date.now() - from > 8_000) throw new Error(`waited too long for ${what}`);
};
const board = getBoard();
const unsubscribe = board.subscribe({ token: 'x', send() {}, close() {} } as unknown as Parameters<typeof board.subscribe>[0]);
try {
	await board.refresh();
	await Bun.sleep(200);
	hold = true;
	const before = reads;
	const reading = board.refresh();
	await until(() => !!release, 'the read to reach the closed agents');
	hold = false;
	agents = [];
	holdPoll = true;
	await until(() => !!releasePoll, 'a poll with the new list');
	holdPoll = false;
	release!();
	await reading;
	releasePoll!();
	await until(() => reads === before + 2, 'one more read');
	await Bun.sleep(500);
	expect(reads).toBe(before + 2);
	console.log('read once more');
} finally {
	unsubscribe();
	board.close();
	rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
