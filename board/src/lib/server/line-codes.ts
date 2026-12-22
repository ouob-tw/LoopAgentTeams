// A stable word for each refusal the LINE agent pass gets from a message, a wake or a launch
// (ADR 0018): the routes answer a device with a sentence (`reason`), which the LINE side cannot go
// by. The gate adds `code` to those answers alone; a device and the Morari pass get what they got.
import { AGENT_NO_HOOKS_WAKE_REASON, AGENT_RUNNING_WAKE_REASON } from '../board/agent-actions.ts';
import { EVENT_WAIT_REASON } from '../board/event-tasks.ts';
import { FOLDER_MISSING_REASON, FOLDER_UNTRUSTED_REASON, NOT_GIT_REASON } from '../board/launch.ts';
import { CLOSED_REASON, ENDED_REASON, UNKNOWN_CONTROLLER_REASON } from '../board/messages.ts';
import { RESUME_BUSY_REASON, RESUME_UNCONFIRMED_REASON, WAKE_UNKNOWN_REASON } from '../board/wake.ts';
import { AGENT_GONE_REASON } from './agent-control.ts';
import { AGY_OUTSIDE_HOME_REASON } from './trust-gate.ts';

/** The reasons with a code of their own, by the sentence the route gives. */
const CODES = new Map<string, string>([
	[ENDED_REASON, 'controller_ended'],
	[CLOSED_REASON, 'controller_closed'],
	[UNKNOWN_CONTROLLER_REASON, 'controller_unknown'],
	[EVENT_WAIT_REASON, 'event_wait'],
	[AGENT_GONE_REASON, 'agent_gone'],
	[AGENT_RUNNING_WAKE_REASON, 'controller_running'],
	[AGENT_NO_HOOKS_WAKE_REASON, 'controller_running'],
	[RESUME_BUSY_REASON, 'wake_busy'],
	[RESUME_UNCONFIRMED_REASON, 'wake_busy'],
	[WAKE_UNKNOWN_REASON, 'state_unknown'],
	[FOLDER_MISSING_REASON, 'folder_missing'],
	[FOLDER_UNTRUSTED_REASON, 'folder_untrusted'],
	[AGY_OUTSIDE_HOME_REASON, 'folder_untrusted'],
	[NOT_GIT_REASON, 'not_git']
]);

/** The code of an answer's body, or null for one that refuses nothing. A body with an `error` word
 *  has that word; one with `ok: false` the code of its reason, else by its status: `refused` below
 *  500 (the routes answer 409 when they did not try, whether or not they logged the refusal) and
 *  `failed` from 500 (tried, and it did not work). */
export function lineCode(body: unknown, status: number): string | null {
	if (!body || typeof body !== 'object') return null;
	const { ok, error, reason } = body as Record<string, unknown>;
	if (typeof error === 'string') return error;
	if (ok !== false) return null;
	return (typeof reason === 'string' && CODES.get(reason)) || (status >= 500 ? 'failed' : 'refused');
}

/** The routes whose refusals get a `code`; an answer's `status` is its own. */
const CODED = new Set(['POST /api/messages', 'POST /api/agents/send', 'POST /api/wake', 'POST /api/launches']);

/** The response with its `code`, for an answer of one of the four routes that refuses: every
 *  answer the gate gives the admitted pass on them goes out through here, whoever made it. */
export async function coded(action: string, response: Response): Promise<Response> {
	if (!CODED.has(action) || !response.headers.get('content-type')?.includes('application/json')) return response;
	const body: unknown = await response.clone().json().catch(() => null);
	const code = lineCode(body, response.status);
	if (!code || (body as Record<string, unknown>).code !== undefined) return response;
	const headers = new Headers(response.headers);
	headers.delete('content-length');
	return new Response(JSON.stringify({ ...(body as object), code }), { status: response.status, headers });
}

/** Every code `lineCode` gives for an `ok: false` body, for the usage doc's list. */
export const LINE_CODES = [...new Set(CODES.values()), 'refused', 'failed'];
