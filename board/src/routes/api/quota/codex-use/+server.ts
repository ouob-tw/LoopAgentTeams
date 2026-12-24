import { json } from '@sveltejs/kit';
import { CODEX_USE_KEYS, type CodexUse } from '#lib/board/codex-use.ts';
import { getBoard } from '#lib/server/board.ts';
import { readCodexUse, writeCodexUse } from '#lib/server/codex-use.ts';
import { exceptionFields, log } from '#lib/server/log.ts';
import type { RequestHandler } from './$types';

/** The two Codex switches as the host file says now (ouob-tw/LoopAgentTeams-work#1073). */
export const GET: RequestHandler = () => json(readCodexUse(getBoard().config.codexUseFile));

/** Turn one switch or both on or off: `{worker?, advisor?}`, booleans only. Only a logged-in device
 *  gets here: not the Morari pass (pass-rules.ts), the test device (test-device.ts) or the preview
 *  board (preview-rules.ts). Answers the switches as now saved, or why not in fixed words. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.entries(body as Record<string, unknown>) : [];
	const valid = fields.length > 0 && fields.every(([key, value]) => (CODEX_USE_KEYS as readonly string[]).includes(key) && typeof value === 'boolean');
	if (!valid) return json({ error: 'invalid_change' }, { status: 400 });
	try {
		return json(writeCodexUse(getBoard().config.codexUseFile, Object.fromEntries(fields) as Partial<CodexUse>));
	} catch (error) {
		log('ERROR', 'quota', 'codex_use_write_failed', exceptionFields(error));
		return json({ error: 'write_failed', reason: '看板無法寫入設定檔' }, { status: 500 });
	}
};
