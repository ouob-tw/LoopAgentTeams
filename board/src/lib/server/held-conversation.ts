// Which process has a conversation open now, and the Herdr pane it runs in (#1008). Told by what the
// client itself keeps while the conversation is open, never by a title or an HCOM name: agy holds
// `presence/<conversation>.lock` open, Codex its `rollout-…-<conversation>.jsonl`, and Claude writes
// `sessions/<pid>.json` (all seen with running clients, 2026-12). A command line that names the
// conversation is no proof, as a client can go on to another one; but such a process may have it, so
// it stops a close. Only /proc/<pid>/cmdline, stat, children and fd are read, never environ.
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Board } from './board.ts';
import { startTicks } from './client-exit.ts';
import { isOwnPane } from './config.ts';
import { listAgents } from './hcom.ts';
import { listHerdrAgents, paneProcess } from './herdr.ts';
import { isConnected } from './paused.ts';
import { isClient } from './process-hooks.ts';
import { argvOf, clientsIn, RETRY, stillRuns, tell, tree, UNSURE_PLACE, type Act, type ProcessRun } from './untracked-stop.ts';

/** `yes` and `other`: the client's own files say so. `named`: only its command line names it.
 *  `unread`: its files cannot be read. `none`: nothing ties it to this conversation. */
type Holds = 'yes' | 'other' | 'named' | 'unread' | 'none';

interface Target {
	id: string;
	client: string;
}

/** Whether an error only says that the process ended meanwhile. */
const ended = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');

/** The conversations this process has open, by the client's own files. Throws when they cannot be read. */
function conversationsOf(pid: number, client: string, claudeSessionsDir: string): string[] {
	if (client === 'claude') {
		let text: string;
		try {
			text = readFileSync(join(claudeSessionsDir, `${pid}.json`), 'utf8');
		} catch (error) {
			if (ended(error)) return [];
			throw error;
		}
		const { sessionId, procStart } = JSON.parse(text) as { sessionId?: unknown; procStart?: unknown };
		// The file of an earlier process with this PID tells nothing.
		return typeof sessionId === 'string' && String(procStart) === String(startTicks(pid).ticks) ? [sessionId] : [];
	}
	return readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
		let path: string;
		try {
			path = readlinkSync(`/proc/${pid}/fd/${fd}`);
		} catch (error) {
			if (ended(error)) return [];
			throw error;
		}
		const name = basename(path);
		const id = client === 'agy' ? basename(dirname(path)) === 'presence' && /^(.+)\.lock$/.exec(name)?.[1] : /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-(.+)\.jsonl$/.exec(name)?.[1];
		return id ? [id] : [];
	});
}

function holds(pid: number, argv: string[], target: Target, claudeSessionsDir: string): Holds {
	const named = argv.includes(target.id);
	let open: string[];
	try {
		open = conversationsOf(pid, target.client, claudeSessionsDir);
	} catch (error) {
		if (ended(error)) return 'none';
		return named ? 'named' : 'unread';
	}
	if (open.includes(target.id)) return 'yes';
	if (open.length) return 'other';
	return named ? 'named' : 'none';
}

/** Every process of this client on the host, this user's, with what it has open. */
function clientsOnHost(target: Target, claudeSessionsDir: string): Map<number, Holds> {
	const found = new Map<number, Holds>();
	const uid = process.getuid?.();
	for (const name of readdirSync('/proc')) {
		if (!/^\d+$/.test(name)) continue;
		const pid = Number(name);
		try {
			const argv = argvOf(pid);
			if (!isClient(argv, target.client)) continue;
			const owner = Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]);
			if (owner === uid) found.set(pid, holds(pid, argv, target, claudeSessionsDir));
		} catch (error) {
			if (!ended(error)) throw error;
		}
	}
	// A launcher (Codex under Node) names the conversation on its command line and holds nothing: the
	// client under it is what tells.
	for (const [pid, state] of found) {
		if (state !== 'named') continue;
		try {
			if (tree(pid).some((child) => ['yes', 'other'].includes(found.get(child) ?? ''))) found.set(pid, 'none');
		} catch (error) {
			if (!ended(error)) throw error;
			found.delete(pid);
		}
	}
	return found;
}

