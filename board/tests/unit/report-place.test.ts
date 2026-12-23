// Where an opened report sits in its controller's conversation.
import { expect, test } from 'bun:test';
import { askingInView, datedPlaces, questionPlace, reportPlace, timedQuestions, type TranscriptItem, type TranscriptView } from '../../src/lib/board/transcript.ts';
import type { InboxQuestion } from '../../src/lib/board/types.ts';

const text = (seq: number, time: string | null, body: string, kind: 'user' | 'assistant' = 'assistant'): TranscriptItem => ({ seq, kind, time, text: body });
const view = (items: TranscriptItem[], before: number | null = null): TranscriptView => ({ items, before, skipped: 0 });
const report = { time: '2026-10-17T10:00:00Z', message: '  DONE: 做完了\n' };

test('the text equal to the report is taken, the one nearest its time when several are', () => {
	const items = [
		text(1, '2026-10-16T10:00:00Z', 'DONE: 做完了'),
		text(2, '2026-10-17T09:59:50Z', 'DONE: 做完了'),
		text(3, '2026-10-17T09:59:55Z', 'DONE: 做完了', 'user')
	];
	expect(reportPlace(view(items), report)).toBe(2);
});

test('without an equal text, the last assistant text in the five minutes before the report', () => {
	const items = [text(1, '2026-10-17T09:56:00Z', '別的話'), text(2, '2026-10-17T09:58:00Z', '最後一段'), text(3, '2026-10-17T10:01:00Z', '之後')];
	expect(reportPlace(view(items), report)).toBe(2);
	expect(reportPlace(view([text(1, '2026-10-17T09:50:00Z', '太早了')]), report)).toBeNull();
});

test('still unknown while earlier pages may hold an equal text; the near one once they reach an hour back', () => {
	const recent = [text(10, '2026-10-17T09:58:00Z', '別的話')];
	expect(reportPlace(view(recent, 9), report)).toBeUndefined();
	// Past the five minutes but not the hour: an equal text may still be further back.
	const pastNear = [text(8, '2026-10-17T09:30:00Z', '更早'), ...recent];
	expect(reportPlace(view(pastNear, 7), report)).toBeUndefined();
	const withEqual = [text(6, '2026-10-17T09:20:00Z', 'DONE: 做完了'), ...pastNear];
	expect(reportPlace(view(withEqual, 5), report)).toBe(6);
	const reachesHour = [text(5, '2026-10-17T08:50:00Z', '更早'), ...pastNear];
	expect(reportPlace(view(reachesHour, 4), report)).toBe(10);
});

const question = (time: string | null, askedIn: { time: string; message: string } | null = null) =>
	({ kind: 'question', key: 'q', time, question: { id: 'X-1', revision: 2 }, askedIn }) as unknown as InboxQuestion;
const asking = (seq: number, time: string, revision = 2) => text(seq, time, `說明。\n\nDECIDE: X-1 r${revision} · 標題`);

test('Claude progress and recaps cannot take the question or its report from the reply', () => {
	const asked = question('2026-10-17T10:00:00Z');
	const ended = '2026-10-17T10:05:00Z';
	const progress = { ...asking(1, '2026-10-17T10:01:00Z'), displayOnly: true as const };
	const recap = { ...asking(3, '2026-10-17T10:03:00Z'), displayOnly: true as const };
	const shown = view([progress, asking(2, '2026-10-17T10:02:00Z'), recap]);
	expect(questionPlace(shown, asked, ended)).toBe(2);
	expect([...askingInView(shown, [asked]).keys()]).toEqual([2]);
	expect(reportPlace(shown, { time: ended, message: 'An unmatched report' })).toBe(2);
});

test('a question is at the first text that asked its revision, never a near one', () => {
	const asked = question('2026-10-17T10:00:00Z');
	const ended = '2026-10-17T10:05:00Z';
	expect(questionPlace(view([asking(1, '2026-10-17T10:01:00Z'), asking(3, '2026-10-17T10:03:00Z')]), asked, ended)).toBe(1);
	// The r1 message, or one just before, is not it.
	const others = [asking(1, '2026-10-17T09:59:00Z', 1), text(2, '2026-10-17T10:01:00Z', '別的話')];
	expect(questionPlace(view(others), asked, ended)).toBe('timed');
});

test('a later text naming the question again does not place it while earlier pages may hold the first', () => {
	const asked = question('2026-10-17T10:00:00Z');
	const ended = '2026-10-17T10:05:00Z';
	const later = asking(9, '2026-10-17T10:30:00Z');
	expect(questionPlace(view([later], 8), asked, ended)).toBeUndefined();
	expect(questionPlace(view([asking(5, '2026-10-17T10:01:00Z'), later], 4), asked, ended)).toBeUndefined();
	expect(questionPlace(view([text(2, '2026-10-17T09:59:00Z', '更早'), asking(5, '2026-10-17T10:01:00Z'), later], 1), asked, ended)).toBe(5);
	expect(askingInView(view([later], 8), [asked]).size).toBe(0);
	expect([...askingInView(view([asking(5, '2026-10-17T10:01:00Z'), later]), [asked]).keys()]).toEqual([5]);
	// Not known when it was asked: at the first text loaded, as nothing says to wait.
	expect([...askingInView(view([later], 8), [question(null)]).keys()]).toEqual([9]);
});

