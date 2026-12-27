import { randomUUID } from 'node:crypto';
import { json } from '@sveltejs/kit';
import { isConsentClass, REQUEST_ID, REQUEST_ID_REFUSAL, type AnswerRequest } from '#lib/board/answers.ts';
import { submitAnswer } from '#lib/server/answer.ts';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

const isText = (value: unknown): value is string => typeof value === 'string';

/** Answer one question of a controller. The answer is written by the panel helper or not at all.
 *  Through a pass it must come with the sender's request ID, and is recorded as sent through that
 *  pass; a logged-in device's `requestId` is not looked at, and one spoken to the voice assistant is
 *  given one here. Through the LINE agent pass it must
 *  also say the class the question was shown with (`consentClass`), and carry `ownerConsent` for
 *  any class but `ordinary` (answer.ts). */
export const POST: RequestHandler = async ({ request, locals }) => {
	const body: Partial<Record<keyof AnswerRequest, unknown>> | null = await request.json().catch(() => null);
	const { controllerId, questionId, revision, sectionSha256, select, text, note, requestId, consentClass, ownerConsent } = body ?? {};
	const viaLine = locals.via === 'line';
	if (locals.viaPass && !(isText(requestId) && REQUEST_ID.test(requestId))) {
		return json(REQUEST_ID_REFUSAL, { status: 400 });
	}
	if (
		!isText(controllerId) ||
		!controllerId ||
		!isText(questionId) ||
		!questionId ||
		!Number.isInteger(revision) ||
		!isText(sectionSha256) ||
		!Array.isArray(select) ||
		!select.every((position) => Number.isInteger(position) && position > 0) ||
		!isText(text) ||
		!isText(note)
	) {
		return json({ error: 'invalid_answer_request' }, { status: 400 });
	}
	if (viaLine && !isConsentClass(consentClass)) {
		return json({ error: 'invalid_consent_class', reason: 'consentClass 要是題目回傳的分類：ordinary、consent 或 unclassified。' }, { status: 400 });
	}
	const result = await submitAnswer(
		getBoard(),
		{
			controllerId,
			questionId,
			revision: revision as number,
			sectionSha256,
			select,
			text,
			note,
			...(locals.viaPass ? { requestId: requestId as string } : locals.via === 'voice' ? { requestId: `voice-${randomUUID()}` } : {}),
			...(viaLine && isConsentClass(consentClass) ? { consentClass, ownerConsent: ownerConsent === true } : {})
		},
		locals.via
	);
	return json(result.body, { status: result.status });
};
