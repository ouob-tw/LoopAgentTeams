// What the board's service worker (static/pd-sw.js) tells a board tab when a notification is
// clicked. The tab may have loaded without its scripts running yet: the small script in src/app.html
// keeps what comes before then, and each listener here takes over its own types, first the messages
// kept, then the live ones, so a click is handled once.

export type WorkerMessageType = 'focus-item' | 'alert-open' | 'proposals-open' | 'pd-open';
export interface WorkerMessage {
	type: WorkerMessageType;
	focus?: unknown;
	alert?: unknown;
}

declare global {
	interface Window {
		/** src/app.html's: the messages no listener has taken, and the types a listener has taken over,
		 *  which it keeps no more. */
		latEarlyMessages?: { kept: unknown[]; heard: string[] };
	}
}

/** Hear the worker's messages of these types, those from before the page started included; returns
 *  how to stop. Without service workers (no https) there are none to hear. */
export function onWorkerMessages(types: WorkerMessageType[], handle: (message: WorkerMessage) => void): () => void {
	const container = navigator.serviceWorker;
	if (!container) return () => {};
	const ours = (data: unknown): data is WorkerMessage => types.includes((data as WorkerMessage | null)?.type as WorkerMessageType);
	const heard = (event: MessageEvent) => {
		if (ours(event.data)) handle(event.data);
	};
	container.addEventListener('message', heard);
	container.startMessages();
	const early = window.latEarlyMessages;
	if (early) {
		const kept = early.kept.filter(ours);
		early.kept = early.kept.filter((data) => !ours(data));
		early.heard.push(...types);
		for (const message of kept) handle(message);
	}
	return () => container.removeEventListener('message', heard);
}
