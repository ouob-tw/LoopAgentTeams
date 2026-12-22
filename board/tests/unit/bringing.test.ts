// What becomes of a message sent to a closed agent, told from the board's record of its session (#1007).
import { expect, test } from 'bun:test';
import type { SentEntry } from '../../src/lib/board/answers.ts';
import { broughtBack, EMPTY_BOX, mergeBox, readBox, unedited, withAttempt, writeBox, type Attempt, type SavedBox } from '../../src/lib/board/bringing.ts';
import { CLOSED_KEEP_MS, closedResumeText } from '../../src/lib/board/closed-agents.ts';
import { RESUME_PENDING_TEXT } from '../../src/lib/board/wake.ts';

const NOW = Date.parse('2026-12-22T10:00:00Z');
const file = { name: 'a.png', size: 3, path: '/tmp/up/a.png' };
const attempt = (id: string, text = id): Attempt => ({ id, text, files: [file] });
const wake = (id: string, fields: object) => ({ id, kind: 'wake', route: 'resume', open: false, closed: null, ...fields }) as unknown as SentEntry;
const sends = withAttempt(withAttempt(undefined, attempt('one'), NOW), attempt('two'), NOW);

test('the attempt whose resume succeeded brought it back, also when a later one was refused', () => {
	expect(broughtBack([wake('two', { closed: 'succeeded' }), wake('one', { closed: 'abandoned' })], sends)).toEqual(attempt('two'));
	expect(broughtBack([wake('two', { route: null, outcome: 'refused' }), wake('one', { closed: 'succeeded' })], sends)).toEqual(attempt('one'));
});

test('an unsettled one waits; one given up, failed, or followed by a resume of someone else did not', () => {
	expect(broughtBack([wake('two', { open: true })], sends)).toBe('waiting');
	expect(broughtBack([wake('two', { closed: 'abandoned' })], sends)).toBeNull();
	expect(broughtBack([wake('two', { outcome: 'failed' })], sends)).toBeNull();
	expect(broughtBack([wake('other', { closed: 'succeeded' }), wake('two', { closed: 'succeeded' })], sends)).toBeNull();
	expect(broughtBack([], sends)).toBeNull();
});

test('the box is unedited only with the same text and the same files', () => {
	const one = attempt('one');
	expect(unedited(one, 'one', [file.path])).toBe(true);
	expect(unedited(one, 'one!', [file.path])).toBe(false);
	expect(unedited(one, 'one', [])).toBe(false);
	expect(unedited(one, 'one', [file.path, null])).toBe(false);
});

test('past five attempts the oldest that is over goes first, an open one is kept', () => {
	let all = withAttempt(undefined, attempt('open'), NOW);
	for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) all = withAttempt(all, { ...attempt(id), over: true }, NOW);
	expect(all.attempts.map((one) => one.id)).toEqual(['open', 'r3', 'r4', 'r5', 'r6']);
});

const box = (fields: Partial<SavedBox>): SavedBox => ({ ...EMPTY_BOX, ...fields });

test('a saved box comes back; its sends and files only until a 接回 is no longer possible; anything else is empty', () => {
	const full = box({ ...sends, text: '字', files: [file] });
	expect(readBox(writeBox(full), NOW + 1)).toEqual(full);
	expect(readBox(writeBox(full), NOW + CLOSED_KEEP_MS)).toEqual(box({ text: '字' }));
	expect(writeBox(EMPTY_BOX)).toBeNull();
	for (const raw of [null, '{', 'null', '[]', '{"text":3}']) expect(readBox(raw, NOW)).toEqual(EMPTY_BOX);
});

test('what another tab cleared does not come back, and what this one changed since stays', () => {
	const seen = box({ ...sends, text: '字', files: [file] });
	expect(mergeBox(seen, seen, EMPTY_BOX)).toMatchObject({ text: '', files: [], attempts: [] });
	expect(mergeBox({ ...seen, text: '新的' }, seen, EMPTY_BOX)).toMatchObject({ text: '新的', files: [], attempts: [] });
	const other = { ...file, path: '/tmp/up/b.png' };
	// Sent there meanwhile, with another file; this tab took the first one off.
	const theirs = withAttempt(sends, attempt('three'), NOW + 5);
	expect(mergeBox({ ...seen, files: [] }, seen, { ...seen, ...theirs, files: [file, other] })).toMatchObject({ text: '字', files: [other], attempts: theirs.attempts });
	expect(mergeBox({ ...seen, ...theirs }, seen, seen).attempts).toEqual(theirs.attempts);
});

test('a failure is named once, and an uncertain resume reads as a wake does', () => {
	const time = new Date(NOW).toISOString();
	expect(closedResumeText({ state: 'failed', reason: 'hcom 接回失敗：boom', time })).toBe('hcom 接回失敗：boom');
	expect(closedResumeText({ state: 'failed', reason: '找不到工作區', time })).toBe('接回失敗：找不到工作區');
	expect(closedResumeText({ state: 'resuming', time, uncertain: true })).toBe(RESUME_PENDING_TEXT);
});
