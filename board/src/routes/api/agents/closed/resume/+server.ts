import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import { resumeClosed } from '#lib/server/closed-agents.ts';
import type { RequestHandler } from './$types';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Bring back a closed agent of the 已關閉 section in a new Herdr tab, with `text`
 *  (may be empty) as its first message; `model` and `effort` are for a controller or an agy agent, and `id`
 *  is what the page finds the attempt's sent-log entry by. Every
 *  attempt is logged as the agent's action. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const { session, text = '', model = null, effort = null, id } = body ?? {};
	if (
		typeof session !== 'string' ||
		!session ||
		typeof text !== 'string' ||
		(model !== null && typeof model !== 'string') ||
		(effort !== null && typeof effort !== 'string') ||
		(id !== undefined && !(typeof id === 'string' && UUID.test(id)))
	) {
		return json({ error: 'invalid_session' }, { status: 400 });
	}
	const result = await resumeClosed(getBoard(), session, { text, model, effort, id });
	return json(result.body, { status: result.status });
};
