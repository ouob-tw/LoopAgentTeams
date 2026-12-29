import { json } from '@sveltejs/kit';
import type { VoicePageNews } from '#lib/board/voice-call.ts';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

const MAX_LINKS = 50;
/** One sentence's transcript. */
const MAX_TEXT = 10_000;
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;

/** Word from the page that has the call: that it is there, connected or muted, and the IDs that tie
 *  a hand-off to a sentence. 409 when it no longer has the call. */
export const POST: RequestHandler = async ({ request, locals }) => {
	const body = await request.json().catch(() => null);
	if (!id(body?.callId) || !id(body?.key)) return json({ error: 'invalid' }, { status: 400 });
	const links = (Array.isArray(body.links) ? body.links.slice(0, MAX_LINKS) : []).flatMap((link: Record<string, unknown> | null): NonNullable<VoicePageNews['links']> => {
		if (!id(link?.turn)) return [];
		if (link.page === null) return [{ turn: link.turn, page: null }];
		const page = link.page as { id?: unknown } | undefined;
		if (page) return page.id === null || id(page.id) ? [{ turn: link.turn, page: { id: page.id } }] : [];
		if (id(link.item)) return [{ item: link.item, turn: link.turn }];
		return typeof link.text === 'string' && link.text.length <= MAX_TEXT ? [{ turn: link.turn, text: link.text }] : [];
	});
	const news: VoicePageNews = {
		callId: body.callId,
		key: body.key,
		connected: body.connected === true,
		muted: typeof body.muted === 'boolean' ? body.muted : undefined,
		links
	};
	return getBoard().voiceCalls.news(news, locals.device!.id) ? json({ ok: true }) : json({ error: 'not_yours' }, { status: 409 });
};
