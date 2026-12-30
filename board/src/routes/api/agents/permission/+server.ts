import { json } from '@sveltejs/kit';
import { AGY_SKIP, isAgyMode, isClaudeMode, isCodexMode } from '#lib/board/permissions.ts';
import { getBoard } from '#lib/server/board.ts';
import { agentPermissionStatus, pickClaudePermission, skipAgyApprovals, switchAgyPermission, switchCodexPermission } from '#lib/server/permission-switch.ts';
import type { RequestHandler } from './$types';

const permissionClient = (value: unknown) => value === 'agy' || value === 'claude' || value === 'codex' ? value : undefined;

/** The agent's permission mode now, and the modes a switch offers it. */
export const GET: RequestHandler = async ({ url }) => {
	const sessionId = url.searchParams.get('session');
	const client = url.searchParams.get('client');
	if (!sessionId) return json({ error: 'missing_session' }, { status: 400 });
	if (client !== null && !permissionClient(client)) return json({ error: 'invalid_permission' }, { status: 400 });
	const status = await agentPermissionStatus(getBoard(), sessionId, permissionClient(client));
	if (!status) return json({ error: 'unknown_agent' }, { status: 404 });
	return json(status);
};

/** Switch using the selected client's controls, including when two clients call a mode auto. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const { session, mode, client } = body ?? {};
	if (typeof session !== 'string' || !session || (client !== undefined && !permissionClient(client))) return json({ error: 'invalid_permission' }, { status: 400 });
	const board = getBoard();
	if (client === undefined && (await board.current()).agents.filter((agent) => agent.id === session).length > 1)
		return json({ ok: false, reason: '有多個 Agent 使用這段對話的編號，請重新整理後再選。' }, { status: 409 });
	const result = client === 'agy' && mode === AGY_SKIP ? await skipAgyApprovals(board, session)
		: client === 'agy' && isAgyMode(mode) ? await switchAgyPermission(board, session, mode, request.signal)
		: (client === 'claude' || client === undefined) && isClaudeMode(mode) ? await pickClaudePermission(board, session, mode, 'claude')
		: (client === 'codex' || client === undefined) && isCodexMode(mode) ? await switchCodexPermission(board, session, mode, 'codex')
		: null;
	return result ? json(result.body, { status: result.status }) : json({ error: 'invalid_permission' }, { status: 400 });
};
