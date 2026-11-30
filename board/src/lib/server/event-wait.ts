// Whether a controller is closed for its event task (#783), decided for an action the user asks
// for now: from its 事件等待 record and from hcom's and Herdr's lists, all read again, by the same
// rule the pages' `eventWait` comes from (`eventWaitOf`). Such a controller is not typed into,
// woken, resumed, switched or paused: only its event task brings it back, which 立即觸發 does now.
import type { EventWaiting } from '../board/types.ts';
import type { Board } from './board.ts';
import { eventWaitOf } from './model.ts';

/** The event task this session has a 事件等待 record of now, closed for it or not: nothing is
 *  awaited, so it can be asked right before a resume. */
export const eventRecordNow = (board: Board, sessionId: string): EventWaiting | null => board.automation.aways().get(sessionId) ?? null;

/** As `eventWaitNow`, on the lists a read begun for this action has already brought in. */
export const eventWaitRead = async (board: Board, sessionId: string): Promise<EventWaiting | null> =>
	eventWaitOf({ ...(await board.sources()), aways: board.automation.aways() }, sessionId);

/** The event task this controller is closed for now; null when it is not. The lists are read again
 *  only when there is a record, so nothing else waits for it. */
export async function eventWaitNow(board: Board, sessionId: string): Promise<EventWaiting | null> {
	if (!eventRecordNow(board, sessionId)) return null;
	await board.refresh();
	return eventWaitRead(board, sessionId);
}
