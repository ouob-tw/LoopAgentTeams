import { json } from '@sveltejs/kit';
import { steerAgent } from '#lib/server/agent-control.ts';
import { getBoard } from '#lib/server/board.ts';
import { MAX_TEXT } from '#lib/board/screen.ts';
import type { RequestHandler } from './$types';

/** 插隊: have an agent take its queued messages into its turn now. `expectedText` is the latest one as
 *  the page showed it; Codex, which sends that one alone, is not touched when it is another by now. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const { session, expectedText } = body ?? {};
	if (typeof session !== 'string' || !session) return json({ error: 'invalid_session' }, { status: 400 });
	if (expectedText !== undefined && (typeof expectedText !== 'string' || expectedText.length > MAX_TEXT)) return json({ error: 'invalid_text' }, { status: 400 });
	const board = getBoard();
	const result = await steerAgent(board, session, expectedText);
	board.pollSoon();
	return json(result.body, { status: result.status });
};
