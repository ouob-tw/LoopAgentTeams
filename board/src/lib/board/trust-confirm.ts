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

/**
 * Which launch raised a question, so the page that started it can show it in place (#941):
 * `controller` is a controller launch with its roster card (the launch's id), `agent` a plain agent
 * from a Herdr workspace's new-agent form (null when the launch named no existing workspace),
 * `task` an automation task's run. `other` is a launch no page started (a restart for a model
 * switch); the new-controller page shows it.
 */
export type TrustOrigin =
	| { kind: 'controller'; launchId: string }
	| { kind: 'agent'; launchId: string; workspace: string | null }
	| { kind: 'task'; taskId: string }
	| { kind: 'other' };

export interface TrustConfirmation {
	id: string;
	origin: TrustOrigin;
	client: AgentClient;
	folder: string;
	extras: TrustExtra[];
	/** ISO time the question was raised. */
	since: string;
}

export type TrustAnswer = 'trust' | 'cancel';

/** The questions the given origin raised, oldest first. */
export function trustFrom(waiting: readonly TrustConfirmation[], match: (origin: TrustOrigin) => boolean): TrustConfirmation[] {
	return waiting.filter((item) => match(item.origin));
}

/** The questions the new-controller page shows: a controller launch's and those no page started. */
export const onLaunchPage = (origin: TrustOrigin) => origin.kind === 'controller' || origin.kind === 'other' || (origin.kind === 'agent' && origin.workspace === null);

/** The questions the new-agent form of this Herdr workspace shows. */
export const onWorkspacePage = (workspace: string) => (origin: TrustOrigin) => origin.kind === 'agent' && origin.workspace === workspace;

/** The questions this automation task's page shows. */
export const onTaskPage = (taskId: string) => (origin: TrustOrigin) => origin.kind === 'task' && origin.taskId === taskId;

/** What waits for an answer, by where the yellow mark goes: roster launch cards, Herdr workspaces, automation tasks. */
export function trustWaits(waiting: readonly TrustConfirmation[]): { launches: Set<string>; workspaces: Set<string>; tasks: Set<string> } {
	const marks = { launches: new Set<string>(), workspaces: new Set<string>(), tasks: new Set<string>() };
	for (const { origin } of waiting) {
		if (origin.kind === 'controller') marks.launches.add(origin.launchId);
		else if (origin.kind === 'agent' && origin.workspace !== null) marks.workspaces.add(origin.workspace);
		else if (origin.kind === 'task') marks.tasks.add(origin.taskId);
	}
	return marks;
}

/** The roster's and the lists' word for what waits. */
export const TRUST_WAIT_TAG = '等你確認資料夾';
