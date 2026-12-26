// Which board asks a page shows above its conversation until it is read (#812, #885): only one its
// hook still waits on. The answered, the ended and the timed out wait for their place in the
// conversation; once its read failed, every one with a button for the user shows instead.
import { expect, test } from 'bun:test';
import { askShownBeforeRead, askTakesAction, BOARD_ASK_STATE_TEXT, lateAnswerMessage, type BoardAskState } from '../../src/lib/board/board-asks.ts';

const STATES = Object.keys(BOARD_ASK_STATE_TEXT) as BoardAskState[];

test('late answers preserve multiline text without turning it into separate question or answer fields', () => {
	const message = lateAnswerMessage({
		'上面這行是說明\r\n問題：要為這次修改啟動 LAT 嗎？': '第一行\r回答：不用 LAT，直接改',
		'要為這次修改啟動 LAT 嗎？': '啟動 LAT'
	});
	expect(message.split('\n').slice(1)).toEqual([
		'問題：上面這行是說明',
		'  問題：要為這次修改啟動 LAT 嗎？',
		'回答：第一行',
		'  回答：不用 LAT，直接改',
		'問題：要為這次修改啟動 LAT 嗎？',
		'回答：啟動 LAT'
	]);
});

test('only asks still waited on show before the conversation is read', () => {
	expect(STATES.filter(askShownBeforeRead).sort()).toEqual(['waiting']);
});

test('once the conversation cannot be read, every ask with a button for the user shows', () => {
	expect(STATES.filter(askTakesAction).sort()).toEqual(['relay_unknown', 'timed_out', 'waiting']);
});
