// Which process has a conversation open now, and the Herdr pane it runs in (#1008). Told by what the
// client itself keeps while the conversation is open, never by a title or an HCOM name: agy holds
// `presence/<conversation>.lock` open, Codex its `rollout-…-<conversation>.jsonl`, and Claude writes
// `sessions/<pid>.json` (all seen with running clients, 2026-12). A command line that names the
// conversation is no proof, as a client can go on to another one; but such a process may have it, so
// it stops a close, and so does a client nothing tells the conversation of: only what is shown counts,
// and what cannot be told is never taken for ended. Process reads use /proc command lines, status,
// start times, child lists and file descriptors.
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { TIME_ZONE } from '../board/automation.ts';
import type { Board } from './board.ts';
import { startedAt, startTicks } from './client-exit.ts';
import { isOwnPane, type BoardConfig } from './config.ts';
import { listAgents, type HcomAgent } from './hcom.ts';
import { listHerdrAgents, openPanes, paneProcess, type HerdrAgent } from './herdr.ts';
import { isConnected } from './paused.ts';
import { isClient } from './process-hooks.ts';
import { argvOf, RETRY, stillRuns, tell, tree, type Act, type ProcessRun } from './untracked-stop.ts';

interface Target {
	id: string;
	client: string;
}

type RunningCheck = { ending?: ProcessRun; refuseUnknown?: boolean };

/** Native agy identity even without an HCOM registration. A nested or ambiguous pane tells nothing. */
export function agySessionInPane(foreground: { pid: number }[]): string | null {
	try {
		const pids = [...new Set(foreground.flatMap(({ pid }) => tree(pid)))].filter((pid) => isClient(argvOf(pid), 'agy'));
		if (pids.length !== 1) return null;
		const [pid] = pids;
		const { ticks } = startTicks(pid);
		const { open } = conversationsOf({ pid, ticks }, { id: '', client: 'agy' }, '');
		return open.length === 1 && stillRuns({ pid, ticks }) ? open[0] : null;
	} catch {
		return null;
	}
}

/** Whether this exact agy run still holds only the saved conversation. */
export function agyHoldsSession(run: ProcessRun, sessionId: string): boolean {
	try {
		if (!stillRuns(run)) return false;
		const { open } = conversationsOf(run, { id: sessionId, client: 'agy' }, '');
		return open.length === 1 && open[0] === sessionId && stillRuns(run);
	} catch {
		return false;
	}
}

/** What a client process is to the conversation: `holds` it open (and maybe others too, `open`), has
 *  only `other` ones open (or is an agy at a fresh prompt), is the `launcher` of a Codex (`launcherOf`), or a
 *  `service` with no saved conversation of its own (`codex exec --ephemeral`, and `codex app-server`,
 *  which opens the file of one it runs like any other). `named`: only its command line or an unknown file of its names it.
 *  `unknown`: nothing tells which it runs. */
type State = 'holds' | 'other' | 'launcher' | 'service' | 'named' | 'unknown';
interface ClientProcess extends ProcessRun {
	argv: string[];
	state: State;
	open: string[];
	/** The client a `launcher` runs: what that one is counts for both. */
	runs?: number;
}

const CLIENTS = ['claude', 'codex', 'agy'];
const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const AGY_LOCK = new RegExp(`^(${ID})\\.lock$`);
const CODEX_ROLLOUT = new RegExp(`^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(${ID})\\.jsonl$`);

/** Whether an error only says that the process ended meanwhile. */
const ended = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
const denied = (error: unknown) => ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');

/** The conversations this process has open, by the client's own files, and whether one of its files
 *  names `id` in a way not known. Throws when they cannot be read or are not as known. */
function conversationsOf({ pid, ticks }: ProcessRun, { id, client }: Target, claudeSessionsDir: string): { open: string[]; named: boolean; agyDatabase?: boolean } {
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
	let agyDatabase = false;
	for (const fd of readdirSync(`/proc/${pid}/fd`)) {
		let path: string;
		try {
			path = readlinkSync(`/proc/${pid}/fd/${fd}`);
		} catch (error) {
			if (ended(error)) continue;
			throw error;
		}
		const name = basename(path);
		if (client === 'agy' && basename(dirname(path)) === 'conversations' && /\.db(?:-(?:wal|shm|journal))?(?: \(deleted\))?$/.test(name)) agyDatabase = true;
		const kept = client === 'agy' ? basename(dirname(path)) === 'presence' : name.startsWith('rollout-');
		const found = kept ? (client === 'agy' ? AGY_LOCK : CODEX_ROLLOUT).exec(name)?.[1] : undefined;
		if (found) open.add(found);
		else if (kept) throw new Error('它開著的檔案不是預期的格式');
		else if (path.includes(id)) named = true;
	}
	return { open: [...open], named, agyDatabase };
}

