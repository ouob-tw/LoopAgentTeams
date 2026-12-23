import { getBoard } from '#lib/server/board.ts';
import { residentAnswer } from '#lib/server/resident-route.ts';
import type { RequestHandler } from './$types';

/** The agent's conversations as it lists them now, with what its program said outside them. */
export const GET: RequestHandler = ({ params }) => residentAnswer(() => getBoard().residentConversations.read(params.id));
