import { json } from '@sveltejs/kit';
import { REQUEST_ID, REQUEST_ID_REFUSAL } from '#lib/board/answers.ts';
import type { LineRequestLookup } from '#lib/board/line-requests.ts';
import { getBoard } from '#lib/server/board.ts';
import { findRequest } from '#lib/server/line-requests.ts';
import { exceptionFields, log } from '#lib/server/log.ts';
import type { RequestHandler } from './$types';

/** What became of the request the LINE agent pass sent with ID `id` (line-requests.ts): whether the
 *  board took it, and the status and body it was answered. `found: false` is proof it never ran:
 *  an ID is written down before anything runs. */
export const GET: RequestHandler = ({ url }) => {
	const id = url.searchParams.get('id') ?? '';
	if (!REQUEST_ID.test(id)) return json(REQUEST_ID_REFUSAL, { status: 400 });
	const { config } = getBoard();
	let lookup: LineRequestLookup;
	try {
		const request = findRequest(config.stateDir, config.now(), id);
		lookup = request
			? { requestId: id, found: true, state: request.state, action: request.action, ownerConsent: request.ownerConsent, time: request.time, endedAt: request.endedAt, status: request.status, body: request.body }
			: { requestId: id, found: false };
	} catch (error) {
		log('ERROR', 'board.pass', 'line_request_unread', exceptionFields(error));
		return json({ error: 'lookup_failed', reason: '看板讀不出請求紀錄，無法確認這個請求編號有沒有執行。' }, { status: 500 });
	}
	return json(lookup);
};
