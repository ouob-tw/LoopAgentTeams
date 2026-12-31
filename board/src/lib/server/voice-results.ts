// What a route's answer says of a change made by voice (#1121): one rule for each route that can be
// asked for. A change counts as done only when the answer is known to say so; an answer without a
// rule, or one its rule does not recognise, is 結果不明 with what the board said. Each entry also names
// where the route writes down who made the change: that record then says 看板語音.
import { lastSegment } from '../board/agents.ts';
import { STEER_REASON, type PermissionSwitch } from '../board/agent-actions.ts';
import type { AnswerResponse } from '../board/answers.ts';
import type { LaunchResponse } from '../board/launch.ts';
import { switchStateText } from '../board/models.ts';
import { changeText, redeemText, type AccountChangeResult, type RedeemResult } from '../board/quota.ts';
import { RESIDENT_HELD_TEXT, type ResidentSendResult } from '../board/resident-chats.ts';

/** What became of an action, by the board's own answer. `partly`: it is done, but something after it
 *  went wrong or is still to come; `unknown`: it may or may not be done. `reason` is there for every
 *  state but `done`, where it is only something worth knowing. */
export interface ActionResult {
	state: 'done' | 'partly' | 'failed' | 'unknown';
	reason?: string;
	/** What the backend may use on top, such as a new agent's name. */
	data?: unknown;
}

/** A change as it is asked of the board: its line in the pass rules, its address and its body. */
export interface BoardRequest {
	operation: string;
	path: string;
	body?: Record<string, unknown>;
}

type Body = Record<string, any>;
interface Answer {
	status: number;
	/** Whether the status itself says it went well. */
	ok: boolean;
	body: Body;
	asked: Body;
	path: string;
}
/** What the answer says; null when it says nothing the rule knows. */
type Rule = (answer: Answer) => ActionResult | null;

/** Where a route writes down who made the change: `sent-log`, by itself for each line that starts an
 *  action; the others in the record of their own. `none`: no record of it names anyone. */
export type SourceRecord = 'sent-log' | 'answer' | 'automation' | 'automation-reply' | 'resident' | 'proposal' | 'push' | 'none';

const DONE: ActionResult = { state: 'done' };
const done = (reason?: string | null): ActionResult => (reason ? { state: 'done', reason } : DONE);
const partly = (reason: string): ActionResult => ({ state: 'partly', reason });
const failed = (reason: string): ActionResult => ({ state: 'failed', reason });
const unknown = (reason: string): ActionResult => ({ state: 'unknown', reason });
const logged = (result: ActionResult, body: Body): ActionResult => (result.state === 'done' && body.logError ? { ...result, ...partly(`${result.reason ?? '已經做了'}，但送出紀錄沒寫成`) } : result);

/** Answers with `ok`, `reason` and `logError`. */
const acted: Rule = ({ ok, body }) => (ok && body.ok === true ? logged(done(body.reason), body) : null);
/** The same, for what is over with the answer, but not what the user wants of it: said with it. */
const doneSo = (truth: string): Rule => (answer) => (acted(answer) ? logged(done(truth), answer.body) : null);
/** The same, for what goes on after the answer. */
const asked = (still: string): Rule => (answer) => (acted(answer) ? partly(answer.body.reason ?? still) : null);
/** Done when the answer shows what was asked for. */
const shows = (holds: (answer: Answer) => boolean): Rule => (answer) => (answer.ok && holds(answer) ? DONE : null);

const PENDING = '已經叫它起來，但還不確定它準備好了沒';
const woken: Rule = ({ ok, body }) => {
	if (!ok || body.ok !== true) return null;
	const entry: Body = body.entry ?? {};
	if (entry.outcome === 'sent') return logged(DONE, body);
	if (entry.outcome === 'pending') return partly(PENDING);
	if (entry.outcome !== 'started') return null;
	// The conversation's own record tells later whether the text got there.
	return partly(entry.messageReason ?? (entry.message ? '已經叫它起來，還在等它收到這句話' : '已經叫它起來，看不出它收到這句話了沒'));
};
/** It answers once the client was started; whether it came up, and its tab's name, follow later. */
const launched: Rule = ({ ok, body, asked }) => {
	if (!ok || body.ok !== true) return null;
	const entry = (body as LaunchResponse).entry;
	const name = entry?.hcomName ? lastSegment(entry.hcomName) : null;
	const data = name ? { name } : undefined;
	if (entry?.outcome !== 'started' && entry?.outcome !== 'pending') return null;
	if (!name) return unknown('不確定有沒有開起來，請到 Herdr 分頁查看');
	const tab = asked.agent?.tabName;
	const truth = `已開始啟動，還沒確認它開好了；看板給它的代號是 ${name}${tab ? `，分頁名稱「${tab}」稍後才套用` : ''}`;
	return { ...(entry.outcome === 'started' ? logged(done(truth), body) : partly(truth)), data };
};