/** The pane the conversation runs in, with the client's processes there. */
export interface HeldClient {
	pane: string;
	processes: ProcessRun[];
}

/**
 * Where the conversation's client runs, for a close: `gone` when no process may have it open and
 * nothing says it runs; or why it must not be closed. The pane is one Herdr lists this client in,
 * whose own processes include every process with the conversation open and none with another one.
 */
export async function findHeld(board: Board, target: Target, act: Act): Promise<HeldClient | { gone: true } | { refuse: string }> {
	const { config } = board;
	const refuse = (why: string, next = UNSURE_PLACE) => ({ refuse: tell(why, act, next) });
	const [herdr, hcom] = await Promise.all([listHerdrAgents(config), listAgents(config)]);
	if (!herdr.ok) return refuse(herdr.reason, RETRY);
	if (!hcom.ok) return refuse(hcom.reason, RETRY);
	const infos = await Promise.all(herdr.agents.filter((agent) => agent.client === target.client).map(async (agent) => ({ agent, info: await paneProcess(config, agent.pane) })));
	let onHost: Map<number, Holds>;
	try {
		onHost = clientsOnHost(target, config.claudeSessionsDir);
	} catch (error) {
		return refuse(`看不出它的程序還在不在（${(error as Error).message}）`, RETRY);
	}
	const pids = (...states: Holds[]) => [...onHost].filter(([, state]) => states.includes(state)).map(([pid]) => pid);
	const unsure = pids('named', 'unread');
	if (unsure.length) return refuse(`有程序可能還在跑這段對話，但確認不了（PID ${unsure.join('、')}）`);
	const holding = pids('yes');
	if (!holding.length) {
		if (hcom.agents.some((agent) => agent.sessionId === target.id && isConnected(agent))) return refuse('hcom 說這段對話還在執行，但找不到它的程序');
		if (herdr.agents.some((agent) => agent.sessionId === target.id)) return refuse('Herdr 說這段對話還在執行，但找不到它的程序');
		if ((await board.sources()).paused.has(target.id)) return refuse('它暫停通訊中，窗格還在，但找不到它的程序');
		return { gone: true };
	}
	const which = `它的程序還在執行（PID ${holding.join('、')}）`;
	const places = infos.flatMap(({ agent, info }) => {
		const processes = 'reason' in info ? [] : clientsIn(info, target.client);
		return processes.some(({ pid }) => holding.includes(pid)) ? [{ agent, processes }] : [];
	});
	if (!places.length) {
		const unread = infos.find(({ info }) => 'reason' in info)?.info;
		if (unread && 'reason' in unread) return refuse(`${which}，但有窗格讀不到（${unread.reason}）`, RETRY);
		return refuse(`${which}，但不在 Herdr 的任何窗格裡`, (again) => `請到執行它的終端機結束它，再${again.replace(/^再/, '')}`);
	}
	const [{ agent, processes }] = places;
	const { pane } = agent;
	if (places.length > 1 || holding.some((pid) => !processes.some((running) => running.pid === pid))) {
		return refuse(`${which}，不只在一個地方（查到的窗格：${places.map((place) => place.agent.pane).join('、')}）`);
	}
	if (isOwnPane(config, pane)) return refuse('它在看板自己所在的窗格裡', (again) => `不要結束它或關掉看板的窗格，看板會一起停。請先把看板改到別的窗格執行，${again}`);
	const shared =
		(agent.sessionId !== null && agent.sessionId !== target.id) ||
		processes.some(({ pid }) => onHost.get(pid) === 'other') ||
		herdr.agents.some((other) => other !== agent && other.pane === pane) ||
		hcom.agents.some((other) => other.pane === pane && other.sessionId !== target.id && isConnected(other));
	if (shared) return refuse(`${which}，但它的窗格 ${pane} 裡還有別的對話`);
	return { pane, processes: processes.map(({ pid, ticks }) => ({ pid, ticks })) };
}

/** Which of these runs are still there, by PID. */
export const runsLeft = (processes: ProcessRun[]): number[] => processes.filter(stillRuns).map(({ pid }) => pid);
