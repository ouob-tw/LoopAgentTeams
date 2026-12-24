import { json } from '@sveltejs/kit';
import { ABILITY_KEY, PERMISSION_ID_MAX } from '#lib/board/resident-permissions.ts';
import { getBoard } from '#lib/server/board.ts';
import { REQUEST_ID, residentAnswer, residentSource } from '#lib/server/resident-route.ts';
import type { RequestHandler } from './$types';

/** What the agent says each person or group may use, asked for anew each time. */
export const GET: RequestHandler = ({ params }) => residentAnswer(() => getBoard().residentPermissions.read(params.id));

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= PERMISSION_ID_MAX;

/** One switch, with the revision the page saw it at. */
export const POST: RequestHandler = async ({ params, request, locals }) => {
	const { requestId, ref, ability, on, revision } = (await request.json().catch(() => null)) ?? {};
	if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId) || !isId(ref) || typeof ability !== 'string' || !ABILITY_KEY.test(ability) || typeof on !== 'boolean' || !isId(revision))
		return json({ message: '內容不完整' }, { status: 400 });
	return residentAnswer(() => getBoard().residentPermissions.set(params.id, { requestId, ref, ability, on, revision }, residentSource(locals)));
};
