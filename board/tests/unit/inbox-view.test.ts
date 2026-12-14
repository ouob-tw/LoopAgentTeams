// Which questions get a 待決 bar under the controller's card (#724): one waiting for an answer
// does; one whose answer is sent does not, unless something went wrong with that answer.
import { expect, test } from 'bun:test';
import type { AnswerOutcome, Submitted } from '../../src/lib/board/answering.svelte.ts';
import type { AnswerState } from '../../src/lib/board/inbox-view.ts';
import { barCount, hiding, inboxView, pendingBars } from '../../src/lib/board/inbox-view.ts';
import type { InboxItem, InboxQuestion } from '../../src/lib/board/types.ts';

const item = (id: string, unsent: boolean, { revision = 1, notifyFailed = false } = {}) =>
	({ kind: 'question', key: `q:s1:${id}`, unsent, notifyFailed, question: { id, revision } }) as unknown as InboxQuestion;
const sent = (revision = 1, notifyFailed = false): Submitted => ({ revision, answer: 'A. 甲', note: '', notifyFailed, reason: null, logError: null });
const none = { submitted: {} as Record<string, Submitted>, outcomes: {} as Record<string, AnswerOutcome> };
const shown = (bars: ReturnType<typeof pendingBars>) => bars.map(({ item, problem }) => [item.question.id, problem]);

test('a question waiting for an answer has a bar; one whose answer is sent has none, here or after a reload', () => {
	expect(shown(pendingBars([item('A', true), item('B', false)], none))).toEqual([['A', null]]);
	// Sent from this page before the board's data says so.
	expect(shown(pendingBars([item('A', true)], { ...none, submitted: { 'q:s1:A': sent() } }))).toEqual([]);
});

test('the controller asking the same question again opens a bar for the new version', () => {
	expect(shown(pendingBars([item('A', true, { revision: 2 })], { ...none, submitted: { 'q:s1:A': sent(1) } }))).toEqual([['A', null]]);
});

test('a sent answer whose notification failed brings its bar back, saying so', () => {
	expect(shown(pendingBars([item('A', false, { notifyFailed: true })], none))).toEqual([['A', '已送出，但通知主控失敗']]);
	expect(shown(pendingBars([item('A', false)], { ...none, submitted: { 'q:s1:A': sent(1, true) } }))).toEqual([['A', '已送出，但通知主控失敗']]);
	// The board's data not caught up yet: still waiting there.
	expect(shown(pendingBars([item('A', true)], { ...none, submitted: { 'q:s1:A': sent(1, true) } }))).toEqual([['A', '已送出，但通知主控失敗']]);
});

test('an answer its controller reads once back from its event task is not a failed notification', () => {
	const waits = { ...item('A', false), readOnReturn: true };
	expect(shown(pendingBars([waits], none))).toEqual([]);
	expect(shown(pendingBars([waits], { ...none, submitted: { 'q:s1:A': sent(1, true) } }))).toEqual([]);
});

test('an answer refused keeps the bar and says why', () => {
	const refused = (status: AnswerOutcome['status']) =>
		shown(pendingBars([item('A', true)], { ...none, outcomes: { 'q:s1:A': { status, reason: null } } }));
	expect(refused('question_changed')).toEqual([['A', '答覆被退回：題目已改版，請重新作答']]);
	expect(refused('invalid_answer')).toEqual([['A', '答覆被退回：格式不符，請重新作答']]);
	// Told on the answer card: the board takes an ended controller's questions out of its data.
	expect(refused('ended')).toEqual([['A', null]]);
	expect(refused('unknown')).toEqual([['A', null]]);
});

