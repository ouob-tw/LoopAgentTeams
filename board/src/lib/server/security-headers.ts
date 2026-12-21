// What every answer carries: no other site may show the board in a frame or have a browser guess
// a file's type, and links out of the board do not tell other sites the board's addresses. The
// content policy only adds what the pages never use: frames, plugins and a <base> elsewhere.
export const CONTENT_POLICY = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
/** The demo address's policy: a demo page may show its own pages in a frame (a panel beside its
 *  index), still no other site, the board included. */
export const DEMO_SITE_POLICY = "frame-ancestors 'self'; object-src 'none'; base-uri 'self'";
/** Over HTTPS only: browsers then refuse plain http to this host name for a year. */
export const HSTS = 'max-age=31536000';

/** Every answer under the board's /demo (demo.ts), whoever writes it: the page, a 404, the login
 *  redirect, a framework error. Agent-written HTML runs sandboxed without `allow-same-origin`, as an
 *  origin of its own; scripts and the switch bar run, and links may open windows, which stay sandboxed. */
export const DEMO_POLICY = 'sandbox allow-scripts allow-popups';
export const isDemoPath = (path: string) => path === '/demo' || path.startsWith('/demo/');
export const DEMO_PREVIEW_BASE = '/demo-preview/';
export const DEMO_PREVIEW_ALLOW = 'GET, HEAD';
export const isDemoPreviewRead = (method: string | undefined) => method === 'GET' || method === 'HEAD';

/** The raw path after the preview prefix. Match the decoded prefix as the router does, and leave
 *  the filename encoded so demo.ts can validate each segment. */
export function demoPreviewRest(path: string): string | null {
	const next = path.indexOf('/', 1);
	const prefix = next === -1 ? path : path.slice(0, next);
	try {
		if (decodeURIComponent(prefix) === DEMO_PREVIEW_BASE.slice(0, -1)) return next === -1 ? '' : path.slice(next + 1);
	} catch {
		// A malformed prefix is not the preview route.
	}
	return null;
}

/** Preview responses use the private policy until a board device has been authenticated. */
export type DemoAnswer = 'sandbox' | 'site' | 'preview' | 'preview-private' | null;

/** The security headers for one answer; a content policy the answer already has (an attached
 *  file's sandbox) is kept in front of the board's own. A demo answer is not stored and sends no
 *  referrer, and under the board's /demo gets the demo sandbox in place of its own policy; on the
 *  demo address it may be framed by its own pages. */
export function securityHeaders(https: boolean, ownPolicy: string | null = null, demo: DemoAnswer = null): [string, string][] {
	const canFrame = demo === 'site' || demo === 'preview';
	const policy = demo === 'sandbox' || demo === 'preview' ? DEMO_POLICY : demo === 'preview-private' ? null : ownPolicy;
	const base = canFrame ? DEMO_SITE_POLICY : CONTENT_POLICY;
	return [
		['content-security-policy', policy ? `${policy}; ${base}` : base],
		['x-frame-options', canFrame ? 'SAMEORIGIN' : 'DENY'],
		['x-content-type-options', 'nosniff'],
		['referrer-policy', demo ? 'no-referrer' : 'same-origin'],
		...(demo ? [['cache-control', 'no-store'] as [string, string]] : []),
		...(https ? [['strict-transport-security', HSTS] as [string, string]] : [])
	];
}