/** A model switch reports the result confirmed by its route. */
const switched: Rule = ({ ok, body }) => {
	const state = body.entry?.state;
	if (ok && body.ok === true && body.entry?.route === 'in-place') {
		if (state === 'done') return logged(done(switchStateText({ route: 'in-place', state })), body);
		if (state === 'sent') return partly(switchStateText({ route: 'in-place', state }));
	}
	if (ok && body.ok === true) return state === 'done' ? logged(DONE, body) : partly('已經開始換，但還沒換好');
	if (!state || ['refused', 'failed', 'stop-failed'].includes(state)) return null;
	if (['stopped', 'resume-failed', 'agy-disconnected'].includes(state)) return partly(`${body.reason ?? '沒有換好'}；它已經停下來了`);
	return unknown(body.reason ?? '換到一半，不確定現在的狀態');
};
const permission: Rule = (answer) => {
	const pressed = answer.body.entry?.permission as PermissionSwitch | undefined;
	if (!pressed) return answer.body.entry?.state ? switched(answer) : acted(answer);
	if (pressed.outcome === 'reached' || pressed.outcome === 'already') return acted(answer);
	if (pressed.outcome === 'back') return failed(answer.body.reason ?? '它沒有這個模式');
	return pressed.outcome === 'stopped' ? unknown(answer.body.reason ?? '切換到一半停下來') : null;
};
/** Codex's message may be left in its input box: not sent, but no longer where it was. */
const steered: Rule = (answer) => {
	const { reason } = answer.body;
	if (reason === STEER_REASON.leftInInput) return partly(reason);
	return reason === STEER_REASON.unconfirmed ? unknown(reason) : acted(answer);
};
const keys: Rule = (answer) => {
	const results: string[] = Array.isArray(answer.body.results) ? answer.body.results : [];
	if (!results.length) return null;
	if (results.every((result) => result === 'sent')) return acted(answer);
	const reason = answer.body.reason ?? '有按鍵沒有送出';
	if (results.includes('uncertain')) return unknown(reason);
	return results.includes('sent') ? partly(reason) : failed(reason);
};

export const ANSWERED_TEXT = '這一題已經回答過了';
export const CHANGED_TEXT = '這一題剛才改過，沒有送出；請到看板上回答';
/** An answer to a waiting question. */
const answered: Rule = ({ status, body: said }) => {
	const body = said as Partial<AnswerResponse>;
	if (body.status === 'submitted') {
		const troubles = [
			...(body.readOnReturn ? ['主控目前不在，要等它回來才會讀到'] : body.notified ? [] : ['還沒通知到主控，它要稍後才會讀到']),
			...(body.logError ? ['送出紀錄沒寫成'] : [])
		];
		return troubles.length ? partly(`答案已經記下，但${troubles.join('，')}；不用再答一次`) : DONE;
	}
	if (body.status === 'question_changed') return failed(CHANGED_TEXT);
	if (body.status === 'not_pending') return failed(ANSWERED_TEXT);
	if (body.status === 'invalid_answer') return failed('這個答案不符合題目的作答方式，沒有送出');
	// The helper broke off: whether anything was written is not known. A refusal before it was asked is.
	if (body.status === 'error') return status === 409 ? failed(body.reason ?? '沒有送出') : unknown('看板寫答案時出錯，不確定有沒有記下');
	return null;
};
const notified: Rule = ({ body }) => (body.status === 'delivered' ? DONE : body.status === 'no_pending' ? failed('沒有還沒通知的答覆') : null);
/** An agent's own ask or permission request. */
const askTaken: Rule = ({ ok, body }) => (ok && body.status === 'accepted' ? logged(DONE, body) : null);
const marked: Rule = ({ ok, body }) => (!ok ? null : body.result === 'marked' ? DONE : /^already-/.test(body.result ?? '') ? done('本來就是這樣') : null);

