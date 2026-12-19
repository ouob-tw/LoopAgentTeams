// Which ticket numbers in an agent's words become links, and which repository a project's
// issue-tracker document names. The rules are shared with the turn-end check of #948.
import { expect, test } from 'bun:test';
import { issueParts } from '../../src/lib/board/issue-links.ts';
import { RenderedMarkdown, renderMarkdown, renderTitle } from '../../src/lib/board/markdown.ts';
import { summaryParts } from '../../src/lib/board/summary-links.ts';
import { documentRepo, remoteRepo } from '../../src/lib/server/issue-tracker.ts';

const tracker = { repo: 'someone/work', max: 951, projects: ['Morari', 'a.b'] };
const href = (number: number) => `https://github.com/someone/work/issues/${number}`;
const linked = (text: string) => [...renderMarkdown(text, tracker).matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((match) => [match[2], match[1]]);

test('a ticket number is a link to its ticket in a new tab', () => {
	expect(renderMarkdown('見 #927。', tracker)).toBe(`<p>見 <a href="${href(927)}" target="_blank" rel="noopener noreferrer">#927</a>。</p>\n`);
	for (const text of ['票#927已合併', '(#927)', '**#927**', '- #927', '> #927', '# 標題 #927', '| a |\n|---|\n| #927 |', 'NO REPLY: #927']) {
		expect(linked(text)).toEqual([['#927', href(927)]]);
	}
	expect(linked('#887/#888、#951')).toEqual([['#887', href(887)], ['#888', href(888)], ['#951', href(951)]]);
});

test('what is not a ticket number stays as it was written', () => {
	for (const text of [
		'`#123`',
		'```\n#123\n```',
		'~~~css\na { color: #123 }\n~~~',
		'```\n#123 not closed',
		'    #123 indented',
		'C#8 F#12 PKCS#8 owner/repo#12 owner/#12',
		'#1a2b3c #123abc #000 #012',
		'hcom #886376 與 #952',
		'##12 a_#12 #12_a',
		'&#39;',
		'[x](javascript:alert(#12))'
	]) {
		expect(renderMarkdown(text, tracker)).toBe(renderMarkdown(text));
	}
});

test('a number given as another list\'s or another project\'s is no ticket anywhere in the message', () => {
	for (const text of [
		'pd #5',
		'請核准 pd **#5**',
		'request #4、retro #111、PR #45 與 PRs #46, #47',
		'請求 #20、編號 #1、條目（#286、#82）、第 #3 項',
		'#8 請求',
		'Morari #34、#41',
		'morari 的 #34',
		'a.b #7',
		'pd #5 等核准\n\n- #5 已過期'
	]) {
		expect(renderMarkdown(text, tracker)).toBe(renderMarkdown(text));
	}
	expect(linked('pd #5 之後做 #927')).toEqual([['#927', href(927)]]);
	expect(linked('axb #7、update #8')).toEqual([['#7', href(7)], ['#8', href(8)]]);
	// Code and addresses label nothing.
	expect(linked('`pd #5` 是範例，#5 是票')).toEqual([['#5', href(5)]]);
	expect(summaryParts('pd #5 [x](https://example.com/) #5 #6', tracker).filter((part) => part.href)).toEqual([
		{ text: 'x', href: 'https://example.com/' },
		{ text: '#6', href: href(6) }
	]);
});

test('a link already there keeps its address and is not linked again', () => {
	for (const text of ['[#927](https://example.com/a)', '[看 **#927** 吧](https://example.com/a)', 'https://example.com/a/#927', 'https://example.com/?a=#927', '[#927][r]\n\n[r]: https://example.com/a']) {
		expect(renderMarkdown(text, tracker)).toBe(renderMarkdown(text));
	}
	expect(linked('[#1](https://example.com/a) #2')).toEqual([['#1', 'https://example.com/a'], ['#2', href(2)]]);
});

test('without a tracker nothing is linked', () => {
	expect(renderMarkdown('見 #927')).toBe('<p>見 #927</p>\n');
	expect(renderTitle('見 #927')).toBe('見 #927');
	expect(issueParts('見 #927', null)).toEqual([{ text: '見 #927' }]);
});

test('titles and summaries follow the same rules, where code and links are still plain text', () => {
	expect(renderTitle('交付 #927 <b>', tracker)).toBe(`交付 <a href="${href(927)}" target="_blank" rel="noopener noreferrer">#927</a> &lt;b&gt;`);
	expect(renderTitle('交付 #927')).toBe('交付 #927');
	expect(summaryParts('`#1` https://example.com/#2 [#3](https://example.com/3) [#4](./x) C#5 #6', tracker)).toEqual([
		{ text: '`#1` https://example.com/#2 ' },
		{ text: '#3', href: 'https://example.com/3' },
		{ text: ' [#4](./x) C#5 ' },
		{ text: '#6', href: href(6) }
	]);
});

test('a text is rendered again once its tracker is known', () => {
	const rendered = new RenderedMarkdown();
	expect(rendered.html(1, '#927')).not.toContain('<a');
	expect(rendered.html(1, '#927', tracker)).toContain(href(927));
});

test('the document names the repository: the first one its commands pass, or the remote of a GitHub one', () => {
	expect(documentRepo('# Issue tracker: GitHub (separate private repo)\n**always pass `-R a/code-work`**.\n- `gh pr view 1 -R a/code`')).toEqual({ repo: 'a/code-work' });
	expect(documentRepo('# Issue tracker: GitHub\npass `--repo=a/b.c`.')).toEqual({ repo: 'a/b.c' });
	expect(documentRepo('# Issue tracker: GitHub\n\nUse the `gh` CLI. `-R <owner>/<repo>`')).toBe('remote');
	expect(documentRepo('# Issue tracker: Local Markdown\n\nThe code is in `a/code`.')).toBeNull();
	expect(documentRepo('')).toBeNull();
});

test('the remote counts only when it is one GitHub repository', () => {
	expect(remoteRepo('origin\thttps://github.com/a/b.git (fetch)\norigin\thttps://github.com/a/b.git (push)\n')).toBe('a/b');
	expect(remoteRepo('origin\tgit@github.com:a/b.c.git (fetch)')).toBe('a/b.c');
	expect(remoteRepo('origin\thttps://github.com/a/b (fetch)')).toBe('a/b');
	expect(remoteRepo('origin\thttps://github.com/a/b (fetch)\nupstream\thttps://github.com/c/b (fetch)')).toBeNull();
	expect(remoteRepo('origin\thttps://gitlab.com/a/b (fetch)')).toBeNull();
	expect(remoteRepo('')).toBeNull();
});
