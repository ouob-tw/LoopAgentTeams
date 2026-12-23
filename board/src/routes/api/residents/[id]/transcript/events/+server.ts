import { DEVICE_COOKIE } from '#lib/server/auth.ts';
import { getBoard } from '#lib/server/board.ts';
import { residentUpdate } from '#lib/server/resident-record.ts';
import { residentConversation } from '#lib/server/resident-route.ts';
import { transcriptEvents } from '#lib/server/transcript-stream.ts';
import type { RequestHandler } from './$types';

/** Event stream for one open conversation of a resident agent; see `transcriptEvents`. It ends
 *  once the agent no longer lists the conversation. */
export const GET: RequestHandler = async ({ params, url, cookies, request }) => {
	const source = await residentConversation(params.id, url);
	if (source instanceof Response) return source;
	const board = getBoard();
	return transcriptEvents(board, source, cookies.get(DEVICE_COOKIE)!, request.signal, {
		allowed: () => board.residentConversations.lists(params.id, source.sessionId),
		shape: (update) => residentUpdate(update, source)
	});
};
