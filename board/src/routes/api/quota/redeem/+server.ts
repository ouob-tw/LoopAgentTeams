import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

const KEY = /^[0-9a-f]{16}$/;

/** Redeem one reset credit of a Codex account, the soonest to expire, named by the reset key the
 *  額度 tab got for it and the key of the credit it showed (ouob-tw/LoopAgentTeams-work#822). Only a
 *  logged-in device gets here (hooks.server.ts). Answers the result's code, and with `failed` why,
 *  in fixed words. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const { resetKey, creditKey } = body ?? {};
	if (typeof resetKey !== 'string' || !KEY.test(resetKey) || typeof creditKey !== 'string' || !KEY.test(creditKey)) return json({ error: 'invalid_redeem' }, { status: 400 });
	return json(await getBoard().redeemCodexReset(resetKey, creditKey));
};
