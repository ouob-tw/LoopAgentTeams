// The screen and list last shown, kept on this device while the board runs as an installed app: its
// start address (`/`) names none, and the system may end the app or load that address again at any
// time, without telling the page (#797). navigation.svelte.ts says when it is written and shown.
// A browser tab of the same device shares the storage and neither reads nor writes it.
//
// The startup script in `src/app.html` reads the key too, to keep the server's list out of sight
// until the last screen is shown; keep the two in step.
import type { AutomationAlert } from './alerts.ts';
import type { AutomationTaskView } from './automation.ts';
import { isEventView } from './event-task-view.ts';
import { inInstalledApp } from './link-open.ts';
import type { Place, View } from './navigation.ts';
import { LAST_SCREEN_KEY, remember, rememberedText } from './prefs.ts';
import type { Controller } from './types.ts';

/** The last screen's query, or null when none is kept. Kept with the path's `/` in front, so the
 *  list on the inbox, whose query is empty, is told from nothing kept. */
export function readLastScreen(): string | null {
	if (!inInstalledApp()) return null;
	const saved = rememberedText(LAST_SCREEN_KEY);
	return saved === '/' || saved.startsWith('/?') ? saved.slice(1) : null;
}

export function writeLastScreen(search: string): void {
	if (inInstalledApp()) remember(LAST_SCREEN_KEY, `/${search}`);
}

/** Whether the page would say that a place's screen is not there. `view` is the place's (`viewOf`),
 *  which does not look at tasks and red cards. An item not loaded may still be in the archive. */
export function nothingToShow(
	place: Place,
	view: View,
	from: { tasks: readonly AutomationTaskView[]; alerts: readonly Pick<AutomationAlert, 'id'>[] }
): boolean {
	if (place?.kind === 'alert') return !from.alerts.some((alert) => alert.id === place.id);
	if (place?.kind === 'automation' || place?.kind === 'automation-edit') {
		if (place.id === null) return false;
		const task = from.tasks.find((candidate) => candidate.task.id === place.id);
		// An event task has no form.
		return !task || (place.kind === 'automation-edit' && isEventView(task));
	}
	return view?.kind === 'missing' && view.what !== 'item';
}

/** Whether the sources a place's screen comes from could all be read: one that failed may be why
 *  there is nothing to show. Other sources do not count, or one broken for long would keep a screen
 *  that is gone from ever being forgotten. */
export function sourcesRead(
	place: Place,
	from: { errors: readonly string[]; controllers: readonly Pick<Controller, 'error'>[]; broken: readonly unknown[] }
): boolean {
	if (place?.kind === 'alert') return true;
	if (place?.kind === 'automation' || place?.kind === 'automation-edit') return from.broken.length === 0;
	const item = place?.kind === 'item' || (place?.kind === 'agent' && place.item !== undefined);
	return from.errors.length === 0 && (!item || from.controllers.every((controller) => controller.error === null));
}

/** The start is over: show the page the startup script kept out of sight. */
export function uncover(): void {
	delete document.documentElement.dataset.resuming;
}
