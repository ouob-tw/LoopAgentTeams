// What the answer to a key request proves was never typed in: only the board's own words do.
import { expect, test } from 'bun:test';
import { notTyped } from '../../src/lib/board/keys-answer.ts';
import type { KeyInput } from '../../src/lib/board/screen.ts';

const INPUTS: KeyInput[] = [{ text: 'a' }, { key: 'enter' }, { text: 'b' }, { key: 'backspace' }];

test('only inputs the server skipped are proven: one that failed may have arrived', () => {
	expect(notTyped(INPUTS, 502, { ok: false, results: ['sent', 'failed', 'skipped', 'skipped'] })).toEqual(INPUTS.slice(2));
	expect(notTyped(INPUTS, 502, { ok: false, results: ['sent', 'uncertain', 'skipped', 'skipped'] })).toEqual(INPUTS.slice(2));
	// Refused before any was tried: the agent is gone, for one.
	expect(notTyped(INPUTS, 409, { ok: false, results: ['skipped', 'skipped', 'skipped', 'skipped'] })).toEqual(INPUTS);
});

test("the board's own refusals before anything is typed prove it of the whole request", () => {
	for (const [status, error] of [[400, 'invalid_keys'], [401, 'unpaired'], [403, 'test_device'], [403, 'demo_origin']] as const) {
		expect(notTyped(INPUTS, status, { error })).toEqual(INPUTS);
	}
});

test('anything else proves nothing: a proxy, an exception, an answer that cannot be read or matched', () => {
	for (const [status, body] of [
		[undefined, undefined], [401, null], [403, null], [413, null], [502, null], [504, { error: 'timeout' }],
		[500, { message: 'Internal Error' }], [502, { error: 'invalid_keys' }], [200, undefined],
		[502, { ok: false, results: ['skipped'] }], [502, { ok: false, results: ['sent', 'lost', 'skipped', 'skipped'] }]
	] as const) expect(notTyped(INPUTS, status, body)).toEqual([]);
});
