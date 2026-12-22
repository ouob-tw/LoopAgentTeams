// Which process has a conversation open now, and the Herdr pane it runs in (#1008). Told by what the
// client itself keeps while the conversation is open, never by a title or an HCOM name: agy holds
// `presence/<conversation>.lock` open, Codex its `rollout-…-<conversation>.jsonl`, and Claude writes
// `sessions/<pid>.json` (all seen with running clients, 2026-12). A command line that names the
// conversation is no proof, as a client can go on to another one; but such a process may have it, so
// it stops a close, and so does a client nothing tells the conversation of: only what is shown counts,
// and what cannot be told is never taken for ended. Only /proc/<pid>/cmdline, stat, children and fd are read, never environ.
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Board } from './board.ts';
import { startTicks } from './client-exit.ts';
import { isOwnPane, type BoardConfig } from './config.ts';
import { listAgents, type HcomAgent } from './hcom.ts';
import { listHerdrAgents, paneProcess, type HerdrAgent } from './herdr.ts';
import { isConnected } from './paused.ts';
import { isClient } from './process-hooks.ts';
import { argvOf, RETRY, stillRuns, tell, tree, UNSURE_PLACE, type Act, type ProcessRun } from './untracked-stop.ts';

interface Target {
	id: string;
	client: string;
}

/** What a client process is to the conversation: `holds` it open (and maybe others too, `open`), has
 *  only `other` ones open, is the `launcher` of a client that tells (Codex under Node), or a
 *  `service` with no conversation of its own (`codex app-server`, which opens the file of one it
 *  runs like any other). `named`: only its command line or an unknown file of its names it.
 *  `unknown`: nothing tells which it runs. */
type State = 'holds' | 'other' | 'launcher' | 'service' | 'named' | 'unknown';
interface ClientProcess extends ProcessRun {
	state: State;
	open: string[];
}

const CLIENTS = ['claude', 'codex', 'agy'];
const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const AGY_LOCK = new RegExp(`^(${ID})\\.lock$`);
const CODEX_ROLLOUT = new RegExp(`^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(${ID})\\.jsonl$`);

/** Whether an error only says that the process ended meanwhile. */
const ended = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');

/** The conversations this process has open, by the client's own files, and whether one of its files
 *  names `id` in a way not known. Throws when they cannot be read or are not as known. */
function conversationsOf({ pid, ticks }: ProcessRun, { id, client }: Target, claudeSessionsDir: string): { open: string[]; named: boolean } {
	if (client === 'claude') {
		let text: string;
		try {
			text = readFileSync(join(claudeSessionsDir, `${pid}.json`), 'utf8');
		} catch (error) {
			if (ended(error)) return { open: [], named: false };
			throw error;
		}
		const { sessionId, procStart } = JSON.parse(text) as { sessionId?: unknown; procStart?: unknown };
		if (typeof sessionId !== 'string' || !sessionId || procStart === undefined) throw new Error('Claude 的紀錄不是預期的格式');
		// The file of an earlier process with this PID tells nothing.
		return { open: String(procStart) === String(ticks) ? [sessionId] : [], named: false };
	}
	const open = new Set<string>();
	let named = false;
	for (const fd of readdirSync(`/proc/${pid}/fd`)) {
		let path: string;
		try {
			path = readlinkSync(`/proc/${pid}/fd/${fd}`);
		} catch (error) {
			if (ended(error)) continue;
			throw error;
		}
		const name = basename(path);
		const kept = client === 'agy' ? basename(dirname(path)) === 'presence' : name.startsWith('rollout-');
		const found = kept ? (client === 'agy' ? AGY_LOCK : CODEX_ROLLOUT).exec(name)?.[1] : undefined;
		if (found) open.add(found);
		else if (kept) throw new Error('它開著的檔案不是預期的格式');
		else if (path.includes(id)) named = true;
	}
	return { open: [...open], named };
}

function look(pid: number, argv: string[], target: Target, claudeSessionsDir: string): ClientProcess {
	const run = { pid, ticks: startTicks(pid).ticks };
	const byName = argv.includes(target.id);
	try {
		const { open, named } = conversationsOf(run, target, claudeSessionsDir);
		// What was read is this run's only when the PID is still its own.
		if (startTicks(pid).ticks !== run.ticks) return { ...run, open: [], state: 'unknown' };
		if (open.includes(target.id)) return { ...run, open, state: 'holds' };
		if (named) return { ...run, open, state: 'named' };
		if (open.length) return { ...run, open, state: 'other' };
	} catch (error) {
		if (ended(error)) throw error;
		return { ...run, open: [], state: byName ? 'named' : 'unknown' };
	}
	if (byName) return { ...run, open: [], state: 'named' };
	return { ...run, open: [], state: target.client === 'codex' && argv.includes('app-server') ? 'service' : 'unknown' };
}

