import { isAbsolute, resolve } from 'node:path';
import { json } from '@sveltejs/kit';
import { isLaunchClient, TAB_NAME_MAX, WORKSPACE_NAME_MAX, type LaunchRequest, type WorkspacePick } from '#lib/board/launch.ts';
import { offered } from '#lib/board/models.ts';
import { PREVIEW_STATE_DIR, PREVIEW_UNATTENDED } from '#lib/board/preview.ts';
import { getBoard } from '#lib/server/board.ts';
import { listLaunches, startLaunch } from '#lib/server/launch.ts';
import { modelOptionsNow } from '#lib/server/model-config.ts';
import { typedText } from '#lib/server/send.ts';
import type { UnattendedMode } from '#lib/board/unattended.ts';
import type { RequestHandler } from './$types';

/** A name as a tab or workspace title takes it: one line, no longer than `max`; undefined when it
 *  is not that. */
function titleText(value: unknown, max: number): string | undefined {
	if (typeof value !== 'string') return undefined;
	const name = value.trim();
	return name.length > max || /[\r\n]/.test(name) ? undefined : name;
}

/** A plain agent's tab name as the form sends it; undefined when it is not that. */
function agentPart(value: unknown): LaunchRequest['agent'] | undefined {
	if (value === undefined || value === null) return null;
	// One line in a tab's title, short enough for Herdr's tab bar.
	const tabName = titleText((value as Record<string, unknown>).tabName, TAB_NAME_MAX);
	if (tabName === undefined) return undefined;
	// The form's own workspace, where a folder-trust question is shown (#941); anything else is left out.
	const from = (value as Record<string, unknown>).from;
	return typeof from === 'string' && from ? { tabName, from } : { tabName };
}

/** The workspace as the form chose it; null when none was sent, undefined when it is not one. */
function workspacePart(value: unknown): WorkspacePick | null | undefined {
	if (value === undefined || value === null) return null;
	const { kind, id, label } = value as Record<string, unknown>;
	if (kind === 'auto') return { kind };
	if (kind === 'existing') return typeof id === 'string' && id ? { kind, id } : undefined;
	if (kind !== 'new') return undefined;
	const name = titleText(label, WORKSPACE_NAME_MAX);
	return name ? { kind, label: name } : undefined;
}

/** Start a new controller, or a plain agent in a Herdr workspace. Every attempt that was made
 *  answers with its sent-log entry. */
export const POST: RequestHandler = async ({ request, locals }) => {
	const body: Partial<Record<keyof LaunchRequest, unknown>> | null = await request.json().catch(() => null);
	const { client, folder, text, gitInit, model = null, effort = null, mode = null } = body ?? {};
	const agent = agentPart(body?.agent);
	const workspace = workspacePart(body?.workspace);
	const board = getBoard();
	if (
		agent === undefined ||
		workspace === undefined ||
		// A plain agent opens where the form says; a controller goes to its project's by default.
		(agent && !workspace) ||
		!isLaunchClient(client) ||
		typeof folder !== 'string' ||
		!isAbsolute(folder) ||
		typeof text !== 'string' ||
		// A controller's first message follows the LAT start command; a plain agent may get none.
		(!agent && !typedText(text).trim()) ||
		typeof gitInit !== 'boolean' ||
		// The board never runs `git init` for a plain agent.
		(agent && gitInit) ||
		// A controller's first round starts manual or unattended (#656); a plain agent has no mode.
		(mode !== null && (agent || (mode !== 'manual' && mode !== 'unattended'))) ||
		(model !== null && typeof model !== 'string') ||
		(effort !== null && typeof effort !== 'string') ||
		!offered((await modelOptionsNow(board.config)).options[client], { model, effort })
	) {
		return json({ error: 'invalid_launch' }, { status: 400 });
	}
	// The preview board starts controllers in manual mode only (#1041).
	if (board.config.preview && mode === 'unattended') return json({ ok: false, error: 'preview', reason: PREVIEW_UNATTENDED }, { status: 403 });
	// From any other folder the new controller would not see that it was started in manual mode.
	const { preview, stateDir, peerStateDir } = board.config;
	if (preview && !agent && resolve(stateDir) !== `${peerStateDir}-preview`) return json({ ok: false, error: 'preview', reason: PREVIEW_STATE_DIR }, { status: 403 });
	const result = await startLaunch(
		board,
		{
		client,
		folder,
		text,
		gitInit,
		model,
		effort,
		agent,
		workspace: workspace ?? { kind: 'auto' },
		// A controller sent without one starts manual.
		...(agent ? {} : { mode: (mode ?? 'manual') as UnattendedMode })
		},
		// The LINE agent pass starts controllers only where nothing has to be created or trusted.
		{ existingOnly: locals.via === 'line' }
	);
	return json(result.body, { status: result.status });
};

/** The folders to choose from and the recent launches with where they stand. */
export const GET: RequestHandler = async () => json(await listLaunches(getBoard()));
