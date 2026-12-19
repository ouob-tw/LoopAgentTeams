// Opening an agent when hcom fails for a moment (#657, #954): whether it really started, which
// failures are worth another try, taking away what a failed one left, and the retries.
//
// The board is no agent, so hcom answers it at once, exit code 0, before the client runs. When the
// database is locked as hcom then records the client's process, hcom ends the client, prints the
// error in the new tab and leaves that tab at a shell. Only hcom's list tells: the agent is
// `launch_failed` there, with the error, and stays listed (seen with hcom 0.7.31).
import type { Cut } from './automation-agent.ts';
import type { BoardConfig } from './config.ts';
import { listAgents, stopAgent } from './hcom.ts';
import { closePane, HERDR_CLOSES, keepWorkspaceOpen, openPanes, workspaceTabs } from './herdr.ts';
import { queued } from './send.ts';

/** How often hcom's list is read while a launch may still fail. */
const START_POLL_MS = 300;
/** How often, and how many times, a cleanup step is tried: the lock may hit it too. */
const CLEAN_TRIES = 3;
const CLEAN_POLL_MS = 500;
/** How often a wait before a retry looks for 停止這次 or the time limit. */
const WAIT_LOOK_MS = 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Put in the reason when what a failed launch left could not be taken away: never launched over. */
const NOT_CLEANED = '清不掉這次留下的半開 Agent';

/** Whether another try may work: hcom's database was locked, or it could not open the client's
 *  terminal, unless the client itself is missing or may not be run. */
export function isTransientFailure(reason: string): boolean {
	if (reason.includes(NOT_CLEANED)) return false;
	if (/database is locked/i.test(reason)) return true;
	return /Failed to spawn PTY/i.test(reason) && !/no such file|not found|not installed|permission denied/i.test(reason);
}

/** Wait `ms`, looking every second whether the run was stopped or ran out of time; ends at once then. */
export async function pauseUnlessHalted(ms: number, halted: () => Cut | null): Promise<void> {
	for (let left = ms; left > 0 && !halted(); left -= WAIT_LOOK_MS) await sleep(Math.min(left, WAIT_LOOK_MS));
}

type Tried<T> = ({ ok: true } & T) | { ok: false; reason: string; cut?: Cut };

/** Run `attempt`; when it failed for a moment only (`isTransientFailure`), clean up what that left,
 *  wait and try again, once per wait in `waitsMs`. A stop or the time limit, seen before or during
 *  a wait, ends it at once with `cut`; running out of retries says how many there were. */
export async function launchWithRetry<T>(deps: {
	attempt: () => Promise<Tried<T>>;
	cleanup: () => Promise<string | null>;
	halted?: () => Cut | null;
	waitsMs: readonly number[];
	pause?: (ms: number, halted: () => Cut | null) => Promise<void>;
}): Promise<Tried<T>> {
	const { waitsMs: waits, pause = pauseUnlessHalted, halted = () => null } = deps;
	let result = await deps.attempt();
	for (const wait of waits) {
		if (result.ok || !isTransientFailure(result.reason)) return result;
		let left = await deps.cleanup();
		if (left && !isTransientFailure(left)) return { ok: false, reason: `${result.reason}；${NOT_CLEANED}：${left}` };
		await pause(wait, halted);
		const cut = halted();
		if (cut) return { ok: false, reason: result.reason, cut };
		// The lock hit the cleanup too: it is done again after the wait, before anything is launched.
		if (left && (left = await deps.cleanup())) {
			if (!isTransientFailure(left)) return { ok: false, reason: `${result.reason}；${NOT_CLEANED}：${left}` };
			result = { ok: false, reason: `${result.reason}；清理也遇到：${left}` };
			continue;
		}
		// Looked at again right before launching: a stop during the cleanup is not launched over.
		const late = halted();
		if (late) return { ok: false, reason: result.reason, cut: late };
		result = await deps.attempt();
	}
	if (result.ok || !isTransientFailure(result.reason)) return result;
	// The last launch left its half-opened agent too, and nothing is launched to replace it.
	const left = await deps.cleanup();
	const retried = waits.length ? `已重試 ${waits.length} 次仍失敗，最後一次：` : '';
	return { ok: false, reason: `${retried}${result.reason}${left ? `；${NOT_CLEANED}：${left}` : ''}` };
}

