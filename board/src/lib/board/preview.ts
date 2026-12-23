// What the preview board (#1041) shows and says where it refuses. Client-safe: pages import it.

/** The mark on every page, in the tab title and the home-screen name. */
export const PREVIEW_MARK = '預覽版';
/** Beside an action the preview board refuses. */
export const PREVIEW_NOTE = '請到正式站操作';
export const PREVIEW_REFUSED = `預覽版不能做這個動作，${PREVIEW_NOTE}。`;
export const PREVIEW_UNATTENDED = `預覽版只能用手動模式新建主控，無人模式${PREVIEW_NOTE}。`;

/** Whether this page is the preview board's; set by the root layout. One server is one or the other. */
export const PREVIEW_STATE_DIR = `預覽版的狀態目錄設定錯誤，${PREVIEW_NOTE}新建主控。`;
export const preview = { on: false, commit: '' };
