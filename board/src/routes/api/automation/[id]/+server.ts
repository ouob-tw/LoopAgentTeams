import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import { savedBody, savedByRequest } from '#lib/server/automation.ts';
import { reviewModels } from '#lib/server/model-config.ts';
import type { RequestHandler } from './$types';

/** Replace a task's settings; it stays paused or not as it was. Errors as for adding one. */
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	const { automation, config } = getBoard();
	const saved = automation.update(params.id, await request.json().catch(() => null), savedByRequest(locals), await reviewModels(config));
	return saved.ok ? json(savedBody(saved)) : json({ errors: saved.errors }, { status: saved.status });
};

/** 刪除任務: 204 once the task and its records are gone; 409 while a run of it is unfinished. */
export const DELETE: RequestHandler = ({ params }) => {
	const removed = getBoard().automation.remove(params.id);
	return removed.ok ? new Response(null, { status: 204 }) : json({ message: removed.message }, { status: removed.status });
};
