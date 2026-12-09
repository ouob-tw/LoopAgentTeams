// Who the request being handled acts for, for whatever it writes down on the way: the logged-in
// device it comes from (the sent log names a test device's actions), or the Morari pass (the sent
// log marks what the assistant did for the user). Set once per request in hooks.server.ts.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ActingVia } from '../board/answers.ts';
import type { Device } from './devices.ts';

interface Acting {
	device: Device | null;
	via: ActingVia | null;
}

const context = new AsyncLocalStorage<Acting>();

export const actingAs = <T>(device: Device | null, run: () => T, via: ActingVia | null = null): T => context.run({ device, via }, run);

/** Run `run` for no request: the board's own work that a request only set going, such as a read of
 *  the board, writes nothing in that request's name. */
export const outsideRequest = <T>(run: () => T): T => context.exit(run);

/** The test device acting now; null for a password device, and outside a request. */
export function actingTestDevice(): Device | null {
	const device = context.getStore()?.device ?? null;
	return device?.test ? device : null;
}

/** Who sent the request for the user, when not the user on the board: the Morari pass. */
export const actingVia = (): ActingVia | null => context.getStore()?.via ?? null;
