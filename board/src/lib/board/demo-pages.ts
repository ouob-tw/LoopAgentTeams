// The 示意頁 tab's pure parts: the rows `GET /api/demo-share` gives, how long a demo is kept, which
// rows a filter and a search show, and the address copied for sharing.

/** One published demo, as the server lists it (lib/server/demo-share.ts). */
export interface DemoPage {
	name: string;
	shared: boolean;
	/** The page's `<title>` or first `<h1>`; null when it has neither. */
	title: string | null;
	/** UTC ISO 8601: the demo folder's modified time. */
	publishedAt: string;
	/** UTC ISO 8601: when `demo.py` cleans it up as it is shared now (14 days, shared 90); null when
	 *  it is kept for good (永久保存). */
	expiresAt: string | null;
	/** The address to hand out; a path alone when the board knows no origin of its own. */
	shareUrl: string;
}

export type DemoFilter = 'all' | 'shared';

const DAY_MS = 86_400_000;
/** An unshared demo this near its cleanup (days) is marked. */
export const WARN_DAYS = 3;

/** What is left of a keeping time that ends at `expiresAt`: `days` rounded up, null once it is over. */
export function remaining(expiresAt: string, now: number): { days: number | null; warn: boolean } {
	const left = Date.parse(expiresAt) - now;
	return left <= 0 ? { days: null, warn: true } : { days: Math.ceil(left / DAY_MS), warn: false };
}

/** The short line of the list: 剩 N 天, 即將清理 or 永久保存. */
export function remainingText(page: DemoPage, now: number): { text: string; warn: boolean } {
	if (page.expiresAt === null) return { text: '永久保存', warn: false };
	const { days } = remaining(page.expiresAt, now);
	if (days === null) return { text: '即將清理', warn: true };
	return { text: `剩 ${days} 天`, warn: !page.shared && days <= WARN_DAYS };
}

/** Taiwan time of the day a demo was published or is cleaned up, e.g. 2026/12/21 14:05. */
export function stamp(iso: string, timeZone: string, withTime = true): string {
	const parts = new Intl.DateTimeFormat('zh-TW', {
		timeZone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		...(withTime ? { hour: '2-digit', minute: '2-digit', hour12: false } : {})
	}).formatToParts(new Date(iso));
	const part = (type: string) => parts.find((each) => each.type === type)?.value ?? '';
	const day = `${part('year')}-${part('month')}-${part('day')}`;
	return withTime ? `${day} ${part('hour') === '24' ? '00' : part('hour')}:${part('minute')}` : day;
}

/** The detail's sentence about keeping: 已分享，保留至 2027-03-01（剩 90 天）. */
export function keepText(page: DemoPage, now: number, timeZone: string): string {
	if (page.expiresAt === null) return `${page.shared ? '已分享' : '未分享'}，永久保存`;
	const { days } = remaining(page.expiresAt, now);
	const until = stamp(page.expiresAt, timeZone, false);
	if (days === null) return `${page.shared ? '已分享' : '未分享'}，已超過保留期限，即將清理`;
	return `${page.shared ? '已分享' : '未分享'}，保留至 ${until}（剩 ${days} 天）`;
}

/** The rows a filter and a search show: the search matches title and name, any case. */
export function visible(pages: readonly DemoPage[], filter: DemoFilter, search: string): DemoPage[] {
	const word = search.trim().toLowerCase();
	return pages.filter(
		(page) => (filter === 'all' || page.shared) && (word === '' || page.name.toLowerCase().includes(word) || (page.title ?? '').toLowerCase().includes(word))
	);
}

/** The address to copy: a path is completed with the page's own origin. */
export function fullUrl(shareUrl: string, origin: string): string {
	return new URL(shareUrl, origin).href;
}

/** Whether a demo's name is shown as a subtitle: it is, when the page has a title. */
export const heading = (page: Pick<DemoPage, 'title' | 'name'>) => page.title?.trim() || page.name;
