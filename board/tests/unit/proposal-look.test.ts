// Where a task proposal's proposer is and which step sent it (#773).
import { expect, test } from 'bun:test';
import { proposerPlace } from '../../src/lib/board/proposer-look.ts';
import { proposalPlace, type TranscriptView } from '../../src/lib/board/transcript.ts';

const lists = {
	controllers: [{ id: 's-1', hcomName: 'grp-vasuno' }],
	agents: [{ id: 's-2', hcomName: 'grp-zomona' }, { id: null, hcomName: 'grp-nosession' }],
	closed: [{ id: 's-3', hcomName: 'grp-bemita' }]
};

test('the proposer is matched by its session, by name only without one', () => {
	expect(proposerPlace({ name: 'x', sessionId: 's-1' }, lists)).toEqual({ place: { kind: 'controller', id: 's-1' }, id: 's-1', unsure: false });
	expect(proposerPlace({ name: 'x', sessionId: 's-3' }, lists)).toMatchObject({ place: { kind: 'agent', id: 's-3' }, unsure: false });
	// Another session under the same name is another conversation.
	expect(proposerPlace({ name: 'grp-vasuno', sessionId: 's-gone' }, lists)).toBeNull();
	expect(proposerPlace({ name: 'grp-zomona', sessionId: null }, lists)).toMatchObject({ id: 's-2', unsure: true });
	expect(proposerPlace({ name: 'grp-nosession', sessionId: null }, lists)).toBeNull();
});

const AT = Date.parse('2026-11-29T10:00:00Z');
const view = (items: [number, string, string?][], before: number | null = null) =>
	({ before, items: items.map(([ago, detail, name = 'Bash'], seq) => ({ kind: 'tool', seq, name, label: '', detail, error: false, time: new Date(AT - ago * 1000).toISOString() })) }) as unknown as TranscriptView;

test('a shown submit wins over a nearer hidden command; a status or a safe command is not it', () => {
	expect(proposalPlace(view([[90, 'uv run task-proposal.py submit t.json'], [2, 'cd …']]), AT)).toBe(0);
	expect(proposalPlace(view([[90, 'uv run /a/task-proposal/scripts/task-pr…'], [2, 'cd …']]), AT)).toBe(0);
	expect(proposalPlace(view([[90, 'uv …'], [2, '']]), AT)).toBe(1);
	expect(proposalPlace(view([[5, 'uv run task-proposal.py status abc'], [3, 'ls /tmp']]), AT)).toBeNull();
	// Sent long before or well after the board received it.
	expect(proposalPlace(view([[600, 'tp task-proposal submit'], [-120, 'task-proposal submit']]), AT)).toBeNull();
	// Not reaching back that far yet: earlier parts are wanted.
	expect(proposalPlace(view([[10, 'ls']], 5), AT)).toBeUndefined();
	// A guess waits for the earlier page, which may hold the shown submit; a shown submit does not.
	expect(proposalPlace(view([[10, 'cd …']], 5), AT)).toBeUndefined();
	expect(proposalPlace(view([[10, 'task-proposal.py submit t.json']], 5), AT)).toBe(0);
	// Reaching back far enough, the guess stands.
	expect(proposalPlace(view([[600, 'ls'], [10, 'cd …']], 5), AT)).toBe(1);
});
