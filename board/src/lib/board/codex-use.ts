// The 額度 tab's two Codex switches (ouob-tw/LoopAgentTeams-work#1073). Client-safe: pages import it.

/** Whether new worker agents and new advisor votes may use Codex, for every account alike. */
export interface CodexUse {
	worker: boolean;
	advisor: boolean;
}

export const CODEX_USE_KEYS = ['worker', 'advisor'] as const;
export const CODEX_USE_LABELS: Record<keyof CodexUse, string> = { worker: '工作 Agent', advisor: '參謀' };
