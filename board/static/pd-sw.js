// The board's service worker, for notifications only: it caches nothing and handles no fetches.
// pd notifications: a page shows them through it (registration.showNotification), the one way
// Android Chrome allows; a click brings a board tab to the front and has it open the pd window, and
// with no board tab open it opens one, which opens the window itself for a waiting request.
// Automation red cards: the board sends a Web Push (the task's name and one sentence) even when no
// board tab is open; a click opens that card, in a board tab already open or in a new one.
// 任務提案: the board pushes each new one (a set sentence and its proposer).
// A push or a pd notification about one item carries `focus` ({ kind, id }: a 任務提案, a pd request
// or a demo share request, src/lib/board/push-focus.ts, which `focusOf` and `focusSearch` repeat):
// a click brings a board tab to the front and has it open that item, or opens the board at it.
self.addEventListener('install', () => self.skipWaiting());
// Taken over at once, so a click reaches the tab that registered it before it ever reloads.
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
	let message = {};
	try {
		message = event.data ? event.data.json() : {};
	} catch {
		// Not the board's: shown with the board's own words below.
	}
	const alert = typeof message.alert === 'string' ? message.alert : '';
	const title = typeof message.title === 'string' && message.title ? message.title : 'LAT 看板';
	const body = typeof message.body === 'string' ? message.body : '自動化有新的紅卡';
	const focus = focusOf(message.focus);
	event.waitUntil(self.registration.showNotification(title, { body, tag: alert ? `alert-${alert}` : 'alert', data: focus ? { alert, focus } : { alert } }));
});

const FOCUS_KINDS = ['task-proposal', 'pd', 'demo-share'];
/** The one item a notification is about; null when it names none that is good. */
function focusOf(value) {
	if (!value || typeof value !== 'object' || !FOCUS_KINDS.includes(value.kind)) return null;
	if (typeof value.id !== 'string' || !value.id || value.id.length > 200) return null;
	return { kind: value.kind, id: value.id };
}
/** The board's address that opens at that item: a demo's request is on the 待辦 list. */
function focusSearch(focus) {
	const params = new URLSearchParams({ focus: focus.kind, id: focus.id });
	if (focus.kind === 'demo-share') params.set('tab', 'inbox');
	return `?${params}`;
}

self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const focus = focusOf(event.notification.data?.focus);
	const given = event.notification.data?.alert;
	// A 任務提案's push without an item (one from before, or the board's 核准失敗 notice) opens the
	// board, where its window shows what waits; a pd notification without one opens pd's.
	const proposal = typeof given === 'string' && given.startsWith('task-proposal-');
	const alert = !focus && typeof given === 'string' && given && !proposal ? given : null;
	const target = focus ? `/${focusSearch(focus)}` : alert ? `/?alert=${encodeURIComponent(alert)}` : '/';
	const message = focus ? { type: 'focus-item', focus } : alert ? { type: 'alert-open', alert } : { type: proposal ? 'proposals-open' : 'pd-open' };
	event.waitUntil(
		self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((tabs) => {
			const board = tabs.find((tab) => new URL(tab.url).pathname === '/');
			if (!board) return self.clients.openWindow(target);
			board.postMessage(message);
			return board.focus();
		})
	);
});
