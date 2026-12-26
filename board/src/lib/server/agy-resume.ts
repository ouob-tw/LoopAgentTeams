// Bringing an agy (Antigravity) conversation back without widening what it may do (#1096). Every path
// that resumes one goes through `prepareAgyResume` and `resumeAgy`: a wake, 接回 of a closed agent and
// an automation's fix round today. A path that stops one first asks `findAgy`, then `agyGone`.
//
// What a conversation may do is two things, kept apart: its mode, which Shift+Tab changes, and whether
// it skips approvals, which only its launch arguments give. agy 1.6.4 forgets the mode on a resume and
// starts in the settings' one (`auto` unless set), and its screen shows the mode only until something
// is typed. So both come from the status line recorder (`scripts/usage-recorder.sh`), which writes them
// under the conversation's ID with the PID of the agy that said so.
//
// The resume goes without the user's text: that is typed in only after the new process was seen to hold
// the conversation, in one pane, with the same mode and the same skip as before.
import { readFileSync } from 'node:fs';
import type { Board } from './board.ts';
import type { BoardConfig } from './config.ts';
import { agyGuarded } from './agy-guard.ts';
import { EXIT_WAIT_MS, ONE_AGENT_NAME, POLL_MS } from './client-exit.ts';
import { killAgent, listAgents, resumeAgent, storedLaunchArgs, type LaunchResult } from './hcom.ts';
import { findRunning } from './held-conversation.ts';
import { readTranscript } from './helper.ts';
import { isConnected } from './paused.ts';
import { tryInject } from './send.ts';
import { argvOf } from './untracked-stop.ts';
import { usagePath } from './usage.ts';

/** agy's modes as its status line names them; it leaves the name out for the first. */
const MODES = { 'request-review': '一般', 'accept-edits': '接受編輯', auto: '自動', plan: '計畫' } as const;
export type AgyMode = keyof typeof MODES;

/** How long a resumed agy gets to show that it is what was asked for. */
const CONFIRM_MS = 30_000;
/** How long a client that cannot be told is given: one that is ending looks so for a moment. */
const UNSURE_MS = 3_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** `command` keeps a shell's alias out, which may turn approvals off. */
const byHand = (sessionId: string) => `在終端機執行 command agy --conversation ${sessionId} 接回`;
const unread = (sessionId: string) => `看板讀不到這段對話最後的權限模式，沒有接回；請確認已裝狀態列記錄程式，再${byHand(sessionId)}。`;
const conflicting = (sessionId: string) => `這段對話是否跳過權限確認，紀錄互相矛盾，沒有接回；請${byHand(sessionId)}。`;
export const AGY_UNGUARDED_RESUME_REASON = '這段對話會跳過權限確認，但危險指令防護（host-guard）沒有啟用，沒有接回；請重新安裝 agy 的防護後再試。';

/** What an agy last said of a conversation; null for what it did not tell. */
interface AgyState {
	mode: AgyMode | null;
	skip: boolean | null;
	pid: number | null;
	/** Milliseconds. */
	at: number;
}

export function readAgyState(config: Pick<BoardConfig, 'usageDir'>, sessionId: string): AgyState | null {
	try {
		const { session_id, observed_at, agy } = JSON.parse(readFileSync(usagePath(config as BoardConfig, sessionId), 'utf8'));
		if (session_id !== sessionId || typeof observed_at !== 'number' || typeof agy !== 'object' || agy === null) return null;
		return {
			mode: Object.hasOwn(MODES, agy.mode) ? agy.mode : null,
			skip: typeof agy.skip === 'boolean' ? agy.skip : null,
			pid: typeof agy.pid === 'number' ? agy.pid : null,
			at: observed_at * 1000
		};
	} catch {
		return null;
	}
}

/** Whether these arguments skip approvals, as agy reads them: one or two dashes, the last one counts;
 *  null for a value that is neither true nor false. */
export function agySkips(args: readonly string[]): boolean | null {
	const last = args.findLast((arg) => /^--?dangerously-skip-permissions(?:=|$)/.test(arg));
	if (last === undefined) return false;
	const value = last.includes('=') ? last.slice(last.indexOf('=') + 1) : 'true';
	if (/^(?:1|t|T|true|TRUE|True)$/.test(value)) return true;
	return /^(?:0|f|F|false|FALSE|False)$/.test(value) ? false : null;
}