test('a question not found is pending until the turn that asked it ends, then searched back to when it was asked', () => {
	const asked = question('2026-10-17T10:00:00Z');
	const recent = [text(10, '2026-10-17T10:01:00Z', '別的話')];
	// No report since it was asked: its message is still to come, whatever is loaded.
	expect(questionPlace(view(recent, 9), asked, null)).toBe('pending');
	expect(questionPlace(view(recent, 9), asked, '2026-10-17T09:59:59Z')).toBe('pending');
	// Reported since: unknown while earlier pages may hold the message, placed by its time once they reach back.
	expect(questionPlace(view(recent, 9), asked, '2026-10-17T10:00:00Z')).toBeUndefined();
	expect(questionPlace(view([text(8, '2026-10-17T10:00:00Z', '更早'), ...recent], 7), asked, '2026-10-17T10:02:00Z')).toBe('timed');
	expect(questionPlace(view(recent), asked, '2026-10-17T10:02:00Z')).toBe('timed');
});

test('a question not known to have been asked when is searched back to its asking report, or to the start', () => {
	const recent = [text(10, '2026-10-17T10:01:00Z', '別的話')];
	expect(questionPlace(view(recent, 9), question(null), null)).toBeUndefined();
	expect(questionPlace(view(recent), question(null), null)).toBeNull();
	const reported = question(null, { time: '2026-10-17T10:01:00Z', message: 'DECIDE: X-1 r2 · 標題' });
	expect(questionPlace(view(recent, 9), reported, null)).toBeNull();
});

const at = (id: string, time: string | null) =>
	({ kind: 'question', key: `q:${id}`, time, question: { id, revision: 1 }, askedIn: null }) as unknown as InboxQuestion;
const ids = (questions: InboxQuestion[]) => questions.map((entry) => entry.question.id);

test('a question no message asked is placed by its time only once its turn ended and the pages reach back to it', () => {
	const asked = at('T-1', '2026-10-17T10:00:00Z');
	const later = text(5, '2026-10-17T10:05:00Z', '之後');
	const ended = '2026-10-17T10:04:00Z';
	const timed = (shown: TranscriptView, entry: InboxQuestion, lastReportAt: string | null) =>
		ids(timedQuestions(shown, [entry], askingInView(shown, [entry]), lastReportAt));
	expect(timed(view([later]), asked, ended)).toEqual(['T-1']);
	expect(timed(view([later]), asked, '2026-10-17T09:59:00Z')).toEqual([]);
	expect(timed(view([later], 4), asked, ended)).toEqual([]);
	expect(timed(view([text(3, '2026-10-17T09:50:00Z', '之前'), later], 2), asked, ended)).toEqual(['T-1']);
	expect(timed(view([later]), at('T-1', null), ended)).toEqual([]);
	// Nothing to place it by: no conversation, as when its record is missing, or one without times.
	for (const untimed of [view([]), view([text(5, null, '之後')])]) {
		expect(timed(untimed, asked, ended)).toEqual([]);
		expect(questionPlace(untimed, asked, ended)).toBeNull();
	}
	// Asked in a message after all: there, not by its time.
	expect(timed(view([text(4, '2026-10-17T10:01:00Z', 'DECIDE: T-1 r1 · 標題'), later]), asked, ended)).toEqual([]);
});

test('questions placed by their time go between the items around it, at either end too, in one fixed order', () => {
	const items = [text(1, '2026-10-17T10:00:00Z', '甲'), text(2, '2026-10-17T10:10:00Z', '乙')];
	const ask = { id: 'p', createdAt: '2026-10-17T10:04:00Z' };
	const questions = [
		at('Q-10', '2026-10-17T10:05:00Z'),
		at('Q-2', '2026-10-17T10:05:00Z'),
		at('Q-1', '2026-10-17T10:03:00Z'),
		at('FIRST', '2026-10-17T09:00:00Z'),
		at('LAST', '2026-10-17T11:00:00Z')
	];
	const placed = (list: InboxQuestion[]): unknown =>
		Object.fromEntries([...datedPlaces(items, [ask], list)].map(([seq, rows]) => [seq, rows.map((row) => (row.kind === 'ask' ? row.ask.id : row.kind === 'timed' ? ids(row.questions) : row.notice.id))]));
	// Newest first, as the conversation is; a board ask falls among them by its own time.
	const expected = { 1: [['FIRST']], 2: [['Q-10', 'Q-2'], 'p', ['Q-1']], null: [['LAST']] };
	expect(placed(questions)).toEqual(expected);
	// Answering moves a question to another list: the order they are handed over in does not matter.
	expect(placed(questions.toReversed())).toEqual(expected);
});
