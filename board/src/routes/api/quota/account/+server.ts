import { json } from '@sveltejs/kit';
import { WEIGHT_MAX, WEIGHT_MIN, type AccountChange } from '#lib/board/quota.ts';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

const KEY = /^[0-9a-f]{16}$/;

/** The change a request body asks for: a weight within CPA's bounds, or on/off with the last
 *  account's confirmation; null for anything else. */
function changeOf(body: Record<string, unknown>): AccountChange | null {
	const fields = Object.keys(body).filter((field) => field !== 'resetKey');
	if ('weight' in body) {
		const { weight } = body;
		return fields.length === 1 && typeof weight === 'number' && Number.isInteger(weight) && weight >= WEIGHT_MIN && weight <= WEIGHT_MAX ? { weight } : null;
	}
	const { enabled, confirmLast } = body;
	if (typeof enabled !== 'boolean' || (confirmLast !== undefined && typeof confirmLast !== 'boolean') || fields.some((field) => field !== 'enabled' && field !== 'confirmLast')) return null;
	return confirmLast ? { enabled, confirmLast } : { enabled };
}

/** Change one Codex account in CPA, named by the reset key the 額度 tab got for it: its weight
 *  (an integer 1–1000000) or whether CPA uses it (ouob-tw/LoopAgentTeams-work#926). Only a
 *  logged-in device or the Morari pass gets here (hooks.server.ts, pass-rules.ts); the test device
 *  does not (test-device.ts). Answers the result's code, the account as CPA
 *  reads after it, or why not in fixed words. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const resetKey = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).resetKey : undefined;
	const change = typeof resetKey === 'string' && KEY.test(resetKey) ? changeOf(body as Record<string, unknown>) : null;
	if (!change) return json({ error: 'invalid_change' }, { status: 400 });
	return json(await getBoard().changeCodexAccount(resetKey as string, change));
};