function lastValue(args: readonly string[], name: string): string | null {
	let value: string | null = null;
	args.forEach((arg, index) => {
		const bare = arg.replace(/^--?/, '');
		if (bare === arg) return;
		if (bare === name) value = args[index + 1] ?? null;
		else if (bare.startsWith(`${name}=`)) value = bare.slice(name.length + 1);
	});
	return value;
}

/** Only an empty agent mode in the settings starts agy asking before every change: `--mode` has no name
 *  for it, and takes one it does not know for the settings' own. */
const ASKS_SETTINGS = '{"agentMode":""}';

/** What to add to the stored arguments so agy starts in `mode`; null when stored settings would be lost
 *  by it, as agy takes the last `--settings` alone. */
export function agyModeArgs(stored: readonly string[], mode: AgyMode): string[] | null {
	const given = lastValue(stored, 'mode');
	if (mode !== 'request-review') return given === mode ? [] : ['--mode', mode];
	const settings = lastValue(stored, 'settings');
	if (settings !== null && settings !== ASKS_SETTINGS) return null;
	return [...(given ? ['--mode='] : []), ...(settings === null ? ['--settings', ASKS_SETTINGS] : [])];
}

/** The one agy that has the conversation open, told by its process, its pane and hcom's entry alike. */
export interface AgyClient {
	pane: string;
	pid: number;
	name: string;
}

/** That client; `gone` when none runs it; or why it cannot be told. What a stop must ask first: nothing
 *  may be ended on an `unsure`. */
export async function findAgy(board: Board, sessionId: string): Promise<AgyClient | { gone: true } | { unsure: string; runs?: true }> {
	const running = await findRunning(board, { id: sessionId, client: 'agy' });
	if (!('pane' in running)) return running;
	const list = await listAgents(board.config);
	if (!list.ok) return { unsure: list.reason };
	const linked = list.agents.filter((agent) => agent.sessionId === sessionId && isConnected(agent));
	if (running.processes.length !== 1 || linked.length !== 1 || linked[0].pane !== running.pane) return { unsure: 'agy 的程序、窗格與 hcom 的紀錄對不起來', runs: true };
	return { pane: running.pane, pid: running.processes[0].pid, name: linked[0].name };
}

/** Wait until no process has the conversation open; why that cannot be said, or null. */
export async function agyGone(board: Board, sessionId: string): Promise<string | null> {
	const started = Date.now();
	for (;;) {
		const running = await findRunning(board, { id: sessionId, client: 'agy' });
		if ('gone' in running) return null;
		if (Date.now() - started >= ('pane' in running ? EXIT_WAIT_MS : UNSURE_MS)) {
			return 'pane' in running ? '這段對話的 agy 還在執行，沒有接回；請到 Herdr 分頁結束它後再試。' : `無法確認這段對話的 agy 已經結束，沒有接回：${running.unsure}`;
		}
		await sleep(POLL_MS);
	}
}

/** What a resume must come back as, and the arguments that do it. */
export interface AgyPlan {
	sessionId: string;
	mode: AgyMode;
	skip: boolean;
	args: string[];
}

/** Whether the conversation went on after its last record: then that is not what it was left in. */
async function outdated(config: BoardConfig, sessionId: string, at: number): Promise<boolean> {
	const read = await readTranscript(config, 'agy', sessionId);
	if (!read.ok) return !read.missing;
	return read.page.items.some((item) => item.time !== null && Date.parse(item.time) > at + 60_000);
}

/** Everything that must hold before hcom resumes an agy conversation. Nothing is started or ended here. */
export async function prepareAgyResume(board: Board, sessionId: string): Promise<AgyPlan | { refuse: string }> {
	const { config } = board;
	const runs = await agyGone(board, sessionId);
	if (runs) return { refuse: runs };
	const state = readAgyState(config, sessionId);
	if (!state || state.mode === null || state.skip === null || (await outdated(config, sessionId, state.at))) return { refuse: unread(sessionId) };
	const stored = await storedLaunchArgs(config, sessionId);
	const told = stored && agySkips(stored);
	// Without any stored argument hcom repeats none, and the client's own word stands.
	if (stored === null || told === null || (stored.length > 0 && told !== state.skip)) return { refuse: conflicting(sessionId) };
	if (state.skip && !agyGuarded(config.agyHooksFile)) return { refuse: AGY_UNGUARDED_RESUME_REASON };
	const mode = agyModeArgs(stored, state.mode);
	if (mode === null) return { refuse: `看板無法還原這段對話的權限模式（啟動時另外給了 --settings），沒有接回；請${byHand(sessionId)}。` };
	return { sessionId, mode: state.mode, skip: state.skip, args: [...(state.skip && !told ? ['--dangerously-skip-permissions'] : []), ...mode] };
}

