import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

/** Each controller's newest reports of every kind (DONE, DECIDE, NO REPLY, HELP) with time, tag and
 *  summary, newest first; with `controller`, only that controller's. The board's pages do not use it:
 *  the Morari pass reads it (#882), as the inbox lists only DONE and HELP reports. */
export const GET: RequestHandler = async ({ url }) => json({ reports: await getBoard().reports(url.searchParams.get('controller') || null) });
