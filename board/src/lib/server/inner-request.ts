// The board calling its own routes for a logged-in page after that page's request is over: what the
// voice assistant reads and does (voice-tools.ts). The request goes through `handle` in hooks.server.ts like
// any other, with the page's own login cookie, so the login, test-device and preview checks are made
// again at every call and a login that ended is refused. Only the connection's address is carried
// over, as the connection itself may be gone by then.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestEvent } from '@sveltejs/kit';
import type { ActingVia } from '../board/answers.ts';

const inner = new AsyncLocalStorage<{ peer: string; via: ActingVia }>();

/** The address the calling page's connection had, inside such a call; undefined for a request that
 *  came in over the network, which nothing it sends can change. */
export const innerPeer = (): string | undefined => inner.getStore()?.peer;

/** What such a call is written down as having come through; null for a request over the network. */
export const innerVia = (): ActingVia | null => inner.getStore()?.via ?? null;

export type BoardCaller = (method: string, path: string, options?: { body?: unknown; signal?: AbortSignal }) => Promise<{ status: number; body: unknown }>;

/** Calls the board's routes as the device that sent `event`, for the voice assistant. */
export function boardCaller(event: RequestEvent): BoardCaller {
	const peer = event.platform?.req?.socket.remoteAddress ?? event.getClientAddress();
	return (method, path, { body, signal } = {}) =>
		inner.run({ peer, via: 'voice' }, async () => {
			const response = await event.fetch(path, {
				method,
				signal,
				...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
			});
			return { status: response.status, body: await response.json().catch(() => null) };
		});
}
