// Switching an agent's permission mode from its page: the three modes the board offers each client,
// how Claude's screen shows its mode, and the arguments that put a Codex session in one. Shared by
// the server and the page.
//
// Claude is never restarted for it: the board presses Shift+Tab in its pane and reads the mode line
// under its input box after each press, until the line shows the target (Claude Code 2.1.312 goes
// bypass permissions → auto mode → manual mode → accept edits → plan mode → bypass permissions,
// leaving out the ones the session cannot use). Codex is stopped and its conversation resumed with
// the mode's `-c` overrides, which put in the session's `turn_context` what its `/permissions`
// menu does for the same item (codex-cli 0.164.0, `.lat/runs/issue-360/codex-permissions-baseline.md`).

import { screenLines } from './screen.ts';

/** The Claude modes the board switches to. `manual` is what Claude Code calls `default` now. */
export const CLAUDE_MODES = ['bypassPermissions', 'auto', 'manual'] as const;
export type ClaudeMode = (typeof CLAUDE_MODES)[number];

/** Every mode Claude's mode line can show, the ones the board passes through included. */
export type ClaudeScreenMode = ClaudeMode | 'acceptEdits' | 'plan';

/** As Claude's mode line words them, e.g. `⏵⏵ auto mode on`. */
const SCREEN_WORDS: Record<ClaudeScreenMode, string> = {
	bypassPermissions: 'bypass permissions',
	auto: 'auto mode',
	manual: 'manual mode',
	acceptEdits: 'accept edits',
	plan: 'plan mode'
};

export const CLAUDE_MODE_LABEL: Record<ClaudeScreenMode, string> = SCREEN_WORDS;

/** The Codex modes, named as its `/permissions` menu names them. */
export const CODEX_MODES = ['full-access', 'approve-for-me', 'ask-for-approval'] as const;
export type CodexMode = (typeof CODEX_MODES)[number];

export const CODEX_MODE_LABEL: Record<CodexMode, string> = {
	'full-access': 'Full Access',
	'approve-for-me': 'Approve for me',
	'ask-for-approval': 'Ask for approval'
};

export const isClaudeMode = (value: unknown): value is ClaudeMode => (CLAUDE_MODES as readonly unknown[]).includes(value);
export const isCodexMode = (value: unknown): value is CodexMode => (CODEX_MODES as readonly unknown[]).includes(value);

/** What Claude's screen says: its mode, or why it is not read (then no key is pressed). */
export type ScreenRead = { mode: ClaudeScreenMode } | { mode: null; reason: string };

export const SCREEN_NO_INPUT_REASON = '畫面上沒有 Claude 的輸入框，可能正在顯示確認視窗或選單，沒有按鍵';
export const SCREEN_DIALOG_REASON = '畫面正在顯示選項（確認視窗或選單），沒有按鍵';
export const SCREEN_NO_MODE_REASON = '輸入框下方讀不到權限模式的提示（可能正在顯示選單），沒有按鍵';

const RULE = /^\s*─{8,}\s*$/;
const CODEX_HINT = 'Ask Codex to do anything';
export const CODEX_SHORTCUTS = /^\s*(?:(?:← for agents · )?\? for shortcuts|← for agents)(?:\s+⚠ \d+ warnings? · f2 to view)?\s*$/;
const CODEX_STATUS = /^\s*[^·]+ · (?:~?\/|[A-Za-z]:\\)/;
const MODE_LINE = /^\s*(?:⏵⏵|⏸)\s+(bypass permissions|auto mode|manual mode|accept edits|plan mode) on\b/;
/** A numbered choice with the cursor on it, as Claude's dialogs and menus show one. */
const CHOICE = /^\s*[❯›>]\s*\d+\.\s/;
const CODEX_TRUNCATED_STATUS = /^\s*[^·]+ ·\s*…\s*$/;
/** Whether this is the row under Codex's input box that names its model and folder. */
export const codexStatus = (row: string) => CODEX_STATUS.test(row) || CODEX_TRUNCATED_STATUS.test(row);

