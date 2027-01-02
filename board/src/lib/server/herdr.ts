// Which Herdr workspace a controller's new tab opens in. Only where Herdr's panes are matters,
// never the agent state Herdr shows for them. The Herdr 分頁 is the exception: it lists every
// agent Herdr detects, and shows Herdr's state for those hcom does not reach (ADR 0003).
import { spokenPaneRefusal } from './voice-terminal.ts';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, normalize, resolve } from 'node:path';
import type { WorkspaceContents } from '../board/agent-actions.ts';
import type { HerdrPlace } from '../board/format.ts';
import { agyApprovalTail, agyInputText, type AgyTerminal } from '../board/permissions.ts';
import type { KeyInput } from '../board/screen.ts';
import type { HerdrWorkspace } from '../board/types.ts';
import type { BoardConfig } from './config.ts';
import { readAgyAskSession } from './board-asks.ts';
import { parseJsonOutput, runCommand } from './external.ts';
import { listAgents, type AgentList, type HcomAgent } from './hcom.ts';
import { isConnected } from './paused.ts';
import { agySessionInPane } from './held-conversation.ts';
import { mainProject } from './git.ts';
import { exceptionFields, log } from './log.ts';

export type WorkspaceChoice =
	| { ok: true; id: string; label: string; created: boolean }
	| { ok: false; reason: string };

interface Pane {
	workspace_id: string;
	cwd: string;
	foreground_cwd?: string;
}

interface Workspace {
	workspace_id: string;
	number: number;
	label: string;
}

/** Runs one Herdr command and returns its `result`, or why there is none. */
async function herdr(config: BoardConfig, args: string[]): Promise<{ result: Record<string, unknown> } | { reason: string }> {
	const run = await runCommand(config.herdrCommand, args, { timeoutMs: config.herdrTimeoutMs });
	if (run.failure) return { reason: run.failure };
	const parsed = parseJsonOutput<{ result?: unknown } | null>(run, '輸出不是預期的 JSON');
	const result = parsed.ok ? parsed.value?.result : null;
	if (typeof result === 'object' && result !== null) return { result: result as Record<string, unknown> };
	return { reason: '輸出不是預期的 JSON' };
}

const isPane = (value: unknown): value is Pane =>
	typeof (value as Pane)?.workspace_id === 'string' && typeof (value as Pane)?.cwd === 'string';
const isWorkspace = (value: unknown): value is Workspace =>
	typeof (value as Workspace)?.workspace_id === 'string' &&
	typeof (value as Workspace)?.number === 'number' &&
	typeof (value as Workspace)?.label === 'string';

/** Whether a pane's working folder is the scope or inside it. */
function inScope(cwd: string, scope: string): boolean {
	return cwd === scope || cwd.startsWith(scope.endsWith('/') ? scope : `${scope}/`);
}

const resolved = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
};

const isDirectory = (path: string): boolean => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

const fold = (text: string): string => text.toUpperCase().toLowerCase();

/** The workspace label or id the user set for this project (the spawn tool's mapping file), a key
 *  being the project's folder path, or else its folder name. A file that cannot be read sets none. */
function mappedWorkspace(config: BoardConfig, project: string): string | null {
	const { mapFile, home } = config.workspaceChoice;
	try {
		const table: unknown = JSON.parse(readFileSync(mapFile, 'utf8'));
		if (typeof table !== 'object' || table === null || Array.isArray(table)) throw new Error('不是物件');
		let byPath: unknown;
		let byName: unknown;
		for (const [key, value] of Object.entries(table)) {
			if (!key.includes('/')) {
				if (fold(key) === fold(basename(project))) byName = value;
			} else if (normalize(key.replace(/^~(?=\/)/, home)).replace(/(?<=.)\/+$/, '') === project) byPath = value;
		}
		const value = byPath || byName;
		return value ? String(value) : null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log('WARNING', 'board.herdr', 'workspace_mapping_unreadable', { path: mapFile, ...exceptionFields(error) });
		return null;
	}
}

/** The project's own workspace among those listed, in the spawn tool's order: the user's mapping,
 *  one named like the project folder, then the one holding the most of the project's panes where
 *  they are at least half of it, and at least two. The lowest numbered wins a tie. */
async function projectWorkspace(config: BoardConfig, project: string, workspaces: Workspace[], panes: Pane[]): Promise<Workspace | undefined> {
	const ordered = [...workspaces].sort((a, b) => a.number - b.number);
	const wanted = mappedWorkspace(config, project);
	if (wanted !== null) {
		const mapped = ordered.find((workspace) => wanted === workspace.workspace_id || fold(wanted) === fold(workspace.label));
		if (mapped) return mapped;
		log('WARNING', 'board.herdr', 'mapped_workspace_missing', { project, workspace: wanted });
	}
	const named = ordered.find((workspace) => fold(workspace.label) === fold(basename(project)));
	if (named) return named;

	// A pane counts by the folder of the program in front, and by that folder's main project.
	const projects = new Map<string, Promise<string | null>>();
	const projectOf = (folder: string) => {
		let found = projects.get(folder);
		if (!found) projects.set(folder, (found = isDirectory(folder) ? mainProject(folder).then((main) => main ?? resolved(folder)) : Promise.resolve(null)));
		return found;
	};
	const paneProjects = await Promise.all(panes.map((pane) => projectOf(pane.foreground_cwd || pane.cwd)));
	const total = new Map<string, number>();
	const ours = new Map<string, number>();
	panes.forEach((pane, index) => {
		total.set(pane.workspace_id, (total.get(pane.workspace_id) ?? 0) + 1);
		if (paneProjects[index] === project) ours.set(pane.workspace_id, (ours.get(pane.workspace_id) ?? 0) + 1);
	});
	const count = (workspace: Workspace) => ours.get(workspace.workspace_id) ?? 0;
	return ordered
		.filter((workspace) => count(workspace) >= 2 && count(workspace) * 2 >= total.get(workspace.workspace_id)!)
		.sort((a, b) => count(b) - count(a))[0];
}

