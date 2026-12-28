// Ending a client hcom has no PID for, for a switch or a close. `hcom start --as` (a resumed link,
// or an agent that took its name back) registers the agent again without its PID, launch arguments
// and pane; `hcom kill` then refuses it, and changes nothing. `hcom stop` alone would leave the
// client running, and a resume after it would be a second one on the same session. So the client is
// ended as the board's restart does (`relink.ts`, the same checks in `client-exit.ts`): `hcom stop`,
// `/exit` in its input box, and it counts as ended only once its own processes are, by PID and start
// time, and its pane is closed or back at a waiting shell. Herdr's list does not tell: it has an ended
// client for seconds. The pane is then closed, as `hcom kill` does, so what follows is the same.
// Everything that can refuse is asked before the first step and again just before `/exit`.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import type { Board } from './board.ts';
import { afterStop, busyNow, claudeNotAtInput, EXIT_WAIT_MS, notEmptyNow, ONE_AGENT_NAME, POLL_MS, startTicks } from './client-exit.ts';
import { isOwnPane } from './config.ts';
import type { ExternalResult } from './external.ts';
import { readTranscript, readTrackedPid } from './helper.ts';
import { listAgents, stopAgent, type HcomAgent } from './hcom.ts';
import { agentCommand, closePane, listHerdrAgents, paneProcess, paneWorkspace, type PaneProcess } from './herdr.ts';
import { clearOrdinaryPause, clearPause, isConnected, isEventWait, pausing, readPauses, writePause } from './paused.ts';
import { clientGone, isClient, isIdleShell, judgeHooks, relinkable } from './process-hooks.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The agent's HCOM name, and the same without its tag, as hcom names it in its own data. */
const namesOf = (agent: Pick<HcomAgent, 'name' | 'tag'>) => [agent.name, agent.tag && agent.name.startsWith(`${agent.tag}-`) ? agent.name.slice(agent.tag.length + 1) : agent.name];

/** Whether `hcom kill` refused this agent because it has no PID for it (hcom 0.7.31): its exact
 *  words, which name the agent without its tag. Any other failure, or a time-out, is not this. */
export function noTrackedPid(run: ExternalResult, agent: Pick<HcomAgent, 'name' | 'tag'>): boolean {
	return run.ended === 'exit' && run.code === 1 && namesOf(agent).some((name) => run.failure === `Error: No tracked PID for '${name}' — use 'hcom stop ${name}' instead`);
}

/** Whether hcom's own record has a PID for the agent (`readTrackedPid`), read-only. `none` lets every
 *  check that can refuse come before anything changes the layout; it never starts the ending itself,
 *  only `hcom kill`'s own refusal does. */
export const pidLook = (board: Board, id: string, agent: Pick<HcomAgent, 'name' | 'tag'>) => readTrackedPid(board.config, id, [...new Set(namesOf(agent))]);

