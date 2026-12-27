// What an agent task's run does through the board (`automation-agent.ts`): it opens its agent by
// the new-agent launch flow, reads hcom's list, the conversation and the Herdr screen, closes the
// agent by the board's close flow, and reads which provider a Codex run's own session goes through
// (CPA or not, #710), through the helper. It never touches a Codex account.
import { readFile } from 'node:fs/promises';
import { isAssistantReply } from '../board/transcript.ts';
import { agyAtInput, agyHeld, agyWorkingFolder, currentAgyState, findAgy, prepareAgyResume, resumeAgy } from './agy-resume.ts';
import { closeAgent, sendToAgent } from './agent-control.ts';
import type { AgentHost, Cut, EventAttempt } from './automation-agent.ts';
import type { Board } from './board.ts';
import { backgroundGoesOn } from './claude-background.ts';
import type { BoardConfig } from './config.ts';
import { killAgent, launchBlocked, listAgents, resumeAgent, sendMessage, stopAgent } from './hcom.ts';
import { readProvider, readTranscript } from './helper.ts';
import { automationWorkspace, readScreen } from './herdr.ts';
import { startLaunch } from './launch.ts';
import { markUnderWay } from './peer-records.ts';
import { launchWithRetry } from './launch-retry.ts';
import { keepPermission } from './permission.ts';
import { reserveAgyInput } from './agy-input.ts';
import { EXIT_WAIT_MS, POLL_MS } from './client-exit.ts';
import { stillRuns } from './untracked-stop.ts';
import { readPauses, isEventWait } from './paused.ts';
import { queued, tryInject } from './send.ts';
import { eventMessageOutcome, transcriptHasMessage } from './wake-message.ts';

/** The sender an event task's message to its controller carries (#764). */
export const EVENT_SENDER = 'lat-board';

/** hcom's launch failed on its own database lock (#657): the wait before each retry, so at most three. */
export const LAUNCH_LOCK_WAITS_MS: readonly number[] = [60_000, 120_000, 240_000];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

type Launched = { name: string; workspace: string | null };

/** The agent a failed launch left: same tag, listed by hcom, no terminal. `hcom kill` ends it;
 *  when that fails (hcom has no process tracked for it), `hcom stop`. Why one is left, or null. */
export async function closeHalfLaunched(config: BoardConfig, tag: string): Promise<string | null> {
	const listed = await listAgents(config);
	if (!listed.ok) return listed.reason;
	for (const agent of listed.agents.filter((agent) => agent.tag === tag && !agent.pane)) {
		const killed = await killAgent(config, agent.name);
		if (killed.failure) {
			const stopped = await stopAgent(config, agent.name);
			if (stopped.failure) return `${agent.name}：hcom kill ${killed.failure}；hcom stop ${stopped.failure}`;
		}
	}
	const after = await listAgents(config);
	if (!after.ok) return after.reason;
	const left = after.agents.find((agent) => agent.tag === tag && !agent.pane);
	return left ? `${left.name} 還在 hcom 的清單上` : null;
}

