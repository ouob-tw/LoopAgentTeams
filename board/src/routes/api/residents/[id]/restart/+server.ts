import { residentAction } from '#lib/server/resident-route.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = ({ params, locals }) => residentAction(params.id, 'restart', locals);
