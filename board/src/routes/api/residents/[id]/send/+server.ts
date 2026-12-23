import { json } from '@sveltejs/kit';
import { NOTICE_ID_MAX, RESIDENT_TEXT_MAX, residentTextLength } from '#lib/board/resident-chats.ts';
import { getBoard } from '#lib/server/board.ts';
import { residentAnswer, residentSource } from '#lib/server/resident-route.ts';
import type { RequestHandler } from './$types';

const REQUEST_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** What the user says to the agent, in the owner's own conversation. The answer says whether it
 *  was taken; the page sends the same `requestId` again when that is not known. */
export const POST: RequestHandler = async ({ params, request, locals }) => {
	const body = await request.json().catch(() => null);
	const { requestId, text, seen = null } = body ?? {};
	const seenFits = seen === null || (typeof seen === 'string' && seen !== '' && seen.length <= NOTICE_ID_MAX);
	if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId) || typeof text !== 'string' || !text.trim() || !seenFits) return json({ message: '傳話的內容不完整，沒有送出。' }, { status: 400 });
	if (residentTextLength(text) > RESIDENT_TEXT_MAX) return json({ message: `超過 ${RESIDENT_TEXT_MAX} 字，沒有送出。` }, { status: 400 });
	return residentAnswer(() => getBoard().residentConversations.send(params.id, requestId, text, seen, residentSource(locals)));
};