/** A Codex command line from its first word after Codex's own options on. With an option not known here
 *  that word is not told, so it is empty. */
function codexCommand(argv: string[]): string[] {
	const words = argv.slice(basename(argv[0] ?? '') === 'codex' ? 1 : 2);
	for (let at = 0; at < words.length; at++) {
		if (['-c', '--config', '--enable', '--disable'].includes(words[at])) at++;
		else if (!/^--(?:config|enable|disable)=/.test(words[at])) return words[at].startsWith('-') ? [] : words.slice(at);
	}
	return [];
}

/** Whether this Codex command line runs `app-server`. */
export const isAppServer = (argv: string[]): boolean => codexCommand(argv)[0] === 'app-server';

/** Whether it is a `codex exec --ephemeral`, which saves no conversation and so has none of ours, however
 *  long it runs (47 at once here, 2026-12-23). One that resumes or forks a saved one is not taken for it. */
export function isEphemeral(argv: string[]): boolean {
	const [command, ...rest] = codexCommand(argv);
	const options = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest;
	return command === 'exec' && options.includes('--ephemeral') && !rest.includes('resume') && !rest.includes('fork');
}

/** The client this process is the launcher of: Codex's program under Node or Bun, whose one child is
 *  the native Codex with the very same arguments (as all 20 running here were, 2026-12-22). Undefined
 *  for any other process, whatever runs under it. */
function launcherOf({ pid, argv }: ClientProcess, found: Map<number, ClientProcess>, childPids?: number[]): number | undefined {
	if (!['node', 'bun'].includes(basename(argv[0])) || basename(argv[1] ?? '') !== 'codex') return undefined;
	const children = childPids ?? readdirSync(`/proc/${pid}/task`).flatMap((thread) => readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8').split(' ').filter(Boolean).map(Number));
	const child = children.length === 1 ? found.get(children[0]) : undefined;
	return child && basename(child.argv[0]) === 'codex' && JSON.stringify(child.argv.slice(1)) === JSON.stringify(argv.slice(2)) ? child.pid : undefined;
}

function look(pid: number, argv: string[], target: Target, claudeSessionsDir: string): ClientProcess {
	const run = { pid, ticks: startTicks(pid).ticks, argv };
	const agy = target.client === 'agy';
	const byName = argv.includes(target.id) || (agy && argv.some((arg) => /^--?(?:conversation|resume|r)=/.test(arg) && arg.slice(arg.indexOf('=') + 1) === target.id));
	try {
		const { open, named, agyDatabase } = conversationsOf(run, target, claudeSessionsDir);
		// What was read is this run's only when the PID is still its own.
		if (startTicks(pid).ticks !== run.ticks) return { ...run, open: [], state: 'unknown' };
		if (open.includes(target.id)) return { ...run, open, state: 'holds' };
		if (named) return { ...run, open, state: 'named' };
		if (open.length) return { ...run, open, state: 'other' };
		// agy 1.6.4 keeps a presence lock once it has a conversation, including one chosen in /resume.
		// A native launch with no selector and readable descriptors for neither file can be idle here.
		if (agy && !byName && !agyDatabase && basename(argv[0]) === 'agy' &&
			!argv.slice(1).some((arg) => /^--?(?:c|continue|conversation|r|resume|remote-agent)(?:=|$)/.test(arg)))
			return { ...run, open, state: 'other' };
	} catch (error) {
		if (ended(error)) throw error;
		return { ...run, open: [], state: byName ? 'named' : 'unknown' };
	}
	if (byName) return { ...run, open: [], state: 'named' };
	return { ...run, open: [], state: target.client === 'codex' && (isAppServer(argv) || isEphemeral(argv)) ? 'service' : 'unknown' };
}

const processUid = (pid: number): number =>
	Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]);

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
			const owner = processUid(pid);
			if (owner === uid) found.set(pid, look(pid, argv, target, claudeSessionsDir));
		} catch (error) {
			if (!ended(error)) throw error;
		}
	}
	for (const client of target.client === 'codex' ? found.values() : []) {
		if (client.open.length) continue;
		try {
			const runs = launcherOf(client, found);
			if (runs !== undefined) Object.assign(client, { state: 'launcher', runs });
		} catch (error) {
			if (!ended(error)) throw error;
			found.delete(client.pid);
		}
	}
	return found;
}

