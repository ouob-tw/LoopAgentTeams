// What the page keeps about answering questions: what the user has filled in and not sent yet, and
// what the server said about each attempt. Kept by question so it survives opening something else.
import {
	answerText,
	type AnswerRequest,
	type AnswerResponse,
	type AnswerStatus,
	type NotifyResponse,
	type NotifyStatus
} from './answers.ts';
import { request as ask } from './api.ts';
import { holdsLoose, keepsText } from './link-open.ts';
import { messaging } from './messaging.svelte.ts';
import type { HelperQuestion, InboxQuestion } from './types.ts';

export interface Draft {
	/** 1-based option positions, in the order they were chosen. */
	select: number[];
	/** 其他 is chosen: `text` is part of the answer of a choice question. */
	other: boolean;
	text: string;
	note: string;
	/** The version of the question the draft was filled in for, which the answer is sent for. A
	 *  question that changes under the draft moves it to the new version (`rebase`). */
	base: { revision: number; sectionSha256: string } | null;
}

/** `unknown`: no answer came back, so the answer may or may not have been written. */
export interface AnswerOutcome {
	status: AnswerStatus | 'unknown';
	reason: string | null;
}

export interface NotifyOutcome {
	status: NotifyStatus | 'unknown';
	reason: string | null;
}

/** What a submitted answer looked like, for when the board's data does not carry it. */
export interface Submitted {
	/** The version of the question the answer was sent for. */
	revision: number;
	answer: string;
	note: string;
	/** The notification failed and the board's data did not show one waiting to be resent, so it
	 *  may already have been resent from elsewhere. Only this page knows of the failure. */
	notifyFailed: boolean;
	reason: string | null;
	/** The answer was sent, but the board's sent log could not take its line. */
	logError: string | null;
}

const EMPTY: Draft = { select: [], other: false, text: '', note: '', base: null };

/** The text that goes with the answer: all of a text question's, the 其他 text of a choice one. */
const answerTextOf = (question: HelperQuestion, draft: Draft) => (question.kind === 'text' || draft.other ? draft.text : '');

/** The question on screen is not the version the draft was filled in for. */
export function outdated(question: HelperQuestion, draft: Draft): boolean {
	return draft.base !== null && (draft.base.revision !== question.revision || draft.base.sectionSha256 !== question.section_sha256);
}

const versionOf = (question: HelperQuestion) => ({ revision: question.revision, sectionSha256: question.section_sha256 });

/** Whether the draft is an answer the question's kind allows; the helper has the last word. */
export function complete(question: HelperQuestion, draft: Draft): boolean {
	const text = answerTextOf(question, draft).trim();
	if (question.kind === 'text') return text !== '';
	if (draft.other && !text) return false;
	const count = draft.select.length + Number(draft.other);
	return question.kind === 'single' ? count === 1 : count >= 1;
}

