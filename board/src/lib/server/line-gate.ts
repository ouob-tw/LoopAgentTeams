// A request that carries the LINE agent pass (ADR 0018), answered in hooks.server.ts in place of the
// login check, as the Morari pass is (pass-gate.ts): a wrong pass counts against the login limit,
// a right one acts as no device and gets no cookie. It may do only what its own list opens
// (line-pass-rules.ts), and what changes something needs a request ID that the board runs once
// (line-requests.ts) and, for what only the owner may decide, the owner's consent mark.
import { json, type RequestEvent } from '@sveltejs/kit';
import { REQUEST_ID, REQUEST_ID_REFUSAL } from '../board/answers.ts';
import { getBoard } from './board.ts';
import { lineCode } from './line-codes.ts';
import { LINE_PASS_REFUSALS, LINE_TEXT_MAX_BYTES, lineLimit, lineRule, lineTextTooLong, needsConsent } from './line-pass-rules.ts';
import { endRequest, requestHash, takeRequest, type LineRequest } from './line-requests.ts';
import { exceptionFields, log } from './log.ts';
import { LINE_PASS, notePassUse, type PassResult } from './morari-pass.ts';
import { admitPass, withoutCookies } from './pass-gate.ts';
import { passAction, passActionName } from './pass-rules.ts';

const EVENT = 'line_agent_pass';
/** Set on an answer given from the record of an earlier request with the same ID. */
export const REPLAYED_HEADER = 'x-lat-replayed';

const refusal = (status: number, error: string, reason: string) => json({ error, reason }, { status });
/** The routes whose refusals get a `code` (line-codes.ts); an answer's `status` is its own. */
const CODED = new Set(['POST /api/messages', 'POST /api/agents/send', 'POST /api/wake', 'POST /api/launches']);

/** The answer to an ID that was taken before: what it was answered then, or why there is none. */
function again(request: LineRequest, hash: string): Response {
	if (request.hash !== hash) return refusal(409, 'request_id_reused', '這個請求編號已用在另一個請求，沒有執行。');
	if (request.state === 'running') return refusal(409, 'request_running', '這個請求編號的請求還在執行，沒有再執行一次。');
	if (request.state === 'unknown') return refusal(409, 'request_unknown', '這個請求編號的請求結果不明：看板在它執行時停止了，沒有再執行一次。');
	if (request.state === 'expired') return refusal(409, 'request_expired', '這個請求編號在 30 天前用過，沒有再執行一次。');
	return json(request.body, { status: request.status!, headers: { [REPLAYED_HEADER]: '1' } });
}

/** Run an `act` request once under its ID; `resolve` gets whether it carried the owner's consent. */
async function once(event: RequestEvent, action: string, resolve: (ownerConsent: boolean) => Promise<Response>): Promise<Response> {
	const { config } = getBoard();
	const body: unknown = await event.request.clone().json().catch(() => null);
	if (!body || typeof body !== 'object' || Array.isArray(body)) return refusal(400, 'invalid_request', '請求內容不是 JSON 物件。');
	const { requestId, ownerConsent: mark = false } = body as Record<string, unknown>;
	// Without a usable ID nothing can be written down: only then is a refusal not the ID's answer.
	if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return json(REQUEST_ID_REFUSAL, { status: 400 });
	const ownerConsent = mark === true;

	const hash = requestHash(action, body);
	let taken: ReturnType<typeof takeRequest>;
	try {
		taken = takeRequest(config.stateDir, config.now(), { id: requestId, action, hash, ownerConsent, request: body });
	} catch (error) {
		log('ERROR', 'board.pass', 'line_request_unsaved', exceptionFields(error));
		return refusal(500, 'request_log_failed', '看板讀寫不了請求紀錄，沒有執行。');
	}
	if (!taken.fresh) return again(taken.request, hash);

	// From here the ID is used up: whatever the answer, it is the answer of this ID.
	let response: Response;
	let kept: unknown = null;
	try {
		const limit = lineLimit(action, body as Record<string, unknown>);
		response = typeof mark !== 'boolean'
			? refusal(400, 'invalid_owner_consent', 'ownerConsent 只能是 true 或 false。')
			: lineTextTooLong(body as Record<string, unknown>)
			? refusal(413, 'text_too_long', `文字太長，沒有送出：上限是 ${LINE_TEXT_MAX_BYTES} 位元組（UTF-8）。`)
			: limit
			? refusal(403, 'line_pass_limit', limit)
			: needsConsent(action, body as Record<string, unknown>) && !ownerConsent
				? refusal(403, 'consent_required', LINE_PASS_REFUSALS.consent)
				: withoutCookies(await resolve(ownerConsent));
		kept = response.headers.get('content-type')?.includes('application/json') ? await response.clone().json().catch(() => null) : null;
		const code = CODED.has(action) ? lineCode(kept, response.status) : null;
		if (code && !('code' in (kept as object))) {
			kept = { ...(kept as object), code };
			response = json(kept, { status: response.status });
		}
	} catch (error) {
		// Whether anything ran is not known; the ID still must not run again.
		response = refusal(500, 'request_failed', '請求執行時出錯，結果不明。');
		kept = await response.clone().json();
		log('ERROR', 'board.pass', 'line_request_threw', exceptionFields(error));
	}
	try {
		endRequest(config.stateDir, config.now(), requestId, response.status, kept);
	} catch (error) {
		log('ERROR', 'board.pass', 'line_request_end_unsaved', exceptionFields(error));
	}
	return response;
}

export async function linePassRequest(event: RequestEvent, pass: string, resolve: (event: RequestEvent, ownerConsent: boolean) => Promise<Response>): Promise<Response> {
	const { config } = getBoard();
	const passId = admitPass(event, pass, LINE_PASS, EVENT);
	if (typeof passId !== 'string') return passId;

	event.locals.device = null;
	event.locals.viaPass = true;
	event.locals.via = 'line';
	const action = passAction(event.request.method, event.route.id);
	const rule = lineRule(action);
	let response: Response;
	let result: PassResult;
	if (rule === 'no' || action === null) {
		response = refusal(403, 'pass_refused', LINE_PASS_REFUSALS.refused);
		result = 'refused';
	} else {
		response = rule === 'read' ? withoutCookies(await resolve(event, false)) : await once(event, action, (ownerConsent) => resolve(event, ownerConsent));
		result = response.status < 400 ? 'ok' : 'failed';
	}
	const use = { at: new Date(config.now()).toISOString(), action: passActionName(action), result, status: response.status };
	log('INFO', 'board.pass', 'line_pass_used', { route: action ?? `${event.request.method} ?`, action: use.action, result, status: use.status });
	try {
		notePassUse(config.stateDir, passId, use, LINE_PASS);
	} catch (error) {
		log('ERROR', 'board.pass', 'pass_use_unsaved', exceptionFields(error));
	}
	return response;
}