/** Herdr's pane and workspace lists, or why either cannot be used. */
async function paneAndWorkspaceLists(config: BoardConfig): Promise<{ panes: Pane[]; workspaces: Workspace[] } | { reason: string }> {
	const [panes, workspaces] = await Promise.all([herdr(config, ['pane', 'list']), herdr(config, ['workspace', 'list'])]);
	if ('reason' in panes) return { reason: `讀不到 Herdr 的窗格清單：${panes.reason}` };
	if ('reason' in workspaces) return { reason: `讀不到 Herdr 的工作區清單：${workspaces.reason}` };
	// A list that is not in the expected shape tells nothing about where the project's panes are:
	// taking it as empty would create a workspace the project may already have.
	const paneList = panes.result.panes;
	const workspaceList = workspaces.result.workspaces;
	if (!Array.isArray(paneList) || !paneList.every(isPane)) return { reason: '讀不到 Herdr 的窗格清單：輸出不是預期的格式' };
	if (!Array.isArray(workspaceList) || !workspaceList.every(isWorkspace)) {
		return { reason: '讀不到 Herdr 的工作區清單：輸出不是預期的格式' };
	}
	return { panes: paneList, workspaces: workspaceList };
}

const UNLISTED_REASON = '讀不到 Herdr 的工作區清單：窗格所在的工作區不在清單裡，請再試一次';

/**
 * The workspace a controller or agent of this folder opens in. A `prefer`red workspace that Herdr
 * still lists comes first. In a project (a Git main project, or a plain folder) it is otherwise the
 * one the spawn tool would choose (`projectWorkspace`), else a new one named after the project
 * folder, created without taking the focus. The home folder and temporary folders are no project,
 * nor is a folder that is gone, and the board has no current workspace to stay in: there it is the
 * one holding the most panes inside the folder, else a new one.
 */
export async function chooseWorkspace(config: BoardConfig, folder: string, prefer?: string): Promise<WorkspaceChoice> {
	const lists = await paneAndWorkspaceLists(config);
	if ('reason' in lists) return { ok: false, reason: lists.reason };
	const { panes, workspaces } = lists;
	const preferred = prefer === undefined ? undefined : workspaces.find((workspace) => workspace.workspace_id === prefer);
	if (preferred) return { ok: true, id: preferred.workspace_id, label: preferred.label, created: false };

	const main = await mainProject(folder);
	const real = resolved(folder);
	const { home, temporary } = config.workspaceChoice;
	const noProject = !isDirectory(folder) || (!main && (real === resolved(home) || temporary.some((place) => inScope(real, resolved(place)))));
	const project = noProject ? folder : (main ?? real);
	// The panes of the folder whose workspace the list does not have: the two lists were read at
	// different moments, and the missing one may be the project's.
	const listed = new Set(workspaces.map((workspace) => workspace.workspace_id));
	const unlisted = () => panes.some((pane) => !listed.has(pane.workspace_id) && inScope(pane.cwd, project));

	let best: Workspace | undefined;
	if (noProject) {
		if (unlisted()) return { ok: false, reason: UNLISTED_REASON };
		const counts = new Map<string, number>();
		for (const pane of panes) {
			if (inScope(pane.cwd, project)) counts.set(pane.workspace_id, (counts.get(pane.workspace_id) ?? 0) + 1);
		}
		best = workspaces
			.filter((workspace) => counts.has(workspace.workspace_id))
			.sort((a, b) => counts.get(b.workspace_id)! - counts.get(a.workspace_id)! || a.number - b.number)[0];
	} else best = await projectWorkspace(config, project, workspaces, panes);
	if (best) return { ok: true, id: best.workspace_id, label: best.label, created: false };
	if (unlisted()) return { ok: false, reason: UNLISTED_REASON };
	return createWorkspace(config, project, basename(project) || project);
}

/** A new workspace with this label, its first tab in `cwd`, created without taking the focus. */
export async function createWorkspace(config: BoardConfig, cwd: string, label: string): Promise<WorkspaceChoice> {
	const created = await herdr(config, ['workspace', 'create', '--cwd', cwd, '--label', label, '--no-focus']);
	if ('reason' in created) return { ok: false, reason: `建立 Herdr 工作區失敗：${created.reason}` };
	const id = (created.result.workspace as Partial<Workspace> | undefined)?.workspace_id;
	if (typeof id !== 'string') return { ok: false, reason: '建立 Herdr 工作區失敗：輸出缺少工作區編號' };
	return { ok: true, id, label, created: true };
}

/** The Herdr workspace every automation-launched Agent opens in. */
export const AUTOMATION_WORKSPACE_LABEL = 'AUTOMATION';

let lastEnsure: Promise<unknown> = Promise.resolve();

/**
 * The workspace with exactly this label (the lowest numbered one when Herdr lists several), created
 * with its first tab in `cwd` when none is listed. Calls run one after another, so two launches
 * that both find none never create two. A list that cannot be read creates nothing.
 */
export function ensureWorkspaceByLabel(config: BoardConfig, label: string, cwd: string): Promise<WorkspaceChoice> {
	const run = lastEnsure.then(async (): Promise<WorkspaceChoice> => {
		const workspaces = await herdr(config, ['workspace', 'list']);
		if ('reason' in workspaces) return { ok: false, reason: `讀不到 Herdr 的工作區清單：${workspaces.reason}` };
		const workspaceList = workspaces.result.workspaces;
		if (!Array.isArray(workspaceList) || !workspaceList.every(isWorkspace)) return { ok: false, reason: '讀不到 Herdr 的工作區清單：輸出不是預期的格式' };
		const found = workspaceList.filter((workspace) => workspace.label === label).sort((a, b) => a.number - b.number)[0];
		if (found) return { ok: true, id: found.workspace_id, label, created: false };
		return createWorkspace(config, cwd, label);
	});
	lastEnsure = run.catch(() => undefined);
	return run;
}

/** The AUTOMATION workspace (`ensureWorkspaceByLabel`): where an automation task's Agent, and its
 *  checker Agent, open. `cwd` only holds the first tab of a workspace created now. */
