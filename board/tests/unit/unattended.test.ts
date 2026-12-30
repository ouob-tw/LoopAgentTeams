// What the 無人模式 form starts from (#1157): the default template when there is no version to
// change, the version in effect for 修改, and a cleared field still holding the send back.
import { expect, test } from 'bun:test';
import { formFor, formProblem, unattendedFrom } from '../../src/lib/board/unattended.ts';

const GOAL = '完成用戶訊息';
const DONE = '依照用戶說過的話核對需求是否都完成';

const scope = { ticket_confirmation: true, assume_defaults: true, prototype_decide: true };
const version = { version: 2, goal: '#577 修錯字', done: ['合併', '測試全過'], scope, stop: { quota: true, max_hours: 3 }, source: 'board-form', started_at: '2026-12-30T00:00:00Z', ended_at: null };
const view = (given: object | null) => {
	const read = unattendedFrom({
		status: 'ok',
		state: given ? 'active' : 'none',
		settings: { mode: { value: 'manual', layer: 'default' }, max_hours: { value: 8 } },
		version: given
	});
	if (!('mode' in read)) throw new Error('unreadable fixture');
	return read;
};

test('turning it on with no version starts from the default template and can be sent as it is', () => {
	const form = formFor(view(null), false);
	expect([form.goal, form.done]).toEqual([GOAL, DONE]);
	expect(formProblem(form)).toBeNull();
});

test('修改 starts from the version in effect, not the template', () => {
	const form = formFor(view(version), true);
	expect([form.goal, form.done]).toEqual(['#577 修錯字', '合併\n測試全過']);
});

test('a cleared field still holds the send back', () => {
	const form = formFor(view(null), false);
	expect(formProblem({ ...form, goal: ' ' })).toContain('這一輪的目標');
	expect(formProblem({ ...form, done: '' })).toContain('怎麼算做完');
});