const AGY_MODEL = /^(?:Gemini|Claude|GPT)\b.+ (?:L|M|H|XH|MAX)$/;
const AGY_FOLDER = /^(?:~(?:\/.*)?|\/.*)$/;
const AGY_METRIC = /^(?:Ctx \d+(?:\.\d+)?[W%]|(?:5h|7d) (?:\d{1,3}%|—))$/;
const AGY_METRIC_PREFIX = /^(?:C(?:t(?:x(?: \d+(?:[W%]|\.(?:\d+[W%]?)?)?)?)?)?|5(?:h(?: (?:\d{1,3}%?|—))?)?|7(?:d(?: (?:\d{1,3}%?|—))?)?)?$/;
const AGY_BACKGROUND_COMMAND = /^● \[\d{2}:\d{2}:\d{2}\] .+ running$/;

/** Once the model and folder are visible, the final metric can end at any column. */
function agyFooterLine(footer: string): string | null {
	const [model, folder, ...metrics] = footer.split(/\s+·(?:\s+|$)/);
	if (!AGY_MODEL.test(model) || !AGY_FOLDER.test(folder ?? '')) return null;
	if (metrics.slice(0, -1).some((field) => !AGY_METRIC.test(field))) return null;
	return AGY_METRIC_PREFIX.test(metrics.at(-1) ?? '') ? model : null;
}

/** Rows in a complete agy input frame at the bottom of the terminal. A frame still drawing
 *  does not tell whether the box is empty. Input can wrap across several terminal rows. */
export function agyInputFrame(screen: string, includePartial = false): { text: string; first: number; end: number } | null {
	const lines = screen.trimEnd().split('\n').map((line) => line.trimEnd());
	const end = lines.length - 2;
	const bottom = lines[end];
	const footer = lines[end + 1];
	if (end >= 2 && /^─{8,}$/.test(bottom) &&
		(/ · .* · (?:5h|7d) /.test(footer) || agyFooterLine(footer))) {
		const divider = lines.lastIndexOf(bottom, end - 1);
		const status = lines.slice(divider + 1, end);
		// A status-shaped row on its own can still be a draft. Skip the bar only
		// when it shares a border with a complete composer immediately above it.
		if (status[0]?.startsWith('> ') && status.every((row) =>
			(row.startsWith('> ') || row.startsWith('  ')) && AGY_BACKGROUND_COMMAND.test(row.slice(2)))) {
			const composer = readAgyFrame(lines, divider, bottom);
			if (composer) return composer;
		}
		const composer = readAgyFrame(lines, end, bottom);
		if (composer) return composer;
	}
	if (!includePartial) return null;
	// A repaint can leave the prompt and its wrapped text with neither border nor the footer.
	// This result is only evidence of possible input, never evidence that the composer is empty.
	const first = lines.findLastIndex((line) => /^>(?:\s|$)/.test(line));
	if (first < 0) return null;
	let partialEnd = first + 1;
	while (partialEnd < lines.length && (!lines[partialEnd] || lines[partialEnd].startsWith('  '))) partialEnd++;
	const text = [lines[first].slice(2), ...lines.slice(first + 1, partialEnd)].join('\n');
	return text.trim() ? { text, first, end: partialEnd } : null;
}

function readAgyFrame(lines: string[], end: number, border: string) {
	if (end < 2) return null;
	const first = lines.lastIndexOf(border, end - 1) + 1;
	const input = lines[first];
	if (first === 0 || first >= end || (input !== '>' && !input.startsWith('> '))) return null;
	const continuation = lines.slice(first + 1, end);
	if (!continuation.every((line) => !line || line.startsWith('  '))) return null;
	return { text: [input.slice(2), ...continuation].join('\n'), first, end };
}

export const agyInputText = (screen: string): string | null => agyInputFrame(screen)?.text ?? null;