/** Settings kept outside the board: written, but perhaps not read back. */
const written = (holds: (body: Body) => boolean): Rule => ({ ok, status, body }) => {
	if (ok) return holds(body) ? DONE : null;
	if (status < 500) return null;
	return /^已寫入/.test(body.reason ?? '') ? partly(body.reason) : /^讀不到/.test(body.reason ?? '') ? failed(body.reason) : unknown(body.reason ?? '不確定有沒有寫進去');
};

const taskSaved: Rule = ({ ok, body }) => (!ok || typeof body.id !== 'string' ? null : body.folderUntrusted ? partly('任務已經存好，但它的資料夾還沒被信任，執行時會停住') : DONE);
/** A run that was started: how it ends comes later, but one that could not start is over already. */
const started = (going: string): Rule => ({ ok, body }) => {
	if (!ok || typeof body.id !== 'string') return null;
	if (body.status === 'running') return done(going);
	return body.status === 'success' ? DONE : typeof body.status === 'string' ? failed(body.reason ?? '沒有跑起來') : null;
};
const missed: Rule = ({ ok, body }) => (!ok || typeof body.dismissed !== 'number' ? null : body.dismissed ? DONE : failed('沒有錯過的執行可以略過'));

const residentOf = ({ body, path }: Answer): Body | undefined => (Array.isArray(body.residents) ? body.residents.find((entry: Body) => entry.id === decodeURIComponent(path.split('/')[3])) : undefined);
const residentSent: Rule = ({ ok, body }) => {
	const said = body as ResidentSendResult;
	if (!ok) return null;
	if (said.ok === true) return said.held ? partly(RESIDENT_HELD_TEXT[said.held] ?? RESIDENT_HELD_TEXT.other) : said.status === 'accepted' || said.status === 'duplicate' ? DONE : null;
	return said.ok === false ? (said.unknown === false ? failed(said.reason) : unknown('不確定有沒有送達')) : null;
};
const residentAllowed: Rule = ({ ok, body }) => {
	if (!ok) return null;
	if (body.result === 'changed') return DONE;
	if (body.result === 'unchanged') return done('本來就是這樣');
	if (body.result === 'conflict' || body.result === 'refused') return failed(body.reason ?? (body.result === 'conflict' ? '狀態已不同，沒有改' : '它沒有接受'));
	return unknown(body.reason ?? '不確定有沒有改成');
};

const accountChanged: Rule = ({ ok, body }) => {
	const said = body as AccountChangeResult;
	if (!ok || typeof said.code !== 'string') return null;
	if (said.code === 'ok') return DONE;
	if (said.code === 'last') return failed('這是唯一啟用中的帳號，沒有停用；真的要停用請到看板的額度分頁');
	if (said.code === 'unsure') return unknown(changeText(said));
	return ['gone', 'busy', 'failed'].includes(said.code) ? failed(changeText(said)) : null;
};
const redeemed: Rule = ({ ok, body }) => {
	const said = body as RedeemResult;
	if (!ok || typeof said.code !== 'string') return null;
	if (said.code === 'reset') return DONE;
	// ChatGPT may have taken it although no answer that can be used came back.
	if (said.code === 'failed') return unknown(redeemText(said));
	return ['nothing_to_reset', 'no_credit', 'already_redeemed', 'busy', 'gone', 'changed'].includes(said.code) ? failed(redeemText(said)) : null;
};
const reserved: Rule = ({ ok, body, asked }) => {
	if (!ok) return null;
	if (body.code === 'ok') return body.percent === asked.reserve ? DONE : null;
	return body.code === 'gone' ? failed('找不到這個帳號，請等額度更新後再試') : body.code === 'failed' ? failed(body.reason ?? '沒有存好') : null;
};

const demoSet = shows(({ body, asked }) => {
	const demo = Array.isArray(body.demos) ? body.demos.find((entry: Body) => entry.name === asked.name) : undefined;
	return !!demo && (typeof asked.keep === 'boolean' ? (demo.expiresAt === null) === asked.keep : demo.shared === asked.shared);
});
const same = (key: string) => shows(({ body, asked }) => asked[key] !== undefined && body[key] === asked[key]);
const modelSet = shows(({ body, asked }) => {
	const item = [...(Array.isArray(body.models) ? body.models : []), ...(Array.isArray(body.uses) ? body.uses : [])].find((entry: Body) => entry.item === asked.item);
	return !!item && item.model === (asked.model ?? item.default);
});

