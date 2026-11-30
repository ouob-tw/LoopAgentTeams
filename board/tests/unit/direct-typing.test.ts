// 直打's handling of its box's events, without a page. The Gboard sequences are the ones a phone
// recorded for #784: nearly every key is 229, a chosen Zhuyin character is a plain `insertText`
// with no composition events, and a Backspace in the empty box is a `beforeinput` alone.
import { expect, test } from 'bun:test';
import { addToRound, byRound, DirectInput, unsentOf, wholeOf, type BoxEvent, type Operation, type Round } from '../../src/lib/board/direct-typing.ts';
import { countKeys, countsText, MAX_TEXT, SHIFT_ENTER, type KeyInput } from '../../src/lib/board/screen.ts';

/** A box as the browser keeps it, its events fed to the handling. */
function harness(agent = 's-a') {
	const input = new DirectInput(agent);
	const box = { value: '' };
	const operations: Operation[] = [];
	const feed = (event: Omit<BoxEvent, 'value'>) => {
		const step = input.event({ ...event, value: box.value });
		operations.push(...step.operations);
		if (step.box !== null) box.value = step.box;
	};
	/** Text put in at the end of the box, as `beforeinput` then `input`. */
	const insert = (data: string, inputType = 'insertText') => {
		feed({ type: 'beforeinput', inputType, data });
		box.value += data;
		feed({ type: 'input', inputType, data });
	};
	const enter = () => {
		feed({ type: 'beforeinput', inputType: 'insertLineBreak', data: null });
		box.value += '\n';
		feed({ type: 'input', inputType: 'insertLineBreak', data: null });
	};
	const backspace = () => {
		feed({ type: 'beforeinput', inputType: 'deleteContentBackward', data: null });
		if (!box.value) return;
		box.value = box.value.slice(0, -1);
		feed({ type: 'input', inputType: 'deleteContentBackward', data: null });
	};
	const compose = (text: string) => {
		feed({ type: 'beforeinput', inputType: 'insertCompositionText', data: text, isComposing: true });
		box.value = text;
		feed({ type: 'input', inputType: 'insertCompositionText', data: text, isComposing: true });
	};
	const typed = () => operations.flatMap((operation) => (operation.kind === 'type' ? [operation.input] : []));
	return { input, box, operations, feed, insert, enter, backspace, compose, typed };
}

test('Gboard: chosen Zhuyin characters, a suggestion and a paste each go once, and the box is emptied', () => {
	const { box, input, insert, typed } = harness();
	for (const text of ['今', '天', 't', 'row ']) {
		insert(text);
		expect(box.value).toBe('');
		// What was sent is not unsent: it must not come back when 直打 ends.
		expect(input.unsent).toBe('');
	}
	insert('測試 paste\n123', 'insertFromPaste');
	// A pasted newline is part of the text: no Enter is sent for it.
	expect(typed()).toEqual([{ text: '今' }, { text: '天' }, { text: 't' }, { text: 'row ' }, { text: '測試 paste\n123' }]);
});

test('text, Enter and held Backspace typed fast keep their order, each once and for its agent', () => {
	const { operations, insert, enter, backspace, typed } = harness('s-typed');
	insert('o');
	insert('k ');
	enter();
	for (let press = 0; press < 12; press++) backspace();
	insert('x');
	expect(typed()).toEqual([{ text: 'o' }, { text: 'k ' }, { key: 'enter' }, ...Array.from({ length: 12 }, () => ({ key: 'backspace' })), { text: 'x' }]);
	expect(new Set(operations.map((operation) => operation.agent))).toEqual(new Set(['s-typed']));
});

test('a Backspace told of by both events, or by `input` alone, is one', () => {
	const { feed, typed } = harness();
	feed({ type: 'beforeinput', inputType: 'deleteContentBackward' });
	feed({ type: 'input', inputType: 'deleteContentBackward' });
	expect(typed()).toEqual([{ key: 'backspace' }]);
	feed({ type: 'input', inputType: 'deleteContentBackward' });
	expect(typed()).toHaveLength(2);
});

