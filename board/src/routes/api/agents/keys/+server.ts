import { json } from '@sveltejs/kit';
import { sendKeysToAgent } from '#lib/server/agent-control.ts';
import { getBoard } from '#lib/server/board.ts';
import { serverTimes } from '#lib/server/typing-limits.ts';
import { MAX_INPUTS, MAX_TEXT, NAMED_KEY, type KeyInput, type TypingLimits } from '#lib/board/screen.ts';
import type { RequestHandler } from './$types';

/** The longest a request may ask typing to go on before no further input is started. */
const MAX_STOP_MS = 1_000;

const isInput = (value: unknown): value is KeyInput => {
	const input = value as Record<string, unknown> | null;
	if (typeof input !== 'object' || input === null || Object.keys(input).length !== 1) return false;
	if (typeof input.key === 'string') return NAMED_KEY.test(input.key);
	return typeof input.text === 'string' && input.text.length > 0 && input.text.length <= MAX_TEXT;
};

const isLimits = (value: unknown, inputs: number): value is TypingLimits => {
	const { clock, until } = (value ?? {}) as Record<string, unknown>;
	if (typeof clock !== 'string' || !clock || clock.length > 100) return false;
	return Array.isArray(until) && until.length === inputs && until.every((time) => time === null || Number.isFinite(time));
};

/** Type key presses and text from the 終端分頁 into an agent's pane, in order; `recovery` names
 *  this request's 恢復畫面 should not all be typed in. With `stopAfterMs` no further input is started
 *  once typing has taken that long; without it all are. `limits`, only with it, say until when each
 *  may be started. Answers how each fared, with its operation record entry, and with
 *  `stopAfterMs` (直打's requests) the server's clock. */
export const POST: RequestHandler = async ({ request }) => {
	const arrived = performance.now();
	const body = await request.json().catch(() => null);
	const { session, keys, recovery, stopAfterMs, limits } = body ?? {};
	if (typeof session !== 'string' || !session || typeof recovery !== 'string' || !recovery || recovery.length > 100) {
		return json({ error: 'invalid_keys' }, { status: 400 });
	}
	if (!Array.isArray(keys) || !keys.length || keys.length > MAX_INPUTS || !keys.every(isInput)) return json({ error: 'invalid_keys' }, { status: 400 });
	if (stopAfterMs !== undefined && !(Number.isInteger(stopAfterMs) && stopAfterMs > 0)) return json({ error: 'invalid_keys' }, { status: 400 });
	if (limits !== undefined && (stopAfterMs === undefined || !isLimits(limits, keys.length))) return json({ error: 'invalid_keys' }, { status: 400 });
	const board = getBoard();
	const result = await sendKeysToAgent(board, session, keys, recovery, { stopAfterMs: stopAfterMs === undefined ? null : Math.min(stopAfterMs, MAX_STOP_MS), until: limits ?? null });
	board.pollSoon();
	return json({ ...result.body, ...(stopAfterMs !== undefined && { clock: serverTimes(arrived) }) }, { status: result.status });
};
