import { json } from '@sveltejs/kit';
import { REQUEST_ID, type AnswerRequest } from '#lib/board/answers.ts';
import { submitAnswer } from '#lib/server/answer.ts';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

const isText = (value: unknown): value is string => typeof value === 'string';

/** Answer one question of a controller. The answer is written by the panel helper or not at all.
 *  Through the Morari pass it must come with the assistant's request ID, and is recorded as the
 *  assistant's; a logged-in device's `requestId` is not looked at. */
export const POST: RequestHandler = async ({ request, locals }) => {
	const body: Partial<Record<keyof AnswerRequest, unknown>> | null = await request.json().catch(() => null);
	const { controllerId, questionId, revision, sectionSha256, select, text, note, requestId } = body ?? {};
	if (locals.viaPass && !(isText(requestId) && REQUEST_ID.test(requestId))) {
		return json({ error: 'invalid_request_id', reason: '請求編號只能用英數字與 . _ : -，最長 128 字。' }, { status: 400 });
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
	const result = await submitAnswer(
		getBoard(),
		{ controllerId, questionId, revision: revision as number, sectionSha256, select, text, note, ...(locals.viaPass ? { requestId: requestId as string } : {}) },
		locals.viaPass ? 'morari' : null
	);
	return json(result.body, { status: result.status });
};
