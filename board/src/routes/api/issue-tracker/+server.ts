import { isAbsolute } from 'node:path';
import { json } from '@sveltejs/kit';
import { expandHome } from '#lib/server/automation.ts';
import { getBoard } from '#lib/server/board.ts';
import { issueTracker } from '#lib/server/issue-tracker.ts';
import type { RequestHandler } from './$types';

/** The tracker of the project `folder` (absolute, or from `~` as an automation task may have it) is
 *  in, for linking the ticket numbers its agents write; null when the project names none, or its
 *  newest number has never been read. */
export const GET: RequestHandler = async ({ url }) => {
	const folder = expandHome(url.searchParams.get('folder') ?? '');
	if (!isAbsolute(folder) || folder.includes('\0')) return json({ error: 'invalid_folder' }, { status: 400 });
	return json({ tracker: await issueTracker(getBoard().config, folder) });
};
