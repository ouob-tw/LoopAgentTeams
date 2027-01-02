// A controller's conversation history: the shapes the panel helper's `board transcript` prints,
// and the rules the page applies to them (joining pages, folding operations into one line).
import type { CurrentSettings } from './models.ts';
import type { QueuedMessage } from './queued-messages.ts';
import { askingTexts } from './question-message.ts';
import type { ResidentNotice } from './resident-chats.ts';
import type { AskingMessage, InboxQuestion } from './types.ts';
import type { Usage } from './usage.ts';

/** A message shown in the conversation. */
export interface TranscriptText {
	seq: number;
	kind: 'user' | 'assistant';
	time: string | null;
	text: string;
	/** Claude narration, an away recap or an API error, shown without acting as a reply. */
	displayOnly?: true;
	/** A user message the resident LINE agent sent for the user; absent for the user's own words. */
	via?: 'line';
}

/** One operation between two texts: a tool call, an HCOM delivery or a hook's prompt. Carries
 *  only a label and the main argument, never output or file content. */
export interface TranscriptTool {
	seq: number;
	kind: 'tool';
	time: string | null;
	/** `hcom` (another agent's message), `lat-panel` (the user's answer from the question panel), `lat-watch` and `hook` for what arrived from outside; otherwise the tool's name. */
	name: string;
	label: string;
	detail: string;
	error: boolean;
}

export type TranscriptItem = TranscriptText | TranscriptTool;

export function isAssistantReply(item: TranscriptItem): item is TranscriptText & { kind: 'assistant'; displayOnly?: undefined } {
	return item.kind === 'assistant' && !item.displayOnly;
}

/** Up to 50 user messages and replies, plus operations and display-only text in that range.
 *  `seq` is an item's position in the whole conversation, so pages join without overlap. */
export interface TranscriptPage {
	items: TranscriptItem[];
	/** Physical Codex branch identity; a rewind changes it even when item positions repeat. */
	revision?: string;
	/** Cursor for the page just earlier; null when this one starts the conversation. */
	before: number | null;
	/** Lines of the record that could not be read and were left out. */
	skipped: number;
	/** The model and effort of the latest turn in the whole record, whatever the page. */
	current?: CurrentSettings | null;
	/** Context use, quota and prompt cache after the latest turn; only the live feed sends it. */
	usage?: Usage | null;
	/** The messages waiting in the client's own queue (列隊), oldest first; only the live feed sends it.
	 *  One sent a moment ago is among them, marked `holding`, until the items have it. Empty also when
	 *  its screen cannot be read for longer. */
	queuedMessages?: QueuedMessage[];
}

/** What the server answers for a page, and pushes for an open information page. */
export type TranscriptUpdate = { ok: true; page: TranscriptPage } | { ok: false; reason: string };

/** What the page holds: everything loaded so far, oldest first. */
export interface TranscriptView {
	items: TranscriptItem[];
	revision?: string;
	before: number | null;
	skipped: number;
}

const startOf = (page: Pick<TranscriptPage, 'items' | 'before'>) => page.items[0]?.seq ?? page.before ?? 0;

/**
 * Take in the latest page. Earlier pages already loaded are kept as long as the new page follows
 * on from them; when more changed than one page holds, only the new page is kept, and the rest
 * can be loaded again from its cursor. A page that brings nothing new (a push for the usage
 * alone) gives back the same view, so nothing worked out from it is worked out again.
 */
export function withLatest(view: TranscriptView | null, page: TranscriptPage): TranscriptView {
	if (view?.revision !== page.revision) view = null;
	const start = startOf(page);
	const last = view?.items.at(-1)?.seq;
	if (!view) return { items: page.items, before: page.before, skipped: page.skipped, ...(page.revision !== undefined && { revision: page.revision }) };
	const kept = last === undefined || start > last + 1 ? [] : view.items.filter((item) => item.seq < start);
	const next = { ...view, items: [...kept, ...page.items], before: kept.length ? view.before : page.before, skipped: page.skipped };
	return sameView(view, next) ? view : next;
}

function sameView(a: TranscriptView, b: TranscriptView): boolean {
	return (
		a.before === b.before &&
		a.skipped === b.skipped &&
		a.items.length === b.items.length &&
		a.items.every((item, index) => JSON.stringify(item) === JSON.stringify(b.items[index]))
	);
}

