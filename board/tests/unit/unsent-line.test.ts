// What 「加到輸入框」 makes of the line (#792): it goes to the text's own agent or it is not added.
import { expect, test } from 'bun:test';
import { parseCommand } from '../../src/lib/board/messages.ts';
import { unsentLine, type LineOwner } from '../../src/lib/board/unsent-line.ts';

const luna = { id: 's-luna', hcomName: 'grp-luna', status: 'working' } as never as NonNullable<LineOwner['controller']>;
const nova = { ...luna, id: 's-nova', hcomName: 'grp-nova' };
const twin = { ...luna, id: 's-twin', hcomName: 'other-luna' };
const all = [luna, nova];
const own = (draft: string, text: string, controllers = all) => unsentLine(draft, text, { controller: luna, controllers });
const agent = (draft: string, text: string) => unsentLine(draft, text, { controllers: all });

test("an agent's: at the end, on a line of its own; not where the line would go to someone by name", () => {
	expect(agent('', 'ls')).toEqual({ line: 'ls', names: null });
	expect(agent('  \n', 'ls')).toEqual({ line: 'ls', names: null });
	expect(agent('草稿', 'ls')).toEqual({ line: '草稿\nls', names: null });
	expect(agent('草稿', '@grp-luna x')).toEqual({ line: '草稿\n@grp-luna x', names: null });
	for (const [draft, text] of [['@grp-luna 你好', 'ls'], ['\n @nobody', 'ls'], ['@', 'ls'], ['', '@grp-luna x'], [' ', '\n@x']]) expect(agent(draft, text)).toHaveProperty('reason');
});

test("a controller's: its full name first unless the draft names it, and the line then goes to it from any page", () => {
	expect(own('', 'ls')).toEqual({ line: '@grp-luna ls', names: '@grp-luna' });
	expect(own('草稿', 'ls')).toEqual({ line: '@grp-luna 草稿\nls', names: '@grp-luna' });
	expect(own('', '@grp-nova x')).toEqual({ line: '@grp-luna @grp-nova x', names: '@grp-luna' });
	expect(own('@luna', 'ls')).toEqual({ line: '@luna\nls', names: null });
	expect(own('@grp-luna 你好', 'ls')).toEqual({ line: '@grp-luna 你好\nls', names: null });
	for (const draft of ['', '草稿', '@luna', '@grp-luna 你好']) {
		const made = own(draft, 'ls');
		expect(parseCommand('line' in made ? made.line : '', all, nova, true)).toMatchObject({ ok: true, controller: { id: 's-luna' } });
	}
});

test("a controller's: blank text alone is not added, and says that", () => {
	for (const text of [' ', '\n', '　']) {
		for (const draft of ['', ' ', '@grp-luna', '@luna ']) expect({ draft, text, ...own(draft, text) }).toEqual({ draft, text, reason: '只有空白，不能加' });
		expect(own('草稿', text)).toHaveProperty('line');
		// What else keeps it out is said first.
		expect(own('@nova 你好', text)).toEqual({ reason: '要先改掉輸入列開頭的 @' });
		expect(own('', text, [{ ...luna, status: 'closed' } as never, { ...nova, hcomName: 'grp-luna' }])).toEqual({ reason: '@grp-luna 現在是別人的名稱，不能加' });
	}
});

test("a controller's: not where the draft names another, no one, or more than one", () => {
	expect(own('@nova 你好', 'ls')).toHaveProperty('reason');
	expect(own('@nobody 你好', 'ls')).toHaveProperty('reason');
	expect(own('@luna 你好', 'ls', [...all, twin])).toHaveProperty('reason');
	expect(own('', 'ls', [...all, twin])).toHaveProperty('line');
	// Its name is another's by now.
	expect(own('', 'ls', [{ ...luna, status: 'closed' } as never, { ...nova, hcomName: 'grp-luna' }])).toHaveProperty('reason');
});
