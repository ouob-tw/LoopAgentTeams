// An agy (Antigravity CLI) agent's conversation, read by the board itself from the record agy keeps
// per conversation: `~/.gemini/antigravity-cli/brain/<session>/.system_generated/logs/transcript_full.jsonl`,
// one JSON step per line (#944). The panel helper reads Claude's and Codex's; this gives the same
// page shape, with the same limits: a tool shows a label and its main argument only, never output or
// file content, and an hcom delivery or a hook's message shows as a notice without its text.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CurrentSettings } from '../board/models.ts';
import type { TranscriptItem, TranscriptPage } from '../board/transcript.ts';

/** How many texts one page holds, as the helper's pages. */
export const AGY_PAGE_TEXTS = 50;

/** The record of one session under agy's `brain` folder. */
export const agyTranscriptPath = (brainDir: string, sessionId: string) => join(brainDir, sessionId, '.system_generated/logs/transcript_full.jsonl');

const SUMMARY_LIMIT = 80;
const oneLine = (text: string, limit = SUMMARY_LIMIT) => {
	const flat = text.split(/\s+/).filter(Boolean).join(' ');
	return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
};

// As the helper's `_command_summary`: a command of only these characters cannot carry quoted text,
// expansions or redirections, so it shows in full; otherwise only its program's name; else nothing.
const SAFE_COMMAND = /^[A-Za-z0-9 \-_./:=,@+%]+$/;
const SAFE_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9\-_./:=,@+%]*$/;
const PROGRAM = /^[A-Za-z0-9_./+-]+$/;

export function commandSummary(command: string): string {
	const text = command.trim();
	if (!/[\r\n]/.test(text) && SAFE_COMMAND.test(text)) return oneLine(text);
	const words = text.split(/\s+/).filter(Boolean);
	while (words.length && SAFE_ASSIGNMENT.test(words[0])) words.shift();
	const program = words.length && PROGRAM.test(words[0]) ? words[0].split('/').pop()! : '';
	return program ? oneLine(`${program} …`) : '';
}

/** A web address without its query or fragment, which can carry tokens; nothing when it is not one. */
export function urlSummary(url: string): string {
	try {
		const parsed = new URL(url);
		return oneLine(`${parsed.host}${parsed.pathname}`);
	} catch {
		return '';
	}
}

/** agy's tools whose main argument is safe to show: label, the argument's keys, and whether it is a path. */
const TOOLS: Record<string, [label: string, keys: string[], path: boolean]> = {
	run_command: ['執行指令', ['CommandLine'], false],
	view_file: ['讀檔', ['AbsolutePath', 'File'], true],
	view_file_outline: ['讀檔', ['AbsolutePath', 'File'], true],
	view_code_item: ['讀檔', ['File', 'AbsolutePath'], true],
	write_to_file: ['寫檔', ['TargetFile', 'AbsolutePath'], true],
	replace_file_content: ['改檔', ['TargetFile', 'AbsolutePath'], true],
	multi_replace_file_content: ['改檔', ['TargetFile', 'AbsolutePath'], true],
	grep_search: ['搜尋', ['Query'], false],
	find_by_name: ['找檔', ['Pattern'], false],
	list_dir: ['看資料夾', ['DirectoryPath'], true],
	search_web: ['搜尋網頁', ['query', 'Query'], false],
	read_url_content: ['讀網頁', ['Url', 'url'], false]
};

const isTable = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' ? value : '');