/** Every change that can be asked for by voice. */
export const ROUTE_RULES: Record<string, { source: SourceRecord; result: Rule }> = {
	'POST /api/answers': { source: 'answer', result: answered },
	'POST /api/answers/notify': { source: 'none', result: notified },
	'POST /api/asks/answer': { source: 'sent-log', result: askTaken },
	'POST /api/asks/resend': { source: 'sent-log', result: askTaken },
	'POST /api/inbox/read': { source: 'none', result: marked },
	'POST /api/inbox/unread': { source: 'none', result: marked },
	'POST /api/delegated/seen': { source: 'none', result: marked },

	'POST /api/messages': { source: 'sent-log', result: acted },
	'POST /api/wake': { source: 'sent-log', result: woken },
	'POST /api/wake/abandon': { source: 'none', result: acted },
	'POST /api/model': { source: 'sent-log', result: switched },
	'POST /api/launches': { source: 'sent-log', result: launched },
	'POST /api/agents/send': { source: 'sent-log', result: acted },
	'POST /api/agents/keys': { source: 'sent-log', result: keys },
	'POST /api/agents/interrupt': { source: 'sent-log', result: doneSo('已送出中斷，還沒確認它停下來') },
	'POST /api/agents/steer': { source: 'sent-log', result: steered },
	'POST /api/agents/close': { source: 'sent-log', result: acted },
	// It is followed after the answer until it runs.
	'POST /api/agents/closed/resume': { source: 'sent-log', result: asked(PENDING) },
	'POST /api/agents/agy-confirm': { source: 'none', result: acted },
	'POST /api/agents/model': { source: 'sent-log', result: switched },
	'POST /api/agents/model/abandon': { source: 'none', result: acted },
	'POST /api/agents/pause': { source: 'sent-log', result: acted },
	'POST /api/agents/unpause': { source: 'sent-log', result: acted },
	'POST /api/agents/permission': { source: 'sent-log', result: permission },
	'POST /api/agents/relink': { source: 'sent-log', result: acted },
	'POST /api/agents/screen/recover': { source: 'none', result: asked('已經要求修復，請看畫面有沒有恢復') },
	'POST /api/agents/tab/move': { source: 'sent-log', result: acted },
	'POST /api/agents/tab/rename': { source: 'sent-log', result: acted },
	'POST /api/agents/workspace/close': { source: 'sent-log', result: acted },
	'POST /api/agents/workspace/move': { source: 'sent-log', result: acted },

	'PUT /api/preauth': { source: 'none', result: written((body) => !!body.layers?.global) },
	'POST /api/unattended': { source: 'sent-log', result: acted },
	'PUT /api/unattended/settings': { source: 'none', result: written((body) => !!body.global && Array.isArray(body.projects)) },

	'POST /api/automation': { source: 'automation', result: taskSaved },
	'PUT /api/automation/[id]': { source: 'automation', result: taskSaved },
	'DELETE /api/automation/[id]': { source: 'none', result: ({ status }) => (status === 204 ? DONE : null) },
	'POST /api/automation/[id]/pause': { source: 'none', result: same('paused') },
	'POST /api/automation/[id]/run': { source: 'none', result: started('已經開始跑，結果要等它跑完') },
	'POST /api/automation/[id]/stop': { source: 'none', result: asked('已經要求停止，還沒確認它停下來') },
	'POST /api/automation/[id]/reply': { source: 'automation-reply', result: shows(({ body }) => typeof body.asks?.at?.(-1)?.answer === 'string') },
	'POST /api/automation/[id]/carried': { source: 'none', result: shows(({ body, asked }) => !!body.marker && body.marker === String(asked.marker).trim()) },
	'POST /api/automation/[id]/dismiss-missed': { source: 'none', result: missed },
	'POST /api/automation/[id]/trigger': { source: 'none', result: started('已經開始接手，結果要等它跑完') },
	'POST /api/automation/[id]/retry': { source: 'none', result: started('已經重新接手，結果要等它跑完') },

	// They answer only once the agent was checked again and is as asked (residents.ts).
	'POST /api/residents/[id]/pause': { source: 'resident', result: shows((answer) => residentOf(answer)?.status?.paused === true) },
	'POST /api/residents/[id]/resume': { source: 'resident', result: shows((answer) => residentOf(answer)?.status?.paused === false) },
	'POST /api/residents/[id]/restart': { source: 'resident', result: shows((answer) => residentOf(answer)?.serviceActive === true) },
	'POST /api/residents/[id]/send': { source: 'resident', result: residentSent },
	'POST /api/residents/[id]/permissions': { source: 'resident', result: residentAllowed },

	'POST /api/alerts/[id]/dismiss': { source: 'none', result: shows(({ body }) => !!body.dismissedAt) },
	// The push service took it; whether a phone showed it is beyond the board.
	'POST /api/ask-user': { source: 'push', result: ({ ok, body }) => (ok && body.ok === true && body.devices > 0 ? done('推播已送出，不確定手機有沒有跳出來') : null) },
	'POST /api/pd/deny': { source: 'none', result: acted },
	'POST /api/task-proposals/[id]/reject': { source: 'proposal', result: shows(({ body }) => body.status === 'rejected') },
	'PUT /api/demo-share': { source: 'none', result: demoSet },
	'PUT /api/usage-style': { source: 'none', result: same('style') },
	'PUT /api/translate-mode': { source: 'none', result: same('mode') },
	'POST /api/quota/redeem': { source: 'none', result: redeemed },
	'POST /api/quota/account': { source: 'none', result: accountChanged },
	'POST /api/quota/reserve': { source: 'none', result: reserved },
	'POST /api/quota/codex-use': { source: 'none', result: shows(({ body, asked }) => Object.keys(asked).length > 0 && Object.entries(asked).every(([key, value]) => body[key] === value)) },
	'POST /api/model-settings': { source: 'none', result: modelSet },
	'POST /api/refresh': { source: 'none', result: shows(({ body }) => Array.isArray(body.controllers)) }
};