const CLAUDE_PICKER_RESULT_AFTER_RULE = /^❯ \/(?:model ⎿\s+Set model to (?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)* for this session only|effort ⎿\s+Set effort level to (?:low|medium|high|xhigh|max) \(this session only\)(?:: .*)?)$/;

/** Match the actual full-width frame, not a marker and shorter rules quoted inside it. */
export function claudeInputFrame(screen: string, finishedNativePicker = false): { lines: string[]; top: number; bottom: number } | null {
	const runs = screenLines(screen);
	const lines = runs.map((row) => row.map((part) => part.text).join(''));
	const rules = lines.flatMap((line, index) => {
		if (!line.startsWith('─') || !RULE.test(line)) return [];
		const style = runs[index].find((part) => part.text.startsWith('─'))?.style ?? '';
		return [{ index, width: line.trimEnd().length, style }];
	});
	const styled = rules.some((rule) => rule.style !== '');
	const width = Math.max(...rules.filter((rule) => !styled || rule.style).map((rule) => rule.width));
	const borders = rules.filter((rule) => rule.width === width && (!styled || rule.style));
	for (let index = borders.length - 1; index >= 1; index--) {
		const top = borders[index - 1];
		const bottom = borders[index];
		if (top.style !== bottom.style || !/^❯(?:\s|$)/.test(lines[top.index + 1] ?? '')) continue;
		const prior = borders[index - 2];
		if (!styled && prior && /^❯\s+\S/.test(lines[prior.index + 1] ?? '') &&
			(top.index - prior.index <= 3 || bottom.index - top.index === 2)) {
			// The retained picker rule may precede several completed native commands.
			const history = lines.slice(prior.index + 1, top.index).map((line) => line.trim()).filter(Boolean).join('\n');
			const receipts = history.split(/\n(?=❯ )/);
			if (!finishedNativePicker || bottom.index - top.index !== 2 || lines[top.index + 1].trim() !== '❯' ||
				!receipts.every((receipt) => CLAUDE_PICKER_RESULT_AFTER_RULE.test(receipt.replaceAll('\n', ' ')))) return null;
		}
		return { lines, top: top.index, bottom: bottom.index };
	}
	return null;
}

function claudeOverlay(footer: string[]): boolean {
	const joined = footer.map((row) => row.trim()).join(' ');
	const option = footer.some((row) => /^\s*❯\s+(?:\d+\.|\/\w+\s{2,})/.test(row));
	return (option && /(?:Do you want to proceed|Requesting permission for:|Switch model\?|Select model|\b(?:Yes|No),?\b)/i.test(joined)) ||
		(option && footer.some((row) => /^\s*❯ \/\w+\s{2,}/.test(row))) ||
		(/(?:^| )Effort(?: |$)/.test(joined) && /─+▲|▲─+/.test(joined) && /low\s+medium\s+high\s+xhigh\s+max/.test(joined)) ||
		(/(?:Select model|Switch model\?)/.test(joined) && /esc to cancel/.test(joined));
}

function claudeEmptyFrame(frame: ReturnType<typeof claudeInputFrame>): boolean {
	return frame !== null && frame.bottom === frame.top + 2 && frame.lines[frame.top + 1].trim() === '❯' &&
		!claudeOverlay(frame.lines.slice(frame.bottom + 1));
}

/** Whether Claude's input box is recognised, with no dialog over it, and has text in it. */
export function claudeDraftShown(screen: string): boolean {
	const frame = claudeInputFrame(screen);
	if (!frame || claudeOverlay(frame.lines.slice(frame.bottom + 1))) return false;
	return frame.lines.slice(frame.top + 1, frame.bottom).join('').replace('❯', '').trim() !== '';
}

/** What Claude shows in an empty input box while messages wait in its queue. */
const CLAUDE_QUEUED_HINT = /^❯\s+Press up to edit queued messages$/;

/** Whether the box holds only that hint: it is drawn in the colour of the `❯` before it, while the
 *  same words typed are not. A screen without colours cannot tell them apart. */