test('nothing goes while composing, its text goes once when it ends, and the Enter that chose it is not sent', () => {
	const { box, feed, compose, enter, typed } = harness();
	feed({ type: 'compositionstart', data: '' });
	compose('ㄋㄧ');
	compose('你');
	expect(box.value).toBe('你');
	enter();
	expect(typed()).toEqual([]);
	feed({ type: 'compositionend', data: '你' });
	// A browser that tells of the same text once more afterwards.
	feed({ type: 'input', inputType: 'insertCompositionText', data: '你' });
	expect(typed()).toEqual([{ text: '你' }]);
	enter();
	expect(typed()).toEqual([{ text: '你' }, { key: 'enter' }]);
});

test('deleting what is being composed, down to nothing, sends nothing', () => {
	const { box, feed, compose, typed } = harness();
	feed({ type: 'compositionstart', data: '' });
	compose('ㄋ');
	feed({ type: 'beforeinput', inputType: 'deleteContentBackward', isComposing: true });
	box.value = '';
	feed({ type: 'input', inputType: 'deleteContentBackward', isComposing: true });
	feed({ type: 'compositionend', data: '' });
	expect(typed()).toEqual([]);
});

test('a composition that replaces its text (Safari deletes it first) goes once, as it ends up', () => {
	const { box, feed, compose, typed } = harness();
	feed({ type: 'compositionstart', data: '' });
	compose('teh');
	box.value = '';
	feed({ type: 'input', inputType: 'deleteCompositionText', isComposing: true });
	box.value = 'the';
	feed({ type: 'input', inputType: 'insertFromComposition', data: 'the', isComposing: true });
	feed({ type: 'compositionend', data: 'the' });
	expect(typed()).toEqual([{ text: 'the' }]);
});

test('a composition ended by leaving the box is kept and pauses, as its text was not chosen', () => {
	const { box, operations, input, feed, compose } = harness();
	feed({ type: 'compositionstart', data: '' });
	compose('ㄋㄧ');
	feed({ type: 'compositionend', data: 'ㄋㄧ', interrupted: true });
	expect(operations).toEqual([{ kind: 'pause', agent: 's-a' }]);
	expect(box.value).toBe('ㄋㄧ');
	expect(input.unsent).toBe('ㄋㄧ');
});

test('paused, text, Enter and Backspace stay in the box, after what came back unsent', () => {
	const { box, input, insert, enter, backspace, typed } = harness();
	box.value = input.pause('late')!;
	insert('r');
	enter();
	insert('xy');
	backspace();
	expect(typed()).toEqual([]);
	expect(box.value).toBe('later\nx');
	expect(input.unsent).toBe('later\nx');
});

test('text that comes back goes before what was typed since, or after it when it was typed later', () => {
	const { box, input, insert } = harness();
	input.pause();
	insert('since');
	box.value = input.pause('earlier ')!;
	expect(box.value).toBe('earlier since');
	box.value = input.pause(' later', true)!;
	expect(box.value).toBe('earlier since later');
	expect(input.unsent).toBe('earlier since later');
});

test('text that comes back while composing waits for the composition to end, then goes before it', () => {
	const { box, input, feed, compose, typed } = harness();
	feed({ type: 'compositionstart', data: '' });
	compose('ㄋㄧ');
	expect(input.pause('早')).toBeNull();
	expect(box.value).toBe('ㄋㄧ');
	expect(input.unsent).toBe('早ㄋㄧ');
	compose('你');
	feed({ type: 'compositionend', data: '你' });
	expect(box.value).toBe('早你');
	expect(typed()).toEqual([]);
});

