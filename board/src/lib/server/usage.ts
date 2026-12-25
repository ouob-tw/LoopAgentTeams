// A Claude or Antigravity controller's context use, quota and prompt cache, from the file the
// status line recorder (scripts/usage-recorder.sh) keeps for its session. Codex ones come from the helper.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { usageFrom, type Usage } from '../board/usage.ts';
import type { BoardConfig } from './config.ts';

export const usagePath = (config: BoardConfig, sessionId: string) => join(config.usageDir, `${sessionId}.json`);

const field = (value: unknown, key: string): unknown =>
	typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;

/** What the status line last received, as a usage; null without a file or anything usable in it. */
export function readStatusLineUsage(config: BoardConfig, sessionId: string): Usage | null {
	let snapshot: unknown;
	try {
		snapshot = JSON.parse(readFileSync(usagePath(config, sessionId), 'utf8'));
	} catch {
		return null;
	}
	const limits = field(snapshot, 'rate_limits');
	const cache = field(snapshot, 'prompt_cache');
	const expires = field(cache, 'expires_at');
	const warm = field(cache, 'warm') === true;
	return usageFrom({
		context: field(field(snapshot, 'context_window'), 'used_percentage'),
		tokens: field(field(snapshot, 'context_window'), 'total_input_tokens'),
		limits: [
			{ minutes: 300, used: field(field(limits, 'five_hour'), 'used_percentage') },
			{ minutes: 10080, used: field(field(limits, 'seven_day'), 'used_percentage') }
		],
		// Only a cache the client has seen in use is shown, as the status line does.
		cache:
			field(cache, 'caching_observed') === true
				? {
						warm,
						// A warm cache without a ratio shows 0%, as on the status line.
						hit: field(cache, 'hit_ratio') ?? (warm ? 0 : null),
						expires: typeof expires === 'number' ? expires * 1000 : null
					}
				: null
	});
}

/** Backward-compatible name for callers that only handled Claude status lines. */
export const readClaudeUsage = readStatusLineUsage;

/** Antigravity exposes context only on the board. Its status-line payload may contain unrelated
 * quota or cache fields, which must stay out of the agy usage line. */
export function readAgyUsage(config: BoardConfig, sessionId: string): Usage | null {
	const usage = readStatusLineUsage(config, sessionId);
	if (!usage) return null;
	return { context: usage.context, ...(usage.tokens !== undefined && { tokens: usage.tokens }), limits: [], cache: null, permission: null };
}
