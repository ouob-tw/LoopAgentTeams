import { getBoard } from '#lib/server/board.ts';
import { AGY_RESUME_CONFIRM_MS } from '#lib/server/agy-resume.ts';
import { EXIT_WAIT_MS } from '#lib/server/client-exit.ts';
import { currentScreenTheme } from '#lib/server/screen-theme.ts';

// pd's waiting requests go with the first paint, so their line does not push the inbox down later. The
// light theme's screen colours go with it too: they are Herdr's, from its settings file.
// A test device's terms go with it too, so its mark and its locked buttons show from the start.
export const load = async ({ locals }) => {
	const test = locals.device?.test;
	const { unpauseWaitMs, launchWaitMs, hcomTimeoutMs, hcomListTimeoutMs, herdrTimeoutMs } = getBoard().config;
	return {
		snapshot: await getBoard().current(),
		pd: getBoard().pd(),
		automation: getBoard().automation.snapshot(),
		alerts: getBoard().alerts.snapshot(),
		screenTheme: currentScreenTheme(),
		agyControlWait: {
			unpause: unpauseWaitMs + hcomListTimeoutMs + herdrTimeoutMs,
			relink: EXIT_WAIT_MS + hcomTimeoutMs + Math.min(AGY_RESUME_CONFIRM_MS, launchWaitMs) + 2 * hcomListTimeoutMs + herdrTimeoutMs
		},
		testDevice: test ? { label: test.label, expiresAt: test.expiresAt, owned: test.owned } : null
	};
};