/** Put a page loaded with the cursor `requested` in front of the view. A page that answers an
 *  older cursor is dropped: the view has moved since, and joining it would leave a gap. */
export function withEarlier(view: TranscriptView, page: TranscriptPage, requested: number): TranscriptView {
	if (view.before !== requested || view.revision !== page.revision) return view;
	const first = view.items[0]?.seq ?? Infinity;
	return { ...view, items: [...page.items.filter((item) => item.seq < first), ...view.items], before: page.before };
}

export type Segment =
	| { kind: 'text'; key: string; item: TranscriptText }
	/** The operations between two texts, shown as one line until opened. */
	| { kind: 'tools'; key: string; items: TranscriptTool[] };

/** The operations between two texts are one segment, except that one starting at a `seq` of
 *  `breaks` starts a new one, so what is shown there falls between them. */
export function segments(items: TranscriptItem[], breaks: ReadonlySet<number> = new Set()): Segment[] {
	const result: Segment[] = [];
	for (const item of items) {
		const previous = result.at(-1);
		if (item.kind !== 'tool') result.push({ kind: 'text', key: `t${item.seq}`, item });
		else if (previous?.kind === 'tools' && !breaks.has(item.seq)) previous.items.push(item);
		// Keyed by its first operation, so an open group stays open as more operations arrive.
		else result.push({ kind: 'tools', key: `o${item.seq}`, items: [item] });
	}
	return result;
}

/**
 * Where each entry goes in the conversation: after the items from before its time. Keyed by the
 * `seq` of the first item after it, or null when it came after every item; in the order given.
 * An item without a time counts as from the time of the one before it.
 */
export function placesByTime<T extends { createdAt: string }>(items: TranscriptItem[], entries: T[]): Map<number | null, T[]> {
	const places = new Map<number | null, T[]>();
	for (const entry of entries) {
		const created = Date.parse(entry.createdAt);
		let time = -Infinity;
		let after: number | null = null;
		for (const item of items) {
			if (item.time) time = Date.parse(item.time);
			if (time > created) {
				after = item.seq;
				break;
			}
		}
		places.set(after, [...(places.get(after) ?? []), entry]);
	}
	return places;
}

/** What is shown between two items of the conversation by its own time. */
export type Dated<A> = { kind: 'ask'; ask: A } | { kind: 'timed'; questions: InboxQuestion[] } | { kind: 'notice'; notice: ResidentNotice };

/**
 * Where the board asks, the questions placed by their time and a resident agent's notices go, by `seq` as in `placesByTime`,
 * newest first. Questions next to each other are one entry, as those of one message are; of
 * several asked at once, the last by ID is on top, whatever order they are given in.
 */
export function datedPlaces<A extends { createdAt: string }>(
	items: TranscriptItem[],
	asks: A[],
	questions: InboxQuestion[],
	notices: ResidentNotice[] = []
): Map<number | null, Dated<A>[]> {
	type Entry = { createdAt: string } & ({ kind: 'ask'; ask: A } | { kind: 'question'; question: InboxQuestion } | { kind: 'notice'; notice: ResidentNotice });
	const entries: Entry[] = [
		...asks.map((ask): Entry => ({ createdAt: ask.createdAt, kind: 'ask', ask })),
		...questions
			.toSorted((a, b) => a.question.id.localeCompare(b.question.id, 'en', { numeric: true }))
			.map((question): Entry => ({ createdAt: question.time!, kind: 'question', question })),
		...notices.map((notice): Entry => ({ createdAt: notice.at, kind: 'notice', notice }))
	];
	entries.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
	const places = new Map<number | null, Dated<A>[]>();
	for (const [seq, placed] of placesByTime(items, entries)) {
		const rows: Dated<A>[] = [];
		for (const entry of placed.toReversed()) {
			const last = rows.at(-1);
			if (entry.kind === 'ask') rows.push({ kind: 'ask', ask: entry.ask });
			else if (entry.kind === 'notice') rows.push({ kind: 'notice', notice: entry.notice });
			else if (last?.kind === 'timed') last.questions.push(entry.question);
			else rows.push({ kind: 'timed', questions: [entry.question] });
		}
		places.set(seq, rows);
	}
	return places;
}

