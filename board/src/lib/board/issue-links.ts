// Ticket numbers in an agent's words (`#927`) as links to the tracker of the project it works in.
// What is not a ticket stays text: code, addresses, a `#` right after a letter or digit (`C#8`,
// `owner/repo#12`), a colour (`#12ab34`, `#000`), a number above the tracker's newest, such as an
// HCOM message's, and one the text gives as another list's (`pd #5`) or another project's. The
// turn-end check of ouob-tw/LoopAgentTeams-work#948 (`lat_links.py`) follows the same rules.

/** The GitHub repository a folder's tickets are in. */
export interface IssueTracker {
	repo: string;
	/** Its newest ticket number. */
	max: number;
	/** The names of the other projects beside this one: `<name> #12` is their ticket. */
	projects: string[];
}

/** A piece of text; a ticket number has the address it leads to. */
export type IssuePart = { text: string; href?: string };

// Code spans, Markdown links and web addresses are matched first, so a number inside one is passed
// over whole. A `#` after `/` counts only where a number is before it: `#887/#888`.
const PASSED_OVER = /`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/[!-~]+/g;
const TICKET = new RegExp(`${PASSED_OVER.source}|(?<![0-9A-Za-z_#&])(?<![A-Za-z_-]/)#([1-9]\\d{0,5})(?![0-9A-Za-z_])`, 'g');

/** Other lists whose numbers agents also write as `#12`: pd's requests, retro entries, pull requests of the code's repository. */
const OTHER_LISTS = ['pd', 'requests?', 'PRs?', 'retro', 'feedback items?', '請求', '編號', '條目', '第'];

/** The numbers a whole message gives as another list's or another project's, such as `pd #5` or
 *  `Morari #34、#41`: they are no tickets of this tracker anywhere in that message. */
export function otherNumbers(message: string, tracker: IssueTracker): Set<string> {
	const names = [...OTHER_LISTS, ...tracker.projects.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))].join('|');
	const other = new RegExp(`(?<![0-9A-Za-z_-])(?:${names})(?: ?的)? ?[(（]?((?: ?[、,，/]? ?#\\d+)+)|(#\\d+) ?請求`, 'gi');
	return new Set([...message.replace(PASSED_OVER, ' ').matchAll(other)].flatMap((match) => (match[1] ?? match[2]!).match(/\d+/g)!));
}

/** The text cut at its ticket numbers; one piece when it has none, or the tracker is not known.
 *  `others` are those of the whole message when the text is only a part of it. */
export function issueParts(text: string, tracker: IssueTracker | null | undefined, others?: Set<string>): IssuePart[] {
	if (!tracker || !text.includes('#')) return [{ text }];
	others ??= otherNumbers(text, tracker);
	const parts: IssuePart[] = [];
	let from = 0;
	for (const match of text.matchAll(TICKET)) {
		if (match[1] === undefined || Number(match[1]) > tracker.max || others.has(match[1])) continue;
		if (match.index > from) parts.push({ text: text.slice(from, match.index) });
		parts.push({ text: match[0], href: `https://github.com/${tracker.repo}/issues/${match[1]}` });
		from = match.index + match[0].length;
	}
	if (from < text.length || !parts.length) parts.push({ text: text.slice(from) });
	return parts;
}
