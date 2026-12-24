// Text turns that Codex answers, with Claude (one turn of its CLI, claude-turn.ts) retrying any failed
// Codex turn: conversation translation and the tidying of long speech. The host's model settings
// (model-config.ts) give both models, read for each turn; by default they are Codex's luna and
// Claude's Haiku, which this file is named after. Only a usage-limit failure switches every turn to
// Claude for HAIKU_HOLD_MS; a timeout, overload, CPA failure or other failure retries Claude for that
// turn only. After the hold, or after any non-quota failure, the next turn tries Codex first. The
// switch is kept in memory only, shared by translation and tidy: a restarted board starts on Codex.
import { claudeTurn, type ClaudeTurn } from './claude-turn.ts';
import { codexTurn, type CodexTurn, type Outcome } from './codex-turn.ts';
import type { BoardConfig } from './config.ts';
import { modelFor } from './model-config.ts';
import { codexQuotaSpent } from './quota.ts';

/** How long turns go straight to Claude after Codex's quota was found to have run out. */
export const HAIKU_HOLD_MS = 30 * 60_000;

/** Until when each board's turns go straight to Claude, in milliseconds. */
const haikuUntil = new WeakMap<BoardConfig, number>();

export interface TextTurn extends Omit<CodexTurn, 'model'> {
	/** The fixed use whose model Codex runs. `journal` names Codex; a Claude turn's line names its model instead. */
	use: 'voice-tidy' | 'translate';
}

/** Which model answered, or failed to: Codex, Claude's by its family name, or `Codex 與 <that>`
 *  when Codex failed and the retry failed too. */
export type TextOutcome = Outcome<string> & { by: string };

/** Whether both Codex and Claude's retry failed. */
export const bothFailed = (by: string) => by.startsWith('Codex 與 ');

export interface Runners {
	codex: (turn: CodexTurn) => Promise<Outcome<string>>;
	haiku: (turn: ClaudeTurn) => Promise<Outcome<string>>;
}

const RUNNERS: Runners = { codex: codexTurn, haiku: claudeTurn };

/** A Claude model by its family, `Haiku`; `Claude` for a name of another shape. */
function familyOf(model: string): string {
	const family = /^claude-([a-z]+)/.exec(model)?.[1];
	return family ? family[0].toUpperCase() + family.slice(1) : 'Claude';
}

/** The command of a Claude turn and what to call its model. A `--model` that `LAT_BOARD_HAIKU_COMMAND`
 *  gives itself goes before the host's settings. */
async function claudeCommand(config: BoardConfig): Promise<{ command: string[]; name: string } | { reason: string }> {
	const command = config.haikuCommand;
	const at = command.findIndex((part) => part === '--model' || part.startsWith('--model='));
	if (at >= 0) return { command, name: familyOf(command[at] === '--model' ? (command[at + 1] ?? '') : command[at].slice('--model='.length)) };
	const found = await modelFor(config, 'claude-fallback');
	return found.ok ? { command: [...command, '--model', found.model], name: familyOf(found.model) } : { reason: found.reason };
}

/** The turn answered by Codex, or retried by Claude after Codex fails. */
export async function textTurn(config: BoardConfig, turn: TextTurn, runners: Runners = RUNNERS): Promise<TextOutcome> {
	const { use, ...asked } = turn;
	const haiku = async (): Promise<TextOutcome> => {
		const claude = await claudeCommand(config);
		if ('reason' in claude) return { ok: false, reason: claude.reason, by: 'Claude' };
		const done = await runners.haiku({
			...claude,
			timeoutMs: turn.timeoutMs,
			// The same prompt Codex gets: its base instructions, then the developer ones.
			system: [turn.baseInstructions, turn.instructions].filter(Boolean).join('\n\n'),
			input: turn.input,
			secrets: turn.secrets,
			journal: turn.journal.replace('Codex', claude.name)
		});
		return { ...done, by: claude.name };
	};
	if (config.now() < (haikuUntil.get(config) ?? 0)) return haiku();
	const found = await modelFor(config, use);
	if (!found.ok) return { ok: false, reason: found.reason, by: 'Codex' };
	const done = await runners.codex({ ...asked, model: found.model, quotaSpent: () => codexQuotaSpent(config.cpa, found.model, config.now) });
	if (done.ok) return { ...done, by: 'Codex' };
	if (done.usageLimit) {
		const now = config.now();
		// Batches running side by side may all hit the limit: the first one opens the hold and says so.
		if (now >= (haikuUntil.get(config) ?? 0)) {
			haikuUntil.set(config, now + HAIKU_HOLD_MS);
			console.error(
				`[luna-fallback] Codex usage limit at ${new Date(now).toISOString()}: translation and tidy use Claude until ${new Date(now + HAIKU_HOLD_MS).toISOString()}`
			);
		}
	}
	const fallback = await haiku();
	if (fallback.ok) return fallback;
	// Each reason already names its model, so the two are joined as they are.
	return { ok: false, reason: `${done.reason}；${fallback.reason}`, by: `Codex 與 ${fallback.by}` };
}
