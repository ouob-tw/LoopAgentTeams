import { json } from '@sveltejs/kit';
import { createClientErrorLimit, logClientError, MAX_CLIENT_ERROR_CHARS } from '#lib/server/client-errors.ts';
import type { RequestHandler } from './$types';

const limit = createClientErrorLimit();

/** An error a page hit in the browser. Only a logged-in device, or the Morari pass, gets here (see
 *  hooks.server.ts); the pass is counted and logged as itself, having no device. */
export const POST: RequestHandler = async ({ request, locals, url }) => {
	const device = locals.viaPass ? null : locals.device!;
	const by = device ? { device_id: device.id } : ({ via: 'morari' } as const);
	const key = device?.id ?? 'via:morari';
	if (Number(request.headers.get('content-length')) > MAX_CLIENT_ERROR_CHARS) return json({ error: 'too_large' }, { status: 413 });
	const text = await request.text();
	if (text.length > MAX_CLIENT_ERROR_CHARS) return json({ error: 'too_large' }, { status: 413 });
	let report: unknown = null;
	try {
		report = JSON.parse(text);
	} catch {
		// Answered below.
	}
	if (!report || typeof report !== 'object' || Array.isArray(report)) return json({ error: 'invalid_client_error' }, { status: 400 });
	if (!limit.admit(key)) return json({ error: 'rate_limited' }, { status: 429 });
	await logClientError(by, report as Record<string, unknown>, url.host, request.headers.get('user-agent'), locals.redact);
	return new Response(null, { status: 204 });
};