export const automationWorkspace = (config: BoardConfig, cwd: string): Promise<WorkspaceChoice> => ensureWorkspaceByLabel(config, AUTOMATION_WORKSPACE_LABEL, cwd);

/** The label of the workspace with this ID, null when Herdr no longer lists it; or why that
 *  cannot be told. */
export async function workspaceLabel(config: BoardConfig, workspaceId: string): Promise<{ label: string | null } | { reason: string }> {
	const workspaces = await herdr(config, ['workspace', 'list']);
	if ('reason' in workspaces) return { reason: `讀不到 Herdr 的工作區清單：${workspaces.reason}` };
	const workspaceList = workspaces.result.workspaces;
	if (!Array.isArray(workspaceList) || !workspaceList.every(isWorkspace)) return { reason: '讀不到 Herdr 的工作區清單：輸出不是預期的格式' };
	return { label: workspaceList.find((workspace) => workspace.workspace_id === workspaceId)?.label ?? null };
}

/** Whether a pane with this ID is open in Herdr, or why that cannot be told. Only that it exists
 *  counts, never what Herdr says the agent in it is doing. */
export async function paneExists(config: BoardConfig, paneId: string): Promise<{ exists: boolean } | { reason: string }> {
	const panes = await herdr(config, ['pane', 'list']);
	if ('reason' in panes) return { reason: `讀不到 Herdr 的窗格清單：${panes.reason}` };
	const paneList = panes.result.panes;
	if (!Array.isArray(paneList) || !paneList.every((pane) => typeof pane?.pane_id === 'string')) {
		return { reason: '讀不到 Herdr 的窗格清單：輸出不是預期的格式' };
	}
	return { exists: paneList.some((pane) => pane.pane_id === paneId) };
}

/** The label of the tab a held shell is made in before it moves beside its pane: one left by a
 *  board stopped in between says what it is. */
export const HOLD_TAB_LABEL = '看板暫用';

/** A plain shell beside this pane without taking the focus; returns its pane ID, or why there is
 *  none. Herdr sizes a background tab's terminal only when its pane is made, so a split there keeps
 *  half the width for good: the shell is made full size in a tab of its own and moved over
 *  (`moveInShell`). When that does not work, the pane is split. */
export async function splitPane(config: BoardConfig, paneId: string): Promise<{ pane: string } | { reason: string }> {
	const moved = await moveInShell(config, paneId);
	if (moved) return { pane: moved };
	const split = await herdr(config, ['pane', 'split', paneId, '--direction', 'right', '--no-focus']);
	if ('reason' in split) return { reason: `切分 Herdr 窗格失敗：${split.reason}` };
	const id = (split.result.pane as { pane_id?: unknown } | undefined)?.pane_id;
	return typeof id === 'string' ? { pane: id } : { reason: '切分 Herdr 窗格失敗：輸出缺少窗格編號' };
}

/** A shell made in a new tab, in the folder a split would start in, and moved beside the pane; its
 *  tab closes by itself. Null when that does not work, with the tab's pane closed again. */
async function moveInShell(config: BoardConfig, paneId: string): Promise<string | null> {
	const panes = await herdr(config, ['pane', 'list']);
	if ('reason' in panes || !Array.isArray(panes.result.panes)) return null;
	const from = panes.result.panes.find((candidate) => candidate?.pane_id === paneId);
	const cwd = from?.foreground_cwd ?? from?.cwd;
	if (typeof from?.tab_id !== 'string' || typeof from.workspace_id !== 'string' || typeof cwd !== 'string') return null;
	const created = await herdrAct(config, ['tab', 'create', '--workspace', from.workspace_id, '--cwd', cwd, '--label', HOLD_TAB_LABEL, '--no-focus']);
	const made = created.ok ? createdPane(created.stdout) : null;
	if (!made) return null;
	const moved = await herdr(config, ['pane', 'move', made, '--tab', from.tab_id, '--split', 'right', '--target-pane', paneId, '--no-focus']);
	const id = 'reason' in moved ? undefined : (moved.result.move_result as { pane?: { pane_id?: unknown } } | undefined)?.pane?.pane_id;
	// A move can give the pane a new ID while its shell still has the old one in HERDR_PANE_ID, which
	// the client started in it would report: the shell is told first.
	if (typeof id === 'string' && (id === made || (/^[\w:.-]+$/.test(id) && (await herdrAct(config, ['pane', 'run', id, `export HERDR_PANE_ID=${id}`])).ok))) return id;
	await closePane(config, typeof id === 'string' ? id : made);
	return null;
}

/** The tab and workspace of the pane with this ID, null when Herdr does not list it; or why that
 *  cannot be told. */
export async function paneTab(config: BoardConfig, paneId: string): Promise<{ tab: string; workspace: string } | null | { reason: string }> {
	const panes = await herdr(config, ['pane', 'list']);
	if ('reason' in panes) return { reason: `讀不到 Herdr 的窗格清單：${panes.reason}` };
	const paneList = panes.result.panes;
	if (!Array.isArray(paneList)) return { reason: '讀不到 Herdr 的窗格清單：輸出不是預期的格式' };
	const pane = paneList.find((candidate) => candidate?.pane_id === paneId);
	if (!pane) return null;
	if (typeof pane.tab_id !== 'string' || typeof pane.workspace_id !== 'string') return { reason: '讀不到 Herdr 的窗格清單：輸出不是預期的格式' };
	return { tab: pane.tab_id, workspace: pane.workspace_id };
}

/** Every open pane: its tab, and whether Herdr sees an agent in it; or why they cannot be told. */
export async function openPanes(config: BoardConfig): Promise<{ panes: { id: string; tab: string; agent: boolean }[] } | { reason: string }> {
	const panes = await herdr(config, ['pane', 'list']);
	if ('reason' in panes) return { reason: `讀不到 Herdr 的窗格清單：${panes.reason}` };
	const paneList = panes.result.panes;
	if (!Array.isArray(paneList) || !paneList.every((pane) => typeof pane?.pane_id === 'string' && typeof pane?.tab_id === 'string')) {
		return { reason: '讀不到 Herdr 的窗格清單：輸出不是預期的格式' };
	}
	return { panes: paneList.map((pane) => ({ id: pane.pane_id, tab: pane.tab_id, agent: Boolean(pane.agent) })) };
}

