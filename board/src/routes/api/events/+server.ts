import { DEVICE_COOKIE } from '#lib/server/auth.ts';
import { getBoard } from '#lib/server/board.ts';
import { trustConfirmations } from '#lib/server/trust-gate.ts';
import type { RequestHandler } from './$types';

/** Event stream: `board` carries a full snapshot, `quota` the 額度 tab's reading, `pd` pd's
 *  waiting requests, `proposals` the 任務提案 waiting, `usage-style` how the usage line reads, `translate-mode` whether
 *  conversations open translated, `automation` the 自動化 tab's tasks, `alerts` its red cards, `residents` the 常駐 Agent tab, `trust` the folder-trust questions waiting for the user, `voice` the voice assistant's call, `unattended-settings` that
 *  an unattended setting or grant changed, `ping` keeps the
 *  connection alive, `unpaired` tells a revoked device to go back to the login screen. */
export const GET: RequestHandler = async ({ cookies }) => {
	const board = getBoard();
	const encoder = new TextEncoder();
	let unsubscribe = () => {};
	let unsubscribeTrust = () => {};

	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (event: string, data: string) => {
				try {
					controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
				} catch {
					unsubscribe();
					unsubscribeTrust();
				}
			};
			unsubscribe = board.subscribe({
				token: cookies.get(DEVICE_COOKIE)!,
				send,
				close: () => {
					try {
						controller.close();
					} catch {
						// Already closed by the browser.
					}
				}
			});
			// Folder-trust questions waiting for the user (#775): the whole list, on connecting and at each change.
			unsubscribeTrust = trustConfirmations.subscribe(() => send('trust', JSON.stringify(trustConfirmations.pending())));
			send('trust', JSON.stringify(trustConfirmations.pending()));
			send('board', JSON.stringify(await board.current()));
			const quota = board.quota();
			if (quota) send('quota', JSON.stringify(quota));
			const pd = board.pd();
			if (pd) send('pd', JSON.stringify(pd));
			send('proposals', JSON.stringify(board.proposals()));
			send('usage-style', JSON.stringify(board.usageStyle()));
			send('translate-mode', JSON.stringify(board.translateMode()));
			send('voice', JSON.stringify(board.voiceCalls.view()));
			send('automation', JSON.stringify(board.automation.snapshot()));
			send('alerts', JSON.stringify(board.alerts.snapshot()));
			// What is known now at once; stale data is checked and published after it.
			send('residents', JSON.stringify(board.residents.snapshot()));
			void board.residents.read().then((residents) => send('residents', JSON.stringify(residents)));
		},
		cancel: () => {
			unsubscribe();
			unsubscribeTrust();
		}
	});

	return new Response(body, {
		headers: {
			'content-type': 'text/event-stream',
			'cache-control': 'no-cache, no-transform',
			'x-accel-buffering': 'no'
		}
	});
};
