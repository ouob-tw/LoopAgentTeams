// 直打's handling of its box's events, without a page. The Gboard sequences are the ones a phone
// recorded for #784: nearly every key is 229, a chosen Zhuyin character is a plain `insertText`
// with no composition events, and a Backspace in the empty box is a `beforeinput` alone. Those of
// #792 were recorded with Gboard 14.2 on an emulator: it corrects a word by deleting the part that
// differs, selected, and putting in the rest with what ends the word.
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
	/** As Gboard corrects the word before the cursor: the last `count` characters selected and deleted
	 *  with one `deleteContentBackward`, then `data` put in. */
	const correct = (count: number, data: string) => {
		if (count) {
			feed({ type: 'beforeinput', inputType: 'deleteContentBackward', data: null });
			box.value = [...box.value].slice(0, -count).join('');
			feed({ type: 'input', inputType: 'deleteContentBackward', data: null });
		}
		insert(data);
	};
	/** A word typed letter by letter, as a phone's keyboard puts each in. */
	const letters = (word: string) => {
		for (const letter of word) insert(letter);
	};
	const typed = () => operations.flatMap((operation) => (operation.kind === 'type' ? [operation.input] : []));
	return { input, box, operations, feed, insert, enter, backspace, compose, correct, letters, typed };
}

test('Gboard: chosen Zhuyin characters, a suggestion and a paste each go once, and the box is emptied', () => {
	const { box, input, insert, typed } = harness();
	for (const text of ['今', '天', 'row ']) {
		insert(text);
		expect(box.value).toBe('');
		// What was sent is not unsent: it must not come back when 直打 ends.
		expect(input.unsent).toBe('');
	}
	insert('測試 paste 123', 'insertFromPaste');
	expect(typed()).toEqual([{ text: '今' }, { text: '天' }, { text: 'row ' }, { text: '測試 paste 123' }]);
});

test('text, Enter and held Backspace typed fast keep their order, each once and for its agent', () => {
	const { operations, insert, enter, backspace, typed } = harness('s-typed');
	insert('o');
	insert('k ');
	enter();
	for (let press = 0; press < 12; press++) backspace();
	insert('x ');
	expect(typed()).toEqual([{ text: 'ok ' }, { key: 'enter' }, ...Array.from({ length: 12 }, () => ({ key: 'backspace' })), { text: 'x ' }]);
	expect(new Set(operations.map((operation) => operation.agent))).toEqual(new Set(['s-typed']));
});

test('a word stays in the box, unsent, until it is finished; then it goes once, and the box is emptied', () => {
	for (const [end, sent] of [
		[' ', 'word '],
		['\u3000', 'word\u3000'],
		['」', 'word」'],
		['，', 'word，'],
		// A suggestion or a correction put in at once, with the space after it.
		['s ', 'words '],
		// A Chinese character, chosen by Zhuyin without composing.
		['我', 'word我']
	]) {
		const { box, input, letters, insert, typed } = harness();
		letters('word');
		expect(typed()).toEqual([]);
		expect(box.value).toBe('word');
		expect(input.unsent).toBe('word');
		insert(end);
		expect(typed()).toEqual([{ text: sent }]);
		expect(box.value).toBe('');
		expect(input.unsent).toBe('');
	}
	// A paste goes with the word before it; letters of other alphabets, digits, ' and - stay in it.
	const { insert, letters, typed } = harness();
	letters("don't-42é");
	letters('слово');
	expect(typed()).toEqual([]);
	insert('x y', 'insertFromPaste');
	expect(typed()).toEqual([{ text: "don't-42éсловоx y" }]);
});

test('punctuation after a word, and one glided word at once (with a space before it), stay with it until a space', () => {
	const { box, letters, insert, typed } = harness();
	letters('ls');
	for (const mark of ['.', ',', '?', ')', '"']) insert(mark);
	expect(typed()).toEqual([]);
	expect(box.value).toBe('ls.,?)"');
	insert(' ');
	expect(typed()).toEqual([{ text: 'ls.,?)" ' }]);
	// Gboard glides 'hello', then ' world' with the space before it, read from the box; nothing goes until a space.
	insert('hello');
	insert(' world');
	expect(box.value).toBe('hello world');
	expect(typed()).toEqual([{ text: 'ls.,?)" ' }]);
	insert(' ');
	expect(typed()).toEqual([{ text: 'ls.,?)" ' }, { text: 'hello world ' }]);
	// A pick after a glide changes the word in the box, recorded as 'ks ' after 'world' lost its end.
	const two = harness();
	two.insert('world');
	two.correct(2, 'ks ');
	expect(two.typed()).toEqual([{ text: 'works ' }]);
});