/** A workspace's tabs, all of them in the order Herdr shows them, plain terminal tabs included;
 *  or why they cannot be told. */
export async function workspaceTabs(
	config: BoardConfig,
	workspaceId: string
): Promise<{ tabs: { id: string; label: string }[] } | { reason: string }> {
	const tabs = await herdr(config, ['tab', 'list', '--workspace', workspaceId]);
	if ('reason' in tabs) return { reason: `讀不到 Herdr 的分頁清單：${tabs.reason}` };
	const tabList = tabs.result.tabs;
	if (!Array.isArray(tabList) || !tabList.every((tab) => typeof tab?.tab_id === 'string' && typeof tab?.label === 'string')) {
		return { reason: '讀不到 Herdr 的分頁清單：輸出不是預期的格式' };
	}
	return {
		tabs: tabList
			.filter((tab) => tab.workspace_id === undefined || tab.workspace_id === workspaceId)
			.map((tab) => ({ id: tab.tab_id as string, label: tab.label as string }))
	};
}

/** Herdr's words for a pane it does not have. */
const PANE_NOT_FOUND = /\bpane\b.*\bnot found\b/;

/** Sends one request over Herdr's socket and returns its `result`, or why there is none. */
function socketRequest(config: BoardConfig, method: string, params: object): Promise<{ result: unknown } | { reason: string }> {
	return new Promise((resolve) => {
		const socket = createConnection(config.herdrSocket);
		let answer = '';
		const finish = (value: { result: unknown } | { reason: string }) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		const timer = setTimeout(() => finish({ reason: '逾時沒有回應' }), config.herdrTimeoutMs);
		socket.on('error', (error) => finish({ reason: error.message }));
		socket.on('connect', () => socket.write(JSON.stringify({ id: 'lat-board', method, params }) + '\n'));
		// One JSON object per line; lines that are not the answer to this request are skipped.
		socket.on('data', (chunk) => {
			answer += chunk.toString();
			let end: number;
			while ((end = answer.indexOf('\n')) >= 0) {
				const line = answer.slice(0, end);
				answer = answer.slice(end + 1);
				let body;
				try {
					body = JSON.parse(line);
				} catch {
					return finish({ reason: '回應不是預期的 JSON' });
				}
				if (body?.id !== 'lat-board') continue;
				return finish('result' in body ? { result: body.result } : { reason: body.error?.message ?? '回應裡沒有結果' });
			}
		});
	});
}

/**
 * Move the tab holding this pane to the front of its workspace. A resumed controller opens in a
 * new tab, which Herdr adds at the end; the user wants resumed tabs first, where they are easy to
 * find. The other tabs keep their order. Returns why it did not move, or null.
 */
export async function tabToFront(config: BoardConfig, paneId: string): Promise<string | null> {
	const panes = await herdr(config, ['pane', 'list']);
	if ('reason' in panes) return `讀不到 Herdr 的窗格清單：${panes.reason}`;
	const paneList = panes.result.panes;
	const pane = Array.isArray(paneList) ? paneList.find((candidate) => candidate?.pane_id === paneId) : undefined;
	if (typeof pane?.tab_id !== 'string') return '找不到窗格所在的分頁';
	return moveTab(config, pane.tab_id, 0);
}

/** Move a tab to this place among its workspace's tabs, counted from 0; the index counts the tab
 *  being moved too, so 0 is always the front. Returns why it did not move, or null. */
export async function moveTab(config: BoardConfig, tabId: string, index: number): Promise<string | null> {
	const moved = await socketRequest(config, 'tab.move', { tab_id: tabId, insert_index: index });
	return 'reason' in moved ? `移動分頁失敗：${moved.reason}` : null;
}

/** Herdr's workspaces in the order it shows them; or why they cannot be told. */
export async function workspacesInOrder(config: BoardConfig): Promise<{ workspaces: { id: string; label: string }[] } | { reason: string }> {
	const workspaces = await herdr(config, ['workspace', 'list']);
	if ('reason' in workspaces) return { reason: `讀不到 Herdr 的工作區清單：${workspaces.reason}` };
	const workspaceList = workspaces.result.workspaces;
	if (!Array.isArray(workspaceList) || !workspaceList.every(isWorkspace)) return { reason: '讀不到 Herdr 的工作區清單：輸出不是預期的格式' };
	return { workspaces: [...workspaceList].sort((a, b) => a.number - b.number).map((workspace) => ({ id: workspace.workspace_id, label: workspace.label })) };
}

/** Move a workspace to this place among the workspaces, counted as `moveTab` counts tabs (Herdr
 *  0.9.5, tried on a server of its own). Returns why it did not move, or null. */
export async function moveWorkspace(config: BoardConfig, workspaceId: string, index: number): Promise<string | null> {
	const moved = await socketRequest(config, 'workspace.move', { workspace_id: workspaceId, insert_index: index });
	return 'reason' in moved ? `移動工作區失敗：${moved.reason}` : null;
}

/** What runs in a pane: its shell (null when it has none) and the foreground process group. */
export interface PaneProcess {
	shellPid: number | null;
	groupId: number | null;
	foreground: { pid: number; argv: string[] }[];
}

