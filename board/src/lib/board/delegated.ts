// A round's delegated decisions as the controller page shows them (#663): the advisors decided in
// the user's place under the unattended grant, so nothing waits on the user; each card can only
// be overturned. The helper lists the cards (lat-unattended's review, less those a grant ending
// took away); the board adds whether the user has opened each one, kept on the host so every
// device agrees.
import type { UnattendedView } from './unattended.ts';

export type DelegatedKind = 'proxy-confirmed' | 'assumed' | 'prototype-decided' | 'advisor-resolved';

export interface AdvisorOpinion {
	/** The advisor with its client and model, as the record names it. */
	who: string;
	agree: boolean;
	/** The advisor's ballot failed or is missing: not a dissent. */
	missing?: boolean;
	/** What it voted, the option letter or the free-text answer. */
	vote?: string;
	text: string;
}

export interface DelegatedCard {
	/** The decision record's ID. */
	id: string;
	kind: DelegatedKind;
	title: string;
	/** What would have been asked. */
	question: string | null;
	/** What the advisors chose, the record's `- decision:`. */
	decision: string | null;
	opinions: AdvisorOpinion[];
	/** An assumption's `- revert:`: what the user can change it to. */
	revertTo: string | null;
	/** A confirmed ticket's 驗收對照, one condition and the user's words per line. */
	checks: string[];
	/** A prototype decision's `- sample:`. */
	sample: string | null;
	/** The new charge booked or asked for, in US dollars as the record writes it (#1047). */
	cost?: string;
	/** How a deletion comes back and for how long (#1048). */
	restore?: string;
	/** The paths it deletes, the first few and a count. */
	deletes?: string;
	/** `overturned` once the controller recorded the user's 推翻. */
	state: 'open' | 'overturned';
	stateLabel: string;
	/** The user opened it on some device. */
	seen: boolean;
	/** The 推翻 the controller recorded, as the record has it, and when; null while open. Only
	 *  the review's items carry them, not the controller page's cards. */
	answer?: string | null;
	answeredAt?: string | null;
}

/** What the strip's row says before the title. */
export const KIND_WORD: Record<DelegatedKind, string> = {
	assumed: '已代決',
	'proxy-confirmed': '已代確認',
	'prototype-decided': '樣品決定',
	'advisor-resolved': '參謀定案'
};

const KINDS: readonly string[] = Object.keys(KIND_WORD);
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const textOrNull = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null);

/** The helper's cards (`board.py delegated_cards`), not yet seen; an entry that is not one is left out. */
export function cardsFrom(value: unknown): DelegatedCard[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((raw): DelegatedCard[] => {
		const given = record(raw);
		if (typeof given.id !== 'string' || !KINDS.includes(given.kind as string)) return [];
		return [
			{
				id: given.id,
				kind: given.kind as DelegatedKind,
				title: textOrNull(given.title) ?? given.id,
				question: textOrNull(given.question),
				decision: textOrNull(given.decision),
				// The review's full view carries every advisor's last ballot (`ballots`); the page's cards the two supporting opinions.
				opinions: (Array.isArray(given.ballots) && given.ballots.length ? given.ballots : Array.isArray(given.opinions) ? given.opinions : []).flatMap((entry): AdvisorOpinion[] => {
					const opinion = record(entry);
					if (typeof opinion.who !== 'string' || typeof opinion.text !== 'string') return [];
					const missing = opinion.stance === 'missing';
					return [{ who: opinion.who, agree: opinion.stance === 'agree', ...(missing ? { missing } : {}), ...(typeof opinion.vote === 'string' ? { vote: opinion.vote } : {}), text: opinion.text }];
				}),
				revertTo: textOrNull(given.revert_to),
				checks: (Array.isArray(given.checks) ? given.checks : []).filter((line): line is string => typeof line === 'string' && line.trim() !== ''),
				sample: textOrNull(given.sample),
				...(textOrNull(given.cost) ? { cost: textOrNull(given.cost)! } : {}),
				...(textOrNull(given.restore) ? { restore: textOrNull(given.restore)! } : {}),
				...(textOrNull(given.deletes) ? { deletes: textOrNull(given.deletes)! } : {}),
				state: given.state === 'overturned' ? 'overturned' : 'open',
				stateLabel: typeof given.state_label === 'string' ? given.state_label : '',
				seen: false,
				answer: textOrNull(given.answer),
				answeredAt: textOrNull(given.answered_at)
			}
		];
	});
}

/** The key the host keeps a card's seen state under: decision IDs are a workspace's, so the
 *  controller's session ID goes with it. */
export const seenKey = (controllerId: string, cardId: string) => `${controllerId}:${cardId}`;

