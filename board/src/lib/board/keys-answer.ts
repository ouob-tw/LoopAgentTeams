// Which inputs of a key request the server's answer proves were never typed in. Anything else may
// have been: `failed` too, as the server says it for every Herdr command that did not exit 0 in
// time, one killed or cut off from Herdr after passing its input on included.
import type { KeyInput, KeyResult } from './screen.ts';

/** The board's own refusals made before anything is typed, as `status error`. The status alone
 *  proves nothing: a proxy in between may have answered it. */
const REFUSALS = new Set(['400 invalid_keys', '401 unpaired', '403 test_device', '403 demo_origin']);
const RESULTS = new Set<unknown>(['sent', 'failed', 'uncertain', 'skipped'] satisfies KeyResult[]);

export function notTyped(inputs: KeyInput[], status: number | undefined, body: unknown): KeyInput[] {
	const { error, results } = (body ?? {}) as { error?: unknown; results?: unknown };
	if (typeof error === 'string' && REFUSALS.has(`${status} ${error}`)) return [...inputs];
	// Results that do not say of every input how it fared cannot be matched to them.
	if (!Array.isArray(results) || results.length !== inputs.length || !results.every((result) => RESULTS.has(result))) return [];
	return inputs.filter((_, index) => results[index] === 'skipped');
}
