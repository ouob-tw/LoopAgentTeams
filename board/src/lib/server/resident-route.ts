import { json } from '@sveltejs/kit';
import type { ResidentAction } from '../board/residents.ts';
import { getBoard } from './board.ts';
import { ResidentError } from './residents.ts';

/** One action on a resident agent, for its three routes. The record names where it came from. */
export async function residentAction(id: string, action: ResidentAction, locals: App.Locals): Promise<Response> {
	const source = locals.viaPass ? 'Morari 助理' : locals.device ? `${locals.device.label}（${locals.device.id}）` : '未知裝置';
	try {
		return json(await getBoard().residents.act(id, action, source));
	} catch (error) {
		if (!(error instanceof ResidentError)) throw error;
		return json({ message: error.message }, { status: error.status });
	}
}