/** The notices that belong to the part loaded: an older one waits for the earlier page it goes in. */
export function noticesInView(view: TranscriptView, notices: ResidentNotice[]): ResidentNotice[] {
	const first = view.before === null ? undefined : view.items.find((item) => item.time)?.time;
	return first ? notices.filter((notice) => Date.parse(notice.at) >= Date.parse(first)) : notices;
}

export const toolsSummary =(items: TranscriptTool[]) => `⋯ 做了 ${items.length} 個操作`;

const ICONS: Record<string, string> = { hcom: '📨', 'lat-panel': '📨', 'lat-watch': '⏰', hook: '🪝' };

/** One operation as one line, e.g. `🔧 執行指令：git status`; a failed one is marked. */
export function toolLine(item: TranscriptTool): string {
	const text = item.detail ? `${item.label}：${item.detail}` : item.label;
	return `${item.error ? '✗ ' : ''}${ICONS[item.name] ?? '🔧'} ${text}`;
}

/** The report a conversation is opened at. */
export interface PlacedMessage extends AskingMessage {
	/** The inbox item it is opened for. */
	key: string;
}

/** What a conversation is opened at: a report, or a question, shown where its message asked it. */
export type PlacedTarget = PlacedMessage | InboxQuestion;

/** Whether the conversation is opened at a question rather than a report. */
export const isQuestion = (target: PlacedTarget): target is InboxQuestion => 'kind' in target && target.kind === 'question';

/** How long before a report its text may have been written, for a report whose text does not
 *  match any word for word. */
const NEAR_MS = 5 * 60_000;
/** How far back the text equal to a report is looked for before the near one is taken: well
 *  beyond any turn's last text, without reading a whole long conversation. */
const SEARCH_MS = 60 * 60_000;

/**
 * Where a report's text is in the conversation, as the text's `seq`. A report carries the
 * controller's last text of its turn, so the text that equals it is taken, the one nearest the
 * report's time when several do; failing that, once the pages loaded reach an hour before the
 * report (or the start), the controller's last text in the few minutes before it. Undefined while
 * they do not reach that far; null once they do and nothing fits.
 */
export function reportPlace(view: TranscriptView, report: { time: string; message: string }): number | null | undefined {
	const at = Date.parse(report.time);
	const texts = view.items.filter(isAssistantReply);
	const gap = (item: TranscriptText) => (item.time ? Math.abs(Date.parse(item.time) - at) : Infinity);
	const message = report.message.trim();
	const same = texts.filter((item) => item.text.trim() === message);
	if (same.length) return same.reduce((best, item) => (gap(item) < gap(best) ? item : best)).seq;
	const first = view.items[0]?.time;
	if (view.before !== null && !(first && Date.parse(first) < at - SEARCH_MS)) return undefined;
	const near = texts.findLast((item) => item.time && Date.parse(item.time) <= at && at - Date.parse(item.time) <= NEAR_MS);
	return near?.seq ?? null;
}

/** Whether the turn that asked the question has ended: the controller has reported since it was
 *  asked, as every turn ends with a report. One not known to have been asked when counts as ended. */
export function turnEnded(question: InboxQuestion, lastReportAt: string | null): boolean {
	const asked = question.time ? Date.parse(question.time) : NaN;
	return Number.isNaN(asked) || (!!lastReportAt && Date.parse(lastReportAt) >= asked);
}

const assistantTexts = (view: TranscriptView) => view.items.filter(isAssistantReply);

/** Whether the question can be placed by its time: it is known when it was asked, and the
 *  conversation has times. One whose record is missing is read as an empty one. */
const placeable = (view: TranscriptView, question: InboxQuestion) =>
	!!question.time && !Number.isNaN(Date.parse(question.time)) && view.items.some((item) => item.time);

/** When the question was asked, or its asking report's time; undefined when neither is known. */
const askedSince = (question: InboxQuestion) => question.time ?? question.askedIn?.time;

/** Whether the pages loaded reach back to when the question was asked, or to the start: only then
 *  is the first text loaded that asked it the first that did. */
function reachesAsked(view: TranscriptView, question: InboxQuestion): boolean {
	const since = askedSince(question);
	const first = view.items[0]?.time;
	return view.before === null || !!(since && first && Date.parse(first) <= Date.parse(since));
}

