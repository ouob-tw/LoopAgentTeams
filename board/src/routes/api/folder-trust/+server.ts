import { json } from '@sveltejs/kit';
import { trustConfirmations } from '#lib/server/trust-gate.ts';
import type { RequestHandler } from './$types';

/** The user's answer to a folder-trust question the board raised before a launch (#775): `trust`
 *  or `cancel`. 404 when the question is gone (already answered, or it timed out). */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const { id, answer } = body ?? {};
	if (typeof id !== 'string' || !id || (answer !== 'trust' && answer !== 'cancel')) return json({ error: 'invalid_answer' }, { status: 400 });
	return trustConfirmations.resolve(id, answer) ? json({ ok: true }) : json({ error: 'gone' }, { status: 404 });
};
