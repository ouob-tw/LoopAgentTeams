// How the information page shows a conversation: operations folded between texts, one line per
// operation when opened, and pages joined without repeating or dropping a text.
import { expect, test } from 'bun:test';
import {
	placesByTime,
	pdRunPlace,
	segments,
	toolLine,
	toolsSummary,
	withEarlier,
	withLatest,
	type TranscriptItem,
	type TranscriptPage,
	type TranscriptText,
	type TranscriptTool
} from '../../src/lib/board/transcript.ts';

const say = (seq: number, kind: 'user' | 'assistant' = 'assistant'): TranscriptText => ({ seq, kind, time: null, text: `第 ${seq} 段` });
const op = (seq: number, overrides: Partial<TranscriptTool> = {}): TranscriptTool => ({
	seq,
	kind: 'tool',
	time: null,
	name: 'Bash',
	label: '執行指令',
	detail: 'git status',
	error: false,
	...overrides
});
const page = (items: TranscriptItem[], before: number | null = null): TranscriptPage => ({ items, before, skipped: 0 });
const seqs = (items: TranscriptItem[]) => items.map((item) => item.seq);

test('a rewind drops loaded old-branch history even when its page positions overlap', () => {
	let view = withLatest(null, { ...page([say(0), say(1), say(2), say(3)]), revision: 'original' });
	const oldEarlier = { ...page([say(0), say(1)]), revision: 'original' };
	// A later branch grew beyond its first page. Its prefix must be reloaded from this branch.
	view = withLatest(view, { ...page([{ ...say(2), text: 'edited input' }, { ...say(3), text: 'new answer' }], 2), revision: 'rewritten' });
	expect(view.items.map((item) => item.kind !== 'tool' && item.text)).toEqual(['edited input', 'new answer']);
	expect(view.before).toBe(2);
	// An earlier request that was in flight before rewind must not revive its old text.
	expect(withEarlier(view, oldEarlier, 2)).toBe(view);
	view = withEarlier(view, { ...page([{ ...say(0), text: 'retained input' }, { ...say(1), text: 'retained answer' }]), revision: 'rewritten' }, 2);
	expect(view.items.map((item) => item.kind !== 'tool' && item.text)).toEqual(['retained input', 'retained answer', 'edited input', 'new answer']);
});

test('the operations between two texts fold into one line that counts them', () => {
	const shown = segments([say(0, 'user'), op(1), op(2), op(3), say(4), op(5), say(6)]);
	expect(shown.map((segment) => segment.kind)).toEqual(['text', 'tools', 'text', 'tools', 'text']);
	const first = shown[1];
	expect(first.kind === 'tools' && toolsSummary(first.items)).toBe('⋯ 做了 3 個操作');
	expect(shown[3].kind === 'tools' && toolsSummary(shown[3].items)).toBe('⋯ 做了 1 個操作');
});

test('a group keeps its key as more operations arrive, so an opened group stays open', () => {
	const before = segments([say(0), op(1)]);
	const after = segments([say(0), op(1), op(2)]);
	expect(after[1].key).toBe(before[1].key);
});

const at = (item: TranscriptItem, time: string | null): TranscriptItem => ({ ...item, time });
const asked = (id: string, createdAt: string) => ({ id, createdAt });

test('a board ask goes after the items from before it was asked, a timeless item counting as the one before it', () => {
	const items = [at(say(0, 'user'), '2026-10-24T09:00:00Z'), at(op(1), '2026-10-24T09:01:00Z'), at(op(2), null), at(op(3), '2026-10-24T09:03:00Z'), at(say(4), '2026-10-24T09:04:00Z')];
	const places = placesByTime(items, [asked('a', '2026-10-24T09:02:00Z'), asked('b', '2026-10-24T09:02:30Z'), asked('c', '2026-10-24T09:05:00Z'), asked('d', '2026-10-24T08:00:00Z')]);
	expect([...places].map(([seq, asks]) => [seq, asks.map((entry) => entry.id)])).toEqual([
		[3, ['a', 'b']],
		[null, ['c']],
		[0, ['d']]
	]);
	// The operations around it are two groups, so the card falls between them.
	expect(segments(items, new Set([3])).map((segment) => segment.key)).toEqual(['t0', 'o1', 'o3', 't4']);
});

test('an opened group shows one summary line per operation, a failed one marked', () => {
	expect(toolLine(op(1))).toBe('🔧 執行指令：git status');
	expect(toolLine(op(2, { name: 'Write', label: '寫檔', detail: 'src/a.ts', error: true }))).toBe('✗ 🔧 寫檔：src/a.ts');
	expect(toolLine(op(3, { name: 'TodoWrite', label: 'TodoWrite', detail: '' }))).toBe('🔧 TodoWrite');
	expect(toolLine(op(4, { name: 'hcom', label: '收到 hcom 通知', detail: '' }))).toBe('📨 收到 hcom 通知');
	expect(toolLine(op(5, { name: 'hook', label: 'hook 提示', detail: '' }))).toBe('🪝 hook 提示');
});