/**
 * The questions each text loaded asked (see `askingTexts`), by `seq`. A question whose asking
 * message may be in a page not loaded yet is left out, so a later text naming it again does not
 * show its card only for the card to go when that page comes.
 */
export function askingInView(view: TranscriptView, questions: InboxQuestion[]): Map<number, InboxQuestion[]> {
	return askingTexts(
		assistantTexts(view),
		questions.filter((question) => !askedSince(question) || reachesAsked(view, question))
	);
}

/**
 * Where a question that no text loaded asked is: see `questionPlace`. One not known to have been
 * asked when, or in a conversation without times, is never 'timed'.
 */
function unaskedPlace(view: TranscriptView, question: InboxQuestion, lastReportAt: string | null): 'pending' | 'timed' | null | undefined {
	if (!turnEnded(question, lastReportAt)) return 'pending';
	if (!reachesAsked(view, question)) return undefined;
	return placeable(view, question) ? 'timed' : null;
}

/** The questions shown by their time: no text asked them, as none is among those `asking` holds
 *  (see `askingInView`). */
export function timedQuestions(
	view: TranscriptView,
	questions: InboxQuestion[],
	asking: Map<number, InboxQuestion[]>,
	lastReportAt: string | null
): InboxQuestion[] {
	const asked = new Set([...asking.values()].flat().map((question) => question.key));
	return questions.filter((question) => !asked.has(question.key) && unaskedPlace(view, question, lastReportAt) === 'timed');
}

/** Whether a text loaded asked the question, whether or not an earlier page may hold the first. */
export function askedInLoaded(view: TranscriptView, question: InboxQuestion): boolean {
	return askingTexts(assistantTexts(view), [question]).size > 0;
}

/**
 * Where an opened question is in the conversation, as the `seq` of the first text that asked it
 * (see `askingTexts`), once the pages loaded reach back to when it was asked; undefined until
 * then. With no text loaded that asked it, 'pending' while the turn that asked it has not ended,
 * as the controller has no report since the question was asked: its message is still to come,
 * after everything loaded. Otherwise undefined while the pages loaded do not reach back to when it
 * was asked (or to its asking report's time, or to the start when neither is known); once they do
 * and no text asked it, 'timed', as it is shown by its time (see `datedPlaces`), or null when it
 * cannot be.
 */
export function questionPlace(
	view: TranscriptView,
	question: InboxQuestion,
	lastReportAt: string | null
): number | 'pending' | 'timed' | null | undefined {
	const [found] = askingTexts(assistantTexts(view), [question]).keys();
	if (found !== undefined) return reachesAsked(view, question) ? found : undefined;
	return unaskedPlace(view, question, lastReportAt);
}

/** A step looked for in a conversation: a pd request in its caller's, when it was made and the
 *  command it runs, or a task proposal in its proposer's, when the board received it. */
export interface PdLook {
	/** The conversation, by the ID its feed is read with: a controller's, or an agent's session. */
	id: string;
	/** When the request or the proposal was made, in ms. */
	at: number;
	/** The command the pd request runs; null for a task proposal. */
	command: string[] | null;
	/** Whether the conversation may not be the right one: pd could not vouch for the caller, or the
	 *  board knows the proposer by name alone. */
	unsure: boolean;
}

/** How far from the request's time its `pd run` may be. */
export const PD_NEAR_MS = 5 * 60_000;

/** The shell tools of the two clients: Claude's `Bash`, Codex's `exec`. */
const SHELL_TOOLS = ['Bash', 'exec'];

const showsPd = (item: TranscriptTool) => /^pd( |$)/.test(item.detail);

/** A shell command shown only as its program, like `cd …`: the helper hides what a command with
 *  `;`, `&&`, a pipe or quotes writes, so a `pd` inside it cannot be told apart. */
const hidden = (item: TranscriptTool) => SHELL_TOOLS.includes(item.name) && (item.detail === '' || item.detail.endsWith(' …'));

