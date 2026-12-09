import { json } from '@sveltejs/kit';
import { getBoard } from '#lib/server/board.ts';

/** pd's waiting requests as the board last read them (null before the first reading): what the
 *  pages get on their event stream, for a caller with none, such as the Morari pass. */
export const GET = () => json({ pd: getBoard().pd() });
