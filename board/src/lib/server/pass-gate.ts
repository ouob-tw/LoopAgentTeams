// A request that carries the Morari pass (morari-pass.ts), answered in hooks.server.ts in place of
// the login check. A wrong pass counts against the login limit like a wrong password; a right one
// neither counts nor clears the count, acts as no device, gets no cookie, and may do what the pass
// rules allow (pass-rules.ts).
import { json, type RequestEvent } from '@sveltejs/kit';
import { asAuthEvent, logAuthFailure } from './auth-log.ts';
import { getBoard } from './board.ts';
import { locked, loginLimit } from './login-steps.ts';
import { exceptionFields, log } from './log.ts';
import { checkPass, notePassUse, type PassResult } from './morari-pass.ts';
import { PASS_REFUSALS, passAction, passActionName, passRefusal } from './pass-rules.ts';

const EVENT = 'morari_pass';

/** The answer to a pass that is wrong, disabled or replaced: only that, whichever it was. */
const invalid = () => json({ error: 'pass_invalid', reason: PASS_REFUSALS.invalid }, { status: 401 });

/** A response that sets no cookie, whatever the route wrote. */
function withoutCookies(response: Response): Response {
	if (!response.headers.has('set-cookie')) return response;
	try {
		response.headers.delete('set-cookie');
		return response;
	} catch {
		const copy = new Response(response.body, response);
		copy.headers.delete('set-cookie');
		return copy;
	}
}

export async function passRequest(event: RequestEvent, pass: string, resolve: (event: RequestEvent) => Promise<Response>): Promise<Response> {
	const { config } = getBoard();
	const limit = loginLimit(config);
	const source = event.locals.clientAddress;
	/** The active pass's id, or the answer that ends the request here. */
	const passId = asAuthEvent(EVENT, event, (): Response | string => {
		const wait = limit.admit(source);
		if (wait) return locked(wait);
		let id: string | null;
		try {
			id = checkPass(config.stateDir, pass);
		} catch (error) {
			limit.refund(source);
			log('ERROR', 'board.pass', 'pass_unreadable', exceptionFields(error));
			return json({ error: 'pass_unreadable', reason: '看板讀不出通行證設定。' }, { status: 500 });
		}
		if (!id) {
			const lockedFor = limit.failed(source);
			return lockedFor ? locked(lockedFor) : invalid();
		}
		// Not `succeeded`: that would clear the wrong passwords this source sent before.
		limit.refund(source);
		return id;
	});
	if (typeof passId !== 'string') {
		logAuthFailure(EVENT, event, passId.status === 429 ? 'locked' : passId.status === 401 ? 'pass_invalid' : 'pass_unreadable');
		return passId;
	}

	event.locals.device = null;
	event.locals.viaPass = true;
	const action = passAction(event.request.method, event.route.id);
	const refusal = passRefusal(action);
	let response: Response;
	let result: PassResult;
	if (refusal) {
		response = json({ error: 'pass_refused', reason: PASS_REFUSALS[refusal] }, { status: 403 });
		result = 'refused';
	} else {
		response = withoutCookies(await resolve(event));
		result = response.status < 400 ? 'ok' : 'failed';
	}
	const use = { at: new Date(config.now()).toISOString(), action: passActionName(action), result, status: response.status };
	log('INFO', 'board.pass', 'pass_used', { route: action ?? `${event.request.method} ?`, action: use.action, result, status: use.status });
	try {
		notePassUse(config.stateDir, passId, use);
	} catch (error) {
		log('ERROR', 'board.pass', 'pass_use_unsaved', exceptionFields(error));
	}
	return response;
}
