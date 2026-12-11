// Which board asks a page shows before its conversation is read (#812, #885): only one its hook
// still waits on. The answered, the ended and the timed out wait for their place in the conversation.
import { expect, test } from 'bun:test';
import { askShownBeforeRead, BOARD_ASK_STATE_TEXT, type BoardAskState } from '../../src/lib/board/board-asks.ts';

test('only asks still waited on show before the conversation is read', () => {
	const shown = (Object.keys(BOARD_ASK_STATE_TEXT) as BoardAskState[]).filter(askShownBeforeRead).sort();
	expect(shown).toEqual(['waiting']);
});
