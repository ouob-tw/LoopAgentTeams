import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import { boardCaller } from '#lib/server/inner-request.ts';
import { modelFor } from '#lib/server/model-config.ts';
import type { RequestHandler } from './$types';

/** A connection offer is a few kilobytes. */
const MAX_OFFER = 100_000;
const KEY = /^[\w-]{32,100}$/;

const STATUS = { logged_out: 401, taken: 409, voice_failed: 502 };

/** 開始說話: open a call for this page with its connection offer (SDP), ending any other call.
 *  With `resume`, the key of its call that broke off, the conversation goes on. */
export const POST: RequestHandler = async (event) => {
	const body = await event.request.json().catch(() => null);
	const offer = body?.offer;
	if (typeof offer !== 'string' || !offer.startsWith('v=0') || offer.length > MAX_OFFER) return json({ error: 'invalid_offer', reason: '瀏覽器沒有給出通話資料' }, { status: 400 });
	// Made by the page, so that it can end a call it has no answer about yet; nobody else is told it.
	if (typeof body.key !== 'string' || !KEY.test(body.key)) return json({ error: 'invalid_key' }, { status: 400 });
	const board = getBoard();
	const model = await modelFor(board.config, 'voice-call');
	if (!model.ok) return json({ error: 'no_model', reason: model.reason }, { status: 502 });
	const started = await board.voiceCalls.start({
		offer,
		model: model.model,
		key: body.key,
		resume: typeof body.resume === 'string' ? body.resume : null,
		deviceId: event.locals.device!.id,
		board: boardCaller(event),
		snapshot: await board.current()
	});
	return started.ok ? json(started.value, { headers: { 'cache-control': 'no-store' } }) : json({ error: started.error, reason: started.reason }, { status: STATUS[started.error] });
};

/** 結束, by the page that has the call; with `reason`, its connection broke off. */
export const DELETE: RequestHandler = async ({ request, locals }) => {
	const body = await request.json().catch(() => null);
	if (typeof body?.key !== 'string' || !KEY.test(body.key)) return json({ error: 'invalid_key' }, { status: 400 });
	const reason = typeof body.reason === 'string' ? body.reason.slice(0, 100) : null;
	return getBoard().voiceCalls.end(body.key, locals.device!.id, reason) ? json({ ok: true }) : json({ error: 'not_yours' }, { status: 409 });
};