/** For pause cleanup when the old pane is gone, even when Herdr cannot place its process. */
export function agyAbsent(config: BoardConfig, id: string): boolean {
	try {
		return [...clientsOnHost({ id, client: 'agy' }, config).values()].every(({ state }) => state === 'other');
	} catch {
		return false;
	}
}

/** A thread can end after the task list is read while the process and its other threads run on. */
function pauseChildren(pid: number): number[] {
	const dir = `/proc/${pid}/task`;
	return readdirSync(dir).flatMap((thread) => {
		try {
			return readFileSync(join(dir, thread, 'children'), 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
		} catch (error) {
			if (!ended(error)) throw error;
			return [];
		}
	});
}

function pauseArgv(pid: number, descendant: boolean): string[] | null {
	try {
		return argvOf(pid);
	} catch (error) {
		if (!descendant || !denied(error)) throw error;
		// An inaccessible process of another user cannot hold this user's session. An inaccessible
		// process whose owner we cannot establish could still be a client.
		const owner = processUid(pid);
		if (Number.isSafeInteger(owner) && process.getuid && owner !== process.getuid()) return null;
		throw error;
	}
}

/** A native Claude or Codex run known to hold this conversation in the pane now. */
export async function pausedClientRun(config: BoardConfig, target: Target, pane: string): Promise<ProcessRun | undefined> {
	const info = await paneProcess(config, pane);
	if ('reason' in info) return;
	try {
		const foreground = new Set(info.foreground.map(({ pid }) => pid));
		const pending = new Set(foreground);
		const candidates = new Map<number, ClientProcess>();
		const children = new Map<number, number[]>();
		for (const pid of pending) {
			const descendant = !foreground.has(pid);
			try {
				const argv = pauseArgv(pid, descendant);
				if (!argv) continue;
				const candidate = isClient(argv, target.client);
				let childPids: number[];
				try {
					childPids = pauseChildren(pid);
				} catch (error) {
					if (descendant && !candidate && denied(error)) continue;
					throw error;
				}
				for (const child of childPids) pending.add(child);
				if (candidate) {
					candidates.set(pid, look(pid, argv, target, config.claudeSessionsDir));
					children.set(pid, childPids);
				}
			} catch (error) {
				if (!ended(error)) throw error;
			}
		}
		const holders: ProcessRun[] = [];
		for (const run of candidates.values()) {
			if (!stillRuns(run)) continue;
			if (run.state === 'holds') holders.push({ pid: run.pid, ticks: run.ticks });
			else if (run.state !== 'other' && run.state !== 'service' &&
				!(target.client === 'codex' && launcherOf(run, candidates, children.get(run.pid)))) return;
		}
		if (holders.length === 1 && stillRuns(holders[0])) return holders[0];
	} catch {
		// The pause can still proceed without a process it can later prove has exited.
	}
}

/** The original run has exited. A different run that could hold the same conversation vetoes recovery. */
export function noClientHolds(config: BoardConfig, target: Target): boolean {
	try {
		return [...clientsOnHost(target, config).values()].every(({ state }) =>
			state === 'other' || state === 'launcher' || state === 'service');
	} catch {
		return false;
	}
}

/** The pane the conversation runs in, and the runs that end with it. `linked`: hcom's entries of it. */
export interface HeldClient<Pane extends string | null = string> {
	pane: Pane;
	shellPid: number | null;
	processes: ProcessRun[];
	linked: string[];
	/** Clients nothing told the conversation of while this one had it open: not it, then. */
	unknown: ProcessRun[];
}

/** Walk parent links as well as foreground groups: an agent can be in a plain terminal pane. */
function processAncestors(pid: number): number[] {
	const pids: number[] = [];
	for (let current = pid; current > 0; current = startTicks(current).parentPid) pids.push(current);
	return pids;
}

const CLIENT_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', agy: 'Agy' };
/** The tab as Herdr shows it; its pane's ID when it has no name. */
const tabOf = (agent: HerdrAgent) => `Herdr ${agent.workspaceLabel ? `工作區「${agent.workspaceLabel}」的` : ''}分頁「${agent.tabPlace?.label || agent.pane}」`;
/** Where a process runs and since when, or that it cannot be read (it may have ended meanwhile). */
function folderOf(pid: number, { trustFiles: { home } }: BoardConfig): string {
	try {
		const folder = readlinkSync(`/proc/${pid}/cwd`);
		return `資料夾 ${home && (folder === home || folder.startsWith(`${home}/`)) ? `~${folder.slice(home.length)}` : folder}`;
	} catch {
		return '資料夾讀不到';
	}
}
function startOf(pid: number): string {
	try {
		return new Date(startedAt(pid)).toLocaleString('zh-TW', { timeZone: TIME_ZONE, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
	} catch {
		return '時間不明';
	}
}
const pidsOf = (clients: ProcessRun[]) => clients.map(({ pid }) => pid).join('、');
/** hcom's entries of the conversation on its link: name and pane. */
const linksOf = (agents: HcomAgent[], target: Target) => agents.filter((agent) => agent.sessionId === target.id && (target.client !== 'agy' || agent.client === 'agy') && isConnected(agent)).map((agent) => `${agent.name} ${agent.pane ?? ''}`).sort();
/** Two looks found the same runs in the same pane: PIDs alone may have been given to others since. */
export const sameClient = (one: HeldClient<string | null>, other: HeldClient<string | null>) => {
	const key = ({ pane, shellPid, processes }: HeldClient<string | null>) => JSON.stringify([pane, shellPid, processes.map(({ pid, ticks }) => `${pid} ${ticks}`).sort()]);
	return key(one) === key(other);
};

/**
 * Where the conversation's client runs, for a close: `gone` only when every client on the host is
 * shown to run something else and neither hcom nor Herdr says it runs; or why it must not be closed.
 * The pane is one Herdr lists this client in, with one process that has this conversation open, and
 * no other, and no other client in it but its launcher and what it started. The host is looked at last.
 */
export const findHeld = (board: Board, target: Target, act: Act, check?: { inventoryBeforeScan: true }): Promise<HeldClient<string | null> | { gone: true } | { refuse: string }> => find(board, target, act, check);

/**
 * The same for a message (#1014): the pane to type it into, `gone` when the conversation may be resumed,
 * or why neither can be told. What only hcom or Herdr still lists does not count here: the wake has
 * asked them itself.
 */
export async function findRunning(board: Board, target: Target, check?: RunningCheck): Promise<HeldClient | { gone: true } | { unsure: string }> {
	if (!CLIENTS.includes(target.client)) return { gone: true };
	const found = await find(board, target, null, check);
	return 'refuse' in found ? { unsure: found.why } : found;
}

const NOT_SEEN = '找不到它的程序';

async function readAllPanes(config: BoardConfig) {
	const all = await openPanes(config);
	if ('reason' in all) return all;
	return { panes: await Promise.all(all.panes.map(({ id }) => paneProcess(config, id))) };
}

/** `act` null: for a message. `why` is the reason alone, without what a close tells to do. */
type FindResult<Pane extends string | null> = HeldClient<Pane> | { gone: true } | { refuse: string; why: string };
function find(board: Board, target: Target, act: null, check?: RunningCheck): Promise<FindResult<string>>;
function find(board: Board, target: Target, act: Act, check?: { inventoryBeforeScan: true }): Promise<FindResult<string | null>>;
async function find(board: Board, target: Target, act: Act | null, check?: RunningCheck & { inventoryBeforeScan?: true }): Promise<FindResult<string | null>> {
	const { config } = board;
	const ending = check?.ending;
	const refuse = (why: string, next = RETRY) => ({ refuse: act ? tell(why, act, next) : why, why });
	if (!CLIENTS.includes(target.client)) return { why: '看板認不出這個 client 在跑哪段對話', refuse: `看板認不出 ${target.client || '這個 client'} 在跑哪段對話，所以沒有關閉。請自己結束它；回報滿 7 天封存後，卡片會自己離開。` };
	const [herdr, hcom, { paused }] = await Promise.all([listHerdrAgents(config), listAgents(config), board.sources()]);
	if (!herdr.ok) return refuse(herdr.reason);
	if (!hcom.ok) return refuse(hcom.reason);
	const infos = await Promise.all(herdr.agents.filter((agent) => agent.client === target.client).map(async (agent) => ({ agent, info: await paneProcess(config, agent.pane) })));
	// The final outside-Herdr check must see any holders or conversations created during pane reads.
	const checkedPanes = check?.inventoryBeforeScan ? await readAllPanes(config) : undefined;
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
		return refuse(`看不出它的程序還在不在（${(error as Error).message}）`);
	}
	const clients = [...onHost.values()].filter(({ state, open, pid, ticks }) =>
		!(state === 'holds' && open.length === 1 && ending?.pid === pid && ending.ticks === ticks));
	const holders = clients.filter(({ state }) => state === 'holds');
	/** A process as the user can recognise it. */
	const about = ({ pid }: ProcessRun) => {
		const place = places.find(({ pids }) => pids.includes(pid));
		return `${folderOf(pid, config)}，${startOf(pid)} 啟動，${place ? `在 ${tabOf(place.agent)}` : '不在 Herdr 的分頁裡'}（PID ${pid}）`;
	};
	const unsure = clients.filter(({ state }) => state === 'named' || (state === 'unknown' && (!holders.length || check?.refuseUnknown)));
	if (unsure.length) {
		return { why: `有 ${unsure.length} 個 ${CLIENT_NAME[target.client]} 看不出在跑哪段對話，可能就是它：${unsure.map(about).join('；')}`, refuse: `有 ${unsure.length} 個 ${CLIENT_NAME[target.client]} 看不出在跑哪段對話，可能就是它，所以沒有關閉：${unsure.map(about).join('；')}。是你開的，就讓它正常結束，再按一次關閉；不確定就別動它，卡片先留著。` };
	}
	if (!holders.length) {
		if (!act) return { gone: true };
		const linked = hcom.agents.find((agent) => agent.sessionId === target.id && (target.client !== 'agy' || agent.client === 'agy') && isConnected(agent));
		if (linked) return { why: NOT_SEEN, refuse: `hcom 還列著這段對話，但找不到它的程序，所以沒有關閉。請稍後再按一次關閉；一直這樣，就在終端機執行 hcom stop ${linked.name}，再按一次關閉。` };
		const shown = herdr.agents.find((agent) => agent.sessionId === target.id && (target.client !== 'agy' || agent.client === 'agy'));
		if (shown) return { why: NOT_SEEN, refuse: `${tabOf(shown)}還列著這段對話，但找不到它的程序，所以沒有關閉。請看那個分頁，確定結束了就自己關掉它，再按一次關閉。` };
		if (paused.has(target.id)) return { why: NOT_SEEN, refuse: `它暫停通訊中，但找不到它的程序，所以沒有關閉。請到 Herdr 看它原本的分頁，確定結束了就自己關掉它，再按一次關閉。` };
		return { gone: true };
	}
	const mine = places.filter(({ pids }) => holders.some(({ pid }) => pids.includes(pid)));
	if (mine.some(({ agent }) => isOwnPane(config, agent.pane))) return refuse('它在看板自己所在的窗格裡', (again) => `不要結束它或關掉看板的窗格，看板會一起停。請先把看板改到別的窗格執行，${again}`);
	if (holders.length > 1 || mine.length > 1) return { why: `這段對話同時有 ${holders.length} 個程序在跑：${holders.map(about).join('；')}`, refuse: `這段對話同時有 ${holders.length} 個程序在跑，所以沒有關閉：${holders.map(about).join('；')}。請把多開的正常結束，只留一個或全部結束，再按一次關閉。` };
	const [holder] = holders;
	const linkState = {
		linked: linksOf(hcom.agents, target),
		unknown: clients.filter(({ state }) => state === 'unknown').map(({ pid, ticks }) => ({ pid, ticks }))
	};
	if (!mine.length) {
		if (unreadPanes.length) return refuse(`它的程序還在執行（PID ${holder.pid}），但有窗格讀不到（${unreadPanes[0]}）`);
		if (!act) return refuse(`它還在執行，但不在 Herdr 的分頁裡：${about(holder)}`);
		if (holder.open.length > 1) return refuse(`程序 ${holder.pid} 還開著別的對話`);
		const all = checkedPanes ?? await readAllPanes(config);
		if ('reason' in all) return refuse(all.reason);
		const { panes } = all;
		const unread = panes.find((info) => 'reason' in info);
		if (unread && 'reason' in unread) return refuse(`有窗格讀不到（${unread.reason}）`);
		const { pid, ticks } = holder;
		try {
			const parents = processAncestors(pid);
			if (panes.some((info) => !('reason' in info) && (
				(info.shellPid !== null && parents.includes(info.shellPid)) ||
				info.foreground.some((entry) => parents.includes(entry.pid))
			))) return refuse('它還在 Herdr 的窗格裡，但看板無法確認能安全關閉');
			if (target.client === 'codex' && isAppServer(holder.argv))
				return refuse('這段對話由 Codex 的背景服務開著，看板無法確認要結束哪個程序');
			if (processAncestors(process.pid).includes(pid)) return refuse('看板是在這個程序底下啟動的');
			const processes = [{ pid, ticks }];
			// The PTY wrapper exits when its client does. Track it for confirmation without signalling it.
			const launch = clients.find(({ runs }) => runs === pid);
			const parent = parents[launch?.pid === parents[1] ? 2 : 1];
			if (parent) {
				const { ticks: parentTicks } = startTicks(parent);
				const [program, command, tool] = argvOf(parent);
				if (basename(program ?? '') === 'hcom' && command === 'pty' && tool === target.client)
					processes.push({ pid: parent, ticks: parentTicks });
			}
			return { pane: null, shellPid: null, processes, ...linkState };
		} catch {
			return refuse('無法確認程序的位置或身分');
		}
	}
	const [{ agent, shellPid, pids }] = mine;
	const { pane } = agent;
	const tab = `${tabOf(agent)}（PID ${holder.pid}）`;
	const closeItself = '請自己在 Herdr 關掉那個分頁，再按一次關閉。';
	if (holder.open.length > 1) return { why: `${tab}除了這段對話，還開著別的對話`, refuse: `${tab}除了這段對話，還開著別的對話，所以沒有關閉。等裡面的對話都做完，${closeItself}` };
	let others: boolean;
	try {
		// Another client of the same kind may have a conversation of its own, whoever started it; one of
		// another kind is the holder's own only when it runs under it.
		const under = tree(holder.pid);
		others = pids.some((pid) => {
			if (pid === holder.pid) return false;
			try {
				const client = onHost.get(pid);
				if (client) return client.runs !== holder.pid;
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
		return refuse(`看不出 ${tab}裡有哪些程序（${(error as Error).message}）`);
	}
	const shared =
		others ||
		(agent.sessionId !== null && agent.sessionId !== target.id) ||
		herdr.agents.some((other) => other !== agent && other.pane === pane) ||
		hcom.agents.some((other) => other.pane === pane && (other.sessionId !== target.id || (target.client === 'agy' && other.client !== 'agy')) && isConnected(other));
	if (shared) return { why: `${tab}裡還有別的 Agent`, refuse: `${tab}裡還有別的 Agent，所以沒有關閉。等裡面都做完，${closeItself}` };
	const processes = pids.flatMap((pid) => onHost.get(pid) ?? []).map(({ pid, ticks }) => ({ pid, ticks }));
	return { pane, shellPid, processes, ...linkState };
}

/** Whether no client may have the conversation open now that `closed` has ended: null then, otherwise
 *  why that cannot be said. hcom and Herdr go on listing an ended client for seconds, so what they
 *  list as before does not count, nor does a client unknown before; anything new does. */
export async function whyNotOver(board: Board, target: Target, closed: HeldClient<string | null>): Promise<string | null> {
	const [herdr, hcom] = await Promise.all([listHerdrAgents(board.config), listAgents(board.config)]);
	if (!herdr.ok) return herdr.reason;
	if (!hcom.ok) return hcom.reason;
	if (linksOf(hcom.agents, target).some((entry) => !closed.linked.includes(entry))) return 'hcom 說這段對話又在別處執行';
	if (herdr.agents.some((agent) => agent.sessionId === target.id && (target.client !== 'agy' || agent.client === 'agy') && agent.pane !== closed.pane)) return 'Herdr 說這段對話又在別的窗格執行';
	try {
		const left = [...clientsOnHost(target, board.config).values()].filter(
			({ state, pid, ticks }) => state === 'holds' || state === 'named' || (state === 'unknown' && !closed.unknown.some((before) => before.pid === pid && before.ticks === ticks))
		);
		return left.length ? `還有程序在跑這段對話，或看不出在跑哪段（PID ${pidsOf(left)}）` : null;
	} catch (error) {
		return `看不出還有沒有程序在跑它（${(error as Error).message}）`;
	}
}

/** Which of these runs are still there. */
export const runsLeft = (processes: ProcessRun[]): ProcessRun[] => processes.filter(stillRuns);
