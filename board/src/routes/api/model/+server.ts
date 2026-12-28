import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import { postModelSwitch, readModelSwitch } from '#lib/server/model-switch-route.ts';
import { modelStatus, switchModel } from '#lib/server/switch.ts';
import { findController } from '#lib/server/wake.ts';
import type { RequestHandler } from './$types';

/** What a switch of this controller's model and effort may offer right now. A browser that goes
 *  away ends the helper read. */
export const GET: RequestHandler = async ({ url, request }) => {
	const controllerId = url.searchParams.get('controller') ?? (url.searchParams.has('requestId') ? url.searchParams.get('controllerId') : null);
	if (!controllerId) return json({ error: 'missing_controller' }, { status: 400 });
	const board = getBoard();
	const recovery = await readModelSwitch(url, controllerId);
	if (recovery) return recovery;
	const controller = await findController(board, controllerId);
	if (!controller) return json({ error: 'unknown_controller' }, { status: 404 });
	return json(await modelStatus(board, controller, request.signal));
};

/** Switch a controller's model and effort, or continue its open switch. Every attempt answers
 *  with its sent-log entry. */
export const POST: RequestHandler = ({ request }) =>
	postModelSwitch(request, 'controllerId', (board, controllerId, choice, press) => switchModel(board, { controllerId, ...choice }, press));