/** What runs in this pane now, over Herdr's socket; or why that cannot be told. */
export async function paneProcess(config: BoardConfig, pane: string): Promise<PaneProcess | { reason: string; missing?: boolean }> {
	const read = await socketRequest(config, 'pane.process_info', { pane_id: pane });
	if ('reason' in read) return { reason: `讀不到它的 Herdr 窗格程序：${read.reason}`, ...(PANE_NOT_FOUND.test(read.reason) && { missing: true }) };
	const info = (read.result as { process_info?: Record<string, unknown> } | null)?.process_info;
	const foreground = info?.foreground_processes;
	const valid = Array.isArray(foreground) && foreground.every((process) => typeof process?.pid === 'number' && Array.isArray(process.argv));
	if (!valid) return { reason: '讀不到它的 Herdr 窗格程序：輸出不是預期的格式' };
	const number = (value: unknown) => (typeof value === 'number' ? value : null);
	return { shellPid: number(info?.shell_pid), groupId: number(info?.foreground_process_group_id), foreground: foreground.map(({ pid, argv }) => ({ pid, argv })) };
}

/** Give a tab this label: `herdr tab rename <tab> <label>`. */
export function renameTab(config: BoardConfig, tabId: string, label: string): Promise<HerdrAct> {
	return herdrAct(config, ['tab', 'rename', tabId, label]);
}

/** Give a resumed client's new tab the label its tab had before it closed. Returns why it was not
 *  renamed, or null. */
export async function restoreTabLabel(config: BoardConfig, tabId: string, label: string | null): Promise<string | null> {
	if (!label) return null;
	const renamed = await renameTab(config, tabId, label);
	return renamed.ok ? null : `改分頁名稱失敗：${renamed.reason}`;
}

/** One agent Herdr detects in a pane, with the names of its workspace and tab. */
export interface HerdrAgent {
	/** Null while Herdr does not know the client's session yet. */
	sessionId: string | null;
	/** An HCOM pane that no longer exists, for a conversation independently found in this pane. */
	agyMovedFrom?: string;
	client: string;
	/** Herdr's own view of what it does: `idle`, `working`, `blocked`, `done` or `unknown`. */
	status: string;
	agyTerminal?: AgyTerminal;
	cwd: string;
	pane: string;
	tab: string;
	workspace: string;
	/** The tab's label, else the terminal's title; null when Herdr gives neither. */
	title: string | null;
	/** The tab's label and place among its workspace's tabs, counted from 1; null when the tab list does not have it. */
	tabPlace: { label: string; position: number } | null;
	workspaceLabel: string | null;
	workspaceNumber: number | null;
}

interface ListedAgent {
	agent: string;
	agent_status: string;
	cwd: string;
	pane_id: string;
	tab_id: string;
	workspace_id: string;
	agent_session?: { value?: unknown } | null;
	terminal_title_stripped?: unknown;
}

const isListedAgent = (value: unknown): value is ListedAgent =>
	['agent', 'agent_status', 'cwd', 'pane_id', 'tab_id', 'workspace_id'].every(
		(field) => typeof (value as Record<string, unknown>)?.[field] === 'string'
	);

/** A fresh terminal status without workspace labels or another HCOM lookup after the read. */
export async function agyStatusInPane(config: BoardConfig, pane: string, sessionId: string): Promise<string | null> {
	const reply = await socketRequest(config, 'agent.list', {});
	if ('reason' in reply) return null;
	const agents = (reply.result as Record<string, unknown> | null)?.agents;
	if (!Array.isArray(agents) || !agents.every(isListedAgent)) return null;
	const rows = agents.filter((agent) => agent.pane_id === pane && agent.agent === 'agy');
	const reported = rows[0]?.agent_session?.value;
	return rows.length === 1 && (!reported || reported === sessionId) ? rows[0].agent_status : null;
}

/** A command approval is a terminal panel, which can appear before Herdr updates the agent status. */
export async function agyTerminalInPane(config: BoardConfig, pane: string): Promise<AgyTerminal> {
	const screen = await readScreen(config, pane, 'detection');
	if ('reason' in screen) return 'unknown';
	// A complete prompt at the bottom is newer than any approval text in scrollback.
	if (agyInputText(screen.text) !== null) return 'clear';
	return agyApprovalTail(screen.text) !== null ? 'waiting' : 'unknown';
}

/** How long the session IDs hcom gave for agy panes are used before hcom's list is read again,
 *  and how soon after one read another may run for a pane it did not cover. */
const AGY_SESSIONS_MS = 2_000;
const AGY_REREAD_MS = 2_000;
const agySessions = new WeakMap<object, { at: number; byPane: Map<string, string>; links: HcomAgent[] }>();
type HcomListRead = { began: number; list: Promise<AgentList> };

/** Herdr detects agy but may report no session for it (#944). Use HCOM's binding or the board
 *  hook's session for the pane's live agy process. */
async function fillAgySessions(config: BoardConfig, agents: HerdrAgent[], hcomRead?: HcomListRead): Promise<HerdrAgent[]> {
	const agy = agents.filter((agent) => agent.client === 'agy');
	if (!agy.length) return agents;
	const now = Date.now();
	let known = agySessions.get(config);
	const fresh = known && now - known.at < AGY_SESSIONS_MS;
	if (hcomRead || (!fresh && !(known && now - known.at < AGY_REREAD_MS))) {
		const at = hcomRead?.began ?? now;
		const listed = await (hcomRead?.list ?? listAgents(config));
		if (listed.ok) {
			known = { at, byPane: new Map(listed.agents.flatMap((agent) => (agent.client === 'agy' && agent.pane && agent.sessionId ? [[agent.pane, agent.sessionId] as const] : []))), links: listed.agents };
			const cached = agySessions.get(config);
			if (!cached || at >= cached.at) agySessions.set(config, known);
		}
	}
	return Promise.all(agents.map(async (agent) => {
		if (agent.client !== 'agy') return agent;
		const pane = await paneProcess(config, agent.pane);
		const native = 'reason' in pane ? null : agySessionInPane(pane.foreground);
		if (native) {
			const links = known?.links.filter((link) => link.client === 'agy' && link.sessionId === native && isConnected(link)) ?? [];
			const old = links.length === 1 ? links[0].pane : null;
			const present = old && old !== agent.pane ? await paneExists(config, old) : null;
			return { ...agent, sessionId: native, ...(old && present && 'exists' in present && !present.exists && { agyMovedFrom: old }) };
		}
		const sessionId = agent.sessionId ?? known?.byPane.get(agent.pane);
		if (sessionId) return { ...agent, sessionId };
		if ('reason' in pane) return agent;
		const links = pane.foreground.map(({ pid }) => readAgyAskSession(config.asksDir, pid)).filter(Boolean);
		return links.length === 1 ? { ...agent, sessionId: links[0] } : agent;
	}));
}