test('a large Latin insert waits in the box, and a space sends all of it once, cut only where the server needs it', () => {
	const { box, insert, typed } = harness();
	insert('x'.repeat(12_000));
	expect(typed()).toEqual([]);
	expect(box.value).toHaveLength(12_000);
	insert(' ');
	const sent = typed();
	expect(sent.map((input) => ('text' in input ? input.text : '')).join('')).toBe('x'.repeat(12_000) + ' ');
	expect(sent.every((input) => 'text' in input && input.text.length <= MAX_TEXT)).toBe(true);
	expect(box.value).toBe('');
});

test("a paste from the keyboard's own clipboard, put in as typing, goes at once unless it is one plain word", () => {
	for (const [held, paste, sent] of [
		// Recorded: Gboard 14.2's clipboard chip.
		['', '貼上 paste 123', '貼上 paste 123'],
		['', 'hello there', 'hello there'],
		['', 'x2', 'x2'],
		// Chinese chosen several characters at once, as Zhuyin's phrases come.
		['', '你好', '你好'],
		['ab', 'abc 123', 'ababc 123']
	]) {
		const { box, letters, insert, typed } = harness();
		letters(held);
		insert(paste);
		expect(typed()).toEqual([{ text: sent }]);
		expect(box.value).toBe('');
	}
	const { box, insert, typed } = harness();
	insert('hello');
	expect(typed()).toEqual([]);
	expect(box.value).toBe('hello');
});

test("one word put in at once waits, with an apostrophe, a hyphen or a combining mark in it, and glided words keep waiting", () => {
	for (const word of ["don't", 'well-known', 'cafe\u0301', ' naïve']) {
		const { box, insert, typed } = harness();
		insert(word);
		expect(typed()).toEqual([]);
		expect(box.value).toBe(word);
	}
	const { box, insert, typed } = harness();
	for (const glide of ['hello', ' world', ' again']) insert(glide);
	expect(typed()).toEqual([]);
	expect(box.value).toBe('hello world again');
	insert(' ');
	expect(typed()).toEqual([{ text: 'hello world again ' }]);
});

test("a paste from the keyboard's clipboard of several lines, as Chrome hands it over piece by piece", () => {
	// Recorded (qa-emu/d1-A2-E3-r1.events.jsonl, Gboard's chip with Chrome 124): one `beforeinput` with the whole text
	// while the box is still as it was, then one `input` for each line and a `null` one for each line break, all three
	// after the box already holds the whole text. Only 'a\nb' was recorded; the lines below follow the same shape.
	const chip = (held: string, text: string) => {
		const { box, letters, feed, enter, typed } = harness();
		letters(held);
		feed({ type: 'beforeinput', inputType: 'insertText', data: text });
		box.value += text;
		const lines = text.split('\n');
		lines.forEach((line, at) => {
			if (at) feed({ type: 'input', inputType: 'insertText', data: null });
			feed({ type: 'input', inputType: 'insertText', data: line });
		});
		return { box, enter, typed };
	};
	// Each line break would be an Enter in the terminal: the whole text stays in the box, in sight, with the word
	// held before it, until the user presses Enter; then it goes once, as it is, and one Enter after it.
	for (const [held, text] of [
		['', 'a\nb'],
		['', 'git status\nls -la'],
		['', 'echo one two\necho three four\necho five'],
		['', 'ls\ngit status'],
		['', 'git status\n'],
		['ab', 'cd ef\ngh']
	]) {
		const { box, typed, enter } = chip(held, text);
		expect(typed()).toEqual([]);
		expect(box.value).toBe(held + text);
		enter();
		expect(typed()).toEqual([{ text: held + text }, { key: 'enter' }]);
		expect(box.value).toBe('');
	}
});

test('a system paste with a line break stays in the box until Enter; one without goes at once', () => {
	const { box, insert, enter, typed } = harness();
	insert('one line', 'insertFromPaste');
	expect(typed()).toEqual([{ text: 'one line' }]);
	insert('git status\nls -la', 'insertFromPaste');
	expect(typed()).toEqual([{ text: 'one line' }]);
	expect(box.value).toBe('git status\nls -la');
	enter();
	expect(typed()).toEqual([{ text: 'one line' }, { text: 'git status\nls -la' }, { key: 'enter' }]);
	expect(box.value).toBe('');
});

