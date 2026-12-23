// The page's own rules for a resident agent's conversations (#1034).
import { expect, test } from 'bun:test';
import { attemptFor, firstSentAt, hasArrived, shownConversation, type ResidentConversation, type ResidentNotice } from '../../src/lib/board/resident-chats.ts';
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
