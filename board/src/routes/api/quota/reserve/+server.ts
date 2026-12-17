import { json } from '@sveltejs/kit';
import { RESERVE_MAX, RESERVE_MIN } from '#lib/board/quota.ts';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

const KEY = /^[0-9a-f]{16}$/;

/** Set one Codex account's weekly reserve, named by the reset key the 額度 tab got for it: an integer
 *  0–100, or null for none (ouob-tw/LoopAgentTeams-work#931). Kept in the board's state directory;
 *  CPA hears of it only when the reserve rule turns the account off or on. Only a logged-in device
 *  or the Morari pass gets here (hooks.server.ts, pass-rules.ts); the test device does not
 *  (test-device.ts). Answers the result's code and the reserve kept, or why not in fixed words. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
	const reserve = fields?.reserve;
	const valid =
		fields !== null &&
		typeof fields.resetKey === 'string' &&
		KEY.test(fields.resetKey) &&
		Object.keys(fields).every((field) => field === 'resetKey' || field === 'reserve') &&
		(reserve === null || (typeof reserve === 'number' && Number.isInteger(reserve) && reserve >= RESERVE_MIN && reserve <= RESERVE_MAX));
	if (!valid) return json({ error: 'invalid_reserve' }, { status: 400 });
	return json(await getBoard().setCodexReserve(fields.resetKey as string, reserve as number | null));
};
