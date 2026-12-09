// Which of a controller's questions get a 待決 bar under its card, and why one is back. A question
// is shown while it waits for an answer; once an answer is sent it goes, and comes back only when
// something went wrong with that answer: the controller was not told, or the answer was refused.
// A controller that stops or closes takes its questions out of the board's data, so that case is
// told on the answer card only.
import type { AnswerOutcome, Submitted } from './answering.svelte.ts';
import type { InboxQuestion } from './types.ts';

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

/** The board's data still lists the question as waiting, though an answer for this version was accepted. */
export const acceptedNotShown = (item: InboxQuestion, sent: Submitted | undefined): boolean =>
	item.unsent && !!sent && sent.revision === item.question.revision;

export function pendingBars(
	questions: InboxQuestion[],
	page: { submitted: Record<string, Submitted>; outcomes: Record<string, AnswerOutcome>; sending?: Record<string, boolean> }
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
