import { getBoard } from '#lib/server/board.ts';
import { serveDemo } from '#lib/server/demo.ts';
import { DEMO_PREVIEW_BASE, demoPreviewRest } from '#lib/server/security-headers.ts';
import type { RequestHandler } from './$types';

/** A logged-in preview uses the same file service as /demo, without redirecting to the demo host
 *  or injecting a share button. The hook enforces device login and the sandbox policy. */
export const GET: RequestHandler = ({ url }) =>
	serveDemo(getBoard().config.demoSiteDir, demoPreviewRest(url.pathname) ?? '', url.search, DEMO_PREVIEW_BASE);

export const trailingSlash = 'ignore';