// #870 (ouob-tw/LoopAgentTeams-work#870): while the answer is on its way the question has no bar, so
// the bar is not on screen for a reply that may still be a refusal; once refused it is back.
test('a question whose answer is sending has no bar; refused, it is back with the reason', () => {
	const sending = { 'q:s1:A': true };
	expect(shown(pendingBars([item('A', true), item('B', true)], { ...none, sending }))).toEqual([['B', null]]);
	expect(shown(pendingBars([item('A', true)], { ...none, sending: {} }))).toEqual([['A', null]]);
	// Sending wins over what an earlier attempt left behind.
	const refusedBefore = { 'q:s1:A': { status: 'question_changed', reason: null } as AnswerOutcome };
	expect(shown(pendingBars([item('A', true)], { ...none, outcomes: refusedBefore, sending }))).toEqual([]);
	// The server's refusal ends the sending: the bar returns saying why.
	expect(shown(pendingBars([item('A', true)], { ...none, outcomes: refusedBefore, sending: {} }))).toEqual([['A', '答覆被退回：題目已改版，請重新作答']]);
	// A network failure ends it too, with no reason known: back as a plain waiting question.
	expect(shown(pendingBars([item('A', true)], { ...none, outcomes: { 'q:s1:A': { status: 'unknown', reason: null } }, sending: {} }))).toEqual([['A', null]]);
});

// The counts of the tab badge, the roster and the controller page (#913): one definition.
const full = (id: string, controllerId: string, unsent = true) => ({ ...item(id, unsent), controllerId }) as unknown as InboxQuestion;
const report = (key: string, readAt: string | null) => ({ kind: 'report', key, readAt }) as unknown as InboxItem;
const ctl = (id: string, pendingCount: number) => ({ id, pendingCount });
const state = (over: Partial<AnswerState> = {}): AnswerState => ({ submitted: {}, outcomes: {}, sending: {}, ...over });

test('a question whose answer is sending is hidden from the list and every count; refused, it flashes back', () => {
	const inbox = [full('A', 'c1'), full('B', 'c1'), report('r1', null)];
	const sending = state({ sending: { 'q:s1:A': true } });
	expect(hiding(inbox[0] as InboxQuestion, sending)).toBe(true);
	const during = inboxView(inbox, [ctl('c1', 2)], sending);
	expect(during.listed.map((entry) => entry.key)).toEqual(['q:s1:B', 'r1']);
	expect(during.pending).toBe(1);
	expect(during.controllers[0]!.pendingCount).toBe(1);
	// The server refused it: sending ends, the outcome stays.
	const after = inboxView(inbox, [ctl('c1', 2)], state({ outcomes: { 'q:s1:A': { status: 'question_changed', reason: null } } }));
	expect(after.listed.map((entry) => entry.key)).toEqual(['q:s1:A', 'q:s1:B', 'r1']);
	expect(after.pending).toBe(2);
	expect(after.controllers[0]!.pendingCount).toBe(2);
});

test('an accepted answer the board does not show yet is hidden until it does, or the question is a new version', () => {
	const inbox = [full('A', 'c1')];
	expect(inboxView(inbox, [ctl('c1', 1)], state({ submitted: { 'q:s1:A': sent(1) } })).pending).toBe(0);
	expect(inboxView(inbox, [ctl('c1', 1)], state({ submitted: { 'q:s1:A': sent(2) } })).pending).toBe(1);
});

test('pending is counted per controller and in total; the roster never goes below zero', () => {
	const inbox = [full('A', 'c1'), full('B', 'c2'), full('C', 'c2')];
	const view = inboxView(inbox, [ctl('c1', 1), ctl('c2', 2), ctl('c3', 0)], state({ sending: { 'q:s1:B': true, 'q:s1:C': true } }));
	expect(view.controllers.map((controller) => controller.pendingCount)).toEqual([1, 0, 0]);
	expect(view.pending).toBe(1);
	expect(inboxView([full('A', 'c1')], [ctl('c1', 0)], state({ sending: { 'q:s1:A': true } })).controllers[0]!.pendingCount).toBe(0);
});

test('unread counts only reports not read; the list holds unread reports and unhidden questions', () => {
	const inbox = [report('r1', null), report('r2', '2026-12-14T00:00:00Z'), full('A', 'c1', false)];
	const view = inboxView(inbox, [], state());
	expect(view.unread).toBe(1);
	expect(view.listed.map((entry) => entry.key)).toEqual(['r1', 'q:s1:A']);
	expect(view.pending).toBe(0);
});

test('the controller page counts bars: waiting questions plus answered ones that went wrong', () => {
	expect(barCount([item('A', true), item('B', false, { notifyFailed: true }), item('C', false)], state())).toBe(2);
	expect(barCount([item('A', true)], state({ sending: { 'q:s1:A': true } }))).toBe(0);
});
