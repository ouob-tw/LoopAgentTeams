// A folder-trust question waiting for the user (#775): the board is about to start a client in a
// folder whose own settings (hooks, MCP servers, pre-approved tools, ...) it will not trust alone.
import type { AgentClient } from './automation.ts';

/** One kind of extra setting a folder holds, with the file it was found in. */
export interface TrustExtra {
	kind: string;
	file: string;
	/** How the card shows `file`: relative to the launch folder, else the full path (`~` for home). */
	shown?: string;
}

export interface TrustConfirmation {
	id: string;
	client: AgentClient;
	folder: string;
	extras: TrustExtra[];
	/** ISO time the question was raised. */
	since: string;
}

export type TrustAnswer = 'trust' | 'cancel';
