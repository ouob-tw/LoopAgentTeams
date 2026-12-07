import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

/** One run as its record says now, also one older than the latest the pages get (#857): a card
 *  about it still shows it and its agent's conversation. */
export const GET: RequestHandler = ({ params }) => {
	const run = getBoard().automation.run(params.id, params.run);
	return run ? json(run) : json({ error: 'unknown_run' }, { status: 404 });
};
