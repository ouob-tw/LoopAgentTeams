// The review as the board reads it: its groups, the message 推翻 sends, and a review the helper
// printed in a shape the board does not know.
import { expect, test } from 'bun:test';
import { reviewFrom, reviewGroups, reviewMessage } from '../../src/lib/board/review.ts';

const item = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({ id, kind, kind_label: kind, section: kind, title: `題目 ${id}`, did: '做了', why: '因為', evidence: ['a.md'], revert: '按推翻', state: 'open', state_label: '照這樣做了', ...extra });
const payload = (items: unknown[], extra: Record<string, unknown> = {}) => ({ status: 'ok', path: '/x.md', verified: false, verification: null, view: { grant: '第 1 版生效中', goals: [], items, top: [], done_tickets: [], problems: [], sections: [], ...extra } });

test('the message names the item ID, its title and what the user wrote', () => {
	expect(reviewMessage({ id: 'LAT-AN', title: '元件要叫什麼名字' }, '  改叫 SignIn ')).toBe('回顧項目 LAT-AN「元件要叫什麼名字」推翻：改叫 SignIn');
});

test("reviewFrom keeps the tool's items in order, leaves out an item it does not know and refuses what is not a review", () => {
	const read = reviewFrom(payload([item('a', 'proxy-confirmed'), item('b', 'assumed', { state: 'overturned' })]))!;
	expect(read.delegated.map((card) => [card.id, card.state])).toEqual([['a', 'open'], ['b', 'overturned']]);
	// One from a newer tool still opens with the items the board knows, and says some were left out.
	const newer = reviewFrom(payload([item('a', 'mystery'), item('b', 'assumed')]))!;
	expect(newer.delegated.map((card) => card.id)).toEqual(['b']);
	expect(newer.problems).toEqual(['回顧裡有 1 項看板認不得，沒有列出']);
	expect(reviewFrom({ status: 'refused', reason: 'x' })).toBeNull();
});

test('the review tab groups: unseen 代決, seen or ended 代決, then the questions asked (#664)', () => {
	const read = reviewFrom(
		payload(
			[
				item('A1', 'assumed'),
				item('A2', 'assumed', { state: 'overturned', answer: '回顧項目 A2「題目 A2」推翻：改用頁面測試', answered_at: '2026-11-16T10:05:00+08:00' }),
				item('C1', 'proxy-confirmed'),
				item('S1', 'prototype-decided')
			],
			{ asked: [{ id: 'Q1', title: '要不要加關閉鈕', state: 'answered', answer: 'A. 要加', answered_at: '2026-11-16T09:00:00+08:00' }, { id: 'Q2', title: '', state: 'open', answer: null }, { title: '沒有 ID' }] }
		)
	)!;
	expect(read.delegated.map((card) => card.id)).toEqual(['A1', 'A2', 'C1', 'S1']);
	expect(read.delegated[1].answer).toBe('回顧項目 A2「題目 A2」推翻：改用頁面測試');
	expect(read.asked).toEqual([
		{ id: 'Q1', title: '要不要加關閉鈕', state: 'answered', answer: 'A. 要加', answeredAt: '2026-11-16T09:00:00+08:00' },
		{ id: 'Q2', title: 'Q2', state: 'open', answer: null, answeredAt: null }
	]);
	// A1 and C1 are still unseen on the controller page; A2 is too but was overturned; S1 was seen or its grant ended.
	const groups = reviewGroups(read, new Set(['A1', 'A2', 'C1']));
	expect(groups.unseen.map((card) => card.id)).toEqual(['A1', 'C1']);
	expect(groups.settled.map((card) => card.id)).toEqual(['A2', 'S1']);
	expect(groups.asked.map((asked) => asked.id)).toEqual(['Q1', 'Q2']);
	// A review from before #664 has no questions: the group is empty, not an error.
	expect(reviewFrom(payload([item('A1', 'assumed')]))!.asked).toEqual([]);
});

