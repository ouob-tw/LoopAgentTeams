// The Morari pass as the settings show it (server: morari-pass.ts). No pass and no hash here.

/** How one use of the pass ended: let through (`ok` below 400, else `failed`), or refused by the
 *  board's pass rules before any route ran (`refused`). */
export type PassResult = 'ok' | 'failed' | 'refused';

export interface PassUse {
	at: string;
	/** `METHOD /route/id` as the pass rules name it: no address, query or body. */
	action: string;
	result: PassResult;
	status: number;
}

export interface PassStatus {
	state: 'none' | 'active' | 'disabled';
	createdAt: string | null;
	disabledAt: string | null;
	lastUse: PassUse | null;
}

/** A use in a few words: what it did to which address, and how it ended. */
export function passUseText(use: Pick<PassUse, 'action' | 'result' | 'status'>): string {
	const [method, route = ''] = use.action.split(' ');
	const what = `${method === 'GET' ? '讀取' : '操作'} ${route}`;
	const how = use.result === 'ok' ? '成功' : use.result === 'refused' ? '被拒' : `失敗（${use.status}）`;
	return `${what}・${how}`;
}
