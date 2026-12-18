// Text turns that Codex `gpt-6-luna` answers, with Haiku (`claude-haiku-5-5` through the Claude
// CLI, claude-turn.ts) retrying any failed Codex turn: conversation translation and the tidying of
// long speech. Only a usage-limit failure switches every turn to Haiku for HAIKU_HOLD_MS; a timeout,
// overload, CPA failure or other failure retries Haiku for that turn only. After the hold, or after
// any non-quota failure, the next turn tries luna first. The switch is kept in memory only, shared
// by translation and tidy: a restarted board starts on luna.
import { claudeTurn, type ClaudeTurn } from './claude-turn.ts';
import { codexTurn, type CodexTurn, type Outcome } from './codex-turn.ts';
import type { BoardConfig } from './config.ts';
import { codexQuotaSpent } from './quota.ts';

/** How long turns go straight to Haiku after Codex's quota was found to have run out. */
export const HAIKU_HOLD_MS = 30 * 60_000;

/** Until when each board's turns go straight to Haiku, in milliseconds. */
const haikuUntil = new WeakMap<BoardConfig, number>();

export interface TextTurn extends CodexTurn {
	/** Starts the journal line of a failed Haiku turn, e.g. `[voice] Haiku tidy`. */
	haikuJournal: string;
}

/** Which model answered, or failed to: `BOTH` when Codex failed and Haiku's retry failed too. */
export type TextOutcome = Outcome<string> & { by: 'Codex' | 'Haiku' | typeof BOTH };

/** Who failed when Haiku's retry of a failed Codex turn fails too. */
export const BOTH = 'Codex 與 Haiku';

export interface Runners {
	codex: (turn: CodexTurn) => Promise<Outcome<string>>;
	haiku: (turn: ClaudeTurn) => Promise<Outcome<string>>;
}

const RUNNERS: Runners = { codex: codexTurn, haiku: claudeTurn };

/** The turn answered by luna, or retried by Haiku after luna fails. */
export async function textTurn(config: BoardConfig, turn: TextTurn, runners: Runners = RUNNERS): Promise<TextOutcome> {
	const haiku = async (): Promise<TextOutcome> => ({
		...(await runners.haiku({
			command: config.haikuCommand,
			timeoutMs: turn.timeoutMs,
			// The same prompt Codex gets: its base instructions, then the developer ones.
			system: [turn.baseInstructions, turn.instructions].filter(Boolean).join('\n\n'),
			input: turn.input,
			secrets: turn.secrets,
			journal: turn.haikuJournal
		})),
		by: 'Haiku'
	});
	if (config.now() < (haikuUntil.get(config) ?? 0)) return haiku();
	const done = await runners.codex({ ...turn, quotaSpent: () => codexQuotaSpent(config.cpa, turn.model, config.now) });
	if (done.ok) return { ...done, by: 'Codex' };
	if (done.usageLimit) {
		const now = config.now();
		// Batches running side by side may all hit the limit: the first one opens the hold and says so.
		if (now >= (haikuUntil.get(config) ?? 0)) {
			haikuUntil.set(config, now + HAIKU_HOLD_MS);
			console.error(
				`[luna-fallback] Codex usage limit at ${new Date(now).toISOString()}: translation and tidy use Haiku until ${new Date(now + HAIKU_HOLD_MS).toISOString()}`
			);
		}
	}
	const fallback = await haiku();
	if (fallback.ok) return fallback;
	// Each reason already names its model, so the two are joined as they are.
	return { ok: false, reason: `${done.reason}；${fallback.reason}`, by: BOTH };
}