test('of what was not sent, the text comes back whole and in order, its keys apart and never applied to it', () => {
	expect(unsentOf([{ key: 'backspace' }, { text: 'ab' }, { key: 'backspace' }, { key: 'enter' }, { text: 'c' }])).toEqual({ text: 'abc', keys: [{ key: 'backspace' }, { key: 'backspace' }, { key: 'enter' }] });
});

test('a key pressed on the panel is never text: one that sends a character is named by it', () => {
	const typed: KeyInput[] = [{ text: 'a' }, { text: 'b' }];
	const inputs: KeyInput[] = [typed[0], { text: '1' }, { text: SHIFT_ENTER }, { key: 'esc' }, typed[1]];
	const { text, keys } = unsentOf(inputs, (input) => typed.includes(input));
	expect(text).toBe('ab');
	expect(countsText(countKeys(keys))).toBe('1、Shift+Enter、Esc');
});

test('a long paste is cut to what the server takes, no character in two, and without control characters', () => {
	const { insert, typed } = harness();
	const text = `${'a'.repeat(MAX_TEXT - 1)}😀b`;
	insert(`\x1b${text}`, 'insertFromPaste');
	expect(typed()).toEqual([{ text: 'a'.repeat(MAX_TEXT - 1) }, { text: '😀b' }]);
});

test('what comes back is told apart by the round it was typed in; a press goes with what is before it', () => {
	const typed = new Map<KeyInput, number>();
	const at = (input: KeyInput, time: number) => (typed.set(input, time), input);
	const [a, b, c]: KeyInput[] = [{ text: 'a' }, { text: 'b' }, { key: 'enter' }];
	const pressed: KeyInput = { key: 'up' };
	at(a, 150), at(b, 200), at(c, 450);
	const rounds = (inputs: KeyInput[], begun: number[]) => byRound(inputs, begun, (input) => typed.get(input));
	expect(rounds([a, pressed, b, c, pressed], [100, 300])).toEqual([{ since: 100, inputs: [a, pressed, b] }, { since: 300, inputs: [c, pressed] }]);
	// With nothing before it, a press goes with what follows it, however many there are.
	expect(rounds([pressed, a, c], [100, 300])).toEqual([{ since: 100, inputs: [pressed, a] }, { since: 300, inputs: [c] }]);
	const first: KeyInput = { key: 'up' };
	expect(rounds([first, pressed, b], [100, 300])).toEqual([{ since: 100, inputs: [first, pressed, b] }]);
	// At the very moment it began; a press alone is the latest round's.
	expect(rounds([b], [100, 200])).toEqual([{ since: 200, inputs: [b] }]);
	expect(rounds([pressed], [100, 300])).toEqual([{ since: 300, inputs: [pressed] }]);
	expect(rounds([pressed], [])).toEqual([{ since: -Infinity, inputs: [pressed] }]);
	expect(rounds([], [100])).toEqual([]);
});

test('rounds are in the order they began, whenever their text comes back, each on a line of its own, and nothing is doubled', () => {
	let rounds: Round[] = [];
	const add = (since: number, text: string, place: 'before' | 'after', keys: KeyInput[] = []) => (rounds = addToRound(rounds, since, { text, keys }, place));
	add(300, 'd', 'after');
	add(100, 'b', 'after', [{ key: 'enter' }]);
	add(200, '', 'after', [{ key: 'backspace' }]);
	expect(wholeOf(rounds)).toEqual({ text: 'b\nd', keys: [{ key: 'enter' }, { key: 'backspace' }] });
	add(100, 'a', 'before', [{ key: 'up' }]);
	add(300, 'e', 'after');
	add(-Infinity, 'before the reload', 'before');
	expect(wholeOf(rounds)).toEqual({ text: 'before the reload\nab\nde', keys: [{ key: 'up' }, { key: 'enter' }, { key: 'backspace' }] });
	expect(rounds).toHaveLength(4);
	expect(wholeOf([])).toEqual({ text: '', keys: [] });
});
