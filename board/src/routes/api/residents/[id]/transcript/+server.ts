import { json } from '@sveltejs/kit';
import type { TranscriptUpdate } from '#lib/board/transcript.ts';
import { getBoard } from '#lib/server/board.ts';
import { readTranscript } from '#lib/server/helper.ts';
import { residentUpdate } from '#lib/server/resident-record.ts';
import { residentConversation } from '#lib/server/resident-route.ts';
import type { RequestHandler } from './$types';

/** One page of a resident agent's conversation: the latest, or the one just before `before`. */
export const GET: RequestHandler = async ({ params, url, request }) => {
	const before = url.searchParams.get('before');
	if (before !== null && !/^\d+$/.test(before)) return json({ error: 'invalid_before' }, { status: 400 });
	const source = await residentConversation(params.id, url);
	if (source instanceof Response) return source;
	const result = await readTranscript(getBoard().config, source.client, source.sessionId, before === null ? null : Number(before), request.signal);
	const update: TranscriptUpdate = result.ok ? { ok: true, page: result.page } : { ok: false, reason: result.reason };
	return json(residentUpdate(update, source));
};