test('a newer latest page replaces only its own part, keeping earlier pages loaded', () => {
	let view = withLatest(null, page([say(10), op(11), say(12)], 10));
	view = withEarlier(view, page([say(0), op(1), say(5), op(6)]), 10);
	expect(seqs(view.items)).toEqual([0, 1, 5, 6, 10, 11, 12]);
	expect(view.before).toBeNull();

	// The same texts again plus what was added since, as the latest page now reads.
	view = withLatest(view, page([say(10), op(11), say(12), op(13), say(14)], 10));
	expect(seqs(view.items)).toEqual([0, 1, 5, 6, 10, 11, 12, 13, 14]);
	expect(view.before).toBeNull();

	// The latest page moved on past older texts it no longer holds; they stay as loaded.
	view = withLatest(view, page([say(12), op(13), say(14), say(15)], 12));
	expect(seqs(view.items)).toEqual([0, 1, 5, 6, 10, 11, 12, 13, 14, 15]);
});

test('when more changed than one page holds, only the new page is kept and older ones load again', () => {
	const view = withLatest(withLatest(null, page([say(0), say(1)])), page([say(90), say(91)], 90));
	expect(seqs(view.items)).toEqual([90, 91]);
	expect(view.before).toBe(90);
});

test('an earlier page never repeats what is already loaded', () => {
	const view = withEarlier(withLatest(null, page([say(5), say(6)], 5)), page([say(3), op(4), say(5)], 3), 5);
	expect(seqs(view.items)).toEqual([3, 4, 5, 6]);
	expect(view.before).toBe(3);
});

test('an earlier page that arrives after the latest page jumped ahead is dropped, leaving no gap', () => {
	const texts = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => say(from + index));
	// 50–99 loaded; 載入更早 asks for the page before 50.
	let view = withLatest(null, page(texts(50, 99), 50));
	const requested = view.before!;
	// Meanwhile so much was written that the latest page now starts at 151.
	view = withLatest(view, page(texts(151, 200), 151));
	expect(view.before).toBe(151);

	// The slow answer for the old cursor (0–49) comes back.
	const after = withEarlier(view, page(texts(0, 49)), requested);

	expect(seqs(after.items)).toEqual(seqs(texts(151, 200)));
	expect(after.before).toBe(151);
});

test('a pd request is found at the `pd run` that made it: its command first, then the nearest in time', () => {
	const at = Date.parse('2026-10-29T10:00:00Z');
	const time = (seconds: number) => new Date(at + seconds * 1000).toISOString();
	const tool = (seq: number, seconds: number, detail: string) => ({ seq, kind: 'tool' as const, time: time(seconds), name: 'Bash', label: '執行指令', detail, error: false });
	const items = [
		tool(1, -200, 'pd run -- gh api user'),
		tool(2, -40, 'pd run -- python3 /home/u/tools/npm_login.py'),
		tool(3, -2, 'pd …'),
		tool(4, -1, 'ls /home/u'),
		tool(5, -900, 'pd run -- python3 /home/u/tools/npm_login.py')
	];
	const look = { at, command: ['python3', '/home/u/tools/npm_login.py'] };
	// The one whose command shows, though another pd call is nearer; one too long ago does not count.
	expect(pdRunPlace({ items, before: null, skipped: 0 }, look)).toBe(2);
	// Without one showing the command, the nearest pd call.
	expect(pdRunPlace({ items: [items[0], items[2], items[3]], before: null, skipped: 0 }, look)).toBe(3);
	// None near: null once the pages reach back far enough or the conversation starts, else undefined.
	expect(pdRunPlace({ items: [items[3], items[4]].sort((a, b) => a.seq - b.seq), before: null, skipped: 0 }, look)).toBeNull();
	expect(pdRunPlace({ items: [items[3]], before: 40, skipped: 0 }, look)).toBeUndefined();
	expect(pdRunPlace({ items: [tool(0, -1000, 'ls'), items[3]], before: 40, skipped: 0 }, look)).toBeNull();
});

test('a pd request made inside a command the transcript hides is found at the nearest hidden command', () => {
	// The helper shows a command with `;`, `&&` or a pipe only as its program: the main controller's
	// `cd /repo; pd delete --item x` reaches the board as `cd …`.
	const at = Date.parse('2026-11-06T13:11:14Z');
	const time = (seconds: number) => new Date(at + seconds * 1000).toISOString();
	const tool = (seq: number, seconds: number, detail: string, name = 'Bash') => ({ seq, kind: 'tool' as const, time: time(seconds), name, label: '執行指令', detail, error: false });
	const items = [tool(1, -70, 'cd …'), tool(2, -2, 'cd …'), tool(3, -1, 'ls /home/u'), tool(4, 0, '', 'Read')];
	const look = { at, command: [] };
	// The nearest hidden command, not the nearer one shown in full as something else, nor another tool.
	expect(pdRunPlace({ items, before: null, skipped: 0 }, look)).toBe(2);
	// A Codex agent's shell tool the same.
	expect(pdRunPlace({ items: [tool(7, -3, 'cd …', 'exec')], before: null, skipped: 0 }, look)).toBe(7);
	// A `pd` shown in full still wins over a hidden command.
	expect(pdRunPlace({ items: [tool(8, -30, 'pd run -- ls'), tool(9, -1, 'cd …')], before: null, skipped: 0 }, look)).toBe(8);
	// Nothing hidden or pd near: none.
	expect(pdRunPlace({ items: [tool(10, -1, 'ls /home/u'), tool(11, -900, 'cd …')], before: null, skipped: 0 }, look)).toBeNull();
});
