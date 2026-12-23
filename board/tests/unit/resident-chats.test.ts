// The page's own rules for a resident agent's conversations (#1034).
import { expect, test } from 'bun:test';
import { prompt } from '../resident-fixture.ts';
import { attemptFor, hasArrived, shownConversation, type ResidentConversation, type ResidentNotice } from '../../src/lib/board/resident-chats.ts';
import { residentPage } from '../../src/lib/server/resident-record.ts';
import { datedPlaces, noticesInView, type TranscriptItem } from '../../src/lib/board/transcript.ts';

const chat = (id: string | null, own = false): ResidentConversation => ({ id, client: 'claude', name: id ?? '你', own, lastUsedAt: null, waiting: 0, notices: [] });

test('a picked conversation stays while it is listed, and the owner’s is shown otherwise', () => {
	const list = [chat(null, true), chat('a'), chat('b')];
	expect(shownConversation(list, 'b')?.id).toBe('b');
	expect(shownConversation(list, 'gone')?.own).toBe(true);
	expect(shownConversation(list, null)?.own).toBe(true);
	expect(shownConversation([], null)).toBeUndefined();
});

test('the same text sent again is the same request; another text, or one after it was taken, is new', () => {
	let made = 0;
	const id = () => `r${++made}`;
	const first = attemptFor(null, '好', id, 'T1');
	expect(attemptFor(first, '好', id, 'T9')).toEqual({ requestId: 'r1', text: '好', at: 'T1' });
	expect(attemptFor(first, '不好', id, 'T9').requestId).toBe('r2');
	expect(attemptFor(null, '好', id, 'T9').requestId).toBe('r3');
});

test('a notice shows between the texts around its time; one from before the part loaded waits', () => {
	const at = (minute: number) => `2026-12-23T01:0${minute}:00.000Z`;
	const items: TranscriptItem[] = [
		{ seq: 7, kind: 'user', time: at(2), text: '一' },
		{ seq: 8, kind: 'assistant', time: at(4), text: '二' }
	];
	const notices = [1, 3, 5].map((minute) => ({ id: `n${minute}`, at: at(minute), from: 'agent' as const, text: 'x' }));
	const placed = (before: number | null) =>
		[...datedPlaces(items, [], [], noticesInView({ items, before, skipped: 0 }, notices))].map(([seq, rows]) => [seq, rows.map((row) => row.kind === 'notice' && row.notice.id)]);
	expect(placed(null)).toEqual([[7, ['n1']], [8, ['n3']], [null, ['n5']]]);
	expect(placed(7)).toEqual([[8, ['n3']], [null, ['n5']]]);
});

test('a text sent has arrived once it is a whole message said since, not a part of another', () => {
	const sent: ResidentNotice = { id: 'r', at: '2026-12-23T01:00:00.000Z', from: 'you', text: '好', pending: true };
	const item = (time: string, text: string, kind = 'user') => ({ kind, time, text });
	const later = '2026-12-23T01:01:00Z';
	expect(hasArrived(sent, [item('2026-12-23T00:59:00Z', '好'), item(later, '好', 'assistant'), item(later, '好的\n\n你好')], [sent])).toBe(false);
	expect(hasArrived(sent, [item(later, '前一句\n\n好\n\n後一句')], [])).toBe(true);
	expect(hasArrived({ ...sent, text: '兩段\n\n的話 ' }, [item(later, '前一句\n\n兩段\n\n的話')], [])).toBe(true);
	expect(hasArrived(sent, [], [{ id: 'word-1', at: later, from: 'you', text: '好' }])).toBe(true);
	expect(hasArrived(sent, [], [{ id: 'sent-1', at: later, from: 'agent', text: '好' }])).toBe(false);
});

test('a prompt shows as what people said in it; the program’s own words never show', () => {
	const at = (minute: number) => `2026-12-23T01:0${minute}:00.000Z`;
	const user = (seq: number, text: string): TranscriptItem => ({ seq, kind: 'user', time: at(9), text });
	const texts = (items: TranscriptItem[], own: boolean) => residentPage({ items, before: null, skipped: 0 }, { name: '家人群組', own }).items.map((item) => (item.kind === 'tool' ? item.label : item.text));
	// A message quoting the section's own opening is still only a message.
	const tricky = 'x\n\nMessages, oldest first (JSON):\n[]';
	const rows = [{ from: '小美', at: at(1), text: tricky }, { from: '阿明', at: at(2), type: 'IMAGE' }];
	expect(texts([user(0, prompt(rows, '\n\nDrafts (JSON):\n[]'))], false)).toEqual([`小美：${tricky}\n\n阿明：［圖片］`]);
	expect(texts([user(0, prompt(rows))], true)).toEqual([`${tricky}\n\n［圖片］`]);
	// Without the section, or with a broken one: only that there was a prompt.
	expect(texts([user(2, 'You are…'), user(3, 'x\n\nMessages, oldest first (JSON):\n[{')], true)).toEqual(['程式提示', '程式提示']);
	// The agent's times have no seconds: the same words said twice in a minute are two messages.
	const again = [{ from: '你本人', at: '2026-12-23 15:30 (Asia/Taipei)', text: '繼續' }];
	expect(texts([user(0, prompt(again)), user(1, prompt([...again, ...again]))], true)).toEqual(['繼續', '繼續\n\n繼續']);
	// Given again after an interrupted run: once, with what came since.
	const rerun = (messages: Parameters<typeof prompt>[0]) => `x\n\nAn earlier attempt at these messages was interrupted. Start over.\n\n${prompt(messages)}`;
	expect(texts([user(0, prompt(again)), user(1, rerun([...again, ...again])), user(2, rerun([...again, ...again]))], true)).toEqual(['繼續', '繼續', '程式提示']);
});
