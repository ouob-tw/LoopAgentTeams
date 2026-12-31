import { error, json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import { readPreauth, writePreauth } from '#lib/server/helper.ts';
import { LOCK_CHANGES } from '#lib/board/preauth.ts';
import { everyController } from '#lib/board/types.ts';
import type { RequestHandler } from './$types';

// A refusal the page can act on keeps its own status; anything else means the write may not have
// gone as asked, or went through and could not be read back (`unread`).
const STATUS: Record<string, number> = { conflict: 409, invalid: 422 };

/** The workspace of a controller the board lists, whose project file is that controller's to edit. */
async function workspaceOf(controllerId: unknown): Promise<string> {
	const board = getBoard();
	const controller = everyController(await board.current()).find((candidate) => candidate.id === controllerId);
	if (!controller) error(404, '找不到這個主控');
	return controller.workspace;
}

/** The pre-authorization files with the hash a save must name; a `controller` adds its project's. */
export const GET: RequestHandler = async ({ url }) => {
	const controller = url.searchParams.get('controller');
	const read = await readPreauth(getBoard().config, controller ? await workspaceOf(controller) : null);
	if (!read.ok) error(500, `讀不到預先授權設定：${read.reason}`);
	return json(read.settings);
};

/** Write the changed keys of one layer; refused when its file is not the one this page read. An
 *  operation on a site lock, sent alone, needs no hash of that file: it names the lock it saw. */
export const PUT: RequestHandler = async ({ request }) => {
	const body: { layer?: unknown; controller?: unknown; sha256?: unknown; changes?: unknown } | null = await request.json().catch(() => null);
	const layer = body?.layer;
	const sha256 = typeof body?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(body.sha256) ? body.sha256 : null;
	const names = typeof body?.changes === 'object' && body.changes !== null ? Object.keys(body.changes) : [];
	const onLock = names.length === 1 && LOCK_CHANGES.some((name) => name === names[0]);
	if (
		(layer !== 'global' && layer !== 'project') ||
		!body ||
		(!sha256 && !onLock) ||
		typeof body.changes !== 'object' ||
		body.changes === null
	) {
		error(400, '預先授權的改動格式不對');
	}
	const workspace = layer === 'project' || body.controller ? await workspaceOf(body.controller) : null;
	const written = await writePreauth(getBoard().config, { layer, workspace, sha256, changes: body.changes });
	if (written.status === 'ok' && written.settings) return json(written.settings);
	const { status, problems, current, toUndo, siteLocks } = written;
	const reason = written.reason ?? '輔助工具的輸出缺少預先授權設定';
	return json({ status, reason, problems, current, toUndo, ...(siteLocks ? { site_locks: siteLocks } : {}) }, { status: STATUS[status] ?? 500 });
};
