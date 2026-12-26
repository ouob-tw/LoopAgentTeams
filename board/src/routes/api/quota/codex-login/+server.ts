import { json } from '@sveltejs/kit';
import type { CodexLoginAnswer, CodexLoginRequest } from '#lib/board/codex-login.ts';
import { TEST_DEVICE_DENIED } from '#lib/board/test-device.ts';
import { getBoard } from '#lib/server/board.ts';
import type { RequestEvent, RequestHandler } from './$types';

const KEY = /^[0-9a-f]{16}$/;
const MAX_TEXT = 8192;

function requestOf(body: unknown): CodexLoginRequest | null {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
	const { action, resetKey, id, text, ...rest } = body as Record<string, unknown>;
	if (Object.keys(rest).length) return null;
	if (action === 'start') return id === undefined && text === undefined && (resetKey === null || (typeof resetKey === 'string' && KEY.test(resetKey))) ? { action, resetKey } : null;
	if (resetKey !== undefined || typeof id !== 'string') return null;
	if (action === 'cancel') return text === undefined ? { action, id } : null;
	return action === 'submit' && typeof text === 'string' && text.length <= MAX_TEXT ? { action, id, text } : null;
}

/** Whether another site's page sent it: by the browser's own word, or without that by its Origin. */
function crossSite({ request, url, locals }: RequestEvent): boolean {
	const site = request.headers.get('sec-fetch-site');
	if (site) return site !== 'same-origin';
	const origin = request.headers.get('origin');
	return origin !== null && origin !== `${locals.https ? 'https' : 'http'}://${url.host}`;
}
const refuseCrossSite = () => json({ error: 'cross_site' }, { status: 403 });

const answer = (value: CodexLoginAnswer) => json(value, { headers: { 'cache-control': 'no-store' } });

/** The Codex login under way, with OpenAI's login address while it waits: for a logged-in device only,
 *  as the POST is. */
export const GET: RequestHandler = (event) => {
	if (crossSite(event)) return refuseCrossSite();
	if (event.locals.device?.test) return json({ error: 'test_device', reason: TEST_DEVICE_DENIED }, { status: 403 });
	return answer({ login: getBoard().codexLogin.current() });
};

/** Start a Codex login, hand in the address it ended on, or give it up
 *  (ouob-tw/LoopAgentTeams-work#1109). Only a logged-in device gets here: not a pass (pass-rules.ts,
 *  line-pass-rules.ts), the test device (test-device.ts) or the preview board (preview-rules.ts).
 *  Same-origin JSON only. Answers the login as it is now, and why the request was held back. */
export const POST: RequestHandler = async (event) => {
	const { request } = event;
	if (!request.headers.get('content-type')?.startsWith('application/json')) return json({ error: 'json_only' }, { status: 415 });
	if (crossSite(event)) return refuseCrossSite();
	const asked = requestOf(await request.json().catch(() => null));
	if (!asked) return json({ error: 'invalid_login' }, { status: 400 });
	const { codexLogin } = getBoard();
	if (asked.action === 'start') return answer(await codexLogin.start(asked.resetKey));
	return answer(await (asked.action === 'submit' ? codexLogin.submit(asked.id, asked.text) : codexLogin.cancel(asked.id)));
};
