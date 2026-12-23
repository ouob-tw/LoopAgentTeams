// A resident agent's conversations and the message box under them (#1034): what the board takes of
// the agent's own answers (interface version 1), and the rules the page applies to them.

/** What the program itself told the owner, or took from the owner, outside the transcript. */
export interface ResidentNotice {
	id: string;
	at: string;
	from: 'agent' | 'you';
	text: string;
	/** Sent from this board and taken, but neither in the record nor among the notices yet. */
	pending?: true;
}

export interface ResidentConversation {
	/** The session whose record is read; null for the owner's before its first session. */
	id: string | null;
	client: string;
	name: string;
	/** The owner's own conversation: the only one the message box writes to. Exactly one is. */
	own: boolean;
	lastUsedAt: string | null;
	waiting: number;
	notices: ResidentNotice[];
}

/** The newest successful answer, the owner's first and then the latest used; null when there was
 *  none yet. `readError`: why the last try failed. */
export interface ResidentChats {
	conversations: ResidentConversation[] | null;
	readError: string | null;
}

/** Why the agent does not handle it now; `other` for a word this board does not know. */
export type ResidentHeld = 'paused' | 'stopped' | 'quota' | 'login' | 'service_down' | 'other';
export type ResidentSendResult =
	/** `at`: the server's time when the agent answered. */
	| { ok: true; status: 'accepted' | 'duplicate'; held: ResidentHeld | null; at: string }
	/** `unknown`: it may have been taken, so a retry has to carry the same request ID. */
	| { ok: false; reason: string; unknown: boolean };

/** The longest ID of a notice, in characters. */
export const NOTICE_ID_MAX = 200;
/** The longest text the agent takes, in characters. */
export const RESIDENT_TEXT_MAX = 4000;
export const residentTextLength = (text: string) => [...text].length;

export const RESIDENT_HELD_TEXT: Record<ResidentHeld, string> = {
	paused: '已收下，恢復後處理。',
	stopped: '已收下，啟動後處理。',
	quota: '已收下，額度恢復後處理。',
	login: '已收下，重新登入後處理。',
	service_down: '已收下，連線恢復後處理。',
	other: '已收下，尚未處理。'
};

/** The owner's first, then the latest used; one never used comes last. */
export const orderConversations = (list: ResidentConversation[]): ResidentConversation[] =>
	list.toSorted((a, b) => Number(b.own) - Number(a.own) || (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? ''));

/** The conversation shown: the picked one while the agent still lists it, else the owner's. */
export const shownConversation = (list: ResidentConversation[], picked: string | null): ResidentConversation | undefined =>
	list.find((each) => !each.own && each.id === picked) ?? list.find((each) => each.own);

/** A text on its way: the same text sent again after a failure is the same request, so an agent
 *  that took it the first time does not take it twice. */
export interface ResidentAttempt {
	requestId: string;
	text: string;
	/** When it was first sent, by this browser's clock. */
	madeMs: number;
}
export const attemptFor = (last: ResidentAttempt | null, text: string, newId: () => string, now: number): ResidentAttempt => (last?.text === text ? last : { requestId: newId(), text, madeMs: now });

/** When a text was first sent, by the server's clock: its answer's time less what passed since,
 *  so a browser whose clock is off still finds it in the record. */
export const firstSentAt = (attempt: ResidentAttempt, answeredAt: string, now: number): string => new Date(Date.parse(answeredAt) - Math.max(0, now - attempt.madeMs) - 1000).toISOString();

const plain = (text: string) => text.replace(/\s+/g, ' ').trim();
/** Whether a text sent from the board has come up in the conversation since: in a message of the
 *  user's side, which may carry several, or as a word the program took. */
export function hasArrived(sent: ResidentNotice, items: { kind: string; time: string | null; text?: string }[], notices: ResidentNotice[]): boolean {
	const text = plain(sent.text);
	return (
		items.some((item) => item.kind === 'user' && item.time !== null && Date.parse(item.time) >= Date.parse(sent.at) && plain(item.text ?? '').includes(text)) ||
		notices.some((notice) => !notice.pending && notice.from === 'you' && Date.parse(notice.at) >= Date.parse(sent.at) && plain(notice.text) === text)
	);
}