function claudeQueuedHintFrame(screen: string): boolean {
	const frame = claudeInputFrame(screen);
	if (!frame || frame.bottom !== frame.top + 2 || !CLAUDE_QUEUED_HINT.test(frame.lines[frame.top + 1].trim())) return false;
	const inks = new Set(screenLines(screen)[frame.top + 1].filter((run) => run.text.trim()).map((run) => run.style));
	return inks.size === 1 && !inks.has('') && !claudeOverlay(frame.lines.slice(frame.bottom + 1));
}

/** Whether the screen shows an empty input box. A box not recognised, or containing other text, may
 *  hold a draft. With `allowQueuedHint`, for 插隊 only, a Claude box with its queue hint is empty too;
 *  `screen` then needs its colour codes. */
export function inputBoxEmpty(client: string, screen: string, { allowQueuedHint = false }: { allowQueuedHint?: boolean } = {}): boolean {
	const runs = client === 'codex' ? screenLines(screen) : null;
	const lines = runs ? runs.map((row) => row.map((part) => part.text).join('')) : screen.split('\n');
	if (client === 'claude') return claudeEmptyFrame(claudeInputFrame(screen)) || (allowQueuedHint && claudeQueuedHintFrame(screen));
	if (client === 'agy') return agyInputText(screen) === '';
	if (client !== 'codex') return false;
	// At the line's start: a marker in a longer draft is indented under the box's first line.
	const box = lines.findLastIndex((line) => line.startsWith('›'));
	if (box < 0) return false;
	const input = lines[box].slice(1).trim();
	if (input && (input !== CODEX_HINT || !runs?.[box].some((part) =>
		part.text.trim() === CODEX_HINT && part.style.split(';').includes('opacity:.65')))) return false;
	const footer = lines.slice(box + 1).filter((line) => line.trim());
	if (RULE.test(lines[box - 1] ?? '') && RULE.test(footer[0] ?? '')) {
		if (footer.length === 2 && CODEX_SHORTCUTS.test(footer[1])) return true;
		if (!codexStatus(footer[1] ?? '')) return false;
		// The status can include the conversation title. Its continuation is below the closed input box.
		return footer.length === 2 || (CODEX_SHORTCUTS.test(footer.at(-1) ?? '') &&
			footer.slice(2, -1).every((row) => /^ {2}\S/.test(row)));
	}
	if (lines[box + 1]?.trim()) return false;
	// Without the frame, the status may be followed by Codex's own shortcuts line.
	const below = lines.slice(box + 1).filter((line) => line.trim());
	if (below.length === 1) return below[0].includes(' · ');
	if (!codexStatus(below[0] ?? '') || !CODEX_SHORTCUTS.test(below.at(-1) ?? '')) return false;
	const wrappedTitle = below.slice(1, -1);
	return wrappedTitle.length === 0 || (below[0].split(' · ').length >= 3 &&
		wrappedTitle.every((row) => /^ {2}[^\s›❯•■⚠]/.test(row) && !CODEX_STATUS.test(row)));
}

/** An empty framed Claude input with the client footer controls still visible. */
export function claudeComposerEmpty(screen: string, finishedNativePicker = false): boolean {
	const frame = claudeInputFrame(screen, finishedNativePicker);
	return claudeEmptyFrame(frame) && frame!.lines.slice(frame!.bottom + 1)
		.some((line) => MODE_LINE.test(line) || /^\s*\? for shortcuts\s*$/.test(line));
}

/**
 * The mode Claude's screen shows, from what `herdr pane read --source visible` prints: the line
 * under its input box (the `❯` line between two rules) that reads `⏵⏵ … on` or `⏸ … on`. A screen
 * with no input box at its bottom, a numbered choice from the box down, or no mode line under the
 * box is not read: a dialog or a menu is open, and a key could answer it. A numbered list higher
 * up is the conversation's.
 */
