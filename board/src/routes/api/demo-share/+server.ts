import { error, json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';
import { viewedStateDir } from '#lib/server/config.ts';
import { demoFolderId, isDemoName } from '#lib/server/demo.ts';
import { setDemoShared, sharedDemoList } from '#lib/server/demo-share.ts';
import { removeRequest, requestState } from '#lib/server/demo-share-requests.ts';
import { log } from '#lib/server/log.ts';
import type { RequestHandler } from './$types';

const answer = () => {
	const { config } = getBoard();
	return json({ demos: sharedDemoList(viewedStateDir(config), config.demoSiteDir, {
		board: config.passkeySite?.origin,
		demo: config.demoSite?.origin
	}) });
};

/** Which published demos open without login, the same on every logged-in device. */
export const GET: RequestHandler = answer;

/** Why the Morari pass may not share a demo directly: an agent's request for it waits for the user's
 *  passkey, or whether one does cannot be read. The demo stays as it was. */
const PASS_HELD = {
	waiting: { error: 'share_request_waiting', reason: '這個示意頁有 Agent 送來的分享請求在等使用者本人用 passkey 核准，不能直接公開。' },
	unknown: { error: 'share_request_unknown', reason: '看板無法確認這個示意頁有沒有等待中的分享請求，沒有公開。' }
} as const;

/** Share one demo or stop sharing it (demo-share.ts); the next request to it follows. Sharing one
 *  also settles an agent's request to share it (demo-share-requests.ts), so the Morari pass may share
 *  only a demo sure to have none waiting: approving one takes the user's passkey (ADR 0017). */
export const PUT: RequestHandler = async ({ request, locals }) => {
	const body: { name?: unknown; shared?: unknown } | null = await request.json().catch(() => null);
	if (!isDemoName(body?.name) || typeof body.shared !== 'boolean') error(400, '示意頁分享的改動格式不對');
	const { config } = getBoard();
	const folder = demoFolderId(config.demoSiteDir, body.name);
	if (folder === null) error(404, '沒有這個示意頁');
	if (locals.viaPass && body.shared) {
		const state = requestState(config, body.name);
		if (state !== 'none') {
			log('INFO', 'board.demo', 'demo_share_held', { name: body.name, request: state });
			return json(PASS_HELD[state], { status: 409 });
		}
	}
	try {
		setDemoShared(config.stateDir, config.demoSiteDir, body.name, body.shared, folder);
	} catch (cause) {
		error(500, `示意頁分享設定存不進去：${(cause as Error).message}`);
	}
	try {
		if (body.shared && removeRequest(config.demoRequestsDir, body.name)) void getBoard().refresh();
	} catch {
		// Left as it is: a request for a shared demo is not listed (demo-share-requests.ts).
	}
	log('INFO', 'board.demo', 'demo_share_changed', { name: body.name, shared: body.shared });
	return answer();
};
