import { getBoard } from '#lib/server/board.ts';

declare const __LAT_COMMIT__: string;

/** The preview board's mark (#1041): the commit it was built from; null on the live board. */
export const load = () => ({ preview: getBoard().config.preview ? { commit: __LAT_COMMIT__ } : null });
