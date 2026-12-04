// 直打's unsent text across the one reload it is written down for: the one to the login screen when
// the login is over. It may be a password, so it is written only then, in this browser tab alone,
// for a few minutes, and deleted as it is read. 登出, in this tab or another, deletes it and keeps
// a page that was open by then from writing it. Apart from that it is only in memory.
// (`link-open.ts` keeps text too, for leaving in the installed app, but with no end.)
import type { Unsent } from './direct-typing.ts';

export const UNSENT_KEY = 'lat-board:direct-unsent';
/** When this browser last logged out: a time, nothing else. */
export const LOGOUT_KEY = 'lat-board:logged-out';
export const UNSENT_LIFE_MS = 10 * 60_000;

type TabStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export interface Storages {
	session: () => TabStorage;
	local: () => TabStorage;
}
const BROWSER: Storages = { session: () => sessionStorage, local: () => localStorage };

export function dropUnsent({ session }: Storages = BROWSER): void {
	try {
		session().removeItem(UNSENT_KEY);
	} catch {
		// Storage that cannot be used holds nothing.
	}
}

/** What is written down and may still be read; anything else there is deleted. */
function valid(storages: Storages, now: number): { at: number; kept: Record<string, Unsent> } | null {
	try {
		const raw = storages.session().getItem(UNSENT_KEY);
		if (raw === null) return null;
		const { at, kept } = JSON.parse(raw);
		const fresh = typeof at === 'number' && at <= now && now - at < UNSENT_LIFE_MS && Number(storages.local().getItem(LOGOUT_KEY) ?? 0) < at;
		if (fresh && kept && typeof kept === 'object' && Object.values<Unsent>(kept).every((one) => typeof one?.text === 'string' && Array.isArray(one.keys))) return { at, kept };
	} catch {
		// Not readable: deleted below.
	}
	dropUnsent(storages);
	return null;
}

/** Write it down for the reload to the login screen; not once this browser logged out after `opened`,
 *  when the page was loaded. */
export function saveUnsent(kept: Record<string, Unsent>, opened: number, storages: Storages = BROWSER, now = Date.now()): void {
	try {
		if (!Object.keys(kept).length || Number(storages.local().getItem(LOGOUT_KEY) ?? 0) >= opened) return;
		storages.session().setItem(UNSENT_KEY, JSON.stringify({ at: now, kept }));
	} catch {
		// Storage that cannot be used: the text goes with the page.
	}
}

/** Read it, once. A test login never gets what was typed under another login. */
export function takeUnsent(testLogin: boolean, storages: Storages = BROWSER, now = Date.now()): Record<string, Unsent> {
	const found = valid(storages, now);
	dropUnsent(storages);
	return found && !testLogin ? found.kept : {};
}

/** The user logs out here. */
export function loggingOut(storages: Storages = BROWSER, now = Date.now()): void {
	dropUnsent(storages);
	try {
		storages.local().setItem(LOGOUT_KEY, String(now));
	} catch {
		// Storage that cannot be used holds nothing.
	}
}

/** On every page, the login screen too: delete it once it is too old, or another tab logs out. */
export function watchUnsent(win: Window = window, storages: Storages = BROWSER, now: () => number = Date.now): void {
	const found = valid(storages, now());
	if (found) win.setTimeout(() => valid(storages, now()), found.at + UNSENT_LIFE_MS - now());
	win.addEventListener('storage', (event) => {
		if (event.key === LOGOUT_KEY) dropUnsent(storages);
	});
}
