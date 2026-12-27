import { json } from '@sveltejs/kit';
import { ACTING_VIA_TEXT } from '../board/answers.ts';
import type { ResidentAction } from '../board/residents.ts';
import { getBoard } from './board.ts';
import type { ResidentSource } from './resident-conversations.ts';
import { ResidentError } from './residents.ts';

/** The form of the ID a page gives a request, so that the same one again is known. */
export const REQUEST_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** One action on a resident agent, for its three routes. The record names where it came from. */
export async function residentAction(id: string, action: ResidentAction, locals: App.Locals): Promise<Response> {
	return residentAnswer(() => getBoard().residents.act(id, action, residentSource(locals)));
}

export const residentSource = (locals: App.Locals): string => (locals.viaPass ? 'Morari 助理' : locals.device ? `${locals.via === 'voice' ? `${ACTING_VIA_TEXT.voice}，` : ''}${locals.device.label}（${locals.device.id}）` : '未知裝置');

/** What it gives as JSON, or why the agent could not be acted on. */
export async function residentAnswer(answer: () => Promise<unknown>): Promise<Response> {
	try {
		return json(await answer());
	} catch (error) {
		if (!(error instanceof ResidentError)) throw error;
		return json({ message: error.message }, { status: error.status });
	}
}

/** The conversation a request names, by the agent in its path and `session`: only one the agent
 *  lists. Otherwise the refusal. */
export async function residentConversation(id: string, url: URL): Promise<ResidentSource | Response> {
	const session = url.searchParams.get('session');
	if (!session) return json({ error: 'missing_session' }, { status: 400 });
	return (await getBoard().residentConversations.source(id, session)) ?? json({ error: 'unknown_conversation' }, { status: 404 });
}