export function readClaudeScreen(screen: string): ScreenRead {
	const frame = claudeInputFrame(screen);
	if (!frame) return { mode: null, reason: screen.split('\n').some((line) => CHOICE.test(line)) ? SCREEN_DIALOG_REASON : SCREEN_NO_INPUT_REASON };
	const footer = frame.lines.slice(frame.bottom + 1);
	if (claudeOverlay(footer)) return { mode: null, reason: SCREEN_DIALOG_REASON };
	for (const line of footer.toReversed()) {
		const words = MODE_LINE.exec(line)?.[1];
		if (words) return { mode: (Object.keys(SCREEN_WORDS) as ClaudeScreenMode[]).find((mode) => SCREEN_WORDS[mode] === words)! };
	}
	return { mode: null, reason: SCREEN_NO_MODE_REASON };
}

/** How many presses a switch may take: one more than a whole round of every mode. */
export const MAX_PRESSES = 6;

/** What a switch of Claude's mode came to. `reached` is the target seen; `back` a whole round
 *  went by without it and the screen is in the starting mode again; `stopped` the screen could not
 *  be read on the way, or the presses ran out, and the mode it was left in is `mode` (null when not
 *  known). `seen` is every mode the screen showed, the start included. */
export type CycleResult =
	| { outcome: 'reached'; mode: ClaudeScreenMode; presses: number; seen: ClaudeScreenMode[] }
	| { outcome: 'back'; mode: ClaudeScreenMode; presses: number; seen: ClaudeScreenMode[] }
	| { outcome: 'stopped'; mode: ClaudeScreenMode | null; presses: number; seen: ClaudeScreenMode[]; reason: string };

/**
 * Press Shift+Tab until the screen shows `target`. `read` reads the screen once a press has had
 * time to show; `press` presses once and answers why it could not, or null. Starts from a screen
 * already read in `start`. A press the screen does not answer with another mode stops it: a key
 * that did not land can not be told from one a dialog took.
 */
export async function cycleTo(
	start: ClaudeScreenMode,
	target: ClaudeMode,
	press: () => Promise<string | null>,
	read: (previous: ClaudeScreenMode) => Promise<ScreenRead>
): Promise<CycleResult> {
	const seen: ClaudeScreenMode[] = [start];
	let mode = start;
	for (let presses = 1; presses <= MAX_PRESSES; presses++) {
		const failed = await press();
		if (failed) return { outcome: 'stopped', mode: null, presses, seen, reason: failed };
		const screen = await read(mode);
		if (screen.mode === null) return { outcome: 'stopped', mode: null, presses, seen, reason: `按了 ${presses} 次後${screen.reason.replace(/，沒有按鍵$/, '')}，停下來沒有再按` };
		if (screen.mode === mode) return { outcome: 'stopped', mode, presses, seen, reason: `按了 Shift+Tab 畫面上的模式沒有變（仍是 ${CLAUDE_MODE_LABEL[mode]}），停下來沒有再按` };
		mode = screen.mode;
		if (mode === target) return { outcome: 'reached', mode, presses, seen: [...seen, mode] };
		if (mode === start) return { outcome: 'back', mode, presses, seen };
		seen.push(mode);
	}
	return { outcome: 'stopped', mode, presses: MAX_PRESSES, seen, reason: `按了 ${MAX_PRESSES} 次都沒有看到 ${CLAUDE_MODE_LABEL[target]}，也沒有回到原本的模式，停在 ${CLAUDE_MODE_LABEL[mode]}` };
}

const notOfferedHint = (mode: ClaudeMode) =>
	mode === 'bypassPermissions' ? '（這個 Agent 啟動時可能沒有允許免確認）' : '（這個 Agent 的 Claude 可能不提供這個模式）';

/** Why a whole round went by without the target, as the page shows it. */
export const notOfferedReason = (target: ClaudeMode) => `按完一整輪都沒有出現 ${CLAUDE_MODE_LABEL[target]}，已停回原本的模式${notOfferedHint(target)}`;

