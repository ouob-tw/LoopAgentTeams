// What must hold before `/exit` is typed into a client's input box, shared by the board's restart
// (`relink.ts`) and by ending a client hcom has no PID for (`untracked-stop.ts`): it is stopped, its
// input box is empty, and a Claude shows that box, not a dialog, with no background subagents left.
import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { agyInputText, inputBoxEmpty, readClaudeScreen, SCREEN_DIALOG_REASON, type AgyMode } from '../board/permissions.ts';
import { screenLines } from '../board/screen.ts';
import type { Board } from './board.ts';
import type { ExternalResult } from './external.ts';
import { listAgents } from './hcom.ts';
import { listHerdrAgents, readPaneScreen, readScreen } from './herdr.ts';
import { linkedAgain } from './paused.ts';

/** How long a client gets to end after `/exit`, and how often that is looked at. */
export const EXIT_WAIT_MS = 15_000;
export const POLL_MS = 500;
/** How many times, and how far apart, hcom's list is read after `hcom stop`. */
const STOP_CHECKS = 5;
const STOP_CHECK_MS = 400;
/** How much of a session log is read at a time, from its end, for its last finished turn. */
const LOG_CHUNK = 4 * 1024 * 1024;

/** An HCOM name as one agent's: `hcom kill` and `hcom stop` read `all` and `tag:…` as many, and a
 *  resume types the name into a command line. */
export const ONE_AGENT_NAME = /^(?!all$)[\w-]+$/;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How many background subagents the last finished turn of a Claude session log left running. Herdr
 * shows such an agent as done. Claude writes `pendingBackgroundAgentCount` on the `turn_duration`
 * line while there are any and leaves it out otherwise (Claude Code 2.1.x); a subagent ending starts
 * a turn of its own, so the last line is the state now, unless it is older than this process
 * (`since`, board clock milliseconds): subagents do not outlive the process that ran them.
 */
export async function pendingBackgroundAgents(path: string, since: number): Promise<number> {
	const file = await open(path, 'r');
	try {
		let end = (await file.stat()).size;
		let tail = '';
		while (end > 0) {
			const start = Math.max(0, end - LOG_CHUNK);
			const { buffer } = await file.read(Buffer.alloc(end - start), 0, end - start, start);
			tail = buffer.toString('utf8') + tail;
			end = start;
			const lines = tail.split('\n');
			// The first line may start mid-way through a character or a record until the start is reached.
			for (let at = lines.length - 1; at >= (end > 0 ? 1 : 0); at--) {
				if (!lines[at].includes('"turn_duration"')) continue;
				let record: { subtype?: unknown; timestamp?: unknown; pendingBackgroundAgentCount?: unknown };
				try {
					record = JSON.parse(lines[at]);
				} catch {
					continue;
				}
				if (record.subtype !== 'turn_duration') continue;
				if (typeof record.timestamp === 'string' && Date.parse(record.timestamp) < since) return 0;
				return typeof record.pendingBackgroundAgentCount === 'number' ? record.pendingBackgroundAgentCount : 0;
			}
			tail = lines[0];
		}
		return 0;
	} finally {
		await file.close();
	}
}

/** When this process started, in ticks of 1/100 s since boot on Linux, and its state, from /proc.
 *  Throws when that cannot be read. */
export function startTicks(pid: number): { ticks: number; state: string } {
	const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
	const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
	const ticks = Number(fields[19]);
	if (!Number.isFinite(ticks)) throw new Error('/proc 的格式不是預期的');
	return { ticks, state: fields[0] };
}

/** The same as board clock milliseconds. */
export function startedAt(pid: number): number {
	const boot = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'latin1'))?.[1]);
	if (!Number.isFinite(boot)) throw new Error('/proc 的格式不是預期的');
	return (boot + startTicks(pid).ticks / 100) * 1000;
}

/** Why a Claude's input box is not known to be what `/exit` would reach: background subagents still
 *  run, or its screen cannot be read or has a dialog open, which `/exit` could answer. `log` is its
 *  session log, null when it has none yet; `act` is what is not done then, as the reason says. */
export async function whyClaudeNotAtInput(board: Board, pane: string, log: string | null, pid: () => number, act: string): Promise<string | null> {
	const found = await claudeNotAtInput(board, pane, log, pid);
	if (!found) return null;
	switch (found.kind) {
		case 'uncounted':
			return `讀不到它的對話紀錄，不知道有沒有背景 subagent 在跑，沒有${act}：${found.why}`;
		case 'subagents':
			return `${found.why}，沒有${act}；等它們跑完再按。`;
		case 'unread':
			return `${found.why}，不知道它是不是停在輸入框，沒有${act}。`;
		default:
			return `讀不出它的畫面是不是停在輸入框（可能開著對話框，/exit 會答到它），沒有${act}：${found.why}。`;
	}
}

/** The same, by kind, for what the user can do about it: `dialog` shows choices to answer, `unknown`
 *  no input box the board knows; `unread` could not be read, `uncounted` not the subagents. */
