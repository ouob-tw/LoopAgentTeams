/** Where host commands run, as the host-side advice names it: the board folder. Server-only, so no
 *  page sent to a browser can carry a host command (#876). */
export const BOARD_FOLDER = '主機的看板資料夾（board/）';

/** A host command, run from the board folder. */
export const hostCommand = (args: string) => `bun run board ${args}`;
