// A LAT session record as `lat.py session activate` leaves it, under the test's own home.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Fixture } from './harness.ts';

export interface LatSession {
	sessionId: string;
	workspace: string;
	agent: string;
	client?: string;
	status?: string;
}

/** Write the record of a controller in its first round; returns the record's path. */
export function writeSession(board: Pick<Fixture, 'serverEnv'>, { sessionId, workspace, agent, client = 'claude', status = 'active' }: LatSession): string {
	const sessions = join(board.serverEnv().HOME, '.local/state/lat2/sessions');
	mkdirSync(sessions, { recursive: true });
	const path = join(sessions, `${client}-${sessionId}.json`);
	writeFileSync(path, JSON.stringify({ version: 2, client, session_id: sessionId, workspace, agent, status, round: 1, ledger: join(workspace, '.lat/v2/ledgers', `${sessionId}-r1.json`) }));
	return path;
}
