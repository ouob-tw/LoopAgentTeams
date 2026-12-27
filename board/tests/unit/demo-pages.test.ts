// The 示意頁 tab's rules that need no page: the keeping time shown, the filter and search, the
// address copied, and the Taiwan time shown for a UTC moment.
import { expect, test } from 'bun:test';
import { fullUrl, heading, keepText, remainingText, stamp, visible, type DemoPage } from '../../src/lib/board/demo-pages.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-21T00:00:00Z');
const page = (over: Partial<DemoPage> = {}): DemoPage => ({
	name: 'alpha',
	shared: false,
	title: null,
	publishedAt: '2026-12-10T00:00:00Z',
	expiresAt: new Date(NOW + 5 * DAY).toISOString(),
	shareUrl: '/demo/alpha/',
	...over
});
const left = (ms: number, shared = false) => remainingText(page({ shared, expiresAt: new Date(NOW + ms).toISOString() }), NOW);

test('days left round up, and the edges warn only an unshared demo', () => {
	expect(left(0)).toEqual({ text: '即將清理', warn: true });
	expect(left(-1, true)).toEqual({ text: '即將清理', warn: true });
	expect(left(1)).toEqual({ text: '剩 1 天', warn: true });
	expect(left(3 * DAY)).toEqual({ text: '剩 3 天', warn: true });
	expect(left(3 * DAY + 1)).toEqual({ text: '剩 4 天', warn: false });
	expect(left(13.5 * DAY)).toEqual({ text: '剩 14 天', warn: false });
	expect(left(14 * DAY)).toEqual({ text: '剩 14 天', warn: false });
	expect(left(90 * DAY, true)).toEqual({ text: '剩 90 天', warn: false });
	// A shared demo near its end is not marked as an unshared one is (only 即將清理 is).
	expect(left(2 * DAY, true)).toEqual({ text: '剩 2 天', warn: false });
});

test('the detail says how long it is kept, in Taiwan time', () => {
	const shared = page({ shared: true, expiresAt: '2027-03-01T17:00:00Z' });
	// 17:00 UTC is already the next day in Taipei.
	expect(keepText(shared, Date.parse('2026-12-01T00:00:00Z'), 'Asia/Taipei')).toBe('已分享，保留至 2027-03-02（剩 91 天）');
	expect(keepText(page({ expiresAt: '2026-12-20T00:00:00Z' }), NOW, 'Asia/Taipei')).toContain('即將清理');
	expect(stamp('2026-12-20T16:05:00Z', 'Asia/Taipei')).toBe('2026-12-21 00:05');
});

test('a demo kept for good has no end and no warning', () => {
	expect(remainingText(page({ expiresAt: null }), NOW)).toEqual({ text: '永久保存', warn: false });
	expect(keepText(page({ expiresAt: null }), NOW, 'Asia/Taipei')).toBe('未分享，永久保存');
	expect(keepText(page({ expiresAt: null, shared: true }), NOW, 'Asia/Taipei')).toBe('已分享，永久保存');
});

test('the filter and the search show title or name, any case', () => {
	const pages = [page({ name: 'alpha', title: '品質報告', shared: true }), page({ name: 'Beta-Demo' }), page({ name: 'gamma', title: 'Quality' })];
	expect(visible(pages, 'all', '').map((each) => each.name)).toEqual(['alpha', 'Beta-Demo', 'gamma']);
	expect(visible(pages, 'shared', '').map((each) => each.name)).toEqual(['alpha']);
	expect(visible(pages, 'all', '品質').map((each) => each.name)).toEqual(['alpha']);
	expect(visible(pages, 'all', ' beta ').map((each) => each.name)).toEqual(['Beta-Demo']);
	expect(visible(pages, 'all', 'QUAL').map((each) => each.name)).toEqual(['gamma']);
	expect(visible(pages, 'shared', 'gamma')).toEqual([]);
	expect(heading(pages[0])).toBe('品質報告');
	expect(heading(pages[1])).toBe('Beta-Demo');
});

test('a path is completed with the page\'s origin, an address is kept', () => {
	expect(fullUrl('/demo/alpha/', 'http://localhost:7100')).toBe('http://localhost:7100/demo/alpha/');
	expect(fullUrl('https://demo.example.test/alpha/', 'http://localhost:7100')).toBe('https://demo.example.test/alpha/');
});
