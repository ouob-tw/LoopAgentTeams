// What a resident agent's record shows on the board (#1034): what people said and what the client
// answered or used. Its user side is prompts the agent's program composed; of each only the people's
// messages in it are shown, never the program's own words around them.
//
// They are the section of the prompt (sections are parted by an empty line) that opens with a line
// starting `Messages, oldest first` and ending in a colon, followed by a JSON list of
// `{from, at, type, text}`. A prompt without one is told of as an operation, without its text.
import type { TranscriptItem, TranscriptPage, TranscriptUpdate } from '../board/transcript.ts';

interface Said {
	from: string;
	at: string;
	text: string;
}

const KINDS: Record<string, string> = { IMAGE: '圖片', VIDEO: '影片', AUDIO: '語音', STICKER: '貼圖', FILE: '檔案', LOCATION: '位置', CONTACT: '聯絡人' };
/** How a prompt opens the section saying that it gives the messages of an interrupted run again. */
const RERUN = 'An earlier attempt at these messages was interrupted';
const SECTION = /^Messages, oldest first\b[^\n]*:\n/;

/** The people's messages in a prompt; null when it holds no list of them. */
export function saidIn(prompt: string): Said[] | null {
	const section = prompt.split('\n\n').find((part) => SECTION.test(part));
	if (!section) return null;
	let rows: unknown;
	try {
		rows = JSON.parse(section.replace(SECTION, ''));
	} catch {
		return null;
	}
	if (!Array.isArray(rows)) return null;
	return rows.flatMap((row): Said[] => {
		if (row === null || typeof row !== 'object') return [];
		const { from, at, type, text } = row as Record<string, unknown>;
		const shown = typeof text === 'string' ? text : `［${KINDS[String(type)] ?? '其他訊息'}］`;
		return [{ from: typeof from === 'string' ? from.trim() : '', at: typeof at === 'string' ? at : '', text: shown }];
	});
}

/** A page with each prompt as what was said in it. In another's conversation a message of anyone
 *  but the one it is named after, as in a group, starts with who said it. */
export function residentPage(page: TranscriptPage, conversation: { name: string; own: boolean }): TranscriptPage {
	/** The messages of the prompt before. */
	let before: string[] = [];
	const items = page.items.map((item): TranscriptItem => {
		if (item.kind !== 'user') return item;
		const all = saidIn(item.text) ?? [];
		const keys = all.map((each) => JSON.stringify(each));
		// Those an interrupted run was given already show once; the same words said again show again.
		let again = 0;
		if (item.text.split('\n\n').some((part) => part.startsWith(RERUN))) while (again < keys.length && keys[again] === before[again]) again++;
		before = keys;
		const said = all.slice(again);
		if (!said.length) return { seq: item.seq, kind: 'tool', time: item.time, name: 'hook', label: '程式提示', detail: '', error: false };
		const text = said.map((each) => (conversation.own || !each.from || each.from === conversation.name ? each.text : `${each.from}：${each.text}`)).join('\n\n');
		return { ...item, text };
	});
	return { ...page, items };
}

export const residentUpdate = (update: TranscriptUpdate, conversation: { name: string; own: boolean }): TranscriptUpdate =>
	update.ok ? { ok: true, page: residentPage(update.page, conversation) } : update;
