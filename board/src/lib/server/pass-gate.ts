// A request that carries the Morari pass (morari-pass.ts), answered in hooks.server.ts in place of
// the login check. A wrong pass counts against the login limit like a wrong password; a right one
// neither counts nor clears the count, acts as no device, gets no cookie, and may do what the pass
// rules allow (pass-rules.ts).
import { json, type RequestEvent } from '@sveltejs/kit';
import { asAuthEvent, logAuthFailure } from './auth-log.ts';
import { getBoard } from './board.ts';
import { locked, loginLimit } from './login-steps.ts';
import { exceptionFields, log } from './log.ts';
import type { AuthEvent } from './auth-log.ts';
import { checkPass, MORARI_PASS, notePassUse, type PassKind, type PassResult } from './morari-pass.ts';
import { PASS_REFUSALS, passAction, passActionName, passRefusal } from './pass-rules.ts';

const EVENT = 'morari_pass';

/** The answer to a pass that is wrong, disabled or replaced: only that, whichever it was. */
const invalid = () => json({ error: 'pass_invalid', reason: PASS_REFUSALS.invalid }, { status: 401 });

/** A response that sets no cookie, whatever the route wrote. */
export function withoutCookies(response: Response): Response {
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

/** The id of the active pass of `kind` this request carries, or the answer that ends it here: the
 *  source is locked out, the pass is wrong, disabled or replaced, or the board cannot tell. Each
 *  of those answers is fixed, whatever was asked for. */
export function admitPass(event: RequestEvent, pass: string, kind: PassKind, name: AuthEvent): Response | string {
	const { config } = getBoard();
	const limit = loginLimit(config);
	const source = event.locals.clientAddress;
	const passId = asAuthEvent(name, event, (): Response | string => {
		const wait = limit.admit(source);
		if (wait) return locked(wait);
		let id: string | null;
		try {
			id = checkPass(config.stateDir, pass, kind);
		} catch (error) {
			limit.refund(source);
			log('ERROR', 'board.pass', 'pass_unreadable', { ...exceptionFields(error), pass: name });
			return json({ error: 'pass_unreadable', reason: PASS_REFUSALS.unreadable }, { status: 500 });
		}
		if (!id) {
			const lockedFor = limit.failed(source);
			return lockedFor ? locked(lockedFor) : invalid();
		}
		// Not `succeeded`: that would clear the wrong passwords this source sent before.
		limit.refund(source);
		return id;
	});
	if (typeof passId !== 'string') logAuthFailure(name, event, passId.status === 429 ? 'locked' : passId.status === 401 ? 'pass_invalid' : 'pass_unreadable');
	return passId;
}

export async function passRequest(event: RequestEvent, pass: string, resolve: (event: RequestEvent) => Promise<Response>): Promise<Response> {
	const { config } = getBoard();
	const passId = admitPass(event, pass, MORARI_PASS, EVENT);
	if (typeof passId !== 'string') return passId;

	event.locals.device = null;
	event.locals.viaPass = true;
	event.locals.via = 'morari';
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
