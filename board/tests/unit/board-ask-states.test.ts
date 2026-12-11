// Which board asks a page shows above its conversation until it is read (#812, #885): only one its
// hook still waits on. The answered, the ended and the timed out wait for their place in the
// conversation; once its read failed, every one with a button for the user shows instead.
import { expect, test } from 'bun:test';
import { askShownBeforeRead, askTakesAction, BOARD_ASK_STATE_TEXT, type BoardAskState } from '../../src/lib/board/board-asks.ts';

const STATES = Object.keys(BOARD_ASK_STATE_TEXT) as BoardAskState[];

test('only asks still waited on show before the conversation is read', () => {
	expect(STATES.filter(askShownBeforeRead).sort()).toEqual(['waiting']);
});

test('once the conversation cannot be read, every ask with a button for the user shows', () => {
	expect(STATES.filter(askTakesAction).sort()).toEqual(['relay_unknown', 'timed_out', 'waiting']);
});