export async function claudeNotAtInput(
	board: Board,
	pane: string,
	log: string | null,
	pid: () => number
): Promise<{ kind: 'uncounted' | 'subagents' | 'unread' | 'dialog' | 'unknown'; why: string } | null> {
	let pending: number;
	try {
		pending = log === null ? 0 : await pendingBackgroundAgents(log, startedAt(pid()));
	} catch (error) {
		return { kind: 'uncounted', why: (error as Error).message };
	}
	if (pending > 0) return { kind: 'subagents', why: `它還有 ${pending} 個背景 subagent 在跑` };
	const screen = await readScreen(board.config, pane, 'detection');
	if ('reason' in screen) return { kind: 'unread', why: screen.reason };
	const shown = readClaudeScreen(screen.text);
	if (shown.mode !== null) return null;
	return { kind: shown.reason === SCREEN_DIALOG_REASON ? 'dialog' : 'unknown', why: shown.reason.replace(/，沒有按鍵$/, '') };
}

/** Why Herdr's list read now does not have it stopped; null when it does. */
export const whyBusy = async (board: Board, sessionId: string, pane: string): Promise<string | null> => (await busyNow(board, sessionId, pane))?.why ?? null;

/** The same, by kind: only `working` ends by itself; `blocked` waits for the user. */
export async function busyNow(board: Board, sessionId: string, pane: string): Promise<{ kind: 'unread' | 'working' | 'blocked' | 'unknown'; why: string } | null> {
	const herdr = await listHerdrAgents(board.config);
	if (!herdr.ok) return { kind: 'unread', why: `${herdr.reason}，不知道它在不在工作` };
	const status = herdr.agents.find((candidate) => candidate.sessionId === sessionId && candidate.pane === pane)?.status;
	if (status === 'working') return { kind: 'working', why: '它正在工作' };
	if (status === 'blocked') return { kind: 'blocked', why: '它停在需要核准的確認畫面' };
	return status === 'idle' || status === 'done' ? null : { kind: 'unknown', why: 'Herdr 說不出它現在的狀態，不確定它有沒有在工作' };
}

type AgyInput = { prefix?: string; mode: () => AgyMode | null | undefined };
const AGY_HINTS: Partial<Record<AgyMode, string>> = {
	'accept-edits': 'Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
	auto: 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
	plan: 'Plan mode: research & plan only (shift+tab to cycle)'
};
const AGY_INPUT_ROWS = 4;

/** In agy 1.6.4 the untouched hint is colour 8. The same words typed as a draft use the default
 *  colour. Herdr's detection source drops the style, so verify it at the bottom using recent ANSI. */
async function agyHintInput(board: Board, pane: string, agy: AgyInput): Promise<'empty' | 'draft' | 'unknown'> {
	const screen = await readPaneScreen(board.config, pane, AGY_INPUT_ROWS);
	if ('reason' in screen) return 'unknown';
	const lines = screenLines(screen.text.trimEnd());
	const input = agyInputText(lines.map((line) => line.map((run) => run.text).join('')).join('\n'));
	if (input === null) return 'unknown';
	if (input === '') return 'empty';
	const hint = lines.at(-3)?.at(-1);
	if (hint?.text === input && hint.style === 'color:var(--ansi-8)') {
		const mode = agy.mode();
		return mode && AGY_HINTS[mode] === input ? 'empty' : 'unknown';
	}
	return 'draft';
}

/** Why `/exit` must not be typed now: `herdr agent prompt` would submit a draft with it. Null when
 *  the input box is seen to be empty. */
export const whyNotEmpty = async (board: Board, client: string, pane: string, agy?: AgyInput): Promise<string | null> => (await notEmptyNow(board, client, pane, agy))?.why ?? null;

/** The same, by kind. A Codex dialog cannot be told from a draft, so it is `unknown`. */
export async function notEmptyNow(board: Board, client: string, pane: string, agy?: AgyInput): Promise<{ kind: 'unread' | 'draft' | 'unknown'; why: string } | null> {
	const screen = await readScreen(board.config, pane, 'detection');
	if ('reason' in screen) return { kind: 'unread', why: `${screen.reason}，不知道它的輸入框是不是空的` };
	const why = '它的輸入框裡有還沒送出的文字，或讀不出輸入框是不是空的；這些字不能被送出去';
	if (client === 'agy') {
		const input = agyInputText(screen.text);
		if (input === null) return { kind: 'unknown', why };
		if (input === (agy?.prefix ?? '')) return null;
		const kind = agy && agy.prefix === undefined && Object.values(AGY_HINTS).includes(input) ? await agyHintInput(board, pane, agy) : 'draft';
		return kind === 'empty' ? null : { kind, why };
	}
	if (inputBoxEmpty(client, screen.text)) return null;
	const atInput = client === 'claude' && readClaudeScreen(screen.text).mode !== null;
	return { kind: atInput ? 'draft' : 'unknown', why };
}

/** What hcom's list says after `hcom stop`: off its link, still on it, or why that is not known. A
 *  stop that failed outright leaves it as it was; one that answered or ran out of time is given a
 *  few reads to show. */
export async function afterStop(board: Board, sessionId: string, stop: ExternalResult, agy = false): Promise<'stopped' | 'linked' | { reason: string }> {
	let seen: 'linked' | { reason: string } = { reason: '' };
	for (let check = 0; check < STOP_CHECKS; check++) {
		if (check) await sleep(STOP_CHECK_MS);
		const list = await listAgents(board.config);
		if (!list.ok) {
			if (seen !== 'linked') seen = { reason: list.reason };
			continue;
		}
		if (!linkedAgain(list.agents, sessionId, agy)) return 'stopped';
		if (stop.failure && !stop.timedOut) return 'linked';
		seen = 'linked';
	}
	return seen;
}