/** Every agent `herdr agent list` reports, across all workspaces, with the labels of `workspace
 *  list` and `tab list`, and every workspace in Herdr's order; or why they cannot be told. An agy
 *  agent without a Herdr session can be identified by HCOM or the board hook. */
export async function listHerdrAgents(
	config: BoardConfig,
	hcomRead?: HcomListRead,
	observeAgy = false
): Promise<{ ok: true; agents: HerdrAgent[]; workspaces: HerdrWorkspace[]; places: Record<string, HerdrPlace> } | { ok: false; reason: string }> {
	const [agents, workspaces, tabs] = await Promise.all([
		socketRequest(config, 'agent.list', {}),
		socketRequest(config, 'workspace.list', {}),
		socketRequest(config, 'tab.list', {})
	]);
	if ('reason' in agents) return { ok: false, reason: `Herdr 的 Agent 清單讀不到：${agents.reason}` };
	if ('reason' in workspaces) return { ok: false, reason: `Herdr 的工作區清單讀不到：${workspaces.reason}` };
	if ('reason' in tabs) return { ok: false, reason: `Herdr 的分頁清單讀不到：${tabs.reason}` };
	const agentList = (agents.result as Record<string, unknown> | null)?.agents;
	const workspaceList = (workspaces.result as Record<string, unknown> | null)?.workspaces;
	const tabList = (tabs.result as Record<string, unknown> | null)?.tabs;
	if (!Array.isArray(agentList) || !agentList.every(isListedAgent)) return { ok: false, reason: 'Herdr 的 Agent 清單不是預期的格式' };
	if (!Array.isArray(workspaceList) || !workspaceList.every(isWorkspace)) return { ok: false, reason: 'Herdr 的工作區清單不是預期的格式' };
	if (!Array.isArray(tabList) || !tabList.every((tab) => typeof tab?.tab_id === 'string' && typeof tab?.label === 'string')) {
		return { ok: false, reason: 'Herdr 的分頁清單不是預期的格式' };
	}
	const workspaceOf = new Map(workspaceList.map((workspace) => [workspace.workspace_id, workspace]));
	const tabLabel = new Map(tabList.map((tab) => [tab.tab_id as string, tab.label as string]));
	// Herdr lists a workspace's tabs in the order it shows them.
	const tabPlace = (tabId: string, workspaceId: string) => {
		const ownTabs = tabList.filter((tab) => tab.workspace_id === undefined || tab.workspace_id === workspaceId);
		const index = ownTabs.findIndex((tab) => tab.tab_id === tabId);
		return index < 0 ? null : { label: ownTabs[index].label as string, position: index + 1 };
	};
	return {
		ok: true,
		places: Object.fromEntries(tabList.map((tab) => {
			const workspace = workspaceOf.get(tab.workspace_id);
			return [tab.tab_id, { workspace: workspace ? { label: workspace.label, number: workspace.number } : null, tab: tabPlace(tab.tab_id, tab.workspace_id) }];
		})),
		workspaces: workspaceList
			.map((workspace) => ({ id: workspace.workspace_id, label: workspace.label, number: workspace.number }))
			.sort((a, b) => a.number - b.number),
		agents: await fillAgySessions(config, agentList.map((agent) => {
			const sessionId = agent.agent_session?.value;
			const workspace = workspaceOf.get(agent.workspace_id);
			const terminalTitle = typeof agent.terminal_title_stripped === 'string' ? agent.terminal_title_stripped : '';
			return {
				sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null,
				client: agent.agent,
				status: agent.agent_status,
				cwd: agent.cwd,
				pane: agent.pane_id,
				tab: agent.tab_id,
				workspace: agent.workspace_id,
				title: tabLabel.get(agent.tab_id) || terminalTitle || null,
				tabPlace: tabPlace(agent.tab_id, agent.workspace_id),
				workspaceLabel: workspace?.label ?? null,
				workspaceNumber: workspace?.number ?? null
			};
		}), hcomRead).then((agents) => observeAgy ? Promise.all(agents.map(async (agent) =>
			agent.client !== 'agy' ? agent : { ...agent, agyTerminal: await agyTerminalInPane(config, agent.pane) }
		)) : agents)
	};
}

/** How a Herdr command that acts on an agent ended: done, or why not in Herdr's words. */
export type HerdrAct = { ok: true } | { ok: false; timedOut: boolean; code: string | null; reason: string };

/** Runs `herdr agent <args>` against one agent. A caller's final input check follows the voice guard. */
export async function agentCommand(config: BoardConfig, args: string[], beforeInput?: () => Promise<string | null>): Promise<HerdrAct> {
	const held = args[0] === 'prompt' || args[0] === 'send-keys' ? await spokenPaneRefusal(config, args[1], args[0] === 'send-keys' && args.length === 3 && args[2] === 'esc') : null;
	if (held) return { ok: false, timedOut: false, code: 'held', reason: held };
	const refusal = beforeInput ? await beforeInput() : null;
	return refusal ? { ok: false, timedOut: false, code: 'before_input', reason: refusal } : herdrAct(config, ['agent', ...args]);
}

/** What of a pane to read: `visible` is what it shows now, scrollback when it is scrolled up;
 *  `detection` is its bottom, wherever it is scrolled to, and does not move it. */
export type ScreenSource = 'visible' | 'detection';

