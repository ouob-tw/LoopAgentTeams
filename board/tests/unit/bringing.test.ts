// What becomes of a message sent to a closed agent, told from the board's record of its session (#1007).
import { expect, test } from 'bun:test';
import type { SentEntry } from '../../src/lib/board/answers.ts';
import { broughtBack, savedBringing, unedited, withAttempt, type Attempt } from '../../src/lib/board/bringing.ts';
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

test('saved sends come back until a 接回 is no longer possible; anything else saved is dropped', () => {
	const saved = JSON.stringify({ a: { ...sends, files: [file] }, b: { at: NOW }, c: 'x' });
	expect(savedBringing(saved, NOW + 1)).toEqual({ a: { ...sends, files: [file] } });
	expect(savedBringing(saved, NOW + CLOSED_KEEP_MS)).toEqual({});
	expect(savedBringing('{', NOW)).toEqual({});
	expect(savedBringing('null', NOW)).toEqual({});
});

test('a failure is named once, and an uncertain resume reads as a wake does', () => {
	const time = new Date(NOW).toISOString();
	expect(closedResumeText({ state: 'failed', reason: 'hcom 接回失敗：boom', time })).toBe('hcom 接回失敗：boom');
	expect(closedResumeText({ state: 'failed', reason: '找不到工作區', time })).toBe('接回失敗：找不到工作區');
	expect(closedResumeText({ state: 'resuming', time, uncertain: true })).toBe(RESUME_PENDING_TEXT);
});