test('text with a pasted line break goes with nothing but Enter: not a space, a word, Chinese, a panel key or a chosen character', () => {
	const { box, input, feed, insert, enter, typed } = harness();
	insert('a\nb', 'insertFromPaste');
	insert(' ');
	insert('next ');
	insert('好');
	expect(input.finish().operations).toEqual([]);
	feed({ type: 'compositionstart' });
	box.value += 'ㄋ';
	feed({ type: 'input', inputType: 'insertCompositionText', data: 'ㄋ', isComposing: true });
	box.value = box.value.slice(0, -1) + '你';
	feed({ type: 'compositionend', data: '你' });
	expect(typed()).toEqual([]);
	expect(box.value).toBe('a\nb next 好你');
	enter();
	expect(typed()).toEqual([{ text: 'a\nb next 好你' }, { key: 'enter' }]);
});

test('an Enter that ends a composition choosing nothing leaves the paste as it was, without that newline', () => {
	const { box, feed, insert, enter, typed } = harness();
	insert('a\nb', 'insertFromPaste');
	feed({ type: 'compositionstart' });
	box.value = 'a\nbㄋ';
	feed({ type: 'input', inputType: 'insertCompositionText', data: 'ㄋ', isComposing: true });
	box.value = 'a\nb\n';
	feed({ type: 'input', inputType: 'insertLineBreak', data: null, isComposing: true });
	feed({ type: 'compositionend', data: '' });
	expect(typed()).toEqual([]);
	expect(box.value).toBe('a\nb');
	enter();
	expect(typed()).toEqual([{ text: 'a\nb' }, { key: 'enter' }]);
});

test('an Enter that chooses characters takes out only its own newline, not one pasted before', () => {
	const { box, feed, insert, enter, typed } = harness();
	insert('a\nb', 'insertFromPaste');
	feed({ type: 'compositionstart' });
	box.value = 'a\nbㄋ';
	feed({ type: 'input', inputType: 'insertCompositionText', data: 'ㄋ', isComposing: true });
	box.value = 'a\nb你\n';
	feed({ type: 'input', inputType: 'insertLineBreak', data: null, isComposing: true });
	feed({ type: 'compositionend', data: '你' });
	expect(typed()).toEqual([]);
	expect(box.value).toBe('a\nb你');
	enter();
	expect(typed()).toEqual([{ text: 'a\nb你' }, { key: 'enter' }]);
});

test('an Enter that chooses characters before a pasted line break takes out only its own newline, not the one after it', () => {
	const { box, feed, insert, enter, typed } = harness();
	insert('a\nb', 'insertFromPaste');
	// Composed at the start of the box: the pasted text, with its line break, comes after what was chosen.
	feed({ type: 'compositionstart' });
	box.value = 'ㄋa\nb';
	feed({ type: 'input', inputType: 'insertCompositionText', data: 'ㄋ', isComposing: true });
	box.value = '你\na\nb';
	feed({ type: 'input', inputType: 'insertLineBreak', data: null, isComposing: true });
	feed({ type: 'compositionend', data: '你' });
	expect(typed()).toEqual([]);
	expect(box.value).toBe('你a\nb');
	enter();
	expect(typed()).toEqual([{ text: '你a\nb' }, { key: 'enter' }]);
});

test('Enter typed before another newline the box holds takes out its own: the one before it in the box', () => {
	// A state built for this test: no known keyboard puts a newline into the word the box holds (here by a
	// replacement, which does not finish it). It tells the typed newline from the last one, as lastIndexOf would not.
	const { box, feed, typed } = harness();
	box.value = 'a\nb';
	feed({ type: 'input', inputType: 'insertReplacementText', data: 'a\nb' });
	expect(typed()).toEqual([]);
	feed({ type: 'beforeinput', inputType: 'insertLineBreak', data: null });
	box.value = '\na\nb';
	feed({ type: 'input', inputType: 'insertLineBreak', data: null });
	expect(typed()).toEqual([{ text: 'a\nb' }, { key: 'enter' }]);
});

test('Enter sends the text without the newline it put in, not another one the box held', () => {
	const { box, feed, enter, typed } = harness();
	box.value = 'a\nb';
	feed({ type: 'input', inputType: 'insertText', data: 'b' });
	expect(typed()).toEqual([]);
	enter();
	expect(typed()).toEqual([{ text: 'a\nb' }, { key: 'enter' }]);
});

test("the marks Chinese shares go at once after Chinese or at the box's start, and wait after a Latin letter", () => {
	const { box, letters, insert, typed } = harness();
	insert('你');
	insert('…');
	insert('/');
	expect(typed()).toEqual([{ text: '你' }, { text: '…' }, { text: '/' }]);
	letters('wait');
	insert('…');
	expect(box.value).toBe('wait…');
	expect(typed()).toHaveLength(3);
	// After another such mark it goes, with what the box holds.
	insert('—');
	expect(typed()).toEqual([{ text: '你' }, { text: '…' }, { text: '/' }, { text: 'wait…—' }]);
});

