import type { Socket } from 'node:net';

/** For each connection a fake Herdr socket accepts. The board server can be killed with a listing
 *  unanswered, and the answer then fails on this side: unheard, that error ends the run (#808).
 *  Only a hang-up is let through; any other error still fails the run. */
export function allowHangUp(connection: Socket): void {
	connection.on('error', (error: NodeJS.ErrnoException) => {
		if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') throw error;
	});
}
