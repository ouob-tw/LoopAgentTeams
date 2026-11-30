// Whether a controller is closed (已關閉), decided for something the user sends it now: a message,
// an answer, or an answer's notification again. One closed for its event task is not (`isClosed`).
import type { Board } from './board.ts';
import { isClosed } from './model.ts';

/** Whether the controller's client is gone from hcom's list. The last read may have listed hcom
 *  before the controller was bound or came back, so it is refused only on a read begun now. A list
 *  that read cannot get leaves the last one standing, as in any read: that alone makes none running. */
export async function closedNow(board: Board, controllerId: string): Promise<boolean> {
	if (!isClosed(await board.sources(), controllerId)) return false;
	await board.refresh();
	return isClosed(await board.sources(), controllerId);
}
