// Answering a controller's question from the board: the shapes shared by the server and the page,
// and the text an answer is shown as. The answer itself is written by the panel helper.
import type { AgentAction } from './agent-actions.ts';
import type { LaunchView } from './launch.ts';
import type { SentMessage } from './messages.ts';
import type { SwitchView } from './models.ts';
import type { HelperQuestion } from './types.ts';
import type { WakeView } from './wake.ts';

/** What the page sends to `POST /api/answers`. */
export interface AnswerRequest {
	controllerId: string;
	questionId: string;
	/** The version and section hash of the question as the page showed it. */
	revision: number;
	sectionSha256: string;
	/** 1-based option positions, in the order they were chosen. */
	select: number[];
	/** The answer of a text question; the 其他 text of a choice question. */
	text: string;
	note: string;
	/** Only from a pass, and required there: the ID the sender gave this answer. The Morari pass
	 *  finds it again with `GET /api/answers/request`, the LINE agent pass with
	 *  `GET /api/line-agent/requests`. */
	requestId?: string;
	/** Only from the LINE agent pass, and required there: the class the question was shown with
	 *  (`HelperQuestion.consent_class`). The answer is refused when the class is another now. */
	consentClass?: ConsentClass;
	/** Only from the LINE agent pass: the owner agreed to this answer. A question whose class is
	 *  not `ordinary` is not answered without it. */
	ownerConsent?: boolean;
}

/** Whether answering a question needs the owner's consent when the LINE agent pass sends the
 *  answer, as the helper reads it from the question's decision record (ADR 0018). `ordinary`: the
 *  record says `subject: none` and names no action. `consent`: another subject, or an action such
 *  as a merge, push, deploy or install. `unclassified`: the record does not tell, which is handled
 *  as `consent`. */
export const CONSENT_CLASSES = ['ordinary', 'consent', 'unclassified'] as const;
export type ConsentClass = (typeof CONSENT_CLASSES)[number];
export const isConsentClass = (value: unknown): value is ConsentClass => CONSENT_CLASSES.includes(value as ConsentClass);

/** What an answer or action came through, when not the page itself: a pass acting for the user (ADR
 *  0017, ADR 0018), or the user speaking to the board's voice assistant (ADR 0020). */
export type ActingVia = 'morari' | 'line' | 'voice';
export const ACTING_VIA_TEXT: Record<ActingVia, string> = { morari: 'Morari 助理', line: 'LINE agent', voice: '看板語音' };
/** Who said a message the LINE agent sent for the user, in a conversation in place of 你. */
export const LINE_RELAY_NAME = 'LINE 助理';

/** A request ID the assistant may give: letters, digits and `. _ : -`, as the helper takes it. */
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const REQUEST_ID_REFUSAL = { error: 'invalid_request_id', reason: '請求編號只能用英數字與 . _ : -，最長 128 字。' } as const;

/** Where an answer sent from the board stands. `ended`: the controller ended and its question
 *  file shows the answer was never recorded; `unknown`: it ended and the file does not tell. */
export type AnswerState = 'waiting' | 'recorded' | 'superseded' | 'ended' | 'unknown';

export const ANSWER_STATE_TEXT: Record<AnswerState, string> = {
	waiting: '已送出，等主控記錄',
	recorded: '已記錄',
	superseded: '題目已改版，這份答覆沒有被記錄',
	ended: '主控已停用 LAT，沒有記錄這份答覆',
	unknown: '主控已停用 LAT，無法確認這份答覆有沒有被記錄'
};

/** One answer in the board's sent log. Only answers the helper accepted are logged. */
export interface SentAnswer {
	id: string;
	kind: 'answer';
	time: string;
	/** The controller's session ID. */
	controllerId: string;
	hcomName: string;
	questionId: string;
	revision: number;
	title: string;
	answer: string;
	note: string;
	/** Sent through the Morari pass, with the request ID it came with; absent for the user's own. */
	via?: ActingVia;
	requestId?: string;
	/** Sent through the LINE agent pass with the owner's consent mark. */
	ownerConsent?: true;
	/** Whether the controller was told when it was sent; absent in lines from before #873. */
	notified?: boolean;
	state: AnswerState;
	/** When the controller recorded it, or the board saw what else became of it; null while waiting. */
	settledAt: string | null;
}

/** A launch is listed under the controller it became, so it is always `active` there. An agent
 *  action is an interrupt of its turn. */
export type SentEntry = SentMessage | SentAnswer | LaunchView | WakeView | SwitchView | AgentAction;

/** The helper's own statuses, plus `ended` when the controller is no longer bound.
 *  `consent_required`: only through the LINE agent pass, for a question whose class is not
 *  `ordinary` answered without the owner's consent mark; `consentClass` says which it is. */
export type AnswerStatus = 'submitted' | 'question_changed' | 'not_pending' | 'invalid_answer' | 'consent_required' | 'error' | 'ended';

/** How an answer came out, in one word for a caller that is not the page (the Morari assistant):
 *  `answered`; `answered_with_problems` (written, but see `problems`); `refused`, with `reason`,
 *  nothing written; `error`, with `reason`: whether anything was written is not known. */
export type AnswerOutcome = 'answered' | 'answered_with_problems' | 'refused' | 'error';
/** What went wrong after an answer was written: the controller was not told, or the sent log was
 *  not written (the decision record still has it). */
export type AnswerProblem = 'notify_failed' | 'log_failed';

