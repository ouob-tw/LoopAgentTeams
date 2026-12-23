// Answering a question from the board: the panel helper writes the answer, submits it and notifies
// the controller, exactly as the Herdr panel does. The board never touches a question file itself,
// and takes the file's path from the binding registry, never from the page.
import { randomUUID } from 'node:crypto';
import {
	answerText,
	CLOSED_ANSWER_REASON,
	ENDED_ANSWER_REASON,
	isConsentClass,
	type AnswerNotification,
	type AnswerOutcome,
	type AnswerRequest,
	type AnswerResponse,
	type AnswerState,
	type AnswerStatus,
	type ActingVia,
	type NotifyResponse,
	type NotifyStatus,
	type RequestLookup,
	type SentAnswer
} from '../board/answers.ts';
import { EVENT_WAIT_REASON } from '../board/event-tasks.ts';
import type { HelperController, HelperQuestion } from '../board/types.ts';
import type { Board } from './board.ts';
import { closedNow } from './closed-now.ts';
import { eventWaitNow, eventWaitRead } from './event-wait.ts';
import { answerQuestion, findAnswer, listControllers, notifyController } from './helper.ts';
import { log } from './log.ts';
import { isClosed } from './model.ts';
import { appendSent, readLines, type AnswerMark, type SentLog, type StoredAnswer } from './sent-log.ts';
import { marksOf } from './sent-views.ts';

const ANSWER_HTTP: Record<string, number> = {
	submitted: 200,
	consent_required: 403,
	question_changed: 409,
	not_pending: 409,
	invalid_answer: 422
};
const NOTIFY_HTTP: Record<string, number> = { delivered: 200, no_pending: 200 };

type Bound = { binding: HelperController } | { binding: null; reason: string; status: 'ended' | 'error' };

/** Ask the binding registry now: only a controller in its last list asked for here, and not closed
 *  (`closedNow`; one closed for its event task is not: it reads the answer once back), can be answered, whatever the board's last snapshot says. A registry that cannot be read confirms nothing.
 *  Its binding can still go between that list and what is done with it. */
async function boundNow(board: Board, controllerId: string): Promise<Bound> {
	const unread = (reason: string): Bound => ({ binding: null, status: 'error', reason: `無法確認主控是否仍啟用，沒有送出：${reason}` });
	const closed: Bound = { binding: null, status: 'ended', reason: CLOSED_ANSWER_REASON };
	const registry = await listControllers(board.config);
	if (!registry.ok) return unread(registry.reason);
	let binding = registry.controllers.find((candidate) => candidate.session_id === controllerId);
	if (binding && isClosed(await board.sources(), controllerId)) {
		if (await closedNow(board, controllerId)) return closed;
		// The binding may have gone during that read, which then does not call it closed, and the
		// helper writes an answer without asking for it: it has to be in that read and in a list
		// made after it. That read may have kept the bindings of one before it; the list may not.
		const { active } = await board.sources();
		const again = await listControllers(board.config);
		if (!again.ok) return unread(again.reason);
		binding = active.some((candidate) => candidate.session_id === controllerId) ? again.controllers.find((candidate) => candidate.session_id === controllerId) : undefined;
		// As after the first list: a read that ended meanwhile may have found it closed.
		if (binding && isClosed(await board.sources(), controllerId)) return closed;
	}
	if (binding && binding.session_status !== 'inactive') return { binding };
	// The pages may still show it as running; the re-read also tells them otherwise.
	const known = (await board.refresh()).controllers.some((candidate) => candidate.id === controllerId);
	return { binding: null, status: 'ended', reason: known ? ENDED_ANSWER_REASON : '看板目前的資料裡沒有這個主控，沒有送出。' };
}

/** The one word a caller that is not the page goes by; see `AnswerOutcome`. */
const OUTCOME: Record<AnswerStatus, AnswerOutcome> = {
	submitted: 'answered',
	question_changed: 'refused',
	not_pending: 'refused',
	invalid_answer: 'refused',
	consent_required: 'refused',
	ended: 'refused',
	error: 'error'
};

/** Answer one question. `via`: sent through a pass, with `request.requestId`, which the decision
 *  record and the sent log keep with the answer. Through the LINE agent pass the helper also reads
 *  the question's class again, with its revision and right before it writes: `request.consentClass`
 *  must still be it, and any class but `ordinary` takes `request.ownerConsent`. */
