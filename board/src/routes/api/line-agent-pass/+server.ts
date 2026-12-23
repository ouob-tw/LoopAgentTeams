import { json } from '@sveltejs/kit';
import { audited } from '#lib/server/auth-log.ts';
import { getBoard } from '#lib/server/board.ts';
import { viewedStateDir } from '#lib/server/config.ts';
import { exceptionFields, log } from '#lib/server/log.ts';
import { createPass, disablePass, LINE_PASS, passStatus } from '#lib/server/morari-pass.ts';
import type { RequestHandler } from './$types';

// The LINE agent pass in the settings (morari-pass.ts): only a logged-in device reaches these; a pass
// is refused here by its rules (pass-rules.ts, line-pass-rules.ts), and a test device by its own.

const unreadable = (error: unknown) => {
	log('ERROR', 'board.pass', 'pass_unreadable', exceptionFields(error));
	return json({ error: 'pass_unreadable' }, { status: 500 });
};

/** Whether there is a pass, enabled or not, and its last use. */
export const GET: RequestHandler = () => {
	const { config } = getBoard();
	try {
		return json(passStatus(viewedStateDir(config), LINE_PASS));
	} catch (error) {
		return unreadable(error);
	}
};

/** Make a pass, replacing any before it at once. The answer carries it: the only time it is shown. */
export const POST: RequestHandler = audited('line_agent_pass_create', () => {
	const { config } = getBoard();
	try {
		const { pass, status } = createPass(config.stateDir, config.now(), LINE_PASS);
		return json({ pass, status }, { headers: { 'cache-control': 'no-store' } });
	} catch (error) {
		return unreadable(error);
	}
});

/** Disable the pass: its next request gets a 401. */
export const DELETE: RequestHandler = audited('line_agent_pass_disable', () => {
	const { config } = getBoard();
	try {
		return json(disablePass(config.stateDir, config.now(), LINE_PASS));
	} catch (error) {
		return unreadable(error);
	}
});
