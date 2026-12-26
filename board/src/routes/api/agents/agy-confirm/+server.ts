import { json } from '@sveltejs/kit';
import { confirmAgy } from '#lib/server/agy-resume.ts';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

/** The user has seen how a resumed agy came back and lets it be given messages as it is. */
export const POST: RequestHandler = async ({ request }) => {
	const { session } = (await request.json().catch(() => null)) ?? {};
	if (typeof session !== 'string' || !session) return json({ error: 'invalid_session' }, { status: 400 });
	const reason = await confirmAgy(getBoard(), session);
	return json({ ok: reason === null, reason, logError: null }, { status: reason === null ? 200 : 409 });
};
