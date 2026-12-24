// The host settings file behind the 額度 tab's two Codex switches (ouob-tw/LoopAgentTeams-work#1073):
// `lat/codex-use.json` in the config folder. The board writes it; hcom-spawn reads it at every launch
// and LAT's advisor vote at every ballot (skills/local/hcom-spawn/scripts/codex_use.py; keep the two
// alike). A switch is off only when the file plainly says false.
import { readFileSync } from 'node:fs';
import type { CodexUse } from '../board/codex-use.ts';
import { writeJson } from './state-file.ts';

export function readCodexUse(path: string): CodexUse {
	let saved: unknown;
	try {
		saved = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		saved = null;
	}
	const fields = typeof saved === 'object' && saved !== null && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {};
	return { worker: fields.worker !== false, advisor: fields.advisor !== false };
}

/** The switches as they are once `change` is written over what the file says now; throws when the
 *  file cannot be written, leaving it as it was. */
export function writeCodexUse(path: string, change: Partial<CodexUse>): CodexUse {
	const next = { ...readCodexUse(path), ...change };
	writeJson(path, next, '\t');
	return next;
}