/** Every process of this client on the host, this user's. Throws when that cannot be told. */
function clientsOnHost(target: Target, { claudeSessionsDir, processesDir }: BoardConfig): Map<number, ClientProcess> {
	const found = new Map<number, ClientProcess>();
	const uid = process.getuid?.();
	for (const name of readdirSync(processesDir)) {
		if (!/^\d+$/.test(name)) continue;
		const pid = Number(name);
		try {
			const argv = argvOf(pid);
			if (!isClient(argv, target.client)) continue;
			const owner = Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]);
			if (owner === uid) found.set(pid, look(pid, argv, target, claudeSessionsDir));
		} catch (error) {
			if (!ended(error)) throw error;
		}
	}
	for (const client of found.values()) {
		if (client.open.length || !['named', 'unknown'].includes(client.state)) continue;
		try {
			if (tree(client.pid).some((pid) => ['holds', 'other', 'service'].includes(found.get(pid)?.state ?? ''))) client.state = 'launcher';
		} catch (error) {
			if (!ended(error)) throw error;
			found.delete(client.pid);
		}
	}
	return found;
}

/** The pane the conversation runs in, and the runs that end with it. `linked`: hcom's entries of it. */
export interface HeldClient {
	pane: string;
	shellPid: number | null;
	processes: ProcessRun[];
	linked: string[];
}

const pidsOf = (clients: ProcessRun[]) => clients.map(({ pid }) => pid).join('、');
/** hcom's entries of the conversation on its link: name and pane. */
const linksOf = (agents: HcomAgent[], id: string) => agents.filter((agent) => agent.sessionId === id && isConnected(agent)).map((agent) => `${agent.name} ${agent.pane ?? ''}`).sort();
/** Two looks found the same runs in the same pane: PIDs alone may have been given to others since. */
export const sameClient = (one: HeldClient, other: HeldClient) => {
	const key = ({ pane, shellPid, processes }: HeldClient) => JSON.stringify([pane, shellPid, processes.map(({ pid, ticks }) => `${pid} ${ticks}`).sort()]);
	return key(one) === key(other);
};

/**
 * Where the conversation's client runs, for a close: `gone` only when every client on the host is
 * shown to run something else and neither hcom nor Herdr says it runs; or why it must not be closed.
 * The pane is one Herdr lists this client in, with one process that has this conversation open, and
 * no other, and no other client in it but its launcher and what it started. The host is looked at last.
 */