export const BYPASS_RESTART_NOTE = '目前切不到 bypass permissions：選它時仍切不到，就直接重新啟動這個 Agent、改用這個模式，同一段對話接回';

export const BYPASS_TURNED_OFF_REASON = '這個 Agent 啟動時的設定關掉了 bypass permissions（disableBypassPermissionsMode），按 Shift+Tab 也切不到';

/** Why a mode the latest whole round left out cannot be picked. */
export const leftOutReason = (mode: ClaudeMode) => `上次按完一整輪沒有出現 ${CLAUDE_MODE_LABEL[mode]}${notOfferedHint(mode)}`;

/** The `-c` overrides that put a Codex session in this mode. `approval_policy` is given each time:
 *  the profile alone keeps the thread's earlier one. */
export function codexPermissionArgs(mode: CodexMode): string[] {
	const [profile, approval, reviewer] = {
		'full-access': [':danger-full-access', 'never', 'user'],
		'approve-for-me': [':workspace', 'on-request', 'auto_review'],
		'ask-for-approval': [':workspace', 'on-request', 'user']
	}[mode];
	return ['-c', `default_permissions=${JSON.stringify(profile)}`, '-c', `approval_policy=${JSON.stringify(approval)}`, '-c', `approvals_reviewer=${JSON.stringify(reviewer)}`];
}

/** Which of the three a Codex turn's permission is, from its `turn_context`; null for another. */
export function codexMode(permission: { approval: string; sandbox: string | null; reviewer?: string | null }): CodexMode | null {
	if (permission.approval === 'never' && permission.sandbox === 'danger-full-access') return 'full-access';
	if (permission.approval !== 'on-request' || permission.sandbox !== 'workspace-write') return null;
	if (permission.reviewer === 'auto_review') return 'approve-for-me';
	return permission.reviewer === 'user' ? 'ask-for-approval' : null;
}

/** `--add-dir <dir>` for hcom's folder, unless these arguments give it already: hcom keeps what
 *  each resume adds, and a second one would not be what `/permissions` writes. */
export function addHcomDir(args: readonly string[], dir: string): string[] {
	const given = args.some((arg, at) => (arg === '--add-dir' && args[at + 1] === dir) || arg === `--add-dir=${dir}`);
	return given ? [] : ['--add-dir', dir];
}

/** Stored Codex launch options that fix the permission whatever `-c` says, and those that take a value. */
const FIXING_FLAGS = new Set(['--yolo', '--dangerously-bypass-approvals-and-sandbox', '--full-auto', '--approve-for-me']);
const FIXING_VALUED = new Set(['-s', '--sandbox', '-a', '--ask-for-approval']);

/** The first stored Codex option that fixes the permission whatever `-c` says; null when none does. */
export function permissionFixedBy(args: readonly string[]): string | null {
	return args.find((arg) => FIXING_FLAGS.has(arg) || FIXING_VALUED.has(arg) || [...FIXING_VALUED].some((name) => name.startsWith('--') && arg.startsWith(`${name}=`))) ?? null;
}

/**
 * The arguments hcom stored for a Codex session, without what would keep it from taking a new
 * mode: the bypass and sandbox flags beat any `-c` (and `-s`, `-a` are refused next to `--yolo`),
 * and the `resume <session>` hcom adds on a resume, which the relaunch gives itself.
 */
export function withoutPermissionFlags(args: readonly string[], session: string): string[] {
	const kept: string[] = [];
	for (let at = 0; at < args.length; at++) {
		const arg = args[at];
		if (arg === '--') {
			kept.push(...args.slice(at));
			break;
		}
		if (FIXING_FLAGS.has(arg)) continue;
		if (FIXING_VALUED.has(arg) || (arg === 'resume' && args[at + 1] === session)) {
			at++;
			continue;
		}
		if ([...FIXING_VALUED].some((name) => name.startsWith('--') && arg.startsWith(`${name}=`))) continue;
		kept.push(arg);
	}
	return kept;
}

