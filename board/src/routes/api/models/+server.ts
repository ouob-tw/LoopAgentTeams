import { json } from '@sveltejs/kit';
import { AGY_AUTOMATION_EFFORTS, type TaskModels } from '#lib/board/automation.ts';
import { getBoard } from '#lib/server/board.ts';
import { modelOptionsNow, reviewModels } from '#lib/server/model-config.ts';
import type { RequestHandler } from './$types';

/** The models the 自動化 form offers now, and the ones a checking agent starts with. */
export const GET: RequestHandler = async () => {
	const { config } = getBoard();
	const { options, notice } = await modelOptionsNow(config);
	return json({
		models: { claude: options.claude.models, codex: options.codex.models, agy: options.agy.models },
		agyEfforts: AGY_AUTOMATION_EFFORTS.filter((effort) => options.agy.efforts.includes(effort)),
		review: await reviewModels(config), notice
	} satisfies TaskModels);
};