export async function findHeld(board: Board, target: Target, act: Act): Promise<HeldClient | { gone: true } | { refuse: string }> {
	const { config } = board;
	const refuse = (why: string, next = UNSURE_PLACE) => ({ refuse: tell(why, act, next) });
	if (!CLIENTS.includes(target.client)) return refuse(`看板認不出 ${target.client || '這個 client'} 在跑哪段對話`);
	const [herdr, hcom, { paused }] = await Promise.all([listHerdrAgents(config), listAgents(config), board.sources()]);
	if (!herdr.ok) return refuse(herdr.reason, RETRY);
	if (!hcom.ok) return refuse(hcom.reason, RETRY);
	const infos = await Promise.all(herdr.agents.filter((agent) => agent.client === target.client).map(async (agent) => ({ agent, info: await paneProcess(config, agent.pane) })));
	let onHost: Map<number, ClientProcess>;
	const places: { agent: HerdrAgent; shellPid: number | null; pids: number[] }[] = [];
	const unreadPanes: string[] = [];
	try {
		onHost = clientsOnHost(target, config);
		for (const { agent, info } of infos) {
			if ('reason' in info) {
				unreadPanes.push(info.reason);
				continue;
			}
			const pids = [...new Set(info.foreground.flatMap(({ pid }) => {
				try {
					return tree(pid);
				} catch (error) {
					if (ended(error)) return [];
					throw error;
				}
			}))];
			// Herdr itself says which conversation its client there runs (agy's is only hcom's word).
			if (target.client !== 'agy' && agent.sessionId !== null && agent.sessionId !== target.id) {
				for (const pid of pids) {
					const client = onHost.get(pid);
					if (client?.state === 'unknown') client.state = 'other';
				}
			}
			places.push({ agent, shellPid: info.shellPid, pids });
		}
	} catch (error) {
		return refuse(`看不出它的程序還在不在（${(error as Error).message}）`, RETRY);
	}
	const clients = [...onHost.values()];
	const holders = clients.filter(({ state }) => state === 'holds');
	const named = clients.filter(({ state }) => state === 'named');
	if (named.length) return refuse(`有程序可能還在跑這段對話，但確認不了（PID ${pidsOf(named)}）`);
	if (!holders.length) {
		const unknown = clients.filter(({ state }) => state === 'unknown');
		if (unknown.length) return refuse(`有 ${target.client} 程序看不出在跑哪段對話（PID ${pidsOf(unknown)}），不能確定不是它`);
		if (linksOf(hcom.agents, target.id).length) return refuse('hcom 說這段對話還在執行，但找不到它的程序');
		if (herdr.agents.some((agent) => agent.sessionId === target.id)) return refuse('Herdr 說這段對話還在執行，但找不到它的程序');
		if (paused.has(target.id)) return refuse('它暫停通訊中，窗格還在，但找不到它的程序');
		return { gone: true };
	}
	const which = `它的程序還在執行（PID ${pidsOf(holders)}）`;
	const mine = places.filter(({ pids }) => holders.some(({ pid }) => pids.includes(pid)));
	const panes = mine.map(({ agent }) => agent.pane);
	if (holders.length > 1 || mine.length > 1) return refuse(`有 ${holders.length} 個程序在跑這段對話（PID ${pidsOf(holders)}${panes.length ? `，窗格 ${panes.join('、')}` : ''}）`);
	const [holder] = holders;
	if (holder.open.length > 1) return refuse(`${which}，但同一個程序還開著別的對話`);
	if (!mine.length) {
		if (unreadPanes.length) return refuse(`${which}，但有窗格讀不到（${unreadPanes[0]}）`, RETRY);
		return refuse(`${which}，但不在 Herdr 的任何窗格裡`, (again) => `請到執行它的終端機結束它，${again}`);
	}
	const [{ agent, shellPid, pids }] = mine;
	const { pane } = agent;
	if (isOwnPane(config, pane)) return refuse('它在看板自己所在的窗格裡', (again) => `不要結束它或關掉看板的窗格，看板會一起停。請先把看板改到別的窗格執行，${again}`);
	let others: boolean;
	try {
		// Another client of the same kind may have a conversation of its own, whoever started it; one of
		// another kind is the holder's own only when it runs under it.
		const under = tree(holder.pid);
		others = pids.some((pid) => {
			if (pid === holder.pid) return false;
			try {
				const client = onHost.get(pid);
				if (client) return client.state !== 'launcher' || !tree(pid).includes(holder.pid);
				if (under.includes(pid)) return false;
				const argv = argvOf(pid);
				return CLIENTS.some((kind) => isClient(argv, kind));
			} catch (error) {
				// Ended meanwhile, as the short-lived commands of an agent at work do.
				if (ended(error)) return false;
				throw error;
			}
		});
	} catch (error) {
		return refuse(`看不出窗格 ${pane} 裡有哪些程序（${(error as Error).message}）`, RETRY);
	}
	const shared =
		others ||
		(agent.sessionId !== null && agent.sessionId !== target.id) ||
		herdr.agents.some((other) => other !== agent && other.pane === pane) ||
		hcom.agents.some((other) => other.pane === pane && other.sessionId !== target.id && isConnected(other));
	if (shared) return refuse(`${which}，但它的窗格 ${pane} 裡還有別的對話`);
	const processes = pids.flatMap((pid) => onHost.get(pid) ?? []).map(({ pid, ticks }) => ({ pid, ticks }));
	return { pane, shellPid, processes, linked: linksOf(hcom.agents, target.id) };
}

/** Whether no client may have the conversation open now that `closed` has ended: null then, otherwise
 *  why that cannot be said. hcom and Herdr go on listing an ended client for seconds, so what they
 *  list as before does not count; anything new does. */
export async function whyNotOver(board: Board, target: Target, closed: HeldClient): Promise<string | null> {
	const [herdr, hcom] = await Promise.all([listHerdrAgents(board.config), listAgents(board.config)]);
	if (!herdr.ok) return herdr.reason;
	if (!hcom.ok) return hcom.reason;
	if (linksOf(hcom.agents, target.id).some((entry) => !closed.linked.includes(entry))) return 'hcom 說這段對話又在別處執行';
	if (herdr.agents.some((agent) => agent.sessionId === target.id && agent.pane !== closed.pane)) return 'Herdr 說這段對話又在別的窗格執行';
	try {
		const left = [...clientsOnHost(target, board.config).values()].filter(({ state }) => ['holds', 'named', 'unknown'].includes(state));
		return left.length ? `還有程序在跑這段對話，或看不出在跑哪段（PID ${pidsOf(left)}）` : null;
	} catch (error) {
		return `看不出還有沒有程序在跑它（${(error as Error).message}）`;
	}
}

/** Which of these runs are still there. */
export const runsLeft = (processes: ProcessRun[]): ProcessRun[] => processes.filter(stillRuns);
