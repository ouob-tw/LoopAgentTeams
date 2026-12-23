// The page's own rules for a resident agent's conversations (#1034).
import { expect, test } from 'bun:test';
import { prompt } from '../resident-fixture.ts';
import { attemptFor, firstSentAt, hasArrived, shownConversation, type ResidentConversation, type ResidentNotice } from '../../src/lib/board/resident-chats.ts';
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
	const first = attemptFor(null, '好', id, 1000);
	expect(attemptFor(first, '好', id, 9000)).toEqual({ requestId: 'r1', text: '好', madeMs: 1000 });
	expect(attemptFor(first, '不好', id, 9000).requestId).toBe('r2');
	expect(attemptFor(null, '好', id, 9000).requestId).toBe('r3');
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

test('a text taken shows until the record or the program has it, by the server’s clock', () => {
	// Sent at 01:00:00, answered 5 s later; this browser's clock is a day off.
	const at = firstSentAt({ requestId: 'r', text: 'x', madeMs: 86_400_000 }, '2026-12-23T01:00:05.000Z', 86_405_000);
	expect(at).toBe('2026-12-23T00:59:59.000Z');
	const sent: ResidentNotice = { id: 'r', at, from: 'you', text: '改成\n四點', pending: true };
	const item = (time: string, text: string, kind = 'user') => ({ kind, time, text });
	expect(hasArrived(sent, [item('2026-12-23T00:59:00Z', '改成 四點'), item('2026-12-23T01:01:00Z', '改成 四點', 'assistant')], [sent])).toBe(false);
	expect(hasArrived(sent, [item('2026-12-23T01:01:00Z', '訊息：\n改成 四點\n另一句')], [])).toBe(true);
	expect(hasArrived(sent, [], [{ id: 'word-1', at: '2026-12-23T01:00:01Z', from: 'you', text: '改成 四點' }])).toBe(true);
	expect(hasArrived(sent, [], [{ id: 'sent-1', at: '2026-12-23T01:00:01Z', from: 'agent', text: '改成 四點' }])).toBe(false);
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
	// Given again after an interrupted run: once. Without the section, or a broken one: only that there was a prompt.
	expect(texts([user(0, prompt(rows)), user(1, prompt([...rows, { from: '小美', at: at(3), text: '新的' }])), user(2, 'You are…'), user(3, 'x\n\nMessages, oldest first (JSON):\n[{')], true)).toEqual([`${tricky}\n\n［圖片］`, '新的', '程式提示', '程式提示']);
});
