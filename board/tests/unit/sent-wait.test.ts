// How long a controller the board just sent to counts as at work before it is seen so (#1017).
import { expect, test } from 'bun:test';
import type { Agent } from '../../src/lib/board/types.ts';
import type { Sources } from '../../src/lib/server/model.ts';
import { createSentWait } from '../../src/lib/server/sent-wait.ts';

const RESUME_MS = 180_000;
const lists = (status: 'working' | 'idle' | null, running = status !== null) =>
	({
		running: new Set(running ? ['s-lead'] : []), paused: new Set(), active: [{ session_id: 's-lead' }],
		agents: status ? [{ id: 's-lead', status, inHerdr: true, noHooks: false } as Agent] : []
	}) as unknown as Sources;

function start(resuming: boolean) {
	let now = 1_000_000;
	const wait = createSentWait(RESUME_MS, () => now);
	wait.add('s-lead', resuming);
	/** This many milliseconds after the message, with lists asked for `age` before that. */
	const at = (ms: number, from: Sources, age = 0) => ((now = 1_000_000 + ms), wait.settle(from, now - age).has('s-lead'));
	return { wait, at };
}

test('a message typed in counts for 15 seconds when no turn is seen', () => {
	const { at } = start(false);
	expect(at(14_999, lists('idle'))).toBe(true);
	expect(at(15_000, lists('idle'))).toBe(false);
	expect(at(15_001, lists('idle'))).toBe(false);
});

test('it is over once seen at work, but not by lists from before the message, which may show the turn before', () => {
	const { at } = start(false);
	expect(at(500, lists('working'), 1_000)).toBe(true);
	expect(at(2_000, lists('working'))).toBe(false);
	expect(at(2_100, lists('idle'))).toBe(false);
});

test('it is over once its client is closed, not while Herdr still has it', () => {
	expect(start(false).at(2_000, lists(null))).toBe(false);
	expect(start(false).at(2_000, lists('idle', false))).toBe(true);
});

test('a resume counts until its client is seen at work, however long after hcom lists it, and at most the launch wait', () => {
	const slow = start(true);
	expect(slow.at(10_000, lists(null))).toBe(true);
	expect(slow.at(20_000, lists('idle'))).toBe(true);
	expect(slow.at(90_000, lists('idle'))).toBe(true);
	expect(slow.at(92_000, lists('working'))).toBe(false);
	const never = start(true);
	expect(never.at(RESUME_MS - 1, lists(null))).toBe(true);
	expect(never.at(RESUME_MS, lists(null))).toBe(false);
});

test('a resume that failed is dropped at once', () => {
	const { wait, at } = start(true);
	expect(wait.drop('s-lead')).toBe(true);
	expect(wait.drop('s-lead')).toBe(false);
	expect(at(1, lists(null))).toBe(false);
});
