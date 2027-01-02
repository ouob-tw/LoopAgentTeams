// The messages waiting in a client's own queue (列隊), read off its screen: no client's record tells
// them apart reliably while they wait (ouob-tw/LoopAgentTeams-work#1159). The samples these rules come
// from are in `tests/fixtures/queued-messages.ts`. Shared by the server and the page.
import { CODEX_SHORTCUTS, codexStatus } from './permissions.ts';
import { screenLines, type Run } from './screen.ts';

/** The clients whose queue is read, and whose queued messages can be sent at once (插隊). */
export const STEER_CLIENTS = ['claude', 'codex', 'agy'] as const;
export type SteerClient = (typeof STEER_CLIENTS)[number];
export const isSteerClient = (client: string): client is SteerClient => (STEER_CLIENTS as readonly string[]).includes(client);

/** A queued message as one reading of the screen has it. */
export interface ScreenMessage {
	/** As the terminal shows it: wrapped lines stay apart, as they cannot be told from the message's
	 *  own, and Antigravity cuts a long one short with `...`. */
	text: string;
	/** Whether 插隊 is offered on it: only on the latest. */
	steerable: boolean;
	/** What 插隊 sends: the only one, every one, or only the latest of several. */
	steerScope: 'single' | 'all' | 'last';
}

/** A queued message as the conversation shows it, followed from one reading to the next
 *  (`queued-reconciler.ts`). */
export interface QueuedMessage extends ScreenMessage {
	/** The same for as long as the message is shown, and no other one's. */
	id: string;
	/** It left the screen and is shown until the record has it: nothing can be done with it any more. */
	holding?: boolean;
}

export interface QueuedMessagesResult {
	/** Oldest first, as on the screen. */
	items: ScreenMessage[];
}

/** What 插隊 is on a message: the latest or not, of `count` that wait. */
export const steerLabels = (client: SteerClient, count: number, latest: boolean): Pick<ScreenMessage, 'steerable' | 'steerScope'> => ({
	steerable: latest,
	steerScope: count <= 1 ? 'single' : client === 'codex' ? 'last' : 'all'
});

/** How many of Antigravity's latest inputs its rows are compared with. */
const DELIVERED_MAX = 20;

const CLAUDE_HINT = /^ {2}⎿\s+Queued\b.*ctrl\+enter/;
const CODEX_HEADER = /^\s*• Queued follow-up inputs\s*$/;
const CODEX_HINT = /^ {4}shift\+← edit last queued message$/;
const AGY_HINT = /^▸\s+(.+?)\s+\(alt\+m to send immediately\)$/;
const AGY_ROW = /^▸\s+(.+)$/;

interface Row {
	runs: Run[];
	text: string;
}
const rowsOf = (screen: string): Row[] => screenLines(screen).map((runs) => ({ runs, text: runs.map((run) => run.text).join('').trimEnd() }));

/** The look of a row's character without its background: the messages have one the hint has not. */
function inkAt(row: Row, column: number): string {
	let at = 0;
	for (const run of row.runs) {
		at += run.text.length;
		if (column < at) return run.style.split(';').filter((part) => !part.startsWith('background:')).join(';');
	}
	return '';
}

/** The row of Claude's queue hint, or -1. It is drawn in a muted colour; the same words quoted in a
 *  reply are not. */
const claudeHint = (rows: Row[]): number => rows.findLastIndex((row) => CLAUDE_HINT.test(row.text) && inkAt(row, 2) !== '');

function claudeTexts(rows: Row[]): string[] {
	const texts: string[] = [];
	let below: string[] = [];
	for (let at = claudeHint(rows) - 1; at >= 0; at--) {
		const row = rows[at];
		const first = /^❯\s(\s*)\S/.exec(row.text);
		if (first) {
			// A waiting message's text is in the colour of its `❯`; one already sent has its own.
			const ink = inkAt(row, 0);
			if (ink === '' || inkAt(row, 2 + first[1].length) !== ink) break;
			texts.unshift([row.text.slice(2), ...below].join('\n').trimEnd());
			below = [];
		} else if (row.text === '' || row.text.startsWith('  ')) below.unshift(row.text.slice(2));
		else break;
	}
	return texts;
}

/** The hint under Codex's queue. A message's own line in the same words is in italics. */
const isCodexHint = (row: Row): boolean => CODEX_HINT.test(row.text) && !inkAt(row, 4).includes('italic');

function codexTexts(rows: Row[]): string[] {
	const texts: string[] = [];
	const header = rows.findLastIndex((row) => CODEX_HEADER.test(row.text));
	if (header < 0) return texts;
	for (const row of rows.slice(header + 1)) {
		const { text } = row;
		if (isCodexHint(row)) break;
		if (text.startsWith('  ↳ ')) texts.push(text.slice(4));
		else if (texts.length && (text === '' || text.startsWith('    '))) texts[texts.length - 1] += `\n${text.slice(4)}`;
		else break;
	}
	return texts.map((text) => text.trimEnd());
}