/** Whether the resumed agy is what the plan says: its client, how it differs, or what is still not told;
 *  `runs` once its process was seen all the same. */
async function look(board: Board, plan: AgyPlan): Promise<{ client: AgyClient } | { client: AgyClient; wrong: string } | { unsure: string; runs?: true }> {
	const found = await findAgy(board, plan.sessionId);
	if ('gone' in found) return { unsure: '找不到它的程序' };
	if ('unsure' in found) return found;
	const state = readAgyState(board.config, plan.sessionId);
	if (state?.pid !== found.pid || state.mode === null || state.skip === null) return { unsure: '讀不到它的權限模式', runs: true };
	let skips: boolean | null;
	try {
		skips = agySkips(argvOf(found.pid));
	} catch {
		return { unsure: '讀不到它的啟動參數', runs: true };
	}
	if (skips !== plan.skip || state.skip !== plan.skip) return { client: found, wrong: `接回後${skips || state.skip ? '會' : '不會'}跳過權限確認，和原本不同` };
	if (state.mode !== plan.mode) return { client: found, wrong: `接回後的權限模式是「${MODES[state.mode]}」，原本是「${MODES[plan.mode]}」` };
	if (plan.skip && !agyGuarded(board.config.agyHooksFile)) return { client: found, wrong: '危險指令防護（host-guard）剛剛失效' };
	return { client: found };
}

/** End the client this resume started, which has been given no work; what to say of it. */
async function takeBack(board: Board, { sessionId }: AgyPlan, name: string): Promise<string> {
	if (ONE_AGENT_NAME.test(name)) await killAgent(board.config, name);
	return (await agyGone(board, sessionId)) === null ? `已關閉它，訊息沒有送出；請${byHand(sessionId)}。` : '訊息沒有送出；請到 Herdr 分頁關閉它。';
}

/**
 * Resume the conversation as planned, and type `prompt` in once it is confirmed. One whose process was
 * not seen in time is `pending`, whatever hcom said, as it may still come up: the attempt stays open, so
 * no second one is started beside it. Input that ran out of time counts as started: only the
 * conversation tells whether it arrived (`wake-message.ts`), and it is never typed again.
 */
export async function resumeAgy(
	board: Board,
	plan: AgyPlan,
	resume: { herdrWorkspace: string; prompt: string; extraArgs: string[]; intoPane?: string }
): Promise<LaunchResult> {
	const { config } = board;
	const resumed = await resumeAgent(config, { ...resume, client: 'agy', sessionId: plan.sessionId, prompt: '', agyChecked: true });
	if (resumed.outcome === 'failed') return resumed;
	const failed = (reason: string): LaunchResult => ({ outcome: 'failed', hcomName: resumed.hcomName, reason });
	const deadline = Date.now() + Math.min(CONFIRM_MS, config.launchWaitMs);
	let wrongs = 0;
	let ran = false;
	for (;;) {
		const seen = await look(board, plan);
		if ('client' in seen && !('wrong' in seen)) {
			const typed = resume.prompt.trim() ? await tryInject(config, seen.client.name, resume.prompt) : null;
			if (typed && !typed.unsure) return failed(`已接回，但訊息沒有送出：${typed.reason}`);
			return { outcome: 'started', hcomName: seen.client.name, reason: null };
		}
		// Seen twice in a row: its first words may be from before it was ready.
		wrongs = 'wrong' in seen ? wrongs + 1 : 0;
		if ('wrong' in seen && wrongs > 1) return failed(`${seen.wrong}；${await takeBack(board, plan, seen.client.name)}`);
		ran ||= 'client' in seen || seen.runs === true;
		if (Date.now() >= deadline && !ran) {
			const reason = `無法確認 agy 是否已啟動，${resume.prompt.trim() ? '訊息沒有送出；' : ''}請到 Herdr 查看有沒有新分頁`;
			return { outcome: 'pending', hcomName: resumed.hcomName, reason, unsent: true };
		}
		if (Date.now() >= deadline) {
			const why = 'wrong' in seen ? seen.wrong : seen.unsure;
			return failed(`已接回，但無法確認它的權限模式（${why}），訊息沒有送出；請到 Herdr 分頁確認後再送一次。`);
		}
		await sleep(POLL_MS);
	}
}
