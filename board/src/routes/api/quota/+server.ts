import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

/** The 額度 tab's reading as the page last got it over the event stream: every account's windows,
 *  and for a Codex account its redeemable reset credits with the keys a redeem names
 *  (`resetKey`, each credit's `key`; ouob-tw/LoopAgentTeams-work#881). The Morari pass may read it
 *  (the stream it comes on stays closed to it); the keys are hashes, no credit ID or CPA index.
 *  Answers 503 until the first reading is in. */
export const GET: RequestHandler = () => {
	const quota = getBoard().quota();
	return quota ? json(quota) : json({ error: 'quota_not_read' }, { status: 503 });
};
