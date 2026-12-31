// Reading a client's queued messages off its screen, and its input box while messages wait.
import { expect, test } from 'bun:test';
import { inputBoxEmpty } from '../../src/lib/board/permissions.ts';
import { codexComposer, isRecalled, latestLeft, parseQueuedMessages, queueShown, type QueuedMessage } from '../../src/lib/board/queued-messages.ts';
import * as shown from '../fixtures/queued-messages.ts';

const { FIRST, SECOND, claudeMessage, claudeScreen, codexScreen, agyScreen } = shown;
const one = (text: string): QueuedMessage[] => [{ text, steerable: true, steerScope: 'single' }];

test('Claude: one queued message, two of them wrapped and with several lines, and none', () => {
	expect(parseQueuedMessages('claude', claudeScreen([claudeMessage(['稍後回覆 OK'], 'queued')])).items).toEqual(one('稍後回覆 OK'));
	const two = claudeScreen([claudeMessage(FIRST, 'queued'), claudeMessage(SECOND, 'queued')]);
	expect(parseQueuedMessages('claude', two).items).toEqual([
		{ text: FIRST.join('\n'), steerable: false, steerScope: 'all' },
		{ text: SECOND.join('\n'), steerable: true, steerScope: 'all' }
	]);
	const idle = claudeScreen([claudeMessage(SECOND, 'sent')], { queued: false, box: shown.CLAUDE_EMPTY_BOX });
	expect(parseQueuedMessages('claude', idle)).toEqual({ items: [] });
	expect(queueShown('claude', idle)).toBe(false);
	expect(parseQueuedMessages('claude', '')).toEqual({ items: [] });
});

test('Claude: a message already sent just above the queue is history, in any theme', () => {
	const screen = claudeScreen([claudeMessage(FIRST, 'sent'), claudeMessage(SECOND, 'queued')]);
	expect(parseQueuedMessages('claude', screen).items).toEqual(one(SECOND.join('\n')));
	const dark = screen.replaceAll('38;2;95;95;95', '38;2;153;153;153').replaceAll('38;2;0;0;0', '38;2;255;255;255').replaceAll('48;2;240;240;240', '48;2;55;55;55');
	expect(parseQueuedMessages('claude', dark).items).toEqual(one(SECOND.join('\n')));
});

test('Claude: a queue whose text ran off the top is still a queue, not an empty one', () => {
	const screen = claudeScreen([claudeMessage(SECOND, 'queued')]).split('\n').slice(4).join('\n');
	expect(parseQueuedMessages('claude', screen).items).toEqual([]);
	expect(queueShown('claude', screen)).toBe(true);
});

test('Claude: the hint quoted in a reply is no queue', () => {
	const quoted = claudeScreen([claudeMessage(['x'], 'sent'), ['● 畫面會顯示：', '  ⎿  Queued · ctrl+enter to send now']], { queued: false, box: shown.CLAUDE_EMPTY_BOX });
	expect(queueShown('claude', quoted)).toBe(false);
	expect(parseQueuedMessages('claude', quoted).items).toEqual([]);
});

test('Codex: one queued message, two of them wrapped and with several lines, and none', () => {
	expect(parseQueuedMessages('codex', codexScreen([['later']])).items).toEqual(one('later'));
	expect(parseQueuedMessages('codex', codexScreen([FIRST, SECOND])).items).toEqual([
		{ text: FIRST.join('\n'), steerable: false, steerScope: 'last' },
		{ text: SECOND.join('\n'), steerable: true, steerScope: 'last' }
	]);
	expect(parseQueuedMessages('codex', codexScreen([['one', '', 'three']])).items).toEqual(one('one\n\nthree'));
	expect(parseQueuedMessages('codex', codexScreen([]))).toEqual({ items: [] });
	expect(queueShown('codex', codexScreen([]))).toBe(false);
});

test("Codex: a message in the hint's own words is a message", () => {
	const texts = (messages: string[][]) => parseQueuedMessages('codex', codexScreen(messages)).items.map((item) => item.text);
	expect(texts([['first'], ['edit last queued message']])).toEqual(['first', 'edit last queued message']);
	expect(texts([['first'], ['please edit last queued message']])).toEqual(['first', 'please edit last queued message']);
	expect(texts([['first'], ['shift+← edit last queued message']])).toEqual(['first', 'shift+← edit last queued message']);
	expect(texts([['first'], ['second', 'shift+← edit last queued message']])).toEqual(['first', 'second\nshift+← edit last queued message']);
});

