// Text from controllers is shown as Markdown, never as live HTML.
import { expect, test } from 'bun:test';
import { formatTime } from '../../src/lib/board/format.ts';
import { renderTitle, renderMarkdown } from '../../src/lib/board/markdown.ts';

test('markdown is rendered, raw HTML is escaped and unsafe links are dropped', () => {
	expect(renderMarkdown('**粗體**\n第二行')).toBe('<p><strong>粗體</strong><br>\n第二行</p>\n');
	expect(renderMarkdown('<script>alert(1)</script>')).not.toContain('<script>');
	expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('href="javascript:');
	expect(renderMarkdown('[x](https://example.com)')).toContain('target="_blank" rel="noopener noreferrer"');
});

test('a link to a file shows its text only: a page cannot open it', () => {
	expect(renderMarkdown('已改 [README.md](file:///tmp/a/README.md)，見 [票](https://example.com)')).toBe(
		'<p>已改 README.md，見 <a href="https://example.com" target="_blank" rel="noopener noreferrer">票</a></p>\n'
	);
	expect(renderMarkdown('[**粗** `碼`](FILE:///etc/passwd) <file:///etc/hosts>')).toBe('<p><strong>粗</strong> <code>碼</code> file:///etc/hosts</p>\n');
});

test('times are shown without the year', () => {
	expect(formatTime('2026-10-15T05:06:07Z')).not.toContain('2026');
});

test('a title gets links for its web addresses and nothing else', () => {
	expect(renderTitle('見 http://192.0.2.10:7110/ 看 *粗* _斜_')).toBe(
		'見 <a href="http://192.0.2.10:7110/" target="_blank" rel="noopener noreferrer">http://192.0.2.10:7110/</a> 看 *粗* _斜_'
	);
	expect(renderTitle('<b>x</b> & [a](javascript:alert(1))')).toBe('&lt;b&gt;x&lt;/b&gt; &amp; [a](javascript:alert(1))');
	expect(renderTitle('javascript:alert(1) file:///etc/passwd')).not.toContain('<a');
});

test('a title shows Markdown web links as links and keeps bare addresses linked', () => {
	expect(renderTitle('見 [#533](https://example.com/issues/533) 與 http://192.0.2.10:7110/ <b>&')).toBe(
		'見 <a href="https://example.com/issues/533" target="_blank" rel="noopener noreferrer">#533</a> 與 <a href="http://192.0.2.10:7110/" target="_blank" rel="noopener noreferrer">http://192.0.2.10:7110/</a> &lt;b&gt;&amp;'
	);
	expect(renderTitle('[<i>x</i>](https://example.com/?a=1&b="2")')).toContain('>&lt;i&gt;x&lt;/i&gt;</a>');
	expect(renderTitle('[壞](javascript:alert(1)) *粗*')).toBe('[壞](javascript:alert(1)) *粗*');
});

test('an option body as the helper gives it renders its paragraphs and nested lists', () => {
	const html = renderMarkdown('第一段。\n\n- 子項目\n  - 更深\n\n```\ncode\n```');
	expect(html).toBe(
		'<p>第一段。</p>\n<ul>\n<li>子項目\n<ul>\n<li>更深</li>\n</ul>\n</li>\n</ul>\n<pre><code>code\n</code></pre>\n'
	);
});

test('emphasis closes next to CJK punctuation followed directly by text', () => {
	expect(renderMarkdown('**粗體：**文字')).toBe('<p><strong>粗體：</strong>文字</p>\n');
	expect(renderMarkdown('- **目前行為：**頁面只有')).toBe('<ul>\n<li><strong>目前行為：</strong>頁面只有</li>\n</ul>\n');
	expect(renderMarkdown('*斜體：*文字')).toBe('<p><em>斜體：</em>文字</p>\n');
	expect(renderMarkdown('~~刪除：~~文字')).toBe('<p><s>刪除：</s>文字</p>\n');
});

test('English emphasis parses as before', () => {
	expect(renderMarkdown('**Current behaviour:** The page *is* ~~old~~ here')).toBe(
		'<p><strong>Current behaviour:</strong> The page <em>is</em> <s>old</s> here</p>\n'
	);
	expect(renderMarkdown('**Current:**The page')).toBe('<p>**Current:**The page</p>\n');
	expect(renderMarkdown('snake_case_name and 2*3*4')).toBe('<p>snake_case_name and 2<em>3</em>4</p>\n');
});

test('table columns get a width for about three lines, at least five characters', () => {
	const html = renderMarkdown(`| 名 | 說明 |\n|---|---|\n| a | ${'長'.repeat(30)} |`);
	expect(html).toContain('<th style="--col:5em">名</th>');
	expect(html).toContain('<td style="--col:12em">');
	expect(html).toContain('<td style="--col:5em">a</td>');
});

test('table cell width counts the text inside links, bold and italics too', () => {
	const words = '長'.repeat(30);
	const html = renderMarkdown(`| 甲 |\n|---|\n| **${words}** |\n\n| 乙 |\n|---|\n| [${words}](https://example.com) |\n\n| 丙 |\n|---|\n| *${words.slice(0, 15)}*${words.slice(0, 15)} |`);
	expect(html.match(/<td style="--col:12em">/g)).toHaveLength(3);
});