/** Every card of the controller's round, seen or not. */
export function delegatedOf(controller: { unattended: UnattendedView }): DelegatedCard[] {
	const review = 'review' in controller.unattended ? controller.unattended.review : undefined;
	return review?.state === 'ok' ? review.delegated : [];
}

/** The round's advisor-resolved settlements (#984), seen or not. The review tab lists them with
 *  or without an unattended grant; the controller page's strip and the roster's 代決 N leave them out. */
export function settlementsOf(controller: { unattended: UnattendedView }): DelegatedCard[] {
	const review = 'review' in controller.unattended ? controller.unattended.review : undefined;
	return review?.state === 'ok' ? review.settlements : [];
}

/** Every 代決 of the round, also those a grant ending took off the page's strip; the review tab
 *  counts them and marks them seen (#984). A status from an older helper has only the strip's. */
export function roundDelegatedOf(controller: { unattended: UnattendedView }): DelegatedCard[] {
	const review = 'review' in controller.unattended ? controller.unattended.review : undefined;
	return review?.state === 'ok' ? (review.roundDelegated.length ? review.roundDelegated : review.delegated) : [];
}

/** What the review tab lists and can mark seen: the round's 代決 and its advisor settlements. */
export const reviewCardsOf = (controller: { unattended: UnattendedView }): DelegatedCard[] => [...roundDelegatedOf(controller), ...settlementsOf(controller)];

/** How many of them the user has not opened yet: the review tab's number counts these. */
export const unseenReviewCards = (controller: { unattended: UnattendedView }): number => reviewCardsOf(controller).filter((card) => !card.seen).length;

/** How many settlements the user has not opened yet. */
export const unseenSettlements = (controller: { unattended: UnattendedView }): number => settlementsOf(controller).filter((card) => !card.seen && card.state === 'open').length;

/** How many of its cards the user has not opened yet: the roster's 代決 N. */
export const unseenCount = (controller: { unattended: UnattendedView }): number => delegatedOf(controller).filter((card) => !card.seen).length;

/** The cards with the host's seen state; the same object when nothing changes. */
export function withSeen<T extends { id: string; unattended: UnattendedView }>(controller: T, seen: Record<string, string>): T {
	const view = controller.unattended;
	const review = 'review' in view ? view.review : undefined;
	if (review?.state !== 'ok' || !(review.delegated.length || review.roundDelegated.length || review.settlements.length)) return controller;
	const mark = (card: DelegatedCard) => ({ ...card, seen: seenKey(controller.id, card.id) in seen });
	return { ...controller, unattended: { ...view, review: { ...review, delegated: review.delegated.map(mark), roundDelegated: review.roundDelegated.map(mark), settlements: review.settlements.map(mark) } } };
}

/** One advisor's line: a failed ballot says so, a dissent says what it voted. */
function opinionLine(opinion: AdvisorOpinion): string {
	if (opinion.missing) return `${opinion.who}：沒有有效票`;
	if (opinion.agree) return `${opinion.who}：同意；${opinion.text}`;
	return `${opinion.who}：不同意${opinion.vote ? `（投 ${opinion.vote}）` : ''}；${opinion.text}`;
}

/** One line of a card's detail: a label with one text or a list of lines. */
export type DetailRow = { label: string; text?: string; lines?: string[] };

/** The detail's lines, each only when the record has it: never an empty field. The helper sets
 *  a kind's own field only for that kind. */
export function detailRows(card: DelegatedCard): DetailRow[] {
	const rows: DetailRow[] = [];
	if (card.question) rows.push({ label: '原本要問', text: card.question });
	if (card.decision) rows.push({ label: '參謀決定', text: card.decision });
	if (card.cost) rows.push({ label: '花費', text: `US$${card.cost}` });
	if (card.deletes) rows.push({ label: '刪除的資料', text: card.deletes });
	if (card.restore) rows.push({ label: '還原方法', text: card.restore });
	if (card.opinions.length) rows.push({ label: card.kind === 'advisor-resolved' ? '各參謀理由' : '兩位參謀', lines: card.opinions.map(opinionLine) });
	if (card.revertTo) rows.push({ label: '可以改成', text: card.revertTo });
	if (card.checks.length) rows.push({ label: '驗收對照', lines: card.checks });
	if (card.sample) rows.push({ label: '樣品', text: card.sample });
	return rows;
}

/** A time the records give (ISO, any offset) as the user reads it: month/day and hour:minute in
 *  Taiwan; the text as given when it is not a time. */
export function shortTime(iso: string): string {
	const time = Date.parse(iso);
	if (Number.isNaN(time)) return iso;
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
			.formatToParts(time)
			.map((part) => [part.type, part.value])
	);
	return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}