test("Codex's input box is told from its hint, and from the message taken back with anything typed into it", () => {
	const box = (text: string) => codexComposer(codexScreen([], `\x1b[1m›\x1b[0m ${text}`));
	expect(codexComposer(codexScreen([]))).toBe('');
	expect(box('Ask Codex to do anything')).toBe('Ask Codex to do anything');
	expect(codexComposer('no box')).toBeNull();
	expect(box('one\n\n  three')).toBe('one\n\nthree');
	const queued = FIRST.join('\n');
	// Two columns wider than the queue, it wraps elsewhere.
	expect(isRecalled(queued, box(FIRST.join(' ').replace('alpha bravo', 'alpha bravo\n '))!)).toBe(true);
	expect(isRecalled('中文字\n很長', box('中文\n  字很長')!)).toBe(true);
	for (const other of [`${FIRST.join(' ')} more`, `x${FIRST.join(' ')}`, FIRST.join(' ').replace('juliet', 'juliett'), '']) expect(isRecalled(queued, other)).toBe(false);
	expect(isRecalled('把「 」換掉', '把「  」換掉')).toBe(false);
	expect(isRecalled('one\ntwo\n…', 'one\ntwo\nthree')).toBe(true);
	expect(isRecalled('one\ntwo\n…', 'one\nthree')).toBe(false);
});

test("Codex's input box without rules around it is read down to the footer, blank rows included", () => {
	const box = (text: string) => codexComposer(codexScreen([], `\x1b[1m›\x1b[0m ${text}`, false));
	expect(codexComposer(codexScreen([], undefined, false))).toBe('');
	expect(box('review\n  \n  ignore tests')).toBe('review\n\nignore tests');
	expect(isRecalled('review\n\nignore tests', box('review\n  \n  ignore tests')!)).toBe(true);
	expect(box('later\n\n  wait, do not')).toBe('later\n\nwait, do not');
	// A paragraph that looks like the footer is still text above the real one.
	expect(box('later\n\n  GPT-6 low · ~/x')).toBe('later\n\nGPT-6 low · ~/x');
	const under = (footer: string) => codexComposer(`› later\n\n  more\n\n${footer}`);
	expect(under('  GPT 6.1 Terra L · ~/workspace · Ctx 2.1W ·…\n  ← for agents · ? for shortcuts\n')).toBe('later\n\nmore');
	expect(under('  GPT-6 low · ~/x · a long\n  title\n  ? for shortcuts')).toBe('later\n\nmore');
	// No footer known for certain: the end of the text is not known either.
	expect(under('  a note · of the user')).toBeNull();
	expect(codexComposer('› later')).toBeNull();
});

test('the latest message has left the queue only when it is itself no longer there', () => {
	const queue = (...messages: string[]) => parseQueuedMessages('codex', codexScreen(messages.map((text) => [text]))).items;
	const cases: [string[], string[], boolean][] = [
		[['A', 'B'], ['A'], true],
		[['A', 'B'], [], true],
		[['A', 'B'], ['A', 'C'], true],
		[['A', 'B'], ['A', 'B', 'C'], false],
		[['A', 'B'], ['B'], false],
		[['A', 'B'], ['B', 'C'], false],
		[['A', 'A'], ['A'], true],
		[['A', 'A'], ['A', 'A'], false],
		[['a  b', 'a b'], ['a b'], false],
		[['A', 'one two'], ['A', 'one\n    two'], false]
	];
	for (const [before, after, left] of cases) expect([before, after, latestLeft(queue(...before), queue(...after))]).toEqual([before, after, left]);
});

test('Antigravity: one queued message, two cut short as the terminal shows them, and none', () => {
	expect(parseQueuedMessages('agy', agyScreen([shown.AGY_FIRST_ALONE])).items).toEqual(one('ROW13_FIRST. Reply with FIRST_OK only afte...'));
	expect(parseQueuedMessages('agy', agyScreen([shown.AGY_FIRST, shown.AGY_SECOND])).items).toEqual([
		{ text: 'ROW13_FIRST. Reply with FIRST_OK only after the current command: alpha...', steerable: false, steerScope: 'all' },
		{ text: 'ROW13_SECOND. Reply with SECOND_OK after t...', steerable: true, steerScope: 'all' }
	]);
	expect(parseQueuedMessages('agy', agyScreen([]))).toEqual({ items: [] });
	// Rows without the hint were sent already.
	const sent = agyScreen([shown.AGY_FIRST, shown.AGY_SECOND_SENT, '  ⎿  Sending to agent...']);
	expect(parseQueuedMessages('agy', sent)).toEqual({ items: [] });
	expect(queueShown('agy', sent)).toBe(false);
});