test('a composition that ends interrupted, having changed nothing, neither pauses nor sends: the word stays', () => {
	const { box, input, letters, feed, compose, operations } = harness();
	letters('ab');
	feed({ type: 'compositionstart', data: '' });
	compose('abㄋ');
	compose('ab');
	feed({ type: 'compositionend', data: '', interrupted: true });
	expect(operations).toEqual([]);
	expect(input.paused).toBe(false);
	expect(box.value).toBe('ab');
});

test('Enter with the cursor inside a word sends the whole word, then one Enter', () => {
	const { box, letters, feed, typed } = harness();
	letters('world');
	feed({ type: 'beforeinput', inputType: 'insertLineBreak', data: null });
	box.value = 'wo\nrld';
	feed({ type: 'input', inputType: 'insertLineBreak', data: null });
	expect(typed()).toEqual([{ text: 'world' }, { key: 'enter' }]);
	expect(box.value).toBe('');
});

test('a composition that ends with nothing chosen sends nothing: the word before it stays; one that chose goes with it', () => {
	const { box, input, letters, feed, compose, typed } = harness();
	letters('ab');
	feed({ type: 'compositionstart', data: '' });
	compose('abㄋ');
	compose('ab');
	feed({ type: 'compositionend', data: '' });
	expect(typed()).toEqual([]);
	expect(box.value).toBe('ab');
	expect(input.unsent).toBe('ab');
	feed({ type: 'compositionstart', data: '' });
	compose('abㄋㄧ');
	compose('ab你');
	feed({ type: 'compositionend', data: '你' });
	expect(typed()).toEqual([{ text: 'ab你' }]);
});

test('Gboard corrects a word in the box: the word goes once, corrected, and nothing of it before', () => {
	for (const [word, count, data, sent] of [
		// Recorded: frined, then the suggestion 'friend' tapped; wrld then 'world'; thsi then space.
		['frined', 3, 'end ', 'friend '],
		['wrld', 3, 'orld ', 'world '],
		['thsi', 2, 'is ', 'this '],
		// A completion deletes nothing.
		['hel', 0, 'lo ', 'hello ']
	] as const) {
		const { box, letters, correct, typed } = harness();
		letters(word);
		correct(count, data);
		expect(typed()).toEqual([{ text: sent }]);
		expect(box.value).toBe('');
	}
});

test('a Backspace in a word only changes the box, down to nothing; then one in the empty box is one Backspace', () => {
	const { box, input, letters, backspace, insert, typed } = harness();
	letters('ab');
	backspace();
	expect(box.value).toBe('a');
	expect(input.unsent).toBe('a');
	backspace();
	expect(box.value).toBe('');
	expect(typed()).toEqual([]);
	backspace();
	expect(typed()).toEqual([{ key: 'backspace' }]);
	letters('c');
	insert(' ');
	expect(typed()).toEqual([{ key: 'backspace' }, { text: 'c ' }]);
});

test('Enter after a word sends the word, then one Enter; in an empty box, the Enter alone', () => {
	const { letters, enter, typed } = harness();
	letters('ls');
	enter();
	expect(typed()).toEqual([{ text: 'ls' }, { key: 'enter' }]);
	enter();
	expect(typed()).toEqual([{ text: 'ls' }, { key: 'enter' }, { key: 'enter' }]);
});

test('a word not finished goes before a key of the 按鍵面板, and never while composing or paused', () => {
	const { box, input, letters, feed, compose, typed } = harness();
	letters('y');
	expect(input.finish()).toEqual({ operations: [{ kind: 'type', agent: 's-a', input: { text: 'y' } }], box: '' });
	expect(input.finish()).toEqual({ operations: [], box: null });
	feed({ type: 'compositionstart', data: '' });
	compose('ㄋ');
	expect(input.finish()).toEqual({ operations: [], box: null });
	feed({ type: 'compositionend', data: 'ㄋ', interrupted: true });
	expect(input.paused).toBe(true);
	box.value = 'ㄋ';
	letters('q');
	expect(input.finish()).toEqual({ operations: [], box: null });
	expect(typed()).toEqual([]);
	expect(input.unsent).toBe('ㄋq');
});

test('a word not finished is unsent text: a pause keeps it, after what comes back, and sends none of it', () => {
	const { box, input, letters, insert, typed } = harness();
	letters('ab');
	box.value = input.pause('late ')!;
	expect(box.value).toBe('late ab');
	insert(' ');
	expect(typed()).toEqual([]);
	expect(input.unsent).toBe('late ab ');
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