async function post<T>(path: string, body: unknown): Promise<{ status?: number; body: T | null } | null> {
	const result = await ask<T>(path, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	if (result.ok) return { body: result.value };
	if (result.kind === 'network') return null;
	return { status: result.status, body: (result.body as T | undefined) ?? null };
}

class Answering {
	/** By inbox item key. A question is missing until the user touches its controls. */
	drafts = $state<Record<string, Draft>>({});
	outcomes = $state<Record<string, AnswerOutcome>>({});
	submitted = $state<Record<string, Submitted>>({});
	/** The result of the last 重新通知, by inbox item key. */
	notifyResults = $state<Record<string, NotifyOutcome>>({});
	/** Requests under way, by inbox item key: they outlive the content being closed and reopened. */
	sending = $state<Record<string, boolean>>({});
	notifying = $state<Record<string, boolean>>({});

	draft(key: string): Draft {
		return this.drafts[key] ?? EMPTY;
	}

	/** The answer on its way to the server, while it is: the draft, which is kept until it is written. */
	sendingAnswer(item: InboxQuestion): { answer: string; note: string } | null {
		if (!this.sending[item.key]) return null;
		const draft = this.draft(item.key);
		return { answer: answerText(item.question, draft.select, answerTextOf(item.question, draft)), note: draft.note.trim() };
	}

	/** The question is hidden from the lists: its answer is on its way (until the server says it was
	 *  refused), or was accepted for this version and the board's data still lists it as waiting.
	 *  The card in the conversation stays. */
	hiding(item: InboxQuestion): boolean {
		if (this.sending[item.key]) return true;
		const sent = this.submitted[item.key];
		return item.unsent && !!sent && sent.revision === item.question.revision;
	}

	/** Whether any of these items has an answer begun and not sent: choices, 其他 or a note. */
	holdsDraft(keys: string[]): boolean {
		return keys.some((key) => {
			const draft = this.drafts[key];
			return !!draft && (draft.select.length > 0 || draft.other || !!draft.text.trim() || !!draft.note.trim());
		});
	}

	/** The question on screen is no longer the version the draft was filled in for: move the draft
	 *  to the version on screen. Positions may mean other options now, so the choice is dropped;
	 *  what was typed is still the user's. Returns whether the draft was moved. */
	rebase(item: InboxQuestion): boolean {
		const draft = this.draft(item.key);
		if (!outdated(item.question, draft)) return false;
		this.drafts[item.key] = { ...draft, select: [], other: false, base: versionOf(item.question) };
		return true;
	}

	edit(item: InboxQuestion, change: Partial<Omit<Draft, 'base'>>): void {
		this.rebase(item);
		const draft = this.draft(item.key);
		const base = draft.base ?? versionOf(item.question);
		this.drafts[item.key] = { ...draft, ...change, base };
		delete this.outcomes[item.key];
		// A question that can be edited again is a new version; what was sent before is history.
		delete this.submitted[item.key];
		delete this.notifyResults[item.key];
	}

	/** One attempt. The draft is kept unless the answer was written. */
	async submit(item: InboxQuestion): Promise<void> {
		const { key, question } = item;
		if (this.sending[key]) return;
		const draft = this.draft(key);
		const text = answerTextOf(question, draft);
		const request: AnswerRequest = {
			controllerId: item.controllerId,
			questionId: question.id,
			// A live update may have replaced the question under the draft; the draft's version is sent.
			revision: draft.base?.revision ?? question.revision,
			sectionSha256: draft.base?.sectionSha256 ?? question.section_sha256,
			select: draft.select,
			text,
			note: draft.note
		};
		delete this.outcomes[key];
		this.sending[key] = true;
		const response = await post<AnswerResponse>('/api/answers', request);
		delete this.sending[key];
		const body = response?.body;
		if (!response || typeof body?.status !== 'string') {
			this.outcomes[key] = {
				status: response?.status === 400 ? 'error' : 'unknown',
				reason: response?.status === 400 ? '看板伺服器不接受這份答覆，沒有送出。' : null
			};
			return;
		}
		this.outcomes[key] = { status: body.status, reason: body.reason };
		if (body.status === 'submitted') {
			this.submitted[key] = {
				revision: request.revision,
				answer: answerText(question, draft.select, text),
				note: draft.note.trim(),
				notifyFailed: body.notified !== true && !body.pendingListed && !body.readOnReturn,
				reason: body.reason,
				logError: body.logError
			};
			delete this.drafts[key];
			void messaging.load(item.controllerId);
		} else if (body.status === 'question_changed') {
			// Positions may mean other options now; what was typed is still the user's, and goes
			// with whichever version is on screen when they touch the answer again.
			this.drafts[key] = { ...this.draft(key), select: [], base: null };
		} else if (body.status === 'not_pending') {
			delete this.drafts[key];
		}
	}

	/** Ask the server to resend the notification once. Never called except from the button. */
	async notify(item: InboxQuestion): Promise<void> {
		if (this.notifying[item.key]) return;
		this.notifying[item.key] = true;
		const response = await post<NotifyResponse>('/api/answers/notify', { controllerId: item.controllerId });
		delete this.notifying[item.key];
		const body = response?.body;
		if (typeof body?.status !== 'string') {
			this.notifyResults[item.key] = { status: 'unknown', reason: null };
			return;
		}
		this.notifyResults[item.key] = { status: body.status, reason: body.reason };
		// Only a delivery clears a failure this page alone knows of: `no_pending` says nothing is
		// waiting to be resent, not that the controller was ever told.
		const sent = this.submitted[item.key];
		if (sent && body.status === 'delivered') sent.notifyFailed = false;
	}
}

export const answering = new Answering();

// A page left through a link in the installed app loads again (link-open.ts): the text of every
// answer is written down by item, whether its card is on the page or not, and put back; the
// options picked cannot be, and are let go only when the user says so.
keepsText({
	name: 'answers',
	save() {
		const kept: Record<string, Pick<Draft, 'text' | 'note' | 'base'>> = {};
		for (const [key, draft] of Object.entries(answering.drafts)) if (draft.text.trim() || draft.note.trim()) kept[key] = { text: draft.text, note: draft.note, base: draft.base };
		return Object.keys(kept).length ? kept : null;
	},
	restore(data) {
		for (const [key, draft] of Object.entries(data as Record<string, Pick<Draft, 'text' | 'note' | 'base'>>)) {
			const now = answering.drafts[key];
			if (!now || (!now.text.trim() && !now.note.trim())) answering.drafts[key] = { select: now?.select ?? [], other: now?.other ?? false, text: draft.text, note: draft.note, base: now?.base ?? draft.base };
		}
	}
});
holdsLoose({
	label: '已選的選項',
	present: () => Object.values(answering.drafts).some((draft) => draft.select.length > 0 || draft.other),
	discard() {
		for (const key of Object.keys(answering.drafts)) {
			const draft = answering.drafts[key]!;
			if (draft.select.length || draft.other) answering.drafts[key] = { ...draft, select: [], other: false };
		}
		return true;
	}
});