/** What `POST /api/answers` answers. Nothing was written unless `status` is `submitted`
 *  (an `error` may have left something behind; the page's next data tells). */
export interface AnswerResponse {
	status: AnswerStatus;
	outcome: AnswerOutcome;
	problems: AnswerProblem[];
	/** Whether the controller was notified; null unless `submitted`. */
	notified: boolean | null;
	/** After a failed notification: whether the board's data now shows it as waiting to be resent.
	 *  When it does, every device shows the failure from that data, this page included. */
	pendingListed: boolean;
	/** Not notified because the controller is closed for its event task: it reads the answer once back. */
	readOnReturn?: boolean;
	reason: string | null;
	entry: SentAnswer | null;
	/** Set when a submitted answer could not be written to the sent log. */
	logError: string | null;
	/** Only through the LINE agent pass, on an answer the helper refused: the class of the
	 *  question's version as it is now, or null when the question is no longer in its file. Absent
	 *  when the helper was not asked (the controller has ended) or could not tell. */
	consentClass?: ConsentClass | null;
}

/** Whether the controller was told of an answer, as far as the board knows. `read_on_return`: not
 *  told because it is closed for its event task; it reads the answer once back. */
export type AnswerNotification = 'delivered' | 'failed' | 'read_on_return' | 'unknown';

/** What `GET /api/answers/request` answers: the answer sent with that request ID, if the board
 *  recorded one. `found: false` with `complete: false` is not proof it was never recorded: some
 *  controller's decision records could not be read. */
export type RequestLookup =
	| { requestId: string; found: false; complete: boolean }
	| {
			requestId: string;
			found: true;
			controllerId: string;
			hcomName: string;
			questionId: string;
			revision: number;
			answer: string;
			note: string;
			/** Where it stands with its controller; null when only the decision record has it. */
			state: AnswerState | null;
			notification: AnswerNotification;
	  };

export type NotifyStatus = 'delivered' | 'no_pending' | 'failed' | 'error' | 'ended';

/** What `POST /api/answers/notify` answers. */
export interface NotifyResponse {
	status: NotifyStatus;
	reason: string | null;
}

/** The helper's reason with `question_changed` when the question was taken out of its file, as its
 *  `board.py` words it. */
export const QUESTION_GONE = 'question is no longer in the file';

export const ENDED_ANSWER_REASON = '這個主控已停用 LAT，它的待決題不能再作答。';
export const CLOSED_ANSWER_REASON = '這個主控已關閉，它的待決題不能再作答。';

/** The answer as the question file's answer format words it, for the sent log. */
export function answerText(question: Pick<HelperQuestion, 'kind' | 'options'>, select: number[], text: string): string {
	const other = text.trim();
	if (question.kind === 'text') return other;
	const chosen = select.map((position) => {
		const option = question.options[position - 1];
		if (!option) return `第 ${position} 項`;
		return question.kind === 'single' ? `${option.letter}. ${option.label}` : option.label;
	});
	if (other) chosen.push(`其他：${other}`);
	return chosen.join('；');
}

/** What an answer chose, read back from the words `answerText` gives it, as the helper reads them:
 *  the 1-based positions of the options it names, its 其他 text (all of a text question's answer),
 *  and the parts that name no option, shown as they are written. */
export function chosenIn(
	question: Pick<HelperQuestion, 'kind' | 'options'>,
	answer: string
): { select: number[]; other: string; unknown: string[] } {
	if (question.kind === 'text') return { select: [], other: answer, unknown: [] };
	const label = (option: { letter: string; label: string }) =>
		question.kind === 'single' ? `${option.letter}. ${option.label}` : option.label;
	const select: number[] = [];
	const unknown: string[] = [];
	if (question.kind !== 'multi') {
		if (answer.startsWith('其他：')) return { select, other: answer.slice('其他：'.length), unknown };
		const part = answer.trim();
		const index = question.options.findIndex((option) => label(option) === part);
		if (index >= 0) select.push(index + 1);
		else if (part) unknown.push(part);
		return { select, other: '', unknown };
	}
	// An option's own text may hold the separator, so a not-yet-chosen option is taken whole
	// (longest first); only text naming no option is cut at the next separator. A recommended
	// option may also be written with its 建議 mark.
	const candidates = question.options
		.flatMap((option, at) => [label(option), ...(option.recommended ? [`${label(option)}（建議）`] : [])].map((text) => ({ at, text })))
		.sort((a, b) => b.text.length - a.text.length);
	let at = 0;
	while (at <= answer.length) {
		// 其他 counts only right after a separator, as it was written.
		if (answer.startsWith('其他：', at)) return { select, other: answer.slice(at + '其他：'.length), unknown };
		at += answer.length - at - answer.slice(at).trimStart().length;
		const whole = candidates.find(
			({ at: position, text }) =>
				text && !select.includes(position + 1) && answer.startsWith(text, at) && /^\s*(；|$)/.test(answer.slice(at + text.length))
		);
		let end = whole ? at + whole.text.length : answer.indexOf('；', at);
		if (end < 0) end = answer.length;
		const part = answer.slice(at, end).trim();
		if (whole) select.push(whole.at + 1);
		else if (part) unknown.push(part);
		const separator = answer.indexOf('；', end);
		at = separator < 0 ? answer.length + 1 : separator + 1;
	}
	return { select, other: '', unknown };
}