/**
 * Where the `pd run` that made a request is in the conversation, as the operation's `seq`: an
 * operation running pd within a few minutes of the request, one whose shown command has every word
 * of the request's command first (a long or quoted command shows only as `pd …`), then the nearest
 * in time. A shell command whose text is hidden (`cd /repo; pd run …` shows as `cd …`) may be that
 * `pd run` too, after every one shown as pd. Undefined while the pages loaded do not reach that
 * far back; null once they do and nothing fits.
 */
export function pdRunPlace(view: TranscriptView, look: { at: number; command: string[] }): number | null | undefined {
	const near = view.items.filter(
		(item): item is TranscriptTool =>
			item.kind === 'tool' && (showsPd(item) || hidden(item)) && !!item.time && Math.abs(Date.parse(item.time) - look.at) <= PD_NEAR_MS
	);
	const words = look.command.map((word) => word.split('/').pop() || word);
	const score = (item: TranscriptTool) => [
		showsPd(item) ? (words.every((word) => item.detail.includes(word)) ? 0 : 1) : 2,
		Math.abs(Date.parse(item.time!) - look.at)
	];
	const best = near.reduce<TranscriptTool | null>((best, item) => {
		if (!best) return item;
		const [a, b] = [score(item), score(best)];
		return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) ? item : best;
	}, null);
	if (best) return best.seq;
	const first = view.items[0]?.time;
	if (view.before !== null && !(first && Date.parse(first) < look.at - PD_NEAR_MS)) return undefined;
	return null;
}

/** How long after the board received a proposal its sending step may be recorded. */
export const PROPOSAL_AFTER_MS = 60_000;

/**
 * Where the step that sent a task proposal is, as pdRunPlace finds a `pd run`: a shell operation
 * from a few minutes before the board received it, one showing `task-proposal … submit` first, then
 * one cut off after `task-proposal`, then one whose command is hidden or cut off; the nearest in
 * time of the best kind. Undefined while the pages loaded do not reach that far back, unless a
 * shown submit is already in them: an earlier page may hold a better kind than the one found.
 */
export function proposalPlace(view: TranscriptView, at: number): number | null | undefined {
	const rank = (detail: string) => {
		const cut = detail === '' || detail.endsWith('…');
		if (detail.includes('task-proposal')) return /\bsubmit\b/.test(detail) ? 0 : cut ? 1 : null;
		return cut ? 2 : null;
	};
	let best: { seq: number; rank: number; distance: number } | null = null;
	for (const item of view.items) {
		if (item.kind !== 'tool' || !SHELL_TOOLS.includes(item.name) || !item.time) continue;
		const after = Date.parse(item.time) - at;
		const kind = rank(item.detail);
		if (kind === null || after < -PD_NEAR_MS || after > PROPOSAL_AFTER_MS) continue;
		const distance = Math.abs(after);
		if (!best || kind < best.rank || (kind === best.rank && distance < best.distance)) best = { seq: item.seq, rank: kind, distance };
	}
	if (best?.rank === 0) return best.seq;
	const first = view.items[0]?.time;
	if (view.before !== null && !(first && Date.parse(first) < at - PD_NEAR_MS)) return undefined;
	return best?.seq ?? null;
}

/** Where a look's step is: a `pd run`, or a proposal's sending. */
export const stepPlace = (view: TranscriptView, look: Pick<PdLook, 'at' | 'command'>) =>
	look.command === null ? proposalPlace(view, look.at) : pdRunPlace(view, { at: look.at, command: look.command });

/** The notice for a look whose step was not found; `unreadable` when an earlier part could not be read. */
export function stepMissText(look: Pick<PdLook, 'command' | 'unsure'>, unreadable: boolean): string {
	const minutes = PD_NEAR_MS / 60_000;
	if (look.command === null) {
		const why = unreadable ? '更早的對話讀不到' : `這份對話在提案送出前 ${minutes} 分鐘內沒有送出提案的步驟`;
		return `找不到送出提案的那一步：${why}${look.unsure ? '；看板認不出提案者是哪一段對話，可能開錯了' : ''}。先顯示最新的部分。`;
	}
	const why = unreadable ? '更早的對話讀不到' : `這份對話在請求送出前後 ${minutes} 分鐘內沒有執行 pd 的步驟`;
	return `找不到這次 pd 請求的那一步：${why}${look.unsure ? '；pd 也沒查證呼叫者，可能開錯了對話' : ''}。先顯示最新的部分。`;
}
