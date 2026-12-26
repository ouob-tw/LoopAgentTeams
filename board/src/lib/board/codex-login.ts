// Logging a Codex account in to CPA from the 額度 tab (ouob-tw/LoopAgentTeams-work#1109): what the page
// is told about the one login under way, and every reason it may end or be held back, in fixed words.
// CPA's and OpenAI's own texts never reach a page.

/** `starting`: CPA is asked for the login address; `waiting`: for the user to sign in and paste the
 *  address they ended on; `checking`: CPA has the code and saves the login; then `done` or `failed`. */
export type CodexLoginPhase = 'starting' | 'waiting' | 'checking' | 'done' | 'failed';

/** `renewed`: the account asked for; `added`: one CPA did not have; `updated`: not asked for by name,
 *  but CPA already had it. */
export type CodexLoginKind = 'renewed' | 'added' | 'updated';

export interface CodexLoginView {
	/** The board's own name for this login; not CPA's state. */
	id: string;
	/** The account to log in again; null for a new one. Its email is null until
	 *  CPA's list was read. */
	target: { resetKey: string; email: string | null } | null;
	phase: CodexLoginPhase;
	/** While `waiting`: OpenAI's login address. */
	url?: string;
	/** While `waiting`: when CPA stops waiting, in milliseconds. */
	expiresAt?: number;
	/** While `checking`: why CPA cannot be asked right now. */
	note?: string;
	/** While `checking`: CPA may not have got the address, which may be pasted again. */
	again?: true;
	/** With `done`: which account was logged in. */
	result?: { kind: CodexLoginKind; email: string };
	/** With `failed`: why. */
	reason?: string;
	/** With `failed`: another account than `target` signed in; CPA saved nothing and does not say which. */
	mismatch?: true;
}

/** Every request's answer: the login as it is now (null for none), and why the request was held back. */
export interface CodexLoginAnswer {
	login: CodexLoginView | null;
	problem?: string;
}

/** What a page asks: `text` is the pasted address, under a name the log's redactor takes out. */
export type CodexLoginRequest = { action: 'start'; resetKey: string | null } | { action: 'submit'; id: string; text: string } | { action: 'cancel'; id: string };

/** Where OpenAI sends the browser after a Codex login; nothing answers there on the user's device. */
export const CALLBACK_ADDRESS = 'http://localhost:1455/auth/callback';

export const LOGIN_REASONS = {
	wrongAddress: `這不是登入後的網址，請複製 ${CALLBACK_ADDRESS} 開頭的完整網址`,
	otherLogin: '這個網址屬於另一次登入，請從上方連結重新登入後再貼一次',
	busy: '已有另一個登入在進行，請先完成或取消',
	over: '這次登入已結束，請重新開始',
	expired: '超過 5 分鐘未完成，登入已逾時',
	cancelled: '已取消登入，帳號沒有變動',
	denied: 'OpenAI 回報登入未完成授權',
	exchange: 'OpenAI 不接受這個網址，可能已使用過或已失效',
	mismatch: '登入的不是這個帳號，原帳號沒有變動',
	badLoginAddress: 'CPA 提供的登入網址不是 OpenAI 的網址，已停止登入',
	gone: '找不到這個帳號，請等額度更新後再試',
	failed: 'CPA 未能完成登入',
	unanswered: '無法確認 CPA 是否收到網址，可以等待結果或再貼一次',
	stuck: 'CPA 一直沒有回報結果，請稍後查看這個帳號；仍未登入再重新開始',
	unsure: '無法確認登入結果，請查看清單中的帳號，仍要求登入再重新開始'
} as const;

const DONE_TEXT: Record<CodexLoginKind, string> = {
	renewed: '已重新登入',
	added: '已加入帳號',
	updated: '這個帳號原本就在清單中，已更新登入'
};
export const loginDoneText = ({ kind, email }: NonNullable<CodexLoginView['result']>) => `${DONE_TEXT[kind]}：${email}`;

/** Why a login failed, as the panel says it: a mismatch names the account that was asked for. */
export const loginFailedText = ({ mismatch, target, reason }: CodexLoginView) => (mismatch && target ? `這次登入的不是 ${target.email}，${target.email} 沒有變動` : reason!);

/** A login that holds the one place there is. */
export const isOpenLogin = (login: CodexLoginView | null) => login?.phase === 'starting' || login?.phase === 'waiting' || login?.phase === 'checking';