/** The pane as plain text (`herdr pane read <pane> --source <source>`), or why it cannot be read. */
export async function readScreen(config: BoardConfig, pane: string, source: ScreenSource | 'recent', lines?: number, format?: 'ansi'): Promise<{ text: string } | { reason: string }> {
	const run = await runCommand(config.herdrCommand, ['pane', 'read', pane, '--source', source, ...(lines === undefined ? [] : ['--lines', String(lines)]), ...(format ? ['--format', format] : [])], { timeoutMs: config.herdrTimeoutMs });
	return run.failure ? { reason: `讀不到它的 Herdr 畫面：${run.failure}` } : { text: run.stdout };
}

/** How many of a pane's last lines the 終端分頁 gets: more than the tallest box shows, so a box taller
 *  than the pane fills up with earlier lines. A full-screen program has only its own screen to give. */
const SCREEN_LINES = 120;

/** One `pane.read` over Herdr's socket: no process is started, so an open screen can be read often. */
async function paneRead(config: BoardConfig, pane: string, params: { source: 'visible' | 'recent' | 'recent_unwrapped'; format: 'ansi' | 'text'; lines?: number }): Promise<{ text: string } | { reason: string; missing?: boolean }> {
	const read = await socketRequest(config, 'pane.read', { pane_id: pane, ...params });
	if ('reason' in read) return { ...read, ...(PANE_NOT_FOUND.test(read.reason) && { missing: true }) };
	const text = (read.result as { read?: { text?: unknown } } | null)?.read?.text;
	return typeof text === 'string' ? { text } : { reason: '輸出不是預期的格式' };
}

/**
 * The pane's last lines with their colour codes, however far the user scrolled it up in Herdr, without
 * moving it, over Herdr's socket: the `recent` source ends at the pane's bottom row that shows
 * anything. `rows` is how many were asked for. `missing` when Herdr has no such pane any more.
 */
export async function readPaneScreen(config: BoardConfig, pane: string, rows = SCREEN_LINES): Promise<{ text: string; rows: number } | { reason: string; missing?: boolean }> {
	const read = await paneRead(config, pane, { source: 'recent', format: 'ansi', lines: rows });
	return 'reason' in read ? { ...read, reason: `讀不到它的 Herdr 畫面：${read.reason}` } : { text: read.text, rows };
}

/** The pane's last `lines` lines as plain text with the lines it wrapped joined back (the
 *  `recent_unwrapped` source), or why they cannot be read. */
export function readUnwrapped(config: BoardConfig, pane: string, lines: number): Promise<{ text: string } | { reason: string }> {
	return paneRead(config, pane, { source: 'recent_unwrapped', format: 'text', lines });
}

/** How one input fared; `unsure` when it may have been typed. `reason` is always the board's own
 *  words: what was typed may be a password, and a program's words could repeat it. */
export type PaneInputAct = { ok: true } | { ok: false; unsure: boolean; reason: string };

const REFUSED = new Map([
	['pane_not_found', '找不到這個窗格'],
	['invalid_key', 'Herdr 不認得這個按鍵'],
	['invalid_request', 'Herdr 看不懂這個請求']
]);

/**
 * Type one key press or piece of text into the pane over Herdr's socket, text as it is (a terminal
 * escape sequence too): as a command's argument, other processes on the host could read it. Herdr
 * 0.9.5's `pane send-text` and `pane send-keys` type the same bytes. Sent once, never again. Only
 * Herdr's answer to this very request says whether it was typed; without one, or with an error
 * that is none of `REFUSED`, it may have been. A caller's final input check follows the voice guard.
 */
export async function sendPaneInput(config: BoardConfig, pane: string, input: KeyInput, beforeInput?: () => Promise<string | null>): Promise<PaneInputAct> {
	const held = await spokenPaneRefusal(config, pane);
	if (held) return { ok: false, unsure: false, reason: held };
	// As a command, which cannot carry one.
	if ('text' in input && input.text.includes('\0')) return { ok: false, unsure: false, reason: '文字含有 NUL 字元' };
	const refusal = beforeInput ? await beforeInput() : null;
	if (refusal) return { ok: false, unsure: false, reason: refusal };
	const id = randomUUID();
	// Half a surrogate pair becomes U+FFFD, as in a command's argument.
	const request = 'key' in input ? { id, method: 'pane.send_keys', params: { pane_id: pane, keys: [input.key] } } : { id, method: 'pane.send_text', params: { pane_id: pane, text: input.text.toWellFormed() } };
	return new Promise((resolve) => {
		const socket = createConnection(config.herdrSocket);
		let connected = false;
		let answer = '';
		const finish = (act: PaneInputAct) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(act);
		};
		const lost = () => finish(connected ? { ok: false, unsure: true, reason: '沒有收到完整回應' } : { ok: false, unsure: false, reason: '連不到 Herdr' });
		const timer = setTimeout(() => finish({ ok: false, unsure: true, reason: '逾時沒有回應' }), config.herdrTimeoutMs);
		socket.setEncoding('utf8');
		socket.on('error', lost);
		socket.on('close', lost);
		socket.on('connect', () => {
			connected = true;
			socket.write(JSON.stringify(request) + '\n');
		});
		// One JSON object per line; a line for another request says nothing about this one.
		socket.on('data', (chunk) => {
			answer += chunk;
			let end: number;
			while ((end = answer.indexOf('\n')) >= 0) {
				const line = answer.slice(0, end);
				answer = answer.slice(end + 1);
				let body;
				try {
					body = JSON.parse(line);
				} catch {
					return lost();
				}
				if (body?.id !== id) continue;
				if (body.error) {
					const { code } = body.error;
					const reason = REFUSED.get(code);
					if (reason) return finish({ ok: false, unsure: false, reason });
					// Not the code: it may be what was typed, or a piece of it from an earlier request.
					log('WARNING', 'board.herdr', 'pane_input_unknown_error');
					return finish({ ok: false, unsure: true, reason: '回了不認得的錯誤' });
				}
				return body.result ? finish({ ok: true }) : lost();
			}
		});
	});
}

/** Scrolls the pane to its bottom over Herdr's socket, so no key reaches what runs in it (Herdr
 *  0.9.5: `send-keys` has no key for it, and the keys it does send leave the pane scrolled). Returns
 *  why it did not, or null. */