/** The same in the error of a switch an earlier board left `stop-failed`. */
export const saysNoTrackedPid = (error: string | null) => /Error: No tracked PID for '[^']+' — use 'hcom stop [^']+' instead$/.test(error ?? '');

/** What is being done, as the reasons name it: `again` is how to try once more. */
export interface Act {
	name: '切換' | '關閉';
	again: string;
	/** What to do once the user has seen that it ended. */
	onceEnded: string;
}

/** One run of a process: its PID can be given to another process later, with another start. */
export interface ProcessRun {
	pid: number;
	ticks: number;
}

/** What has to be gone before the client counts as ended, and which pane is closed then. */
export interface Ending {
	shellPid: number | null;
	processes: ProcessRun[];
}

export interface UntrackedClient extends Ending {
	id: string;
	client: string;
	pane: string;
	/** Its session log, to see its background subagents; null when it has none yet. */
	log: string | null;
	/** The command line of the client itself. */
	argv: string[];
}

/** Whether this run of the process still runs. One that cannot be told counts as running. */
export function stillRuns({ pid, ticks }: ProcessRun): boolean {
	try {
		const now = startTicks(pid);
		return now.ticks === ticks && now.state !== 'Z' && now.state !== 'X';
	} catch (error) {
		return !['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
	}
}

export const argvOf = (pid: number) => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, -1);

/** A process and all under it. `hcom pty` starts its client from a thread, so every one is asked. */
export function tree(pid: number): number[] {
	const children = readdirSync(`/proc/${pid}/task`).flatMap((thread) => readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8').split(' ').filter(Boolean).map(Number));
	return [pid, ...children.flatMap((child) => {
		try {
			return tree(child);
		} catch {
			// Ended meanwhile; the client itself is looked for below.
			return [];
		}
	})];
}

/** Whether this environment is of another Herdr server than `socket`'s: pane IDs are one server's
 *  own. Only when both sockets are there and are not the same one; otherwise it may be this one's. */
function otherServer(env: string[], socket: string): boolean {
	const given = env.find((entry) => entry.startsWith('HERDR_SOCKET_PATH='))?.slice('HERDR_SOCKET_PATH='.length);
	if (!given) return false;
	try {
		return realpathSync(given) !== realpathSync(socket);
	} catch {
		return false;
	}
}

/** Whether a client is left that may be this session's: under the pane's shell, background jobs
 *  included, or anywhere on the host when it was started in this pane or names the session (one whose
 *  launcher ended is no longer under the shell). This has to show that there is none, so anything
 *  that cannot be read throws, but for a process that ended and another user's. */
function clientLeft(target: { id: string; client: string }, pane: string, shellPid: number, socket: string): boolean {
	const under = (pid: number): boolean =>
		isClient(argvOf(pid), target.client) ||
		readdirSync(`/proc/${pid}/task`).some((thread) => readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8').split(' ').filter(Boolean).some((child) => under(Number(child))));
	if (under(shellPid)) return true;
	return readdirSync('/proc').filter((name) => /^\d+$/.test(name)).some((pid) => {
		try {
			const argv = argvOf(Number(pid));
			if (!isClient(argv, target.client)) return false;
			if (argv.includes(target.id)) return true;
			const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
			return env.includes(`HERDR_PANE_ID=${pane}`) && !otherServer(env, socket);
		} catch (error) {
			if (['ENOENT', 'ESRCH', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
			throw error;
		}
	});
}

/** The client's processes in the pane, its own first: `hcom pty` runs it on a terminal of its own, so
 *  the pane's foreground does not list it; Codex is one under Node and one under that. */
export function clientsIn(info: PaneProcess, client: string): { pid: number; ticks: number; parentPid: number; argv: string[] }[] {
	const pids = [...new Set(info.foreground.flatMap(({ pid, argv }) => {
		try {
			// Verify the reported program before descending. A reused PID can put
			// an unrelated client's process tree behind an old Herdr entry.
			if (!argv[0] || !isClient(argvOf(pid), basename(argv[0]))) return [];
			return tree(pid);
		} catch {
			return [];
		}
	}))];
	return pids.flatMap((pid) => {
		try {
			const argv = argvOf(pid);
			if (!isClient(argv, client)) return [];
			const { ticks, parentPid } = startTicks(pid);
			return [{ pid, ticks, parentPid, argv }];
		} catch {
			return [];
		}
	});
}

/** What the user can do next, by what it takes; each ends with how to try again (`Act.again`). Only
 *  what ends by itself is waited for, and a question to the user is theirs to answer. */
type NextStep = (again: string) => string;
const WAIT: NextStep = (again) => `等它停下${again}`;
const DECIDE: NextStep = (again) => `請到 Herdr 看它在等什麼，由你決定並回應，等它閒置後${again}`;
const LOOK_FIRST: NextStep = (again) => `先不要輸入或結束它；請到 Herdr 看它的畫面，需要你決定就自己處理，等它閒置後${again}`;
export const RETRY: NextStep = (again) => `先不要結束它，稍後${again}`;
/** Where it runs is not sure, so nothing may be ended or closed. Herdr lists an ended client for a
 *  few seconds, so waiting may settle it. */
export const UNSURE_PLACE: NextStep = (again) => `先不要結束或關閉任何窗格；稍後${again}，還是一樣就到 Herdr 比對對話內容，分不出來就都留著`;
/** Two may be running: what is typed goes to one of them. */
const TWO_PLACES: NextStep = (again) => `先不要輸入，也不要結束或關閉任何一個；稍後${again}，還是一樣就到 Herdr 比對對話內容，分不出來就都留著`;
/** Trying again does not help. */
const BY_USER: NextStep = () => '先不要結束或關閉任何窗格；到 Herdr 比對對話內容，確認是它才自己處理，分不出來就留著';

/** One reason, what was not done, then the next step. */
export const tell = (why: string, act: Act, next: NextStep) => `${why}，沒有${act.name}；${next(act.again)}。`;

/** The reason when hcom has it as anything but `listening`. */
export const notListening = (status: string | null, act: Act, done = '') =>
	status === 'active'
		? tell(`它正在工作${done}`, act, WAIT)
		: status === 'blocked'
			? tell(`它停在需要核准的確認畫面${done}`, act, DECIDE)
			: tell(`hcom 說不出它現在的狀態，不確定它有沒有在工作${done}`, act, LOOK_FIRST);

/** Why something cannot be told, what to do then, and the panes it is about (none is said to be the one). */
interface Unsure {
	why: string;
	next: NextStep;
	panes?: string[];
}

/** The steps when the board's own pane is, or may be, the one: whatever is ended or closed there ends
 *  the board too. While it is not sure, that goes for every pane. */
const OWN_PANE: NextStep = (again) => `不要結束它或關掉看板的窗格，看板會一起停。請先把看板改到別的窗格執行，${again}`;
const OWN_PANE_AMONG: NextStep = (again) => `先不要輸入，也不要結束或關閉任何窗格，看板可能會一起停。請先把看板改到別的窗格執行，${again}`;

/** The reason for what cannot be told: the board's own pane among its panes comes first. */
const tellUnsure = (board: Board, { why, next, panes = [] }: Unsure, act: Act) =>
	panes.some((pane) => isOwnPane(board.config, pane)) ? tell(`${why}，而且牽涉到看板自己的窗格`, act, OWN_PANE_AMONG) : tell(why, act, next);

/** The one pane Herdr runs this session in, with nothing else of hcom's or Herdr's in it; or why
 *  that cannot be told. `stopped`: hcom must not list the session any more. */
async function soleSpot(board: Board, id: string, client: string, hcomPane: string | null, stopped: boolean): Promise<{ pane: string } | Unsure> {
	const [herdr, hcom] = await Promise.all([listHerdrAgents(board.config), listAgents(board.config)]);
	if (!herdr.ok) return { why: herdr.reason, next: RETRY };
	if (!hcom.ok) return { why: hcom.reason, next: RETRY };
	const found = herdr.agents.filter((agent) => agent.sessionId === id);
	if (!found.length) return { why: 'Herdr 的清單上沒有這段對話，找不到它的窗格', next: UNSURE_PLACE };
	if (found.length > 1) {
		const panes = found.map((agent) => agent.pane);
		return { why: `Herdr 有 ${found.length} 個窗格在跑這段對話（${panes.join('、')}）`, next: TWO_PLACES, panes };
	}
	const { pane } = found[0];
	if (found[0].client !== client) return { why: `Herdr 說這段對話在窗格 ${pane}，但那裡跑的是 ${found[0].client}`, next: UNSURE_PLACE, panes: [pane] };
	if (hcomPane !== null && hcomPane !== pane) return { why: `查到的窗格不一致（${hcomPane}、${pane}）`, next: UNSURE_PLACE, panes: [hcomPane, pane] };
	const shared = herdr.agents.some((agent) => agent !== found[0] && agent.pane === pane) || hcom.agents.some((agent) => agent.pane === pane && agent.sessionId !== id && isConnected(agent));
	if (shared) return { why: `Herdr 說這段對話在窗格 ${pane}，但那裡還有別的 Agent`, next: UNSURE_PLACE, panes: [pane] };
	if (stopped && hcom.agents.some((agent) => agent.sessionId === id)) return { why: '它剛剛又接上 hcom，程序可能換了', next: UNSURE_PLACE, panes: [pane] };
	return { pane };
}

/** Why `/exit` must not be typed into its input box now; null when it may be. The session log, the
 *  slow one, is read first and its input box last: a draft typed meanwhile must not be sent. */
async function whyNotExit(board: Board, client: UntrackedClient, act: Act): Promise<string | null> {
	const input = client.client === 'claude' ? await claudeNotAtInput(board, client.pane, client.log, () => client.processes[0].pid) : null;
	if (input?.kind === 'uncounted') return tell(`讀不到它的對話紀錄（${input.why}），不知道有沒有背景 subagent 在跑`, act, RETRY);
	if (input?.kind === 'unread') return tell(`${input.why}，不知道它是不是停在輸入框`, act, RETRY);
	if (input) return tell(input.why, act, { subagents: () => '等它們跑完再按', dialog: DECIDE, unknown: LOOK_FIRST }[input.kind]);
	const busy = await busyNow(board, client.id, client.pane);
	if (busy) return tell(busy.why, act, { unread: RETRY, working: WAIT, blocked: DECIDE, unknown: LOOK_FIRST }[busy.kind]);
	const box = await notEmptyNow(board, client.client, client.pane);
	if (box?.kind === 'unknown') return tell('看不出它的輸入框是不是空的（可能有草稿，也可能在等你決定）', act, (again) => `先不要輸入；請到 Herdr 看它的畫面，在等你決定就自己處理，有草稿就先存好再清空，然後${again}`);
	return box && tell(box.why, act, box.kind === 'unread' ? RETRY : (again) => `清空輸入框${again}`);
}

/**
 * The client to end, with every check that can refuse made and nothing done yet; or why not.
 * `listed` is its entry in hcom's list, null once it is off it.
 */
export async function findUntracked(board: Board, target: { id: string; client: string }, listed: HcomAgent | null, act: Act): Promise<UntrackedClient | { refuse: string }> {
	const { config } = board;
	const { id, client } = target;
	const unsure = (why: string, next: NextStep, panes?: string[]) => ({ refuse: tellUnsure(board, { why, next, panes }, act) });
	if (!relinkable(client)) return unsure(`看板不會結束 ${client || '這個 client'}`, BY_USER);
	if (listed && listed.sessionId !== id) return unsure('hcom 記的是另一段對話', UNSURE_PLACE);
	if (listed && !ONE_AGENT_NAME.test(listed.name)) return unsure(`HCOM 名稱 ${listed.name} 會被 hcom 當成多個 Agent`, BY_USER);
	if (listed && listed.status !== 'listening') return { refuse: notListening(listed.status, act) };
	const spot = await soleSpot(board, id, client, listed?.pane ?? null, listed === null);
	if ('why' in spot) return { refuse: tellUnsure(board, spot, act) };
	const { pane } = spot;
	if (isOwnPane(config, pane)) return { refuse: tell('它在看板自己所在的窗格裡', act, OWN_PANE) };
	const info = await paneProcess(config, pane);
	if ('reason' in info) return unsure(info.reason, RETRY);
	const hooks = judgeHooks(info, client);
	if (hooks === 'none') return { refuse: `它的程序不是經 hcom 啟動的，沒有${act.name}；請先在 Herdr 分頁按它的「重新啟動並接回 HCOM」。` };
	const processes = clientsIn(info, client);
	if (hooks === 'unknown' || !processes.length) return unsure(`Herdr 說這段對話在窗格 ${pane}，但那裡找不到它的程序`, UNSURE_PLACE);
	const read = await readTranscript(config, client, id);
	if (!read.ok && !read.missing) return unsure(`讀不到它的對話紀錄（${read.reason}）`, RETRY);
	const found: UntrackedClient = {
		id,
		client,
		pane,
		log: read.ok ? read.path : null,
		argv: processes[0].argv,
		shellPid: info.shellPid,
		processes: processes.map(({ pid, ticks }) => ({ pid, ticks }))
	};
	const why = await whyNotExit(board, found, act);
	return why ? { refuse: why } : found;
}

/** Why the client found is not what runs in its pane now, or may not be ended now; null when it may.
 *  Where it runs comes first, then its state and input box (`whyNotExit`), and the last look, at its
 *  processes, waits for nothing: what could change soonest is checked last. */
async function whyNotNow(board: Board, found: UntrackedClient, act: Act): Promise<string | null> {
	const [spot, info] = await Promise.all([soleSpot(board, found.id, found.client, null, true), paneProcess(board.config, found.pane)]);
	const why = await whyNotExit(board, found, act);
	const unsure = (why: string, next: NextStep, panes?: string[]) => tellUnsure(board, { why, next, panes }, act);
	if ('why' in spot) return tellUnsure(board, spot, act);
	if (spot.pane !== found.pane) return unsure(`查到的窗格剛剛變了（${found.pane}、${spot.pane}）`, UNSURE_PLACE, [found.pane, spot.pane]);
	if ('reason' in info) return unsure(info.reason, RETRY);
	if (why) return why;
	const same = info.shellPid === found.shellPid && clientsIn(info, found.client)[0]?.pid === found.processes[0].pid && found.processes.every(stillRuns);
	return same ? null : unsure('它的程序剛剛換了', UNSURE_PLACE);
}

/** Close the pane an ended client left, when its shell is the one the client ran under and nothing
 *  but a waiting shell is in front; null once asked to (or closed already), otherwise why not. */
async function closeLeftPane(board: Board, pane: string, shellPid: number | null): Promise<string | null> {
	const info = await paneProcess(board.config, pane);
	if ('reason' in info) return info.missing ? null : info.reason;
	if (isOwnPane(board.config, pane) || info.shellPid !== shellPid || !info.foreground.length || !info.foreground.every((running) => isIdleShell(running.argv))) {
		return '原本的窗格裡已經在跑別的程式';
	}
	const closed = await closePane(board.config, pane);
	return closed.ok ? null : `原本的窗格沒有關掉：${closed.reason}`;
}

/** Take back the CMD tab opened to keep a workspace: only while another pane keeps it, by a count made
 *  now, as the agent's own pane may have gone meanwhile. Whether it was closed. */
export async function takeBackTab(board: Board, pane: string): Promise<boolean> {
	const place = await paneWorkspace(board.config, pane);
	return place !== null && !('reason' in place) && place.panes > 1 && (await closeOpened(board, pane));
}

/** Close a pane the board opened itself a moment ago, while nothing but a waiting shell is in it.
 *  Whether it was closed. */
export async function closeOpened(board: Board, pane: string): Promise<boolean> {
	const info = await paneProcess(board.config, pane);
	if ('reason' in info || !info.foreground.length || !info.foreground.every((running) => isIdleShell(running.argv))) return false;
	return (await closePane(board.config, pane)).ok;
}

/** How ending the client went. `untouched`: nothing was done, not even `hcom stop`. `unsure`: it
 *  cannot be told whether the client ended. */
export type Ended = { ended: true } | { ended: false; untouched?: boolean; unsure?: boolean; reason: string };

/** What has to be done right before the ended client's pane is closed: a close opens the CMD tab
 *  that keeps its workspace there. Why the pane must stay; null when it may be closed. */
export type BeforeClose = () => Promise<string | null>;

/**
 * End the client: take it off hcom under `name` (null when it already is off), then `/exit`, then
 * wait until it is gone, then close its pane, after `beforeClose`. A pause record is kept from before
 * the stop until its pane is closed, as a pause does: it is the way back to its name if the client is
 * left running. `left` takes the place of `act` in the reasons once it is off hcom.
 */
export async function endUntracked(board: Board, found: UntrackedClient, name: string | null, act: Act, left: Act, beforeClose?: BeforeClose): Promise<Ended> {
	const { config } = board;
	const { id, pane } = found;
	if (name !== null) {
		const before = readPauses(config.pausedDir).get(id);
		const recorded = before !== undefined;
		pausing.add(id);
		try {
			if (!isEventWait(before)) {
				try {
					writePause(config.pausedDir, { session_id: id, hcom_name: name, client: found.client, pane, paused_at: new Date().toISOString(), untracked: true });
				} catch (error) {
					return { ended: false, untouched: true, reason: tell(`暫停紀錄寫不進去（${(error as Error).message}）`, act, (again) => `先不要結束它，修好後${again}`) };
				}
			}
			// Right before the stop: the checks took time, and the name may be another session's by now.
			const list = await listAgents(config);
			const listed = list.ok ? list.agents.find((agent) => agent.name === name) : undefined;
			if (listed?.sessionId !== id || listed.status !== 'listening') {
				try {
					if (!recorded) clearPause(config.pausedDir, id);
				} catch {
					// A later read removes it, as it is still on its link.
				}
				const kept = '（它的程序和連線都沒有動）';
				const reason = !list.ok
					? tell(`讀不到 hcom 的 Agent 清單（${list.reason}）${kept}`, act, RETRY)
					: listed?.sessionId === id
						? notListening(listed.status, act, kept)
						: tell(`@${name} 剛剛不是這段對話了${kept}`, act, (again) => `先不要結束它，重新整理後${again}`);
				return { ended: false, untouched: true, reason };
			}
			const stop = await stopAgent(config, name);
			const after = await afterStop(board, id, stop);
			if (after === 'linked') {
				try {
					if (!recorded) clearPause(config.pausedDir, id);
				} catch {
					// Still on its link, so a later read removes it.
				}
				return { ended: false, untouched: true, reason: `沒辦法讓它離開 hcom${stop.failure ? `（${stop.failure}）` : ''}，它的程序和連線都沒有動，沒有${act.name}；請${act.again.replace(/^再/, '稍後再')}。` };
			}
			if (after !== 'stopped') {
				return { ended: false, unsure: true, reason: `無法確認它有沒有離開 hcom（${after.reason}），它的程序沒有動，沒有${act.name}；先不要結束它，等 hcom 的清單讀得到${left.again}。` };
			}
		} finally {
			pausing.delete(id);
		}
	}
	const why = await whyNotNow(board, found, left);
	if (why) return { ended: false, reason: `${why}它已經離開 hcom，收不到別的 Agent 的訊息。` };
	const exit = await agentCommand(config, ['prompt', pane, '/exit']);
	if (!exit.ok && !exit.timedOut) {
		return { ended: false, reason: `Herdr 沒有送出 /exit（${exit.reason}），沒有${act.name}。它已經離開 hcom，但還在原窗格執行；請到 Herdr 看它的畫面，需要你決定就自己處理，等它停在空的輸入框${left.again}。` };
	}
	const until = Date.now() + EXIT_WAIT_MS;
	while (found.processes.some(stillRuns) || !(await clientGone(config, pane))) {
		if (Date.now() >= until) {
			const seen = found.processes.some(stillRuns) ? '它的程序還在' : '它的程序已經結束，但原窗格在跑別的程式';
			return { ended: false, unsure: true, reason: `送出 /exit 後等了 ${EXIT_WAIT_MS / 1000} 秒，${seen}，沒有啟動新程序；請到 Herdr 看窗格 ${pane}，確定它結束後${left.onceEnded}。` };
		}
		await sleep(POLL_MS);
	}
	const stay = await beforeClose?.();
	if (stay) return { ended: false, unsure: true, reason: `它已經結束，但${stay}，原本的窗格 ${pane} 沒有關，以免工作區跟著關掉；請到 Herdr 看那個窗格，要關就先在同一個工作區開好別的分頁。` };
	const kept = await closeLeftPane(board, pane, found.shellPid);
	if (kept) return { ended: false, unsure: true, reason: `它已經結束，但${kept}，沒有啟動新程序；請到 Herdr 看窗格 ${pane}，確定沒有在跑它後${left.onceEnded}。` };
	try {
		clearOrdinaryPause(config.pausedDir, id);
	} catch {
		// Its pane is gone, so a later read removes it.
	}
	return { ended: true };
}

/**
 * Whether a client that is off hcom's list, and not shown by Herdr, has ended though its pane was
 * never closed (the board stopped halfway, or the user ended it by hand). With the processes the
 * board recorded (`ending`) they must be gone; the pane is then closed if it is still that shell's,
 * and left alone when another session runs there, by Herdr (`other`). Without them nothing tells a
 * client put in the background from one that ended, so none may be left (`clientLeft`), and another
 * session there is refused. True, or why that cannot be told.
 */
export async function endedByNow(board: Board, target: { id: string; client: string }, pane: string, ending: Ending | undefined, other: boolean): Promise<true | string> {
	if (ending?.processes.some(stillRuns)) return '它的舊程序還在執行';
	if (ending && other) return true;
	if (other) return '原本的窗格現在跑的是另一段對話，看板也沒有記下它的舊程序';
	const info = await paneProcess(board.config, pane);
	if ('reason' in info) return info.missing ? true : info.reason;
	if (!ending) {
		try {
			if (info.shellPid === null || clientLeft(target, pane, info.shellPid, board.config.herdrSocket)) return '原本的窗格裡還有 client 的程序（可能在背景）';
		} catch (error) {
			return `看不出原本的窗格裡還有什麼程序：${(error as Error).message}`;
		}
	}
	if (!info.foreground.length || !info.foreground.every((running) => isIdleShell(running.argv))) return '原本的窗格還在跑別的程式，或看不出在跑什麼';
	return ending ? ((await closeLeftPane(board, pane, ending.shellPid)) ?? true) : true;
}