function toolItem(time: string | null, call: unknown): TranscriptItem | null {
	if (!isTable(call) || typeof call.name !== 'string' || !call.name) return null;
	const args = isTable(call.args) ? call.args : {};
	const known = TOOLS[call.name];
	if (!known) return { seq: 0, kind: 'tool', time, name: call.name, label: call.name, detail: '', error: false };
	const [label, keys, path] = known;
	const value = keys.map((key) => text(args[key])).find(Boolean) ?? '';
	const detail = call.name === 'run_command' ? commandSummary(value) : call.name === 'read_url_content' ? urlSummary(value) : path ? oneLine(value.replace(/^file:\/\//, '')) : oneLine(value);
	return { seq: 0, kind: 'tool', time, name: call.name, label, detail, error: false };
}

/** What the person typed: the request agy wraps the prompt in, without the metadata it adds. */
function userText(content: string): string {
	const request = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content);
	return (request ? request[1] : content).trim();
}

/** A text hcom typed in or a hook added: an hcom delivery or a hook's message, never its content. */
function notice(time: string | null, content: string): TranscriptItem | null {
	if (/<hcom>|^\s*\[(?:\d+ )?(?:new message|request|inform|ack)\b/.test(content)) return { seq: 0, kind: 'tool', time, name: 'hcom', label: '收到 hcom 通知', detail: '', error: false };
	return null;
}

const EFFORT_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max)$/;

/** A model as agy records it, `gemini-4-neon-high`, as the family `--model` takes and its effort. */
export function agyModelParts(model: string): { model: string; effort: string | null } {
	const suffix = EFFORT_SUFFIX.exec(model);
	return suffix ? { model: model.slice(0, suffix.index), effort: suffix[1] } : { model, effort: null };
}

/** The items of the whole record, oldest first, the latest turn's settings, and how many lines could not be read. */
export function agyItems(raw: string): { items: TranscriptItem[]; current: CurrentSettings | null; skipped: number } {
	const items: TranscriptItem[] = [];
	let current: CurrentSettings | null = null;
	let turnStart: string | null = null;
	let skipped = 0;
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		let step: unknown;
		try {
			step = JSON.parse(line);
		} catch {
			skipped++;
			continue;
		}
		if (!isTable(step) || typeof step.type !== 'string') {
			skipped++;
			continue;
		}
		const time = typeof step.created_at === 'string' ? step.created_at : null;
		const content = text(step.content);
		if (step.type === 'USER_INPUT') {
			turnStart = time;
			const delivered = notice(time, userText(content));
			if (delivered) items.push(delivered);
			else if (userText(content)) items.push({ seq: 0, kind: 'user', time, text: userText(content) });
		} else if (step.type === 'SYSTEM_MESSAGE') {
			// Only deliveries count; hcom's session notes and other system text are left out.
			const delivered = /<hcom>/.test(content.replace(/<hcom_system_context>[\s\S]*?<\/hcom_system_context>/g, '')) ? notice(time, '<hcom>') : null;
			if (delivered) items.push(delivered);
		} else if (step.type === 'PLANNER_RESPONSE') {
			if (typeof step.model === 'string' && step.model) current = { ...agyModelParts(step.model), time: turnStart ?? time };
			if (content.trim()) items.push({ seq: 0, kind: 'assistant', time, text: content.trim() });
			for (const call of Array.isArray(step.tool_calls) ? step.tool_calls : []) {
				const item = toolItem(time, call);
				if (item) items.push(item);
			}
		} else if (typeof step.exit_code === 'number' && step.exit_code !== 0) {
			// A tool's result: only whether it failed shows, on the latest tool before it.
			const last = items.findLast((item) => item.kind === 'tool');
			if (last && last.kind === 'tool') last.error = true;
		}
	}
	items.forEach((item, seq) => (item.seq = seq));
	return { items, current, skipped };
}

export type AgyTranscript = { ok: true; page: TranscriptPage; path: string } | { ok: false; reason: string; missing?: boolean };

/** One page of an agy session's conversation: the latest, or the one just before `before`. */
export function readAgyTranscript(brainDir: string, sessionId: string, before: number | null = null): AgyTranscript {
	if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return { ok: false, reason: '不是 agy 的對話編號' };
	const path = agyTranscriptPath(brainDir, sessionId);
	let raw: string;
	try {
		raw = readFileSync(path, 'utf8');
	} catch (error) {
		const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
		return { ok: false, reason: missing ? 'agy 還沒有寫下這段對話的紀錄' : `讀不到 agy 的對話紀錄：${(error as Error).message}`, ...(missing && { missing: true }) };
	}
	const { items, current, skipped } = agyItems(raw);
	const end = before === null ? items.length : Math.max(0, Math.min(before, items.length));
	const texts = items.slice(0, end).filter((item) => item.kind !== 'tool').map((item) => item.seq);
	const start = texts.length > AGY_PAGE_TEXTS ? texts[texts.length - AGY_PAGE_TEXTS] : 0;
	return { ok: true, path, page: { items: items.slice(start, end), before: start || null, skipped, current, usage: null } };
}