export const LOGGED_OUT = '這台裝置已登出';
/** The board says in these words that it cannot tell whether something it tried went through. */
const UNSURE = /逾時|可能|不明|不確定|不知道|無法確認|沒有?回應|沒收到|沒有收到|超過 \d+ 秒/;
/** And in these that it did not. */
const SURE = /沒有|失敗|拒收|不能|存不進|寫不進|讀不到|連不上|找不到/;

/** The board's own words in an answer, if any. */
function wordsOf(body: Body): string | null {
	const errors = body.errors && typeof body.errors === 'object' ? Object.values(body.errors).filter((entry) => typeof entry === 'string').join('；') : '';
	// SvelteKit's own words for an exception say nothing.
	const own = [body.reason, body.message, errors].find((entry): entry is string => typeof entry === 'string' && !!entry && entry !== 'Internal Error');
	return own ?? (typeof body.error === 'string' && /\p{Script=Han}/u.test(body.error) ? body.error : null);
}

/** What the board's answer to a change means for its line. */
export function resultOf({ operation, path, body: asked = {} }: BoardRequest, status: number, answer: unknown): ActionResult {
	if (status === 401) return failed(LOGGED_OUT);
	const body = (answer && typeof answer === 'object' ? answer : {}) as Body;
	const ok = status >= 200 && status < 300;
	const known = Object.hasOwn(ROUTE_RULES, operation) ? ROUTE_RULES[operation].result({ status, ok, body, asked, path }) : null;
	if (known) return known;
	const words = wordsOf(body);
	if (ok) return unknown(`看板沒有說做成了沒有${words ? `：${words}` : ''}`);
	if (status >= 500 && (!words || UNSURE.test(words) || !SURE.test(words))) return unknown(words ?? '看板出錯，不確定有沒有做');
	return failed(words ?? (typeof body.error === 'string' ? `看板不接受這個內容（${body.error}）` : `看板拒絕（${status}）`));
}

/** The same for a read, which changes nothing. */
export const whyUnread = (status: number, answer: unknown): string =>
	status === 401 ? LOGGED_OUT : (wordsOf((answer && typeof answer === 'object' ? answer : {}) as Body) ?? `看板沒有回應（${status}）`);
