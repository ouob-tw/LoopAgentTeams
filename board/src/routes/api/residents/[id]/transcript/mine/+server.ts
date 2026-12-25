import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import { readMyMessages } from '#lib/server/my-messages.ts';
import { residentPage } from '#lib/server/resident-record.ts';
import { residentConversation } from '#lib/server/resident-route.ts';
import type { RequestHandler } from './$types';

/** What the user said in a resident agent's whole conversation, newest first. No
 *  copy of it goes to the board's state folder. */
export const GET: RequestHandler = async ({ params, url }) => {
	const source = await residentConversation(params.id, url);
	if (source instanceof Response) return source;
	return json(await readMyMessages(getBoard().config, source.client, source.sessionId, Math.max(0, Number.parseInt(url.searchParams.get('newest') ?? '', 10) || 0), { shape: (page) => residentPage(page, source) }));
};
