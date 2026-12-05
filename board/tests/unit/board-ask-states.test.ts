// Which board asks a page shows before its conversation is read (#812): those whose card has a
// button for the user. The answered and the ended wait for their place in the conversation.
import { expect, test } from 'bun:test';
import { askTakesAction, BOARD_ASK_STATE_TEXT, type BoardAskState } from '../../src/lib/board/board-asks.ts';

test('only asks with a button for the user show before the conversation is read', () => {
	const shown = (Object.keys(BOARD_ASK_STATE_TEXT) as BoardAskState[]).filter(askTakesAction).sort();
	expect(shown).toEqual(['relay_unknown', 'timed_out', 'waiting']);
});
