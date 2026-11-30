import { json } from '@sveltejs/kit';
import { serverTimes } from '#lib/server/typing-limits.ts';
import type { RequestHandler } from './$types';

/** The server's clock, for 直打 to say until when its inputs may be started: it does nothing else. */
export const GET: RequestHandler = () => json(serverTimes(performance.now()), { headers: { 'cache-control': 'no-store' } });
