// Which message each text the board typed takes (ouob-tw/LoopAgentTeams-work#1091).
import { expect, test } from 'bun:test';
import { reachOf, relayedSeqs, textKey, type SaidKey, type Typed } from '../../src/lib/server/relayed.ts';

const start = Date.parse('2026-11-14T08:00:00Z');
const at = (seconds: number) => start + seconds * 1000;
const said = (seq: number, seconds: number, text = '繼續'): SaidKey => ({ seq, time: new Date(at(seconds)).toISOString(), key: textKey(text) });
const sent = (seconds: number, line: boolean, text = '繼續', before = 0): Typed => ({ key: textKey(text), at: at(seconds), from: at(seconds - before), line });
const marks = (messages: SaidKey[], typed: Typed[]) => [...relayedSeqs(messages, typed)];

test('one send marks one message: the same words before and after it stay the user’s', () => {
	expect(marks([said(1, -20), said(2, 1), said(3, 40)], [sent(0, true)])).toEqual([2]);
	expect(marks([said(1, 1, '別的')], [sent(0, true)])).toEqual([]);
	expect(marks([said(1, 31 * 60)], [sent(0, true)])).toEqual([]);
	expect(marks([{ ...said(1, 1), time: null }], [sent(0, true)])).toEqual([]);
});

test('the user’s own send from the board takes its message, so the LINE agent’s takes the other', () => {
	// Both recorded together once a busy client's turn ended.
	expect(marks([said(1, 600), said(2, 600)], [sent(0, false), sent(60, true)])).toEqual([2]);
	expect(marks([said(1, 600), said(2, 600)], [sent(0, true), sent(60, false)])).toEqual([1]);
	// 「我說過的話」 holds the newest first.
	expect(marks([said(2, 600), said(1, 600)], [sent(0, false), sent(60, true)])).toEqual([2]);
});

test('white space the client changes does not count; an entry without its start may be recorded a little earlier', () => {
	expect(marks([said(1, 1, 'a\nb')], [sent(0, true, ' a\r\nb ')])).toEqual([1]);
	expect(marks([said(1, -3)], [sent(0, true, '繼續', 60)])).toEqual([1]);
});

test('earlier parts are needed back to the first send that may have taken one of the messages', () => {
	expect(reachOf([said(9, 700)], [sent(0, false), sent(600, true)])).toBe(at(0));
	// An hour between them: the first cannot matter.
	expect(reachOf([said(9, 3700)], [sent(0, false), sent(3600, true)])).toBe(at(3600));
	expect(reachOf([said(9, 700)], [sent(600, false)])).toBe(Infinity);
	expect(reachOf([said(9, 700, '別的')], [sent(600, true)])).toBe(Infinity);
});