export async function submitAnswer(board: Board, request: AnswerRequest, via: ActingVia | null = null): Promise<{ status: number; body: AnswerResponse }> {
	const refused = (status: AnswerStatus, reason: string | null): AnswerResponse => ({
		status,
		outcome: OUTCOME[status],
		problems: [],
		notified: null,
		pendingListed: false,
		reason,
		entry: null,
		logError: null
	});
	const bound = await boundNow(board, request.controllerId);
	if (!bound.binding) return { status: 409, body: refused(bound.status, bound.reason) };
	const { binding } = bound;
	const sentBy = via && request.requestId ? { via, requestId: request.requestId } : null;

	const result = await answerQuestion(board.config, {
		questionsPath: binding.questions_path,
		id: request.questionId,
		revision: request.revision,
		sectionSha256: request.sectionSha256,
		select: request.select,
		text: request.text,
		note: request.note,
		via: sentBy ? { source: sentBy.via, requestId: sentBy.requestId } : undefined,
		consent: via === 'line' && request.consentClass ? { expectedClass: request.consentClass, owner: request.ownerConsent === true } : undefined
	});

	let body: AnswerResponse;
	if (result.status === 'submitted') {
		const question = binding.questions.find((candidate) => candidate.id === request.questionId);
		const sent: Omit<SentAnswer, 'state' | 'settledAt'> = {
			id: randomUUID(),
			kind: 'answer',
			time: new Date().toISOString(),
			controllerId: request.controllerId,
			hcomName: binding.hcom_name,
			questionId: request.questionId,
			revision: request.revision,
			title: question?.title ?? '',
			answer: answerText(question ?? { kind: 'text', options: [] }, request.select, request.text),
			note: request.note.trim(),
			...sentBy,
			...(via === 'line' && request.ownerConsent === true ? { ownerConsent: true as const } : {}),
			notified: result.notified === true
		};
		const entry: SentAnswer = { ...sent, state: 'waiting', settledAt: null };
		let logError: string | null = null;
		try {
			appendSent(board.config.stateDir, { ...sent, questionsPath: binding.questions_path });
		} catch (error) {
			// The answer is in the question file either way; that outcome is what the page must show.
			logError = (error as Error).message;
		}
		// Anything but an explicit `true` is shown as a failed notification: it can be sent again.
		body = { status: 'submitted', outcome: 'answered', problems: [], notified: result.notified === true, pendingListed: false, reason: result.reason, entry, logError };
	} else {
		const status = result.status in ANSWER_HTTP ? (result.status as AnswerStatus) : 'error';
		body = refused(status, result.reason ?? `輔助工具回報 ${result.status}`);
		if (isConsentClass(result.consent_class) || result.consent_class === null) body.consentClass = result.consent_class;
	}
	// Whatever happened, the pages get the question as it is now: the answer just sent, the newer
	// version that refused it, or what a failed write left behind. This read also notes in the sent
	// log an answer the controller has already recorded.
	const fresh = await board.refresh();
	body.pendingListed = fresh.inbox.some(
		(item) =>
			item.kind === 'question' &&
			item.controllerId === request.controllerId &&
			item.question.id === request.questionId &&
			item.notifyFailed
	);
	body.readOnReturn = body.status === 'submitted' && !body.notified && (await eventWaitRead(board, request.controllerId)) !== null;
	if (body.status === 'submitted') {
		// A controller closed for its event task reads the answer once back: not a failure.
		if (!body.notified && !body.readOnReturn) body.problems.push('notify_failed');
		if (body.logError) body.problems.push('log_failed');
		if (body.problems.length) body.outcome = 'answered_with_problems';
	}
	return { status: ANSWER_HTTP[body.status] ?? 502, body };
}

/**
 * The answer sent with this request ID through the pass `via` (the Morari pass), as the board
 * recorded it; another pass's answer with the same ID is not it: from the
 * sent log, else (its line was not written) from the bound controllers' decision records, which the
 * helper writes the ID into with the answer. Whether the controller was told: `notificationOf`.
 * `null` when the records could not be looked in: not known.
 */
export async function findRequestAnswer(board: Board, requestId: string, via: ActingVia = 'morari'): Promise<RequestLookup | null> {
	let line: StoredAnswer | undefined;
	let state: AnswerState | null = null;
	try {
		const lines = readLines(board.config.stateDir, board.config.now());
		line = lines.findLast((candidate): candidate is StoredAnswer & { kind: 'answer' } => candidate.kind === 'answer' && candidate.via === via && candidate.requestId === requestId);
		if (line) state = marksOf(lines).get(line.id)?.state ?? 'waiting';
	} catch (error) {
		// The decision records still tell.
		log('ERROR', 'board.answers', 'request_lookup_log_unread', { reason: (error as Error).message });
	}
	let found: Omit<Extract<RequestLookup, { found: true }>, 'requestId' | 'found' | 'state' | 'notification'>;
	if (line) {
		found = { controllerId: line.controllerId, hcomName: line.hcomName, questionId: line.questionId, revision: line.revision, answer: line.answer, note: line.note };
	} else {
		const kept = await findAnswer(board.config, requestId, via);
		if (!kept.ok) return null;
		if (!kept.found) return { requestId, found: false, complete: kept.unreadable === 0 };
		const { id, revision, answer, note, sessionId, hcomName } = kept.found;
		found = { controllerId: sessionId, hcomName, questionId: id, revision, answer, note };
	}
	const registry = await listControllers(board.config);
	const binding = registry.ok ? registry.controllers.find((candidate) => candidate.session_id === found.controllerId) : undefined;
	return { requestId, found: true, ...found, state, notification: await notificationOf(board, line, state, binding) };
}

