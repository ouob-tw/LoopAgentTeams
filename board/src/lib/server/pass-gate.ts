// A request that carries the Morari pass (morari-pass.ts), answered in hooks.server.ts in place of
// the login check. The pass counts against the login limit like a password; one that is right acts
// as no device and gets no cookie, and may do what the pass rules allow (pass-rules.ts).
import { json, type RequestEvent } from '@sveltejs/kit';
import { asAuthEvent, logAuthFailure } from './auth-log.ts';
import { getBoard } from './board.ts';
import { locked, loginLimit } from './login-steps.ts';
import { exceptionFields, log } from './log.ts';
import { checkPass, notePassUse, type PassResult } from './morari-pass.ts';
import { PASS_REFUSALS, passAction, passRefusal } from './pass-rules.ts';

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
	const checked = asAuthEvent(EVENT, event, (): Response | string => {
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
		const late = limit.succeeded(source);
		return late ? locked(late) : id;
	});
	if (typeof checked !== 'string') {
		logAuthFailure(EVENT, event, checked.status === 429 ? 'locked' : checked.status === 401 ? 'pass_invalid' : 'pass_unreadable');
		return checked;
	}

	event.locals.device = null;
	event.locals.pass = true;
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
	const use = { at: new Date(config.now()).toISOString(), action: action ?? `${event.request.method} ?`, result, status: response.status };
	log('INFO', 'board.pass', 'pass_used', { action: use.action, result, status: use.status });
	try {
		notePassUse(config.stateDir, checked, use);
	} catch (error) {
		log('ERROR', 'board.pass', 'pass_use_unsaved', exceptionFields(error));
	}
	return response;
}
