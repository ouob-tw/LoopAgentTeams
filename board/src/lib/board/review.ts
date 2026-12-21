// A round's unattended review as the board shows it: what `lat-unattended review show --json`
// prints, kept to what a page needs, and the words of the message 推翻 sends. The review tab
// groups them (reviewGroups).
import { cardsFrom, shortTime, unseenReviewCards, type DelegatedCard } from './delegated.ts';
import type { UnattendedView } from './unattended.ts';

export interface ReviewGoal {
	version: number;
	goal: string;
	done: string[];
	sourceLabel: string;
	startedAt: string;
	endedAt: string | null;
	endLabel: string | null;
	scope: string[];
	maxHours: number;
}

/** A question the controller asked the user during this round's grant (#661, `- grant:`). */
export interface AskedQuestion {
	/** The decision record's ID, which is also the question's ID on the board. */
	id: string;
	title: string;
	state: 'open' | 'answered';
	/** The recorded answer; null while open, or when the record holds none. */
	answer: string | null;
	answeredAt: string | null;
}

export interface Review {
	grant: string;
	goals: ReviewGoal[];
	/** The delegated items in full, in the review's order (the review tab's 代決 rows). */
	delegated: DelegatedCard[];
	/** The round's advisor-resolved decisions (#984): listed with or without a grant. */
	settlements: DelegatedCard[];
	/** The questions asked during this round's grant, in the tool's order. */
	asked: AskedQuestion[];
	/** Sources the tool could not read, and a line for review items the board could not show. */
	problems: string[];
}

const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const text = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown): string[] => list(value).filter((item): item is string => typeof item === 'string');

/** The payload of `board review`, or null when it is not one. */
export function reviewFrom(payload: unknown): Review | null {
	const given = record(payload);
	const view = record(given.view);
	if (given.status !== 'ok' || typeof given.path !== 'string' || !Array.isArray(view.items)) return null;
	const delegated = cardsFrom(view.items);
	const unknown = view.items.length - delegated.length;
	return {
		grant: text(view.grant),
		goals: list(view.goals).map((raw) => {
			const goal = record(raw);
			return {
				version: typeof goal.version === 'number' ? goal.version : 0,
				goal: text(goal.goal),
				done: strings(goal.done),
				sourceLabel: text(goal.source_label),
				startedAt: text(goal.started_at),
				endedAt: typeof goal.ended_at === 'string' ? goal.ended_at : null,
				endLabel: typeof goal.end_label === 'string' ? goal.end_label : null,
				scope: strings(goal.scope),
				maxHours: typeof goal.max_hours === 'number' ? goal.max_hours : 0
			};
		}),
		delegated,
		settlements: cardsFrom(view.settlements),
		asked: list(view.asked).flatMap((raw): AskedQuestion[] => {
			const asked = record(raw);
			if (typeof asked.id !== 'string') return [];
			const answer = typeof asked.answer === 'string' && asked.answer.trim() ? asked.answer : null;
			return [{ id: asked.id, title: text(asked.title) || asked.id, state: asked.state === 'answered' ? 'answered' : 'open', answer, answeredAt: typeof asked.answered_at === 'string' ? asked.answered_at : null }];
		}),
		problems: [...strings(view.problems), ...(unknown ? [`回顧裡有 ${unknown} 項看板認不得，沒有列出`] : [])]
	};
}

/** The review tab's groups, in order (#664); a group with nothing in it is left out by the page.
 *  `fresh`: the IDs of the delegated cards the controller page still lists as not seen (a grant
 *  ending takes them off it). */
export function reviewGroups(review: Pick<Review, 'delegated' | 'settlements' | 'asked'>, fresh: ReadonlySet<string>) {
	const unseen = review.delegated.filter((card) => card.state === 'open' && fresh.has(card.id));
	return {
		unseen,
		settled: review.delegated.filter((card) => !unseen.includes(card)),
		settlements: review.settlements,
		asked: review.asked
	};
}

/** What a question asked during the grant says under its title. `waiting`: its card is still in
 *  the inbox, null when it is not; `sent` when the user's answer went out but is not recorded yet.
 *  An ended controller's question can no longer be answered on the board. */
export function askedLabel(asked: Pick<AskedQuestion, 'state' | 'answer'>, inactive: boolean, waiting: { sent: boolean } | null): string {
	if (asked.state === 'answered') return asked.answer ? `你答：${asked.answer}` : '已回答';
	if (waiting?.sent) return '已送出答覆，等主控記下';
	return inactive ? '沒答到，主控已結束' : '等你回答';
}

/** What the controller is sent: the item's ID and title, then the user's words. */
export function reviewMessage(item: Pick<DelegatedCard, 'id' | 'title'>, words: string): string {
	return `回顧項目 ${item.id}「${item.title}」推翻：${words.trim()}`;
}

/** What the user wrote to overturn a card: the recorded answer without the start of the message
 *  reviewMessage builds, or without the bare 「推翻：」 a controller may record before the words.
 *  An answer recorded in other words is shown as it is. */
export function overturnWords(card: Pick<DelegatedCard, 'id' | 'title' | 'answer'>): string {
	const answer = (card.answer ?? '').trim();
	const start = reviewMessage(card, '');
	if (answer.startsWith(start)) return answer.slice(start.length).trim();
	return answer.replace(/^推翻[：:]/, '').trim();
}

/** A card that is no longer new, as the review tab says it: left alone it counts as agreed. */
export function settledLabel(card: Pick<DelegatedCard, 'id' | 'title' | 'kind' | 'state' | 'answer' | 'answeredAt'>): string {
	// A settlement keeps no record of an overturn, so seen is all that can be said of it.
	if (card.kind === 'advisor-resolved') return '已看過';
	if (card.state !== 'overturned') return '沒推翻，算同意';
	const when = card.answeredAt ? `（${shortTime(card.answeredAt)}）` : '';
	const words = overturnWords(card);
	return `已由你推翻${when}${words ? `：${words}` : ''}`;
}

/** The 回顧 tab's number (#664): what still needs the user: 代決 and advisor settlements not opened yet, questions asked
 *  during the grant and not answered (only while the controller can still take an answer). Null
 *  without a review. */
export function reviewTabCount(controller: { unattended: UnattendedView }, inactive: boolean): number | null {
	const review = 'review' in controller.unattended ? controller.unattended.review : undefined;
	if (review?.state !== 'ok') return null;
	return unseenReviewCards(controller) + (inactive ? 0 : review.askedOpen);
}