test('Antigravity at 75 columns: a long message and one of several lines each show as one row cut short, kept as shown', () => {
	// The samples' own rows: the inputs were 185 characters, and three lines.
	const rows = [shown.AGY_FIRST, shown.AGY_SECOND];
	for (const row of rows) expect(row.length).toBeLessThanOrEqual(75);
	const { items } = parseQueuedMessages('agy', agyScreen(rows), { deliveredTexts: ['sent before'] });
	expect(items.map((item) => item.text)).toEqual(['ROW13_FIRST. Reply with FIRST_OK only after the current command: alpha...', 'ROW13_SECOND. Reply with SECOND_OK after t...']);
	for (const [index, whole] of [FIRST.join(' '), SECOND.join('\n')].entries()) {
		expect(whole.startsWith(items[index].text.slice(0, -3))).toBe(true);
		expect(items[index].text).not.toContain('\n');
	}
});

test('Antigravity: rows sent together as one input end the queue above a third; the row with the hint always counts', () => {
	const screen = agyScreen([shown.AGY_FIRST, shown.AGY_SECOND_SENT, '▸ third (alt+m to send immediately)']);
	expect(parseQueuedMessages('agy', screen, { deliveredTexts: ['earlier', shown.AGY_MERGED] }).items).toEqual(one('third'));
	// The same words sent before do not take the waiting one away.
	expect(parseQueuedMessages('agy', screen, { deliveredTexts: [shown.AGY_MERGED, 'third'] }).items).toEqual(one('third'));
	// A row above the first one sent is not looked at, sent or not.
	const above = agyScreen(['▸ unknown', shown.AGY_SECOND_SENT, '▸ second', '▸ third (alt+m to send immediately)']);
	expect(parseQueuedMessages('agy', above, { deliveredTexts: [shown.AGY_MERGED] }).items.map((item) => item.text)).toEqual(['second', 'third']);
	// A whole row must be a whole line; only one cut short matches a line's beginning.
	const part = agyScreen(['▸ ROW13_LINE_TWO.', '▸ third (alt+m to send immediately)']);
	expect(parseQueuedMessages('agy', part, { deliveredTexts: [shown.AGY_MERGED] }).items).toHaveLength(2);
});

test('Antigravity: only the latest 20 inputs count as sent', () => {
	const screen = agyScreen(['▸ go on', '▸ third (alt+m to send immediately)']);
	const later = Array.from({ length: 20 }, (_, index) => `later ${index}`);
	expect(parseQueuedMessages('agy', screen, { deliveredTexts: ['go on', ...later] }).items).toHaveLength(2);
	expect(parseQueuedMessages('agy', screen, { deliveredTexts: ['go on', ...later.slice(1)] }).items).toHaveLength(1);
});

test("Claude's queue hint in the input box is empty only when asked for, and the same words typed never are", () => {
	const message = [claudeMessage(['later'], 'queued')];
	const hint = claudeScreen(message);
	expect(inputBoxEmpty('claude', hint)).toBe(false);
	expect(inputBoxEmpty('claude', hint, { allowQueuedHint: false })).toBe(false);
	expect(inputBoxEmpty('claude', hint, { allowQueuedHint: true })).toBe(true);
	const typed = claudeScreen(message, { box: shown.CLAUDE_TYPED_HINT_BOX });
	expect(inputBoxEmpty('claude', typed, { allowQueuedHint: true })).toBe(false);
	// Without colours the two cannot be told apart.
	expect(inputBoxEmpty('claude', Bun.stripANSI(hint), { allowQueuedHint: true })).toBe(false);
	expect(inputBoxEmpty('claude', claudeScreen(message, { box: shown.CLAUDE_EMPTY_BOX }), { allowQueuedHint: true })).toBe(true);
	expect(inputBoxEmpty('claude', claudeScreen(message, { box: `${shown.CLAUDE_EMPTY_BOX}a draft` }), { allowQueuedHint: true })).toBe(false);
});