/** The order agy 1.6.4 follows for Shift+Tab, from its status-line records. */
export const AGY_MODE_LABEL = { 'request-review': 'default mode', 'accept-edits': 'accept edits', auto: 'auto mode', plan: 'plan mode' } as const;
export type AgyMode = keyof typeof AGY_MODE_LABEL;
export const AGY_MODES = Object.keys(AGY_MODE_LABEL) as AgyMode[];
export const isAgyMode = (value: unknown): value is AgyMode => typeof value === 'string' && Object.hasOwn(AGY_MODE_LABEL, value);
export type PermissionClient = 'claude' | 'codex' | 'agy';
/** The modes the menu offers, at the user's choice; Shift+Tab still passes through the others. */
export const AGY_OFFERED_MODES = ['request-review', 'auto'] as const satisfies readonly AgyMode[];
/** Not one of agy's own modes: the approvals-off launch flag, which only a restart can add. */
export const AGY_SKIP = 'skip-approvals';
export type AgySkip = typeof AGY_SKIP;
export const AGY_SKIP_LABEL = 'bypass permissions';
export const AGY_SKIP_RESTART_NOTE = 'bypass permissions：會關閉並重新啟動這個 Agent，同一段對話接回，之後執行指令不再詢問';
export const AGY_SKIP_ON_NOTE = '已是 bypass permissions，執行指令不會詢問；改選其他模式也不會恢復詢問';
export const AGY_SKIP_UNGUARDED_REASON = '危險指令防護（host-guard）沒有啟用，不能改成 bypass permissions；請先安裝 agy 的防護';
export const AGY_SKIP_UNLINKED_REASON = '這個 Agent 沒有連上 HCOM，不能重新啟動成 bypass permissions；請先恢復通訊';
export const permissionKey = (client: PermissionClient, id: string) => `${client}:${id}`;

/** Output below agy's approval legend. Null when the screen does not show that approval UI. */
export function agyApprovalTail(screen: string): string | null {
	const heading = screen.lastIndexOf('\nRequesting permission for:');
	if (heading < 0 && !screen.startsWith('Requesting permission for:')) return null;
	const latest = screen.slice(heading + 1);
	if (!/^\s*[> ]?\s*\d+\. No,\s+cancel\s*$/m.test(latest)) return null;
	const lines = latest.split('\n');
	const legend = lines.findIndex((line) => /^\s*↑\/↓ Navigate\s*·\s*tab\s+Amend/.test(line));
	return legend < 0 ? null : lines.slice(legend + 1).join('\n');
}

function agyFooter(rows: string[]): { model: string; length: number } | null {
	const last = rows.at(-1)?.trim() ?? '';
	const single = agyFooterLine(last);
	if (single) return { model: single, length: 1 };
	const wrapped = agyFooterLine(`${rows.at(-2)?.trim() ?? ''} ${last}`);
	return wrapped ? { model: wrapped, length: 2 } : null;
}

export const agyFooterModel = (screen: string): string | null =>
	agyFooter(screen.trimEnd().split('\n'))?.model ?? null;

export type AgyQuotaDialog = { kind: 'known'; model: string; resetText: string } | { kind: 'unknown' };