/** Why the agent hcom just named did not start, or null once its client runs. hcom lists it as
 *  `launching` until it has recorded the client's process; one still so after `launchCheckMs`, or
 *  not listed, is left to the wait for it to appear. */
export async function startFailure(config: BoardConfig, name: string): Promise<string | null> {
	const deadline = Date.now() + config.launchCheckMs;
	for (;;) {
		const listed = await listAgents(config);
		if (listed.ok) {
			const agent = listed.agents.find((candidate) => candidate.name === name);
			if (agent?.launchFailed) return agent.launchFailed;
			if (!agent || agent.processStarted || agent.sessionId || agent.status !== 'launching') return null;
		}
		if (Date.now() >= deadline) return null;
		await sleep(START_POLL_MS);
	}
}

/**
 * Take away what a failed launch left: the agent hcom lists under its name, and the tab hcom opened
 * for it in `workspace`, which hcom labels with that name. Only a tab that was not there `before`
 * and that Herdr sees no agent in is closed. Why something is left, or null.
 */
export async function clearFailedLaunch(config: BoardConfig, failed: { name: string | null; workspace: string; before: Set<string> | null; folder: string }): Promise<string | null> {
	const { name } = failed;
	// hcom named none: it opened nothing.
	if (!name) return null;
	let left: string | null = null;
	for (let tried = 0; tried < CLEAN_TRIES; tried++) {
		if (tried) await sleep(CLEAN_POLL_MS);
		left = (await unlist(config, name)) ?? (await closeLeftTab(config, { ...failed, name }));
		if (!left) return null;
	}
	return left;
}

async function unlist(config: BoardConfig, name: string): Promise<string | null> {
	const listed = await listAgents(config);
	if (!listed.ok) return listed.reason;
	const agent = listed.agents.find((candidate) => candidate.name === name);
	if (!agent) return null;
	if (!agent.launchFailed && (agent.processStarted || agent.sessionId)) return `@${name} 其實已經在執行`;
	// `hcom kill` refuses one it recorded no process for.
	const stopped = await stopAgent(config, name);
	if (stopped.failure) return `hcom stop ${stopped.failure}`;
	const after = await listAgents(config);
	if (!after.ok) return after.reason;
	return after.agents.some((candidate) => candidate.name === name) ? `@${name} 還在 hcom 的清單上` : null;
}

async function closeLeftTab(config: BoardConfig, failed: { name: string; workspace: string; before: Set<string> | null; folder: string }): Promise<string | null> {
	const { workspace, before } = failed;
	if (!before) return '啟動前讀不到 Herdr 的分頁清單，分不出哪個分頁是這次開的';
	/** The launch's own tabs: a tag may or may not be in the label, so the name is looked for as a word of it. */
	const leftTabs = async () => {
		const listed = await workspaceTabs(config, workspace);
		if ('reason' in listed) return listed;
		return { ids: listed.tabs.filter((tab) => !before.has(tab.id) && tab.label.split(/[^\p{L}\p{N}_]+/u).includes(failed.name.split('-').at(-1)!)).map((tab) => tab.id) };
	};
	const found = await leftTabs();
	if ('reason' in found) return found.reason;
	if (!found.ids.length) return null;
	const panes = await openPanes(config);
	if ('reason' in panes) return panes.reason;
	for (const pane of panes.panes.filter((candidate) => found.ids.includes(candidate.tab))) {
		if (pane.agent) return `分頁 ${pane.tab} 裡有 Agent 在執行`;
		const why = await queued(HERDR_CLOSES, async () => {
			// Never its workspace with it: the next try opens there.
			const kept = await keepWorkspaceOpen(config, pane.id, failed.folder);
			if ('reason' in kept) return kept.reason;
			const closed = await closePane(config, pane.id);
			return closed.ok ? null : closed.reason;
		});
		if (why) return `關不掉分頁 ${pane.tab}：${why}`;
	}
	const after = await leftTabs();
	if ('reason' in after) return after.reason;
	return after.ids.length ? `分頁 ${after.ids.join('、')} 還開著` : null;
}
