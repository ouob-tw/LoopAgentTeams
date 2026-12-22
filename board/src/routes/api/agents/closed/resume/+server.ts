import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import { resumeClosed } from '#lib/server/closed-agents.ts';
import type { RequestHandler } from './$types';

/** Bring back a closed agent of the 已關閉 section in a new Herdr tab, with `text`
 *  (may be empty) as its first message; `model` and `effort` are for a controller only. Every
 *  attempt is logged as the agent's action. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const { session, text = '', model = null, effort = null } = body ?? {};
	if (
		typeof session !== 'string' ||
		!session ||
		typeof text !== 'string' ||
		(model !== null && typeof model !== 'string') ||
		(effort !== null && typeof effort !== 'string')
	) {
		return json({ error: 'invalid_session' }, { status: 400 });
	}
	const result = await resumeClosed(getBoard(), session, { text, model, effort });
	return json(result.body, { status: result.status });
};
