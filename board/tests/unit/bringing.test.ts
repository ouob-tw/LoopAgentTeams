// What becomes of a message sent to a closed agent, told from the board's record of its session (#1007).
import { expect, test } from 'bun:test';
import type { SentEntry } from '../../src/lib/board/answers.ts';
import { outcomeOf, readBox, unedited, writeBox, type Attempt, type SavedBox } from '../../src/lib/board/bringing.ts';
import { CLOSED_KEEP_MS, closedResumeText } from '../../src/lib/board/closed-agents.ts';
import { RESUME_PENDING_TEXT } from '../../src/lib/board/wake.ts';

const NOW = Date.parse('2026-12-22T10:00:00Z');
const file = { name: 'a.png', size: 3, path: '/tmp/up/a.png' };
const attempt = (id: string, text = id): Attempt => ({ id, text, files: [file] });
const wake = (id: string, fields: object) => ({ id, kind: 'wake', route: 'resume', open: false, closed: null, ...fields }) as unknown as SentEntry;

test("a send's own entry decides: text seen in the conversation or typed into the client is delivered, a client that only started is not", () => {
	expect(outcomeOf([wake('two', { route: null, outcome: 'refused' }), wake('one', { message: 'delivered' })], 'one')).toBe('delivered');
	expect(outcomeOf([wake('one', { closed: 'succeeded', message: 'lost' })], 'one')).toBe('not');
	for (const message of ['waiting', 'unknown'] as const) expect(outcomeOf([wake('one', { closed: 'succeeded', message })], 'one')).toBe(message);
	expect(outcomeOf([wake('one', { route: 'inject', outcome: 'sent' })], 'one')).toBe('delivered');
	for (const entry of [{ closed: 'abandoned' }, { outcome: 'failed' }, { route: 'inject', outcome: 'failed' }]) expect(outcomeOf([wake('one', entry)], 'one')).toBe('not');
	expect(outcomeOf([wake('other', { message: 'delivered' })], 'one')).toBe('not');
});

test('the box is unedited only with the same text and the same files', () => {
	const one = attempt('one');
	expect(unedited(one, 'one', [file.path])).toBe(true);
	expect(unedited(one, 'one!', [file.path])).toBe(false);
	expect(unedited(one, 'one', [])).toBe(false);
	expect(unedited(one, 'one', [file.path, null])).toBe(false);
});

const EMPTY: SavedBox = { text: '', files: [], at: 0, pending: null };

test('a saved box comes back; its send and files only until a 接回 is no longer possible; anything else is empty', () => {
	const full: SavedBox = { text: '字', files: [file], at: NOW, pending: attempt('one') };
	expect(readBox(writeBox(full), NOW + 1)).toEqual(full);
	expect(readBox(writeBox(full), NOW + CLOSED_KEEP_MS)).toEqual({ ...EMPTY, text: '字' });
	expect(writeBox(EMPTY)).toBeNull();
	for (const raw of [null, '{', 'null', '[]', '{"text":3}']) expect(readBox(raw, NOW)).toEqual(EMPTY);
});

test('a failure is named once, and an uncertain resume reads as a wake does', () => {
	const time = new Date(NOW).toISOString();
	expect(closedResumeText({ state: 'failed', reason: 'hcom 接回失敗：boom', time })).toBe('hcom 接回失敗：boom');
	expect(closedResumeText({ state: 'failed', reason: '找不到工作區', time })).toBe('接回失敗：找不到工作區');
	expect(closedResumeText({ state: 'resuming', time, uncertain: true })).toBe(RESUME_PENDING_TEXT);
});
