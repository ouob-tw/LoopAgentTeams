/** `fetch` to a test board, on a connection of its own (ouob-tw/LoopAgentTeams-work#791). On a kept
 *  connection, which Node closes after about 6 idle seconds, a request sent just then fails without
 *  reaching the board, and Bun 1.4.5 sends a GET that failed there once more by itself. `keepalive`
 *  comes after the caller's options so that no caller can put a request back on a kept connection. */
export const freshFetch = (url: string, init?: RequestInit) => fetch(url, { ...init, keepalive: false });