function agyTexts(rows: Row[], deliveredTexts: readonly string[]): string[] {
	const last = rows.findLastIndex((row) => AGY_HINT.test(row.text));
	if (last < 0) return [];
	// Alt+M sends every waiting message as one input, so each row is looked for among its lines.
	const lines = deliveredTexts.slice(-DELIVERED_MAX).flatMap((text) => text.split('\n').map((line) => line.trim()));
	const delivered = (shown: string) => {
		if (lines.includes(shown)) return true;
		const start = shown.endsWith('...') ? shown.slice(0, -3).trimEnd() : '';
		return start !== '' && lines.some((line) => line.startsWith(start));
	};
	// The row with the hint is waiting whatever was sent before in the same words.
	const texts = [AGY_HINT.exec(rows[last].text)![1]];
	for (let at = last - 1; at >= 0; at--) {
		const shown = AGY_ROW.exec(rows[at].text)?.[1];
		if (shown === undefined || delivered(shown)) break;
		texts.unshift(shown);
	}
	return texts;
}

/** The messages waiting in the client's queue on this screen, which is read with its colour codes.
 *  `deliveredTexts` are the inputs in Antigravity's record, oldest first: its rows stay on the screen
 *  once sent, looking the same. */
export function parseQueuedMessages(client: SteerClient, screenAnsi: string, options: { deliveredTexts?: readonly string[] } = {}): QueuedMessagesResult {
	const rows = rowsOf(screenAnsi);
	const texts = client === 'claude' ? claudeTexts(rows) : client === 'codex' ? codexTexts(rows) : agyTexts(rows, options.deliveredTexts ?? []);
	return { items: texts.map((text, index) => ({ text, ...steerLabels(client, texts.length, index === texts.length - 1) })) };
}

/** Whether the screen shows that messages wait, also when none of them can be read off it (a long
 *  one that ran off the top): such a queue is not an empty one. */
export function queueShown(client: SteerClient, screenAnsi: string): boolean {
	const rows = rowsOf(screenAnsi);
	if (client === 'claude') return claudeHint(rows) >= 0;
	return rows.some((row) => (client === 'codex' ? CODEX_HEADER.test(row.text) || isCodexHint(row) : AGY_HINT.test(row.text)));
}

/** Whether the latest message of `before` has left the queue, as `after` shows it. Others may have
 *  come or gone meanwhile, so neither the count nor the latest one tells; of several in the same
 *  words, one fewer does. One wrapped anew by a resized pane reads otherwise but has not left, so the
 *  count must fall both as shown and with its breaks and spaces evened out. */
export function latestLeft(before: readonly ScreenMessage[], after: readonly ScreenMessage[]): boolean {
	const latest = before.at(-1)?.text;
	if (latest === undefined) return false;
	const even = (text: string) => text.replace(/\s+/gu, ' ').trim();
	const count = (items: readonly ScreenMessage[], read: (text: string) => string) => items.filter((item) => read(item.text) === read(latest)).length;
	return [even, (text: string) => text].every((read) => count(after, read) < count(before, read));
}

const CODEX_RULE = /^─{8,}$/;

/** The blank row above Codex's footer, found from the bottom as the text above may have blank rows
 *  too; -1 when the last rows are not that footer: its status, which a long title may wrap, and
 *  perhaps its shortcuts. */
function codexFooter(rows: Row[]): number {
	let last = rows.findLastIndex((row) => row.text !== '');
	if (last >= 0 && CODEX_SHORTCUTS.test(rows[last].text)) last--;
	const blank = rows.findLastIndex((row, at) => at <= last && row.text === '');
	return blank < last && codexStatus(rows[blank + 1].text) ? blank : -1;
}

/** The text in Codex's input box, wrapped as it shows there, '' for an empty one; null when the box
 *  or its end is not seen for certain. Blank rows in it are the text's own. */
export function codexComposer(screenAnsi: string): string | null {
	const rows = rowsOf(screenAnsi);
	const first = rows.findLastIndex((row) => row.text === '›' || row.text.startsWith('› '));
	if (first < 0) return null;
	const framed = CODEX_RULE.test(rows[first - 1]?.text ?? '');
	const end = framed ? rows.findIndex((row, at) => at > first && CODEX_RULE.test(row.text)) : codexFooter(rows);
	if (end <= first) return null;
	const text = rows.slice(first, end).map((row) => row.text.slice(2)).join('\n');
	// Its hint is dim; the same words typed are not.
	return text === 'Ask Codex to do anything' && inkAt(rows[first], 2).includes('opacity') ? '' : text.trimEnd();
}

/** Whether this text in the input box is the queued message taken back into it. The two are wrapped
 *  at different widths, so a break in either stands for a space, a break or nothing in the other; all
 *  else must be the same. A queued message cut short with a last row of `…` tells only its beginning. */
export function isRecalled(queued: string, composer: string): boolean {
	const cut = queued.endsWith('\n…');
	const a = cut ? queued.slice(0, -2) : queued;
	const blank = (char: string | undefined) => char !== undefined && /\s/u.test(char);
	let i = 0;
	let j = 0;
	while (i < a.length && j < composer.length) {
		if (a[i] === '\n' || composer[j] === '\n') {
			while (blank(a[i])) i++;
			while (blank(composer[j])) j++;
		} else if (a[i++] !== composer[j++]) return false;
	}
	return a !== '' && i === a.length && (cut || j === composer.length);
}
