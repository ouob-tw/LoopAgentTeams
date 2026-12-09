import { getBoard } from '#lib/server/board.ts';
import { log } from '#lib/server/log.ts';
import { loginSetupAdvice, readLoginSettings } from '#lib/server/login-setup.ts';

/** The advice the log last gave: logged again only once it changes, not on every visit. */
let lastAdvice = '';

export const load = () => {
	const { stateDir, passkeySite } = getBoard().config;
	const settings = readLoginSettings(stateDir);
	// The commands that make logging in work go to the host's log; the page only says it cannot yet.
	const advice = loginSetupAdvice(settings, passkeySite !== null);
	if (advice.join('\n') !== lastAdvice) {
		lastAdvice = advice.join('\n');
		for (const line of advice) log('WARNING', 'board.login', 'login_setup_needed', { advice: line });
	}
	return {
		...settings,
		/** The only address passkeys work from; null when the board's address is not set. */
		passkeyOrigin: passkeySite?.origin ?? null
	};
};
