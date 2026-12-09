import { askReply, askUser } from '#lib/server/ask-user.ts';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

/** 請使用者處理: push one waiting 任務提案, pd request or demo share request to the user's devices,
 *  opening the board at it (#lib/server/ask-user.ts). For the Morari pass, which cannot approve it. */
export const POST: RequestHandler = async ({ request }) => askReply(await askUser(getBoard(), await request.json().catch(() => null)));