/** Whether the controller was told of this answer. The sent log says what happened when it was
 *  sent; the binding's pending flag covers its whole question file, so it only ever confirms a
 *  delivery since (nothing is owed any more), and only for an answer still standing: one whose
 *  question was asked again is owed nothing either way. */
async function notificationOf(board: Board, line: StoredAnswer | undefined, state: AnswerState | null, binding: HelperController | undefined): Promise<AnswerNotification> {
	if (line?.notified === true) return 'delivered';
	const standing = state === null || state === 'waiting' || state === 'recorded';
	if (binding && standing && !binding.notification_pending) return 'delivered';
	if (line?.notified !== false) return 'unknown';
	// As the answer said: one closed for its event task reads it once back.
	return binding && (await eventWaitRead(board, binding.session_id)) !== null ? 'read_on_return' : 'failed';
}

/** Resend the pending notification of a controller's question file. One attempt, on request only. */
export async function resendNotification(board: Board, controllerId: string): Promise<{ status: number; body: NotifyResponse }> {
	const bound = await boundNow(board, controllerId);
	if (!bound.binding) return { status: 409, body: { status: bound.status, reason: bound.reason } };
	if (await eventWaitNow(board, controllerId)) return { status: 409, body: { status: 'ended', reason: EVENT_WAIT_REASON } };

	const result = await notifyController(board.config, bound.binding.questions_path);
	const known = ['delivered', 'no_pending', 'failed'].includes(result.status);
	const status = (known ? result.status : 'error') as NotifyStatus;
	const reason = known || result.status === 'error' ? result.reason : `輔助工具回報 ${result.status}`;
	await board.refresh();
	return { status: NOTIFY_HTTP[status] ?? 502, body: { status, reason } };
}

/** Where the question's current version puts an answer; null when the question is not there. */
function stateIn(questions: HelperQuestion[] | null | undefined, answer: StoredAnswer): { state: AnswerState; question: HelperQuestion } | null {
	const question = questions?.find((candidate) => candidate.id === answer.questionId);
	if (!question) return null;
	if (question.revision > answer.revision) return { state: 'superseded', question };
	if (question.revision === answer.revision && question.status === 'recorded') return { state: 'recorded', question };
	return { state: 'waiting', question };
}

/**
 * Note what the controllers have done with the answers since: recorded them, or asked the question
 * again as a newer version. Called with every fresh list, so an answer recorded between two reads
 * is caught by the next one.
 *
 * A controller that is no longer bound may have recorded an answer just before it ended, so the
 * question file it left behind is read once, through `readEnded`, for each answer still waiting:
 * the answer ends up recorded, superseded, `ended` (the file shows it was not recorded) or
 * `unknown` (the file, or the question in it, cannot be read). Those last two are looked at again
 * only if the controller is bound again.
 *
 * Returns why the log could not be brought up to date, or null: an answer then keeps showing the
 * state of its last line until a later call can write the new one.
 */
export async function settleAnswers(
	log: SentLog,
	controllers: HelperController[],
	now: number,
	readEnded: (questionsPath: string) => Promise<HelperQuestion[] | null>
): Promise<string | null> {
	// The answers as read now: one appended while the files below are read had its file left out, and
	// is settled by the next read.
	const lines = [...log.lines];
	const marks = marksOf(lines);
	const bound = new Map(controllers.map((controller) => [controller.session_id, controller]));
	const stateOf = (answer: StoredAnswer) => marks.get(answer.id)?.state ?? 'waiting';
	// Every file is asked for at once, so a read of the sources waits for one helper call, not many.
	const endedPaths = new Set<string>();
	for (const line of lines) {
		if (line.kind === 'answer' && line.questionsPath && stateOf(line) === 'waiting' && !bound.has(line.controllerId)) {
			endedPaths.add(line.questionsPath);
		}
	}
	const left = new Map(await Promise.all([...endedPaths].map(async (path) => [path, await readEnded(path)] as const)));
	for (const line of lines) {
		if (line.kind !== 'answer') continue;
		const current = stateOf(line);
		if (current === 'recorded' || current === 'superseded') continue;
		const controller = bound.get(line.controllerId);
		let found: ReturnType<typeof stateIn>;
		let state: AnswerState;
		if (controller) {
			found = stateIn(controller.questions, line);
			state = found?.state ?? current;
		} else if (current === 'waiting') {
			found = stateIn(line.questionsPath ? left.get(line.questionsPath) : null, line);
			state = !found ? 'unknown' : found.state === 'waiting' ? 'ended' : found.state;
		} else continue;
		if (state === current) continue;
		const time = (state === 'recorded' && found?.question.recorded_at) || new Date(now).toISOString();
		const mark: AnswerMark = { kind: 'answer-state', answerId: line.id, state, time };
		try {
			log.append(mark);
		} catch (error) {
			return (error as Error).message;
		}
		marks.set(line.id, mark);
	}
	return null;
}