export async function scrollToBottom(config: BoardConfig, pane: string): Promise<string | null> {
	const scrolled = await socketRequest(config, 'pane.scroll', { pane_id: pane, offset_from_bottom: 0 });
	return 'reason' in scrolled ? `Herdr 沒有把它捲到最下方：${scrolled.reason}` : null;
}

/** Closes a pane and what runs in it: `herdr pane close <pane>`. */
export function closePane(config: BoardConfig, pane: string): Promise<HerdrAct> {
	return herdrAct(config, ['pane', 'close', pane]);
}

/** The queue every close that may take a workspace's last pane runs in, agents' and whole
 *  workspaces': two closes at once would each see the other's pane still there. */
export const HERDR_CLOSES = 'herdr-closes';

/** The label of the tab the board opens so a workspace outlives its last agent. */
export const KEEP_TAB_LABEL = 'CMD';

/** The workspace of the pane with this ID and how many panes it has, plain terminals the board
 *  does not show included; null when Herdr does not list the pane; or why that cannot be told. */
export async function paneWorkspace(config: BoardConfig, paneId: string): Promise<{ workspace: string; panes: number } | null | { reason: string }> {
	const panes = await herdr(config, ['pane', 'list']);
	if ('reason' in panes) return { reason: `讀不到 Herdr 的窗格清單：${panes.reason}` };
	const paneList = panes.result.panes;
	if (!Array.isArray(paneList) || !paneList.every((pane) => typeof pane?.pane_id === 'string' && typeof pane?.workspace_id === 'string')) {
		return { reason: '讀不到 Herdr 的窗格清單：輸出不是預期的格式' };
	}
	const pane = paneList.find((candidate) => candidate.pane_id === paneId);
	if (!pane) return null;
	return { workspace: pane.workspace_id, panes: paneList.filter((candidate) => candidate.workspace_id === pane.workspace_id).length };
}

/**
 * Herdr closes a workspace with its last pane. Before that pane closes, open a plain terminal tab
 * labelled `CMD` in `cwd` there (Herdr uses the home folder when `cwd` is gone), without taking the
 * focus, so the workspace keeps its name and place. Nothing is opened while other panes stay, or
 * for a pane Herdr does not list. Returns whether it opened one, with its pane (null when Herdr's
 * answer does not tell) so it can be taken back, or why the workspace may not be kept.
 */
export async function keepWorkspaceOpen(config: BoardConfig, paneId: string, cwd: string): Promise<{ opened: boolean; pane?: string | null } | { reason: string }> {
	const place = await paneWorkspace(config, paneId);
	if (place === null) return { opened: false };
	if ('reason' in place) return { reason: `${place.reason}，無法確認它是不是工作區最後一個窗格` };
	if (place.panes > 1) return { opened: false };
	const created = await herdrAct(config, ['tab', 'create', '--workspace', place.workspace, '--cwd', cwd, '--label', KEEP_TAB_LABEL, '--no-focus']);
	return created.ok ? { opened: true, pane: createdPane(created.stdout) } : { reason: `開 ${KEEP_TAB_LABEL} 分頁${created.timedOut ? created.reason : `失敗：${created.reason}`}` };
}

/** The pane of the tab a `tab create` made, from its answer; null when it does not tell. */
function createdPane(stdout: string): string | null {
	try {
		const id = JSON.parse(stdout)?.result?.root_pane?.pane_id;
		return typeof id === 'string' ? id : null;
	} catch {
		return null;
	}
}

/** What closing a workspace takes with it: its label, how many agents Herdr detects in it and how
 *  many tabs it has (plain terminal tabs included), and whether the board's own pane is in it. Null
 *  when Herdr no longer lists it; or why that cannot be told. */
export async function workspaceContents(
	config: BoardConfig,
	workspaceId: string
): Promise<WorkspaceContents | null | { reason: string }> {
	const [label, tabs, agents, own] = await Promise.all([
		workspaceLabel(config, workspaceId),
		workspaceTabs(config, workspaceId),
		herdr(config, ['agent', 'list']),
		config.ownPane === null ? null : paneWorkspace(config, config.ownPane)
	]);
	if ('reason' in label) return label;
	if (label.label === null) return null;
	if ('reason' in tabs) return tabs;
	if ('reason' in agents) return { reason: `讀不到 Herdr 的 Agent 清單：${agents.reason}` };
	const agentList = agents.result.agents;
	if (!Array.isArray(agentList) || !agentList.every((agent) => typeof agent?.workspace_id === 'string')) {
		return { reason: '讀不到 Herdr 的 Agent 清單：輸出不是預期的格式' };
	}
	if (own !== null && 'reason' in own) return own;
	return {
		label: label.label,
		agents: agentList.filter((agent) => agent.workspace_id === workspaceId).length,
		tabs: tabs.tabs.length,
		own: own?.workspace === workspaceId
	};
}

/** Closes a workspace and everything in it: `herdr workspace close <workspace>`. */
export function closeWorkspace(config: BoardConfig, workspaceId: string): Promise<HerdrAct> {
	return herdrAct(config, ['workspace', 'close', workspaceId]);
}

/**
 * Runs a Herdr command that acts on something. Herdr answers a request it refuses with JSON on
 * standard error, `{"error":{"code","message"}}`; its message is the reason given.
 */
async function herdrAct(config: BoardConfig, args: string[]): Promise<Exclude<HerdrAct, { ok: true }> | { ok: true; stdout: string }> {
	const run = await runCommand(config.herdrCommand, args, { timeoutMs: config.herdrTimeoutMs });
	if (!run.failure) return { ok: true, stdout: run.stdout };
	let error: { code?: unknown; message?: unknown } | undefined;
	try {
		error = JSON.parse(run.stderr.trim())?.error;
	} catch {
		// Not Herdr's own answer: the command's last line is the reason.
	}
	return {
		ok: false,
		timedOut: run.timedOut,
		code: typeof error?.code === 'string' ? error.code : null,
		reason: typeof error?.message === 'string' && error.message ? error.message : run.failure
	};
}