test('a settled card in the review tab says it was agreed, or when and how the user overturned it (#664)', async () => {
	const { overturnWords, settledLabel } = await import('../../src/lib/board/review.ts');
	const { shortTime } = await import('../../src/lib/board/delegated.ts');
	const card = { id: 'LAT-AS', title: '設定頁按鈕文字用「儲存」', kind: 'assumed' as const, state: 'open' as const, answer: null, answeredAt: null };
	expect(settledLabel(card)).toBe('沒推翻，算同意');
	// The board's own message is cut down to the user's words, also with brackets in the title.
	const overturned = { ...card, state: 'overturned' as const, answer: '回顧項目 LAT-AS「設定頁按鈕文字用「儲存」」推翻：改用「存檔」', answeredAt: '2026-11-16T02:05:00+00:00' };
	expect(overturnWords(overturned)).toBe('改用「存檔」');
	expect(settledLabel(overturned)).toBe('已由你推翻（11/16 10:05）：改用「存檔」');
	// An answer the controller wrote in its own words is shown as written; no time, no brackets.
	expect(settledLabel({ ...overturned, answer: '改用頁面測試', answeredAt: null })).toBe('已由你推翻：改用頁面測試');
	// Another title is another item's message: shown as recorded.
	expect(overturnWords({ ...overturned, title: '別的標題' })).toBe(overturned.answer);
	expect(overturnWords({ ...overturned, answer: '推翻：改成「套用」' })).toBe('改成「套用」');
	expect(settledLabel({ ...overturned, answer: null })).toBe('已由你推翻（11/16 10:05）');
	// Taiwan's time whatever the offset given; text that is not a time stays as it is.
	expect(shortTime('2026-11-15T01:45:01+08:00')).toBe('11/15 01:45');
	expect(shortTime('2026-12-31T16:30:00Z')).toBe('1/1 00:30');
	expect(shortTime('不是時間')).toBe('不是時間');
});

test('a question asked during the grant says whether it waits, was answered, or can no longer be answered', async () => {
	const { askedLabel } = await import('../../src/lib/board/review.ts');
	expect(askedLabel({ state: 'answered', answer: 'A. 要加' }, false, null)).toBe('你答：A. 要加');
	expect(askedLabel({ state: 'answered', answer: null }, true, null)).toBe('已回答');
	expect(askedLabel({ state: 'open', answer: null }, false, { sent: false })).toBe('等你回答');
	expect(askedLabel({ state: 'open', answer: null }, false, { sent: true })).toBe('已送出答覆，等主控記下');
	// Ended: whether its card is still listed or not, it can no longer be answered.
	expect(askedLabel({ state: 'open', answer: null }, true, { sent: false })).toBe('沒答到，主控已結束');
	expect(askedLabel({ state: 'open', answer: null }, true, null)).toBe('沒答到，主控已結束');
});

test('the review shows every advisor ballot, a failed one as missing, and never claims agreement for a settlement (#984)', async () => {
	const { detailRows } = await import('../../src/lib/board/delegated.ts');
	const { settledLabel, reviewTabCount } = await import('../../src/lib/board/review.ts');
	const { unattendedFrom } = await import('../../src/lib/board/unattended.ts');
	const ballots = [
		{ who: 'codex（codex gpt-6）', stance: 'agree', vote: 'dark blue', text: '深色' },
		{ who: 'claude（claude opus）', stance: 'disagree', vote: 'light blue', text: '淺色' },
		{ who: 'agy（agy gemini）', stance: 'missing', text: '' }
	];
	const read = reviewFrom(payload([item('P1', 'prototype-decided', { ballots, opinions: [ballots[0]] })]))!;
	expect(detailRows(read.delegated[0]).find((row) => row.label === '兩位參謀')!.lines).toEqual(['codex（codex gpt-6）：同意；深色', 'claude（claude opus）：不同意（投 light blue）；淺色', 'agy（agy gemini）：沒有有效票']);
	const deleted = reviewFrom(payload([item('P1', 'assumed', { restore: '從垃圾桶還原，至少保留 30 天' })]))!.delegated[0];
	expect(detailRows(deleted).find((row) => row.label === '還原方法')!.text).toBe('從垃圾桶還原，至少保留 30 天');
	// Without ballots the page's own two supporting opinions are used, as before.
	expect(reviewFrom(payload([item('P1', 'prototype-decided', { opinions: [ballots[0]] })]))!.delegated[0].opinions).toHaveLength(1);
	expect(settledLabel({ id: 'D1', title: 't', kind: 'advisor-resolved', state: 'open', answer: null, answeredAt: null })).toBe('已看過');
	expect(settledLabel({ id: 'A1', title: 't', kind: 'assumed', state: 'open', answer: null, answeredAt: null })).toBe('沒推翻，算同意');
	// A grant ended: the strip's cards are gone but the round's still count on the tab.
	const card = { id: 'A1', kind: 'assumed', title: 't', state: 'open', state_label: '' };
	const status = unattendedFrom({ status: 'ok', state: 'none', settings: { mode: { value: 'manual', layer: 'default' }, max_hours: { value: 12 } }, layer_modes: {}, review: { state: 'ok', path: '/g.json', count: 1, stamp: 1, delegated: [], round_delegated: [card], settlements: [] } });
	expect(reviewTabCount({ unattended: status }, false)).toBe(1);
});
