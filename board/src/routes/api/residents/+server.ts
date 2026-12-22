import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import type { RequestHandler } from './$types';

/** The resident agents; one with no data, or data older than the check interval, is checked first. */
export const GET: RequestHandler = async () => json(await getBoard().residents.read());
