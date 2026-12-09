// One item a notification is about, for the board to open at: a 任務提案, a pd request or an agent's
// request to share a demo. A push carries it as `focus` (the board's Web Push, POST /api/ask-user
// for the Morari pass, and the page's own pd notifications); the service worker (static/pd-sw.js)
// hands it to a board tab already open, or opens the board at `/?focus=<kind>&id=<id>`. The page
// then opens that item's window or list, scrolls to it and marks it.
//
// static/pd-sw.js cannot import this file: it repeats `focusOf` and `focusSearch`, and
// tests/unit/pd-sw.test.ts checks the two agree.

export const FOCUS_KINDS = ['task-proposal', 'pd', 'demo-share'] as const;
export type FocusKind = (typeof FOCUS_KINDS)[number];

/** The item: a proposal's ID, a pd request's `<daemon start>#<number>` (pd numbers from 1 again
 *  after its daemon restarts) or a demo's name. */
export interface PushFocus {
	kind: FocusKind;
	id: string;
}

/** Longest ID taken: a demo name or a pd key is far shorter. */
const MAX_ID = 200;

/** The focus a push or a message carries; null when it carries none that is good. */
export function focusOf(value: unknown): PushFocus | null {
	const given = value && typeof value === 'object' ? (value as { kind?: unknown; id?: unknown }) : null;
	if (!given || !FOCUS_KINDS.includes(given.kind as FocusKind)) return null;
	if (typeof given.id !== 'string' || !given.id || given.id.length > MAX_ID) return null;
	return { kind: given.kind as FocusKind, id: given.id };
}

/** The focus an address names (`?focus=<kind>&id=<id>`); null when it names none. */
export const focusIn = (search: Pick<URLSearchParams, 'get'>): PushFocus | null => focusOf({ kind: search.get('focus'), id: search.get('id') });

/** The board's address that opens at this item: a demo's request is on the 待辦 list. */
export function focusSearch(focus: PushFocus): string {
	const params = new URLSearchParams({ focus: focus.kind, id: focus.id });
	if (focus.kind === 'demo-share') params.set('tab', 'inbox');
	return `?${params}`;
}

/** The pd request's ID in a focus, as its window keys its cards. */
export const pdFocusId = (request: { id: number; daemon?: string | null }) => `${request.daemon ?? ''}#${request.id}`;

/** How long the page waits for the item to be in its lists (a page just opened reads them first). */
export const FOCUS_WAIT_MS = 5000;

/** What the page says when the item is no longer waiting. */
export const FOCUS_GONE: Record<FocusKind, string> = {
	'task-proposal': '這筆任務提案已經處理過或過期了',
	pd: '這筆 pd 請求已經處理過或逾時了',
	'demo-share': '這個示意頁的分享申請已經處理過了'
};
