// The screen and list last shown, kept on this device while the board runs as an installed app: its
// start address (`/`) names none, and the system may end the app or load that address again at any
// time, without telling the page (#797). navigation.svelte.ts says when it is written and shown.
// A browser tab of the same device shares the database and neither reads nor writes it.
//
// In IndexedDB, not localStorage: Chrome writes a localStorage change to disk only 5 seconds later,
// or more when there are many, and one made less than that before its process is ended is lost. A
// transaction is kept through that once it is complete, usually within a few milliseconds; `strict`
// also asks the browser to write past the system's buffers, which is only a hint. It is the only
// store, so there are no two to disagree. It is read after the page has started: until then the
// startup script in `src/app.html` keeps the server's list out of sight.
import type { AutomationAlert } from './alerts.ts';
import type { AutomationTaskView } from './automation.ts';
import { isEventView } from './event-task-view.ts';
import { inInstalledApp } from './link-open.ts';
import type { Place, View } from './navigation.ts';
import type { Controller } from './types.ts';

const DATABASE = 'lat-board-last-screen';
const STORE = 'screen';
/** The one record's key; its value is the address's query. */
const KEY = 'last';
/** How long the start waits for the record: well inside the time app.html keeps the page out of sight. */
const READ_MS = 1_000;

/** The open database, kept for the next write. */
let opened: Promise<IDBDatabase> | undefined;

function database(): Promise<IDBDatabase> {
	const opening = (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(DATABASE, 1);
		request.onupgradeneeded = () => void request.result.createObjectStore(STORE);
		request.onerror = () => reject(request.error);
		request.onsuccess = () => {
			// Closed by the browser (the site's data cleared, say): the next use opens it again.
			request.result.onclose = () => (opened = undefined);
			resolve(request.result);
		};
	}));
	// One that failed is tried again by the next use.
	opening.catch(() => {
		if (opened === opening) opened = undefined;
	});
	return opening;
}

/** The last screen's query, null when none is kept, and undefined when that cannot be told: the
 *  database is missing, blocked or takes longer than `wait`. Null instead of a promise in a browser tab. */
export function readLastScreen(wait = READ_MS): Promise<string | null | undefined> | null {
	if (!inInstalledApp()) return null;
	let timer: ReturnType<typeof setTimeout>;
	const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), wait)));
	const read = async () => {
		const db = await database();
		const saved = await new Promise<unknown>((resolve, reject) => {
			const request = db.transaction(STORE).objectStore(STORE).get(KEY);
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		return typeof saved === 'string' && (saved === '' || saved.startsWith('?')) ? saved : null;
	};
	return Promise.race([read().catch(() => undefined), late]).finally(() => clearTimeout(timer));
}

/** Writes are made in the order asked for. Resolves once this one is complete, or cannot be made:
 *  the board works the same, it just does not remember. */
export async function writeLastScreen(search: string): Promise<void> {
	if (!inInstalledApp()) return;
	try {
		const db = await database();
		await new Promise<void>((resolve, reject) => {
			const writing = db.transaction(STORE, 'readwrite', { durability: 'strict' });
			writing.oncomplete = () => resolve();
			writing.onabort = () => reject(writing.error);
			writing.objectStore(STORE).put(search, KEY);
			// Now, not once the page has handled the put's answer: the page may be gone by then.
			writing.commit?.();
		});
	} catch {
		// Missing or blocked storage, or a full disk.
	}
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
