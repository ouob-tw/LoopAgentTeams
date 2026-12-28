import { json } from '@sveltejs/kit';
import type { ModelChoice, SwitchResponse } from '../board/models.ts';
import { readSwitchRecovery, trackModelSwitch, validSwitchRequest, type SwitchPress } from './agy-switch-request.ts';
import { getBoard, type Board } from './board.ts';

export async function readModelSwitch(url: URL, session: string): Promise<Response | undefined> {
	const requestId = url.searchParams.get('requestId');
	if (requestId === null && url.searchParams.get('recovery') !== '1') return;
	if (requestId !== null && !validSwitchRequest(requestId)) return json({ error: 'invalid_switch' }, { status: 400 });
	return json(await readSwitchRecovery(getBoard(), session, requestId ?? undefined), { headers: { 'cache-control': 'no-store' } });
}

export async function postModelSwitch(
	request: Request,
	field: 'session' | 'controllerId',
	start: (board: Board, session: string, choice: ModelChoice, press?: SwitchPress) => Promise<{ status: number; body: SwitchResponse }>
): Promise<Response> {
	const body = await request.json().catch(() => null);
	const session = body?.[field];
	const { model, effort, requestId } = body ?? {};
	if (typeof session !== 'string' || !session ||
		(model !== null && typeof model !== 'string') ||
		(effort !== null && typeof effort !== 'string') ||
		(requestId !== undefined && !validSwitchRequest(requestId))) return json({ error: 'invalid_switch' }, { status: 400 });
	const board = getBoard();
	const choice = { model, effort };
	const result = requestId ? await trackModelSwitch(board, session, requestId, choice, (press) => start(board, session, choice, press))
		: await start(board, session, choice);
	return json(result.body, { status: result.status });
}
