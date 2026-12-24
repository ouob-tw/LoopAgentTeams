import { json } from '@sveltejs/kit';
import type { ModelChange } from '#lib/board/model-settings.ts';
import { getBoard } from '#lib/server/board.ts';
import { log } from '#lib/server/log.ts';
import { changeModel, modelSettingsNow } from '#lib/server/model-config.ts';
import type { RequestHandler } from './$types';

/** The host's model settings as they are now, for the settings dialog (ouob-tw/LoopAgentTeams-work#1079). */
export const GET: RequestHandler = async () => {
	const answer = await modelSettingsNow(getBoard().config);
	return answer.ok ? json(answer.settings) : json({ reason: answer.reason }, { status: 503 });
};

/** Change one alias or fixed use, or put it back: `{item, model, version}`. A model no list has is
 *  called once first, which spends quota and may take over a minute. Only a logged-in device gets
 *  here: not a pass (pass-rules.ts, line-pass-rules.ts), the test device (test-device.ts) or the
 *  preview board (preview-rules.ts). Answers the settings as now saved, or why they were not. */
export const POST: RequestHandler = async ({ request }) => {
	const body = (await request.json().catch(() => null)) as Partial<ModelChange> | null;
	const { item, model, version } = body ?? {};
	// Work orders are edited in the file only.
	if (typeof item !== 'string' || !/^(models|uses)\.[a-z0-9-]+$/.test(item) || !(model === null || typeof model === 'string') || typeof version !== 'string' || !/^\w+$/.test(version))
		return json({ code: 'invalid', message: '請求格式錯誤' }, { status: 400 });
	const answer = await changeModel(getBoard().config, { item, model, version });
	if (answer.ok) return json(answer.settings);
	log('WARNING', 'model-config', 'model_change_refused', { item, code: answer.refusal.code, reason: answer.refusal.reason ?? null });
	return json(answer.refusal, { status: ['failed', 'unread'].includes(answer.refusal.code) ? 500 : 409 });
};
