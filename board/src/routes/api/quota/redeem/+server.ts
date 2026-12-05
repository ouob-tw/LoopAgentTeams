import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

/** Redeem one reset credit of a Codex account, the soonest to expire, named by the reset key the
 *  額度 tab got for it (ouob-tw/LoopAgentTeams-work#822). Only a logged-in device gets here
 *  (hooks.server.ts). Answers the result's code, and with `failed` why, in fixed words. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const resetKey = body?.resetKey;
	if (typeof resetKey !== 'string' || !/^[0-9a-f]{16}$/.test(resetKey)) return json({ error: 'invalid_redeem' }, { status: 400 });
	return json(await getBoard().redeemCodexReset(resetKey));
};
