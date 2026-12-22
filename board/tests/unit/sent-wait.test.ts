// How long a controller the board just sent to counts as at work before it is seen so (#1017).
import { expect, test } from 'bun:test';
import type { Agent } from '../../src/lib/board/types.ts';
import type { Sources } from '../../src/lib/server/model.ts';
import { turnEnded, type HcomStatus } from '../../src/lib/server/hcom.ts';
import { createSentWait } from '../../src/lib/server/sent-wait.ts';

const RESUME_MS = 180_000;
/** Just before the message was typed in. */
const SINCE = 999_000;
const lists = (status: 'working' | 'idle' | null, running = status !== null) =>
	({
		running: new Set(running ? ['s-lead'] : []), paused: new Set(), active: [{ session_id: 's-lead' }],
		hcomAgents: running ? [{ name: 'lead', sessionId: 's-lead', status: 'listening' }] : [],
		agents: status ? [{ id: 's-lead', status, inHerdr: true, noHooks: false } as Agent] : []
	}) as unknown as Sources;

function start(resuming: boolean) {
	let now = 1_000_000;
	const wait = createSentWait(RESUME_MS, () => now);
	wait.add('s-lead', SINCE, resuming ? 'w-1' : undefined);
	/** This many milliseconds after the message, with lists asked for `age` before that. */
	const at = (ms: number, from: Sources, age = 0) => ((now = 1_000_000 + ms), wait.settle(from, now - age).has('s-lead'));
	const looks = (ms: number, from: Sources, age = 0) => ((now = 1_000_000 + ms), wait.toLookUp(from, now - age));
	return { wait, at, looks };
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

test('a resume whose message will not arrive is dropped at once, not by what is told of an earlier one', () => {
	const { wait, at } = start(true);
	expect(wait.told('s-lead', 'w-0', false)).toBe(false);
	expect(at(1, lists(null))).toBe(true);
	expect(wait.told('s-lead', 'w-1', false)).toBe(true);
	expect(wait.told('s-lead', 'w-1', false)).toBe(false);
	expect(at(2, lists(null))).toBe(false);
	// A message typed in meanwhile is no wake's.
	wait.add('s-lead', SINCE);
	expect(wait.told('s-lead', 'w-1', false)).toBe(false);
	expect(at(3, lists('idle'))).toBe(true);
});

test("a resume's turn is looked up only once its message is in the conversation; its client gone after that ends it", () => {
	const { wait, at, looks } = start(true);
	expect(looks(5_000, lists('idle'))).toEqual([]);
	expect(at(6_000, lists(null))).toBe(true);
	expect(wait.told('s-lead', 'w-1', true)).toBe(false);
	// Lists from before it arrived may lack a client just starting.
	expect(looks(7_000, lists('idle'), 2_000)).toEqual([]);
	expect(at(7_000, lists(null), 2_000)).toBe(true);
	expect(looks(8_000, lists('idle'))).toHaveLength(1);
	expect(at(9_000, lists(null))).toBe(false);
});

test('a turn no list showed is looked up while hcom lists the client idle, at growing gaps, and not once it is over', () => {
	const { wait, looks } = start(true);
	wait.told('s-lead', 'w-1', true);
	// Closed yet, at work, or lists from before the message: nothing to look up.
	expect(looks(100, lists(null))).toEqual([]);
	expect(looks(200, lists('working'))).toEqual([]);
	expect(looks(300, lists('idle'), 1_000)).toEqual([]);
	const looked: number[] = [];
	for (let ms = 1_000; ms < 60_000; ms += 1_000) if (looks(ms, lists('idle')).length) looked.push(ms / 1_000);
	expect(looked).toEqual([1, 3, 7, 15, 25, 35, 45, 55]);
	expect(looks(65_000, lists('idle'))).toEqual([{ id: 's-lead', name: 'lead', since: SINCE }]);
	expect(wait.ended('s-lead', SINCE)).toBe(true);
	expect(looks(90_000, lists('idle'))).toEqual([]);
});

test('the turn of an earlier message does not end the wait for a later one', () => {
	const { wait, at } = start(false);
	wait.add('s-lead', SINCE + 5_000);
	expect(wait.ended('s-lead', SINCE)).toBe(false);
	expect(at(1_000, lists('idle'))).toBe(true);
});

test('what shows that a turn is over: at work, then listening, in this session; agy has no start of a turn on record', () => {
	const changes = (...steps: string[]): HcomStatus[] => steps.map((step, index) => ({ status: step.split(' ')[0]!, context: step.split(' ')[1] ?? '', sessionId: 's-lead', time: index }));
	for (const client of ['claude', 'codex']) {
		expect(turnEnded(client, 's-lead', changes('listening start', 'active prompt', 'listening'))).toBe(true);
		expect(turnEnded(client, 's-lead', changes('active prompt', 'active tool:Bash', 'listening'))).toBe(true);
		expect(turnEnded(client, 's-lead', changes('listening start', 'active prompt'))).toBe(false);
		// An idle Claude says so again every minute.
		expect(turnEnded(client, 's-lead', changes('listening start', 'listening', 'listening'))).toBe(false);
	}
	expect(turnEnded('agy', 's-lead', changes('listening start', 'listening'))).toBe(true);
	expect(turnEnded('agy', 's-lead', changes('active tool:read_file', 'listening'))).toBe(true);
	expect(turnEnded('agy', 's-lead', changes('listening start'))).toBe(false);
	expect(turnEnded('agy', 's-lead', changes('listening start', 'active tool:read_file'))).toBe(false);
	// Another session under the same name.
	expect(turnEnded('codex', 's-other', changes('active prompt', 'listening'))).toBe(false);
	expect(turnEnded('codex', 's-lead', [])).toBe(false);
});
