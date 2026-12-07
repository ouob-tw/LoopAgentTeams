import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

/** The automation run that recorded this conversation (#857): its task, run and the agent's part in
 *  it, for the read-only page of an agent no longer on Herdr or in the 已關閉 section. 404 for a
 *  session no run recorded. */
export const GET: RequestHandler = ({ url }) => {
	const sessionId = url.searchParams.get('session');
	if (!sessionId) return json({ error: 'missing_session' }, { status: 400 });
	const recorded = getBoard().automation.recorded(sessionId);
	return recorded ? json(recorded) : json({ error: 'unknown_agent' }, { status: 404 });
};
