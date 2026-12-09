import { json } from '@sveltejs/kit';
import { REQUEST_ID } from '#lib/board/answers.ts';
import { findRequestAnswer } from '#lib/server/answer.ts';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

/** The answer the Morari assistant sent with request ID `id`: whether the board recorded it, what
 *  was recorded, and whether the controller was told. Only an answer sent through the pass has an
 *  ID; anyone else's is never found by it. */
export const GET: RequestHandler = async ({ url }) => {
	const id = url.searchParams.get('id') ?? '';
	if (!REQUEST_ID.test(id)) return json({ error: 'invalid_request_id', reason: '請求編號只能用英數字與 . _ : -，最長 128 字。' }, { status: 400 });
	const found = await findRequestAnswer(getBoard(), id);
	if (!found) return json({ error: 'lookup_failed', reason: '看板讀不出待決紀錄，無法確認這個請求編號的答覆有沒有記下。' }, { status: 502 });
	return json(found);
};
