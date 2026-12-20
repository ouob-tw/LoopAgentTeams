import { isAbsolute } from 'node:path';
import { json } from '@sveltejs/kit';
import { agyFamilyNames, modelOptionsNow } from '#lib/server/agy-models.ts';
import { getBoard } from '#lib/server/board.ts';
import { launchDefaults } from '#lib/server/client-settings.ts';
import type { RequestHandler } from './$types';

/** What each client uses by default in a folder (`folder`, absolute; the user's settings alone
 *  when left out), as its settings files give it now. */
export const GET: RequestHandler = ({ url }) => {
	const folder = url.searchParams.get('folder') || null;
	if (folder !== null && !isAbsolute(folder)) return json({ error: 'invalid_folder' }, { status: 400 });
	const { config } = getBoard();
	modelOptionsNow(config);
	return json(launchDefaults(folder, undefined, agyFamilyNames(config)));
};
