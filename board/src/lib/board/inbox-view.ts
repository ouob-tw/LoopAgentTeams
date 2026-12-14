// The one place that says how many questions are pending and how many reports are unread, and when
// a question is hidden because its answer is on its way. Built from the board's inbox and what this
// page knows of answers (`answering`); the tab badge, the roster and the controller page read it.
//
// Which of a controller's questions get a 待決 bar under its card, and why one is back. A question
// is shown while it waits for an answer; once an answer is sent it goes, and comes back only when
// something went wrong with that answer: the controller was not told, or the answer was refused.
// A controller that stops or closes takes its questions out of the board's data, so that case is
// told on the answer card only.
import type { AnswerOutcome, Submitted } from './answering.svelte.ts';
import type { Controller, InboxItem, InboxQuestion } from './types.ts';

/** What this page keeps about answers; `answering` is one. */
export interface AnswerState {
	submitted: Record<string, Submitted>;
	outcomes: Record<string, AnswerOutcome>;
	sending: Record<string, boolean>;
}

/** The board's data still lists the question as waiting, though an answer for this version was accepted. */
export const acceptedNotShown = (item: InboxQuestion, sent: Submitted | undefined): boolean => item.unsent && !!sent && sent.revision === item.question.revision;

/** The question is hidden from the lists: its answer is on its way (until the server says it was
 *  refused), or was accepted for this version and the board's data still lists it as waiting. */
export const hiding = (item: InboxQuestion, page: Pick<AnswerState, 'submitted' | 'sending'>): boolean =>
	!!page.sending[item.key] || acceptedNotShown(item, page.submitted[item.key]);

/** The 待決 bar count of one controller's questions: those waiting, plus answered ones that went wrong. */

export interface PendingBar {
	item: InboxQuestion;
	/** What went wrong with the answer sent for it; null for a question simply waiting. */
	problem: string | null;
}

/** Why an answer sent from this page did not go in, for the outcomes that leave the question open. */
const REFUSED: Partial<Record<AnswerOutcome['status'], string>> = {
	question_changed: '答覆被退回：題目已改版，請重新作答',
	invalid_answer: '答覆被退回：格式不符，請重新作答'
};

export function pendingBars(
	questions: InboxQuestion[],
	page: Pick<AnswerState, 'submitted' | 'outcomes'> & Partial<Pick<AnswerState, 'sending'>>
): PendingBar[] {
	return questions.flatMap((item): PendingBar[] => {
		// Answer on its way: gone at once, back with the reason if the server refuses it.
		if (page.sending?.[item.key]) return [];
		const sent = page.submitted[item.key];
		// Read once its controller is back from its event task: not a failed notification.
		if (item.readOnReturn) return [];
		// Known here as soon as the reply comes, before the board's data says the answer is in.
		if (sent?.notifyFailed && sent.revision === item.question.revision) return [{ item, problem: '已送出，但通知主控失敗' }];
		if (item.unsent) {
			// Sent from this page and the board has not caught up yet; a new version asked again is open.
			if (acceptedNotShown(item, sent)) return [];
			const refused = REFUSED[page.outcomes[item.key]?.status ?? 'submitted'];
			return [{ item, problem: refused ?? null }];
		}
		if (item.notifyFailed || sent?.notifyFailed) return [{ item, problem: '已送出，但通知主控失敗' }];
		return [];
	});
}

/** The 待決 bar count of one controller's questions: those waiting, plus answered ones that went wrong. */
export const barCount = (questions: InboxQuestion[], page: AnswerState): number => pendingBars(questions, page).length;

export function inboxView<C extends Pick<Controller, 'id' | 'pendingCount'>>(inbox: InboxItem[], controllers: C[], page: AnswerState) {
	const hidden = (entry: InboxItem): entry is InboxQuestion => entry.kind === 'question' && hiding(entry, page);
	return {
		/** What the inbox lists: the questions not hidden and the unread reports. */
		listed: inbox.filter((entry) => (entry.kind === 'question' || entry.readAt === null) && !hidden(entry)),
		/** The controllers with the questions whose answer is on its way taken out of their pending count. */
		controllers: controllers.map((controller) => {
			const count = inbox.filter((entry) => hidden(entry) && entry.unsent && entry.controllerId === controller.id).length;
			return count ? { ...controller, pendingCount: Math.max(0, controller.pendingCount - count) } : controller;
		}),
		/** Questions waiting for an answer, all controllers. */
		pending: inbox.filter((entry) => entry.kind === 'question' && entry.unsent && !hidden(entry)).length,
		unread: inbox.filter((entry) => entry.kind === 'report' && entry.readAt === null).length
	};
}