/** A native panel at the bottom of the screen, including narrow wrapped rows. */
export function agyQuotaDialog(text: string): AgyQuotaDialog | null {
	// A composer before a panel can be a draft. A composer after it makes the panel history.
	const rows = text.trimEnd().split('\n');
	const heading = rows.findLastIndex((row) => /^Antigravity CLI\s+quota limit reached\s*$/i.test(row.trim()));
	if (agyInputText(text) !== null) return null;
	const tail = rows.slice(heading + 1).map((row) => row.trim()).filter(Boolean);
	if (!/^Quota limit reached\s*\(/i.test(tail.join(' '))) return null;
	const footer = agyFooter(tail);
	const model = footer?.model;
	const menu = tail.slice(0, -(footer?.length ?? 1));
	const legend = menu.findIndex((row) => row.startsWith('Keyboard:'));
	const choices = menu.map((row) => row.replace(/^>\s*/, ''));
	const add = choices.indexOf('Add AI credits');
	const change = choices.indexOf('Switch model');
	const wait = choices.indexOf('Not now');
	const selected = menu.filter((row) => row.startsWith('>'));
	const resetText = /Wait until quota resets\s+(.+?)$/.exec(menu.slice(0, legend).join(' '))?.[1];
	const draft = rows.slice(0, Math.max(0, heading)).some((row) => /^>\s+\S/.test(row));
	if (model && add >= 0 && add < change && change < wait && wait < legend && !draft &&
		selected.length === 1 && /^>\s+(Upgrade to AI Ultra|Add AI credits|Switch model|Not now)$/.test(selected[0]) &&
		/^Keyboard:\s*↑\/↓\s+Navigate\s+enter\s+Select\s+esc\s+Close$/.test(menu.slice(legend).join(' ')) && resetText)
		return { kind: 'known', model, resetText };

	// A changed layout warrants a notice only with corroborating panel chrome.
	return heading >= 0 && (model || tail.some((row) => row.startsWith('Keyboard:'))) ? { kind: 'unknown' } : null;
}

export const agyQuotaMenu = (text: string): boolean => agyQuotaDialog(text)?.kind === 'known';

export type AgyTerminal = 'clear' | 'waiting' | 'unknown';
export const AGY_TERMINAL_WAIT = '等你到終端機確認';
export const AGY_TERMINAL_UNKNOWN = '無法判斷終端機狀態';
export const agyTerminalLabel = (state?: AgyTerminal) =>
	state === 'waiting' ? AGY_TERMINAL_WAIT : state === 'unknown' ? AGY_TERMINAL_UNKNOWN : null;

/** What `GET /api/agents/permission` answers for one agent. */
export interface PermissionStatus {
	client: PermissionClient | null;
	skip?: boolean | null;
	terminal?: AgyTerminal;
	/** agy's unresolved input claim, as observed without changing it. */
	lastSwitch?: string;
	/** The mode now: Claude's from its screen read just now, Codex's from its latest turn; null when not known. */
	current: string | null;
	/** Why the current mode is not known, or why nothing can be switched now; null otherwise. */
	reason: string | null;
	/** Why no switch is offered at all, whatever the mode (the board's own pane); null otherwise. */
	blocked: string | null;
	/** The modes, each with why it cannot be picked (null when it can), and for Claude's
	 *  bypass permissions and agy's approvals off that a pick restarts the agent to reach it. */
	modes: { id: string; label: string; reason: string | null; restart?: string }[];
}

/** Text the Codex relaunch sends as its first turn: hcom and Herdr only tell which session a fresh
 *  Codex resumes once it has had one, and the turn records the new mode in `turn_context`. */
export const codexFirstTurnText = (mode: CodexMode) =>
	`（看板訊息）權限已切換為 ${CODEX_MODE_LABEL[mode]}。這則只是讓這段對話接回，不需要做任何事，回覆「ok」即可。`;

export const PERMISSION_NOT_LINKED_REASON = '這個 Agent 沒有接 HCOM，看板只能替有接 HCOM 的 Codex 切換權限';
export const PERMISSION_PAUSED_REASON = '這個 Agent 暫停通訊中，先按「恢復通訊」接回 HCOM 才能切換權限';
export const PERMISSION_NO_HOOKS_REASON = '這個 Agent 沒有經 hcom 啟動，先按「重新啟動並接回 HCOM」才能切換權限';
export const PERMISSION_HCOM_UNKNOWN_REASON = 'HCOM 連線無法確認：hcom 的清單讀不到，不知道這個 Agent 有沒有接 HCOM，現在不能切換權限';