/** The host every agent task's run goes through; `board` is read when a run first needs it. */
export function boardAgentHost(config: BoardConfig, board: () => Board, retry: { waitsMs?: readonly number[]; pause?: (ms: number, halted: () => Cut | null) => Promise<void> } = {}): AgentHost {
	/** `hcom r`, unless the other board is at this conversation, and announced to it meanwhile. */
	async function resumeAnnounced(sessionId: string, client: string, herdrWorkspace: string, prompt: string, extraArgs: string[] = [], event?: EventAttempt) {
		const agy = client === 'agy' ? await prepareAgyResume(board(), sessionId) : null;
		if (agy && 'refuse' in agy) return { refused: agy.refuse };
		const busy = board().peerBusy(sessionId, null, client === 'agy');
		if (busy) return { refused: busy };
		let done: ReturnType<typeof markUnderWay>;
		try {
			done = markUnderWay(config, sessionId, 'resume', client === 'agy');
		} catch (error) {
			return { refused: `寫不進送出紀錄，沒有接回：${(error as Error).message}` };
		}
		const resumed = agy
			? await resumeAgy(board(), agy, { herdrWorkspace, prompt, extraArgs: [...agy.args, ...extraArgs], markId: done.id, event, folder: event?.folder })
			: await resumeAgent(config, { client, sessionId, herdrWorkspace, prompt, extraArgs });
		// One that may still come up is left announced, for the launch wait.
		if (agy || resumed.outcome === 'started' || resumed.outcome === 'failed') done();
		return resumed;
	}
	return {
		pollMs: config.automationAgentPollMs,
		async launch(spec) {
			// Always the AUTOMATION workspace, made first when Herdr has none; the folder stays the task's.
			const place = await automationWorkspace(config, spec.folder);
			if (!place.ok) return { ok: false, reason: place.reason };
			// The run retries by itself, minutes apart and stoppable: the launch does not on top of it.
			const attempt = async (): Promise<({ ok: true } & Launched) | { ok: false; reason: string }> => {
				const { body } = await startLaunch(board(), {
					client: spec.client,
					folder: spec.folder,
					text: spec.prompt,
					gitInit: false,
					workspace: { kind: 'existing', id: place.id },
					agent: { tabName: '', tag: spec.tag },
					model: spec.model,
					effort: spec.effort
				}, { taskId: spec.taskId, retryWaitsMs: [] });
				if (!body.ok) return { ok: false, reason: body.reason ?? '原因不明' };
				const name = body.entry?.hcomName;
				if (!name) return { ok: false, reason: 'hcom 沒有給 Agent 名稱，無法追蹤這次執行；請到 Herdr 分頁查看並自行關閉' };
				return { ok: true, name, workspace: body.entry?.herdrWorkspace ?? null };
			};
			return launchWithRetry<Launched>({ attempt, cleanup: () => closeHalfLaunched(config, spec.tag), halted: spec.halted, waitsMs: LAUNCH_LOCK_WAITS_MS, ...retry });
		},
		async list() {
			const listed = await listAgents(config);
			if (!listed.ok) return listed;
			return { ok: true, agents: listed.agents.map(({ name, sessionId, pane, status, tag }) => ({ name, sessionId, pane, status, tag: tag ?? null })) };
		},
		async lastReply(client, sessionId) {
			const read = await readTranscript(config, client, sessionId);
			if (!read.ok) return { ok: false, reason: read.reason };
			const items = read.page.items;
			const reply = items.findLast(isAssistantReply);
			const time = reply?.time ? Date.parse(reply.time) : NaN;
			return { ok: true, text: reply?.text ?? null, seq: reply?.seq ?? -1, time: Number.isNaN(time) ? null : time };
		},
		async repliesAfter(client, sessionId, seq) {
			const read = await readTranscript(config, client, sessionId);
			if (!read.ok) return { ok: false, reason: read.reason };
			return { ok: true, replies: read.page.items.flatMap((item) => (isAssistantReply(item) && item.seq > seq ? [{ text: item.text, seq: item.seq }] : [])) };
		},
		async position(client, sessionId) {
			const read = await readTranscript(config, client, sessionId);
			return read.ok ? { ok: true, seq: read.page.items.at(-1)?.seq ?? -1 } : { ok: false, reason: read.reason };
		},
		provider: (client, sessionId) => readProvider(config, client, sessionId),
		async backgroundGoesOn(sessionId) {
			const read = await readTranscript(config, 'claude', sessionId);
			if (!read.ok) return false;
			try {
				return backgroundGoesOn(await readFile(read.path, 'utf8'));
			} catch {
				return false;
			}
		},
		async transcript(client, sessionId) {
			const read = await readTranscript(config, client, sessionId);
			return read.ok ? read.path : null;
		},
		async inputAfter(client, sessionId, seq) {
			const read = await readTranscript(config, client, sessionId);
			if (!read.ok) return null;
			// Typed in (the terminal, or the board's own send) or the question panel's answer (hcom
			// sender lat-panel, #678); other agents' hcom messages and hook prompts are not the user's input.
			const input = read.page.items.find((item) => item.seq > seq && (item.kind === 'user' || (item.kind === 'tool' && item.name === 'lat-panel')));
			if (!input) return null;
			return { text: input.kind === 'tool' ? input.detail || input.label : input.text, seq: input.seq };
		},
		async send(sessionId, text) {
			const sent = await sendToAgent(board(), sessionId, text);
			return sent.body.ok ? null : (sent.body.reason ?? '沒有送到');
		},
		async screen(pane) {
			const read = await readScreen(config, pane, 'detection');
			return 'text' in read ? read.text : null;
		},
		launchBlocked: (name, since) => launchBlocked(config, name, since),
		async close({ sessionId, name }) {
			let why = '';
			if (sessionId) {
				const closed = await closeAgent(board(), sessionId);
				if (closed.body.ok) return null;
				why = closed.body.reason ?? '';
			}
			// Not closable from the Herdr tab (not listed there): hcom ends it.
			const killed = await killAgent(config, name);
			return killed.failure ? `關不掉這個 Agent：${why ? `${why}；` : ''}hcom kill ${killed.failure}` : null;
		},
		inTurn: queued,
		async resumeController(sessionId, client, workspace, prompt, event) {
			const fail = (reason: string) => ({ outcome: 'failed' as const, name: null, reason });
			const observe = async (name: string | null, reason: string | null) => {
				const at = event?.inputAt();
				if (at === undefined || !event) return fail(reason ?? '訊息沒有送出，請查看後再重試。');
				const outcome = await eventMessageOutcome(board(), sessionId, name, prompt, at, event.current);
				if (outcome === 'delivered') return { outcome: 'started' as const, name, reason: null, transcriptAttempt: event.id };
				if (outcome === 'lost') return fail('agy 在收到事件訊息前已結束，請重試接手。');
				return { outcome: 'pending' as const, name, reason: reason ?? '還無法確認對話已收到事件訊息，請查看後再重試。' };
			};
			if (event) {
				let unreadable = false;
				for (const prior of event.previous) {
					const delivered = await transcriptHasMessage(board(), 'agy', sessionId, prior.text, prior.at, Date.now() + 1_000);
					if (delivered && event.current()) return { outcome: 'started', name: null, reason: null, transcriptAttempt: prior.id };
					if (delivered === null) unreadable = true;
				}
				if (unreadable) return { outcome: 'pending', name: null, reason: '讀不到對話，無法確認上一次是否已送達，請查看後再重試。' };
				const deadline = Date.now() + EXIT_WAIT_MS;
				while (event.closing && stillRuns(event.closing)) {
					if (!event.current() || Date.now() >= deadline)
						return fail('原本的 agy 還在關閉，請到 Herdr 確認後再重試。');
					await new Promise((resolve) => setTimeout(resolve, POLL_MS));
				}
				const live = await findAgy(board(), sessionId, true);
				if ('unsure' in live) return fail(live.unsure);
				const pause = readPauses(config.pausedDir).get(sessionId);
				if (pause && (!isEventWait(pause) || pause.task_id !== event.taskId))
					return fail('主控正在暫停通訊或等待另一個事件任務，請在看板確認後再重試。');
				if (!event.current()) return fail('事件任務已變更，請重新整理。');
				if ('pane' in live) {
					const held = await agyHeld(board(), sessionId);
					if (held) return fail(held);
					const check = async (inputPrefix?: string) => {
						const ready = await agyAtInput(board(), sessionId, { expected: live, requireGuard: true, requireListening: true, inputPrefix });
						if ('refuse' in ready) return ready.refuse;
						if (agyWorkingFolder(ready) !== event.folder || (workspace && ready.workspace !== workspace))
							return '原主控所在的工作資料夾或工作區已變更，請到 Herdr 查看。';
						if (!currentAgyState(config, sessionId, ready)) return '無法確認原主控目前的權限模式，請到 Herdr 查看。';
						return event.current() ? board().peerBusy(sessionId, ready.name, true) : '事件任務已變更，請重新整理。';
					};
					const refuse = await check();
					if (refuse) return fail(refuse);
					if (!live.name) return fail('原主控尚未接上 HCOM，請先恢復通訊。');
					const input = reserveAgyInput(config, sessionId, live, 'message', event.id);
					if ('refuse' in input || !input.sending()) return fail('無法留下送出紀錄，請查看後重試。');
					if (!event.sending()) {
						input.release();
						return fail('事件任務已變更，沒有送出。');
					}
					const delivered = await tryInject(config, live.name, prompt, check);
					if (delivered?.unsure) input.unknown();
					else input.release();
					if (delivered && !delivered.unsure) return fail(delivered.reason);
					return observe(live.name, delivered?.reason ?? null);
				}
			}
			if (!workspace) return { outcome: 'failed', name: null, reason: '不知道原主控開在哪個 Herdr 工作區' };
			// Nobody watches this resume: it comes back in the permission mode it had when it closed.
			const resumed = await resumeAnnounced(sessionId, client, workspace, prompt, await keepPermission(config, client, sessionId), event);
			if ('refused' in resumed) return { outcome: 'failed', name: null, reason: resumed.refused };
			if (event && event.inputAt() !== undefined && !resumed.unsent)
				return observe(resumed.hcomName, resumed.reason);
			if (event && resumed.outcome === 'started')
				return fail(resumed.reason ?? '訊息沒有送出，請查看後再重試。');
			return { outcome: resumed.outcome === 'started' ? 'started' : resumed.outcome === 'failed' ? 'failed' : 'pending', name: resumed.hcomName, reason: resumed.reason };
		},
		async message(name, text, sessionId) {
			const held = sessionId ? await agyHeld(board(), sessionId) : null;
			if (held) return { ok: false, reason: held, unsure: false };
			const sent = await sendMessage(config, name, text, EVENT_SENDER);
			return sent.ok ? sent : { ok: false, reason: sent.reason, unsure: sent.timedOut };
		},
		async resume(sessionId, client, workspace, prompt) {
			if (!workspace) return '不知道它原本開在哪個 Herdr 工作區';
			const resumed = await resumeAnnounced(sessionId, client, workspace, prompt);
			if ('refused' in resumed) return resumed.refused;
			// Without its message the round has nothing to wait for, though its client may still come up.
			return resumed.outcome === 'failed' || resumed.unsent ? (resumed.reason ?? '接回失敗') : null;
		}
	};
}
